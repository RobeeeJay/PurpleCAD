// Sketch-related actions + interaction state.
//
// Mutations follow a common pattern: snapshot the sketch's shapes /
// constraints for per-sketch undo (`pushSketchSnapshot`), update items,
// rewrite the matching CREATE history entry so the shape changes
// survive reload + replay, persist, and return.

import { applyDerivedShapes } from "../three/sketchDerived.js";
import {
  applyTextPathConstraints,
  makePathTextShape,
  pathChain,
} from "../three/textOnPath.js";
import {
  pushSketchSnapshot,
  withOrphanFlags,
  saveTimeline,
  invalidateEdit,
} from "./internals.js";
import { createSketchUndoSlice } from "./sketchUndoSlice.js";
import { createSketchPatternToolSlice } from "./sketchPatternToolSlice.js";
import { createSketchCentreSlice } from "./sketchCentreSlice.js";
import { createSketchAngleSlice } from "./sketchAngleSlice.js";
import { createSketchCogSlice } from "./sketchCogSlice.js";
import { createSketchConstraintSlice } from "./sketchConstraintSlice.js";
import { createSketchOffsetSlice } from "./sketchOffsetSlice.js";
import { createSketchUiStateSlice } from "./sketchUiStateSlice.js";
import { MM_PER_UNIT } from "../three/sceneObjects/dimensions.js";
import { resizeCorner } from "../three/sketchGeometry.js";
import { makeTextShape, isFontAvailable } from "../three/sketchText.js";
import { computeLineTrim } from "../three/sketchTrim.js";
import {
  autoHVConstraints,
  releasedConstraints,
} from "../three/sketchConstraints.js";
import { solveConstraints } from "../three/sketchSolver.js";
import {
  SHAPE_INDEX_FIELDS,
  SHAPE_INDEX_LIST_FIELDS,
  remapConstraintShapeIndices,
} from "./internals.js";

// Re-exported: the remap lived here before the cog tool needed it too.
export { SHAPE_INDEX_LIST_FIELDS, remapConstraintShapeIndices };

// Does a constraint reference shape index `idx` in any of its index fields?
const constraintRefsShape = (c, idx) =>
  SHAPE_INDEX_FIELDS.some((f) => c[f] === idx) ||
  SHAPE_INDEX_LIST_FIELDS.some((f) => c[f]?.includes?.(idx));

// Does a constraint attach to a specific endpoint of shape `idx`?
const constraintTouchesPoint = (c, idx, pt) =>
  (c.shapeAIdx === idx && c.pointA === pt) ||
  (c.shapeBIdx === idx && c.pointB === pt) ||
  (c.pointShapeIdx === idx && c.pointKey === pt);

// Constraint rebuild when a trim SHRINKS a line in place (one endpoint moved to
// the cut point): drop distance constraints on the line and any constraint
// attached to the endpoint that moved; the line keeps its index, direction, and
// other endpoint, so H/V + the retained endpoint's constraints stay valid.
const trimShrinkConstraints = (constraints, lineIdx, movedPoint) =>
  constraints.filter((c) => {
    if (
      c.type === "distance" &&
      (c.shapeAIdx === lineIdx || c.shapeBIdx === lineIdx)
    )
      return false;
    if (constraintTouchesPoint(c, lineIdx, movedPoint)) return false;
    return true;
  });

// Constraint rebuild when a trim SPLITS a line into segA (kept at lineIdx, owns
// the original "start") and segB (appended at segBIdx, owns the original "end").
// Distance constraints on the line are dropped; "end"-anchored constraints move
// to segB; H/V apply to both collinear halves; anything else referencing the
// line on a split is dropped to avoid ambiguous over-/under-constraint.
const trimSplitConstraints = (constraints, lineIdx, segBIdx) => {
  const out = [];
  for (const c of constraints) {
    if (
      c.type === "distance" &&
      (c.shapeAIdx === lineIdx || c.shapeBIdx === lineIdx)
    )
      continue;
    if (!constraintRefsShape(c, lineIdx)) {
      out.push(c);
      continue;
    }
    if (c.type === "horizontal" || c.type === "vertical") {
      out.push(c);
      if (c.shapeIdx === lineIdx) out.push({ ...c, shapeIdx: segBIdx });
      continue;
    }
    // Both halves still belong to the shape the centre constraint names.
    if (c.type === "centre") {
      const nc = { ...c };
      for (const f of SHAPE_INDEX_LIST_FIELDS)
        if (c[f]?.includes(lineIdx)) nc[f] = [...c[f], segBIdx];
      out.push(nc);
      continue;
    }
    if (c.type === "coincident" || c.type === "angle") {
      const nc = { ...c };
      if (nc.shapeAIdx === lineIdx && nc.pointA === "end")
        nc.shapeAIdx = segBIdx;
      if (nc.shapeBIdx === lineIdx && nc.pointB === "end")
        nc.shapeBIdx = segBIdx;
      out.push(nc);
      continue;
    }
    // onLine / offset referencing the split line → drop (rare, keeps it safe).
  }
  return out;
};

// Commit a shapes change to a sketch, and its constraints when given:
// snapshot for undo, update items + the matching CREATE history entry,
// persist.  Used by grouping (which only adds/removes a `group` tag on shapes).
const commitSketchShapesChange = (
  state,
  sketchId,
  newShapes,
  newConstraints = null,
) => {
  pushSketchSnapshot(state, sketchId);
  const also = newConstraints ? { constraints: newConstraints } : {};
  const updatedItems = state.items.map((item) =>
    item.id === sketchId
      ? Object.assign({}, item, { shapes: newShapes }, also)
      : item,
  );
  const newHistory = state.history.map((entry) =>
    entry.instruction?.type === "create" &&
    entry.instruction.item?.id === sketchId
      ? Object.assign({}, entry, {
          instruction: Object.assign({}, entry.instruction, {
            item: Object.assign(
              {},
              entry.instruction.item,
              { shapes: newShapes },
              also,
            ),
          }),
        })
      : entry,
  );
  const edit = invalidateEdit(state.history, newHistory, updatedItems);
  saveTimeline(edit.history, state.activeHistoryId);
  return {
    items: edit.items,
    history: withOrphanFlags(edit.history),
  };
};

// Commit the reference underlay (a traced-over image) on a sketch: same
// items + CREATE-entry rewrite + persist as a shapes change, but deliberately
// NOT markCsgDirty — the underlay is a visual guide with no geometric effect,
// so changing it must not force every downstream CSG step to rebuild.
const commitSketchUnderlay = (state, sketchId, underlay) => {
  const patch = (item) => {
    const next = Object.assign({}, item);
    if (underlay) next.underlay = underlay;
    else delete next.underlay;
    return next;
  };
  const updatedItems = state.items.map((item) =>
    item.id === sketchId ? patch(item) : item,
  );
  const newHistory = state.history.map((entry) =>
    entry.instruction?.type === "create" &&
    entry.instruction.item?.id === sketchId
      ? Object.assign({}, entry, {
          instruction: Object.assign({}, entry.instruction, {
            item: patch(entry.instruction.item),
          }),
        })
      : entry,
  );
  saveTimeline(newHistory, state.activeHistoryId);
  return { items: updatedItems, history: withOrphanFlags(newHistory) };
};

export const createSketchSlice = (set) => ({
  ...createSketchUndoSlice(set),

  // Set (or (with null) remove) a sketch's reference underlay image.
  setSketchUnderlay: (sketchId, underlay) =>
    set((state) => {
      const item = state.items.find((i) => i.id === sketchId);
      if (!item || item.type !== "sketch") return {};
      return commitSketchUnderlay(state, sketchId, underlay);
    }),

  // --- Interaction state (pure setters) + the text-contour backfill ---
  ...createSketchUiStateSlice(set),

  // Backfill glyph contours on text shapes that predate contour caching, so the
  // font-free consumers (region detection → fills, extrude, explode-on-unlock)
  // see their outlines.  Idempotent; a no-op once every text shape has contours.
  // `tolerance` is the active resolution's glyph simplification deviation; a
  // text shape is (re)simplified when it lacks contours OR was built at a
  // different tolerance, so toggling print/preview resolution re-coarsens or
  // re-smooths extruded text.
  ensureTextContours: (tolerance = 0) =>
    set((state) => {
      // Only re-tessellate a text shape whose EXACT font is loaded — otherwise
      // makeTextShape would rebuild it in the default font (the shape still names
      // the original).  Unloaded fonts keep their stored contours until the App
      // effect loads the font and re-runs this.
      const needs = (s) =>
        s.type === "text" &&
        isFontAvailable(s.font) &&
        (!Array.isArray(s.contours) ||
          // Made before glyphs cached their exact curves.
          !Array.isArray(s.contourCurves) ||
          s.contourTol !== tolerance);
      let changed = false;
      const updatedItems = state.items.map((item) => {
        if (item.type !== "sketch" || !(item.shapes || []).some(needs))
          return item;
        changed = true;
        // Text on a path is laid along its path again; one whose path is
        // gone keeps the outline it had, since straight text would jump.
        const pathOf = (i) =>
          (item.constraints || []).find(
            (c) => c.type === "textPath" && c.shapeIdx === i,
          );
        return Object.assign({}, item, {
          shapes: item.shapes.map((s, i) => {
            if (!needs(s)) return s;
            if (s.path) {
              const c = pathOf(i);
              const onPath =
                c &&
                makePathTextShape(
                  { text: s.text, height: s.height, font: s.font, ...s.path },
                  pathChain(item.shapes, item.constraints, c.pathIdx),
                  tolerance,
                );
              return onPath || s;
            }
            return makeTextShape({
              text: s.text,
              height: s.height,
              font: s.font,
              x: s.x,
              y: s.y,
              tolerance,
            });
          }),
        });
      });
      if (!changed) return {};
      const newHistory = state.history.map((entry) => {
        if (entry.instruction?.type !== "create") return entry;
        const ui = updatedItems.find(
          (i) => i.id === entry.instruction.item?.id,
        );
        if (!ui || ui.type !== "sketch") return entry;
        return Object.assign({}, entry, {
          instruction: Object.assign({}, entry.instruction, {
            item: Object.assign({}, entry.instruction.item, {
              shapes: ui.shapes,
            }),
          }),
        });
      });
      const edit = invalidateEdit(state.history, newHistory, updatedItems);
      saveTimeline(edit.history, state.activeHistoryId);
      return {
        items: edit.items,
        history: withOrphanFlags(edit.history),
      };
    }),

  ...createSketchPatternToolSlice(set),
  ...createSketchCentreSlice(set),
  ...createSketchAngleSlice(set),
  ...createSketchCogSlice(set),
  ...createSketchConstraintSlice(set),

  // --- Shape + constraint mutations ---
  updateSketchShapes: (sketchId, updatesMap) =>
    set((state) => {
      pushSketchSnapshot(state, sketchId);
      const updatedItems = state.items.map((item) => {
        if (item.id !== sketchId) return item;
        const shapes = (item.shapes || []).map((s, i) =>
          updatesMap.has(i) ? updatesMap.get(i) : s,
        );
        const constraints = item.constraints || [];
        return Object.assign({}, item, {
          shapes: applyDerivedShapes(shapes, constraints),
        });
      });
      const updatedItem = updatedItems.find((i) => i.id === sketchId);
      const newHistory = state.history.map((entry) => {
        if (
          entry.instruction?.type === "create" &&
          entry.instruction.item?.id === sketchId
        ) {
          return Object.assign({}, entry, {
            instruction: Object.assign({}, entry.instruction, {
              item: Object.assign({}, entry.instruction.item, {
                shapes: updatedItem?.shapes,
              }),
            }),
          });
        }
        return entry;
      });
      const edit = invalidateEdit(state.history, newHistory, updatedItems);
      saveTimeline(edit.history, state.activeHistoryId);
      return {
        items: edit.items,
        history: withOrphanFlags(edit.history),
      };
    }),

  updateSketchShape: (sketchId, shapeIdx, newShape) =>
    set((state) => {
      pushSketchSnapshot(state, sketchId);
      const updatedItems = state.items.map((item) => {
        if (item.id !== sketchId) return item;
        const shapes = item.shapes.map((s, i) =>
          i === shapeIdx ? newShape : s,
        );
        const constraints = item.constraints || [];
        return Object.assign({}, item, {
          shapes: applyDerivedShapes(shapes, constraints),
        });
      });
      const updatedItem = updatedItems.find((i) => i.id === sketchId);
      const newHistory = state.history.map((entry) => {
        if (
          entry.instruction?.type === "create" &&
          entry.instruction.item?.id === sketchId
        ) {
          return Object.assign({}, entry, {
            instruction: Object.assign({}, entry.instruction, {
              item: Object.assign({}, entry.instruction.item, {
                shapes: updatedItem?.shapes,
              }),
            }),
          });
        }
        return entry;
      });
      const edit = invalidateEdit(state.history, newHistory, updatedItems);
      saveTimeline(edit.history, state.activeHistoryId);
      return {
        items: edit.items,
        history: withOrphanFlags(edit.history),
      };
    }),

  addSketchShapes: (sketchId, newShapes, newConstraints = []) =>
    set((state) => {
      pushSketchSnapshot(state, sketchId);
      const updatedItems = state.items.map((item) => {
        if (item.id !== sketchId) return item;
        const constraints = [
          ...(item.constraints || []),
          ...newConstraints,
          ...autoHVConstraints(
            newShapes,
            (item.shapes || []).length,
            newConstraints,
          ),
        ];
        // A shape drawn on from a text's path joins the path.
        const shapes = applyTextPathConstraints(
          [...(item.shapes || []), ...newShapes],
          constraints,
        );
        return Object.assign({}, item, { shapes, constraints });
      });
      const updatedItem = updatedItems.find((i) => i.id === sketchId);
      const newHistory = state.history.map((entry) => {
        if (
          entry.instruction?.type === "create" &&
          entry.instruction.item?.id === sketchId
        ) {
          return Object.assign({}, entry, {
            instruction: Object.assign({}, entry.instruction, {
              item: Object.assign({}, entry.instruction.item, {
                shapes: updatedItem?.shapes,
                constraints: updatedItem?.constraints,
              }),
            }),
          });
        }
        return entry;
      });
      const edit = invalidateEdit(state.history, newHistory, updatedItems);
      saveTimeline(edit.history, state.activeHistoryId);
      return {
        items: edit.items,
        history: withOrphanFlags(edit.history),
      };
    }),

  // Live re-projection: replace the shapes of one projection group (projKey =
  // `${sourceId}:${edgeKey}`) with freshly re-fitted ones.  No undo snapshot —
  // this tracks the source automatically, it isn't a user edit.
  updateProjectionShapes: (sketchId, projKey, newShapes) =>
    set((state) => {
      const item = state.items.find((i) => i.id === sketchId);
      if (!item) return {};
      const old = item.shapes || [];
      const inGroup = (s) => s.projection?.key === projKey;
      const kept = old.filter((s) => !inGroup(s));
      const shapes = [...kept, ...newShapes];
      // Dropping the group's old shapes and APPENDING the refit ones renumbers
      // every shape that sat after them, so the constraints must be remapped —
      // exactly as deleting or trimming shapes does.  Without this, refitting a
      // projection when its source body moves silently re-binds every later
      // constraint to the wrong shape (a "horizontal" landing on a vertical
      // line, a 145 mm dimension on a 30 mm one), and the next drag's
      // repair-solve then yanks unrelated geometry across the sketch.
      const indexMap = new Map();
      const groupOldIdxs = [];
      let ni = 0;
      old.forEach((s, i) => {
        if (inGroup(s)) groupOldIdxs.push(i);
        else indexMap.set(i, ni++);
      });
      // A constraint attached to the projected geometry itself follows the
      // refit shape in the same position; if the refit produced fewer shapes
      // there's no counterpart, so -1 drops the constraint.
      groupOldIdxs.forEach((oldIdx, k) =>
        indexMap.set(oldIdx, k < newShapes.length ? kept.length + k : -1),
      );
      const constraints = (item.constraints || [])
        .map((c) => remapConstraintShapeIndices(c, indexMap))
        .filter(Boolean);
      const updatedItems = state.items.map((it) =>
        it.id === sketchId
          ? Object.assign({}, it, { shapes, constraints })
          : it,
      );
      const newHistory = state.history.map((entry) =>
        entry.instruction?.type === "create" &&
        entry.instruction.item?.id === sketchId
          ? Object.assign({}, entry, {
              instruction: Object.assign({}, entry.instruction, {
                item: Object.assign({}, entry.instruction.item, {
                  shapes,
                  constraints,
                }),
              }),
            })
          : entry,
      );
      const edit = invalidateEdit(state.history, newHistory, updatedItems);
      saveTimeline(edit.history, state.activeHistoryId);
      return {
        items: edit.items,
        history: withOrphanFlags(edit.history),
      };
    }),

  // Delete a projection constraint: strip the `projection` link from its shapes
  // (or every projected shape when projKey is null), leaving plain editable
  // sketch geometry behind.  `add` asks for horizontal / vertical (`hv`) and
  // `coincident` constraints on what was released (releasedConstraints),
  // solved in so they hold exactly.  A user action, so it snapshots for undo.
  releaseProjection: (sketchId, projKey = null, add = {}) =>
    set((state) => {
      const item = state.items.find((i) => i.id === sketchId);
      if (!item) return {};
      const released = [];
      const shapes = (item.shapes || []).map((s, i) => {
        if (!s.projection) return s;
        if (projKey && s.projection.key !== projKey) return s;
        released.push(i);
        const { projection, ...rest } = s; // eslint-disable-line no-unused-vars
        return rest;
      });
      if (!released.length) return {};
      const existing = item.constraints || [];
      const extra = releasedConstraints(shapes, released, existing, add);
      if (!extra.length)
        return commitSketchShapesChange(state, sketchId, shapes);
      const constraints = [...existing, ...extra];
      const solved = solveConstraints(shapes, constraints);
      if (!solved.ok)
        return {
          ...commitSketchShapesChange(state, sketchId, shapes),
          notification:
            "Released, without constraints: they would break one the sketch already has",
        };
      return commitSketchShapesChange(
        state,
        sketchId,
        solved.shapes,
        constraints,
      );
    }),

  // Tag the given shape indices with a shared, fresh group id so they select /
  // move / delete as a unit.  Needs at least two shapes.
  groupSketchShapes: (sketchId, indices) =>
    set((state) => {
      const item = state.items.find((i) => i.id === sketchId);
      const idxSet = new Set(indices || []);
      if (!item || idxSet.size < 2) return {};
      const shapes = item.shapes || [];
      const maxGroup = shapes.reduce(
        (m, s) => (typeof s.group === "number" ? Math.max(m, s.group) : m),
        0,
      );
      const gid = maxGroup + 1;
      const newShapes = shapes.map((s, i) =>
        idxSet.has(i) ? { ...s, group: gid } : s,
      );
      return commitSketchShapesChange(state, sketchId, newShapes);
    }),

  // Dissolve every group that any of the given shapes belongs to.
  ungroupSketchShapes: (sketchId, indices) =>
    set((state) => {
      const item = state.items.find((i) => i.id === sketchId);
      if (!item) return {};
      const shapes = item.shapes || [];
      const groups = new Set();
      (indices || []).forEach((i) => {
        const g = shapes[i]?.group;
        if (g != null) groups.add(g);
      });
      if (groups.size === 0) return {};
      const newShapes = shapes.map((s) => {
        if (s.group != null && groups.has(s.group)) {
          const { group, ...rest } = s;
          return rest;
        }
        return s;
      });
      return commitSketchShapesChange(state, sketchId, newShapes);
    }),

  addSketchShape: (sketchId, shape, newConstraints = []) =>
    set((state) => {
      pushSketchSnapshot(state, sketchId);
      const updatedItems = state.items.map((item) => {
        if (item.id !== sketchId) return item;
        const constraints = [
          ...(item.constraints || []),
          ...newConstraints,
          ...autoHVConstraints(
            [shape],
            (item.shapes || []).length,
            newConstraints,
          ),
        ];
        // A shape drawn on from a text's path joins the path.
        const shapes = applyTextPathConstraints(
          [...(item.shapes || []), shape],
          constraints,
        );
        return Object.assign({}, item, { shapes, constraints });
      });
      const updatedItem = updatedItems.find((i) => i.id === sketchId);
      const newHistory = state.history.map((entry) => {
        if (
          entry.instruction?.type === "create" &&
          entry.instruction.item?.id === sketchId
        ) {
          return Object.assign({}, entry, {
            instruction: Object.assign({}, entry.instruction, {
              item: Object.assign({}, entry.instruction.item, {
                shapes: updatedItem?.shapes,
                constraints: updatedItem?.constraints,
              }),
            }),
          });
        }
        return entry;
      });
      const edit = invalidateEdit(state.history, newHistory, updatedItems);
      saveTimeline(edit.history, state.activeHistoryId);
      return {
        items: edit.items,
        history: withOrphanFlags(edit.history),
      };
    }),

  applySketchModify: (
    sketchId,
    shapeUpdatesMap,
    newShape,
    removeConstraintPred,
    addConstraints = [],
  ) =>
    set((state) => {
      pushSketchSnapshot(state, sketchId);
      const updatedItems = state.items.map((item) => {
        if (item.id !== sketchId) return item;
        const shapes = (item.shapes || []).map((s, i) =>
          shapeUpdatesMap.has(i) ? shapeUpdatesMap.get(i) : s,
        );
        shapes.push(newShape);
        const constraints = [
          ...(item.constraints || []).filter((c) => !removeConstraintPred(c)),
          ...addConstraints,
        ];
        return Object.assign({}, item, { shapes, constraints });
      });
      const updatedItem = updatedItems.find((i) => i.id === sketchId);
      const newHistory = state.history.map((entry) => {
        if (
          entry.instruction?.type === "create" &&
          entry.instruction.item?.id === sketchId
        ) {
          return Object.assign({}, entry, {
            instruction: Object.assign({}, entry.instruction, {
              item: Object.assign({}, entry.instruction.item, {
                shapes: updatedItem?.shapes,
                constraints: updatedItem?.constraints,
              }),
            }),
          });
        }
        return entry;
      });
      const edit = invalidateEdit(state.history, newHistory, updatedItems);
      saveTimeline(edit.history, state.activeHistoryId);
      return {
        items: edit.items,
        history: withOrphanFlags(edit.history),
      };
    }),

  // Resize an existing chamfer / bevel corner to a new size (mm) — re-derives the
  // bridge + its two legs in place.  The geometry comes out self-consistent (the
  // bridge ends sit exactly on the trimmed leg corners), so no re-solve is needed.
  resizeSketchCorner: (sketchId, bridgeIdx, sizeMm, formula = null) =>
    set((state) => {
      const item = state.items.find((i) => i.id === sketchId);
      if (!item) return {};
      const res = resizeCorner(
        item.shapes || [],
        bridgeIdx,
        sizeMm / MM_PER_UNIT,
      );
      if (!res) return {};
      pushSketchSnapshot(state, sketchId);
      const map = new Map(res.updates);
      // The re-derived bridge keeps (or replaces) its formula so the label
      // and the next edit still show what the user typed.
      const bridge = map.get(bridgeIdx) ?? (item.shapes || [])[bridgeIdx];
      if (bridge) {
        const next = Object.assign({}, bridge);
        if (formula && typeof formula === "string" && formula.trim())
          next.distanceFormula = formula.trim();
        else delete next.distanceFormula;
        map.set(bridgeIdx, next);
      }
      const updatedItems = state.items.map((it) =>
        it.id === sketchId
          ? Object.assign({}, it, {
              shapes: (it.shapes || []).map((s, i) =>
                map.has(i) ? map.get(i) : s,
              ),
            })
          : it,
      );
      const updatedItem = updatedItems.find((i) => i.id === sketchId);
      const newHistory = state.history.map((entry) =>
        entry.instruction?.type === "create" &&
        entry.instruction.item?.id === sketchId
          ? Object.assign({}, entry, {
              instruction: Object.assign({}, entry.instruction, {
                item: Object.assign({}, entry.instruction.item, {
                  shapes: updatedItem?.shapes,
                }),
              }),
            })
          : entry,
      );
      const edit = invalidateEdit(state.history, newHistory, updatedItems);
      saveTimeline(edit.history, state.activeHistoryId);
      return {
        items: edit.items,
        history: withOrphanFlags(edit.history),
      };
    }),

  // Replace one shape in place (used to re-commit an edited text shape — its
  // `text` constraint keeps pointing at the same index).
  updateSketchTextShape: (sketchId, idx, shape) =>
    set((state) => {
      pushSketchSnapshot(state, sketchId);
      const updatedItems = state.items.map((item) =>
        item.id === sketchId
          ? Object.assign({}, item, {
              shapes: (item.shapes || []).map((s, i) =>
                i === idx ? shape : s,
              ),
            })
          : item,
      );
      const updatedItem = updatedItems.find((i) => i.id === sketchId);
      const newHistory = state.history.map((entry) =>
        entry.instruction?.type === "create" &&
        entry.instruction.item?.id === sketchId
          ? Object.assign({}, entry, {
              instruction: Object.assign({}, entry.instruction, {
                item: Object.assign({}, entry.instruction.item, {
                  shapes: updatedItem?.shapes,
                }),
              }),
            })
          : entry,
      );
      const edit = invalidateEdit(state.history, newHistory, updatedItems);
      saveTimeline(edit.history, state.activeHistoryId);
      return {
        items: edit.items,
        history: withOrphanFlags(edit.history),
      };
    }),

  deleteSketchShapes: (sketchId, indicesToDelete) =>
    set((state) => {
      pushSketchSnapshot(state, sketchId);
      const deleteSet = new Set(indicesToDelete);
      const updatedItems = state.items.map((item) => {
        if (item.id !== sketchId) return item;
        const oldShapes = item.shapes || [];
        const indexMap = new Map();
        let newIdx = 0;
        oldShapes.forEach((_, i) => {
          indexMap.set(i, deleteSet.has(i) ? -1 : newIdx++);
        });
        const shapes = oldShapes.filter((_, i) => !deleteSet.has(i));
        // Reindex every constraint type generically (covers mirror / offset /
        // circular- & rectangular-pattern too, which the old per-type filter
        // silently corrupted), dropping any that referenced a deleted shape.
        const constraints = (item.constraints || [])
          .map((c) => remapConstraintShapeIndices(c, indexMap))
          .filter(Boolean);
        return Object.assign({}, item, { shapes, constraints });
      });
      const updatedItem = updatedItems.find((i) => i.id === sketchId);
      const newHistory = state.history.map((entry) => {
        if (
          entry.instruction?.type === "create" &&
          entry.instruction.item?.id === sketchId
        ) {
          return Object.assign({}, entry, {
            instruction: Object.assign({}, entry.instruction, {
              item: Object.assign({}, entry.instruction.item, {
                shapes: updatedItem?.shapes,
                constraints: updatedItem?.constraints,
              }),
            }),
          });
        }
        return entry;
      });
      const edit = invalidateEdit(state.history, newHistory, updatedItems);
      saveTimeline(edit.history, state.activeHistoryId);
      return {
        items: edit.items,
        history: withOrphanFlags(edit.history),
      };
    }),

  // Trim the part of line `lineIdx` under (x,y) up to the nearest crossings on
  // either side — deleting the line, shrinking it, or splitting it in two.
  // Skips offset/text geometry and drops the line's distance constraints.
  // `snapshot` is false for the continued trims of a single click-drag so the
  // whole drag is one undo step.
  trimSketchLine: (sketchId, lineIdx, x, y, snapshot = true) =>
    set((state) => {
      const item = state.items.find((i) => i.id === sketchId);
      if (!item) return {};
      const shapes = item.shapes || [];
      const line = shapes[lineIdx];
      if (!line || line.type !== "line") return {};
      const constraints = item.constraints || [];
      // Offset lines are linked copies — never trim them.
      const offsetIdxs = new Set(
        constraints.filter((c) => c.type === "offset").map((c) => c.shapeIdx),
      );
      if (offsetIdxs.has(lineIdx)) return {};

      const plan = computeLineTrim(shapes, lineIdx, x, y);
      if (!plan) return {};
      const { keepStart, keepEnd } = plan;

      let newShapes, newConstraints;
      if (!keepStart && !keepEnd) {
        // Whole segment between two crossings (or the bare line) → delete it.
        const indexMap = new Map();
        let ni = 0;
        shapes.forEach((_, i) => indexMap.set(i, i === lineIdx ? -1 : ni++));
        newShapes = shapes.filter((_, i) => i !== lineIdx);
        newConstraints = constraints
          .map((c) => remapConstraintShapeIndices(c, indexMap))
          .filter(Boolean);
      } else if (keepStart && keepEnd) {
        // Interior chunk removed → split into the two surviving stubs.
        const segBIdx = shapes.length;
        newShapes = [
          ...shapes.map((s, i) => (i === lineIdx ? keepStart : s)),
          keepEnd,
        ];
        newConstraints = trimSplitConstraints(constraints, lineIdx, segBIdx);
      } else {
        // One end removed → shrink the line in place.
        const seg = keepStart || keepEnd;
        // keepStart retains the original start, so the END moved (and vice versa).
        const movedPoint = keepStart ? "end" : "start";
        newShapes = shapes.map((s, i) => (i === lineIdx ? seg : s));
        newConstraints = trimShrinkConstraints(
          constraints,
          lineIdx,
          movedPoint,
        );
      }

      if (snapshot) pushSketchSnapshot(state, sketchId);

      const updatedItems = state.items.map((it) =>
        it.id === sketchId
          ? Object.assign({}, it, {
              shapes: newShapes,
              constraints: newConstraints,
            })
          : it,
      );
      const newHistory = state.history.map((entry) => {
        if (
          entry.instruction?.type === "create" &&
          entry.instruction.item?.id === sketchId
        ) {
          return Object.assign({}, entry, {
            instruction: Object.assign({}, entry.instruction, {
              item: Object.assign({}, entry.instruction.item, {
                shapes: newShapes,
                constraints: newConstraints,
              }),
            }),
          });
        }
        return entry;
      });
      const edit = invalidateEdit(state.history, newHistory, updatedItems);
      saveTimeline(edit.history, state.activeHistoryId);
      return {
        items: edit.items,
        history: withOrphanFlags(edit.history),
        selectedSketchElement: null,
        sketchMultiSelectedIndices: [],
      };
    }),

  ...createSketchOffsetSlice(set),

  toggleSketchShapesDashed: (sketchId, indices) =>
    set((state) => {
      pushSketchSnapshot(state, sketchId);
      const updatedItems = state.items.map((item) => {
        if (item.id !== sketchId) return item;
        const idxSet = new Set(indices);
        const oldShapes = item.shapes || [];
        const allDashed = indices.every((i) => oldShapes[i]?.dashed);
        const shapes = oldShapes.map((s, i) => {
          if (!idxSet.has(i)) return s;
          return { ...s, dashed: allDashed ? false : true };
        });
        return Object.assign({}, item, { shapes });
      });
      const updatedItem = updatedItems.find((i) => i.id === sketchId);
      const newHistory = state.history.map((entry) => {
        if (
          entry.instruction?.type === "create" &&
          entry.instruction.item?.id === sketchId
        ) {
          return Object.assign({}, entry, {
            instruction: Object.assign({}, entry.instruction, {
              item: Object.assign({}, entry.instruction.item, {
                shapes: updatedItem?.shapes,
              }),
            }),
          });
        }
        return entry;
      });
      const edit = invalidateEdit(state.history, newHistory, updatedItems);
      saveTimeline(edit.history, state.activeHistoryId);
      return {
        items: edit.items,
        history: withOrphanFlags(edit.history),
      };
    }),
});
