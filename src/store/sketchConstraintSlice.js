// Sketch constraint actions: add constraints, apply a horizontal / vertical or
// a two-shape constraint (solving the sketch so it holds), delete one -- which
// explodes a text or cog shape, or takes a mirror's or pattern's copies with
// it -- and edit a dimension's value.  Split out of sketchSlice.js and composed
// back via spread.
import {
  pushSketchSnapshot,
  withOrphanFlags,
  saveTimeline,
  invalidateEdit,
  remapConstraintShapeIndices,
} from "./internals.js";
import { solveConstraints, varFields } from "../three/sketchSolver.js";
import {
  shapeMidpoint,
  translateShape,
  explodeContours,
} from "../three/sketchGeometry.js";
import {
  moveShapePoint,
  getShapePoint,
} from "../three/sceneObjects/sketchShapes.js";
import { cogShapeContours } from "../three/cogGeometry.js";
import { textShapeContours } from "../three/sketchText.js";
import { removeCopiesForEdit } from "./sketchPatternToolSlice.js";
import { applyTextPathConstraints } from "../three/textOnPath.js";

export const createSketchConstraintSlice = (set) => ({
  addSketchConstraints: (sketchId, newConstraints) =>
    set((state) => {
      pushSketchSnapshot(state, sketchId);
      const updatedItems = state.items.map((item) => {
        if (item.id !== sketchId) return item;
        const constraints = [...(item.constraints || []), ...newConstraints];
        // A join can carry a text's path on to another shape.
        const shapes = applyTextPathConstraints(item.shapes || [], constraints);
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

  applySketchHVConstraint: (sketchId, shapeIdx, type) =>
    set((state) => {
      const item = state.items.find((i) => i.id === sketchId);
      const shape = item && (item.shapes || [])[shapeIdx];
      if (!item || !shape || shape.type !== "line") return {};
      // Replace any existing H/V on this shape with the requested one.
      const constraints = [
        ...(item.constraints || []).filter(
          (c) =>
            !(
              (c.type === "horizontal" || c.type === "vertical") &&
              c.shapeIdx === shapeIdx
            ),
        ),
        { type, shapeIdx },
      ];
      // Pre-level the line as a hint, then numerically solve the WHOLE system so
      // connected geometry (angles, coincidents, …) is resolved together.  If
      // the constraint can't be satisfied the whole change is rejected.
      const my = (shape.y1 + shape.y2) / 2;
      const mx = (shape.x1 + shape.x2) / 2;
      const snapped =
        type === "horizontal"
          ? { ...shape, y1: my, y2: my }
          : { ...shape, x1: mx, x2: mx };
      const inputShapes = (item.shapes || []).slice();
      inputShapes[shapeIdx] = snapped;
      // Minimise movement: first try satisfying everything by moving ONLY the
      // selected line; free the rest of the sketch only if that fails.
      const othersFixed = new Set();
      (item.shapes || []).forEach((sh, i) => {
        if (i === shapeIdx) return;
        for (const f of varFields(sh)) othersFixed.add(`${i}:${f}`);
      });
      // A pinned try counts only when it solves the sketch exactly: levelling
      // a line a hair off level between pinned neighbours came back "ok" with
      // its corners 1.3e-4 open, and the outline had no region to extrude.
      let solved = null;
      for (const opts of [{ fixed: othersFixed }, undefined]) {
        const res = solveConstraints(inputShapes, constraints, opts);
        if (res.ok && (!opts || res.exact)) {
          solved = res.shapes;
          break;
        }
      }
      if (!solved)
        return {
          notification:
            "Can't apply that constraint — it would break another constraint",
        };
      pushSketchSnapshot(state, sketchId);
      const updatedItems = state.items.map((it) =>
        it.id === sketchId
          ? Object.assign({}, it, { shapes: solved, constraints })
          : it,
      );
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

  // Two-shape geometric constraint (parallel / colinear between two lines;
  // tangent between a line and an arc/circle, or two arcs/circles).  Adds the
  // constraint and re-solves the whole sketch; rejects if it can't be satisfied.
  applySketchPairConstraint: (sketchId, idxA, idxB, type, opts = {}) =>
    set((state) => {
      const item = state.items.find((i) => i.id === sketchId);
      if (!item) return {};
      if (idxA === idxB)
        return type === "midpoint"
          ? {
              notification:
                "Midpoint can't pin a point to its own line, arc or curve.",
            }
          : {};
      const shapes = item.shapes || [];
      const a = shapes[idxA],
        b = shapes[idxB];
      if (!a || !b) return {};
      const isLine = (s) => s?.type === "line";
      const isArc = (s) => s?.type === "circle" || s?.type === "arc";
      if (
        (type === "parallel" || type === "colinear") &&
        !(isLine(a) && isLine(b))
      )
        return { notification: `${type} needs two lines.` };
      if (
        type === "tangent" &&
        !(
          (isLine(a) && isArc(b)) ||
          (isArc(a) && isLine(b)) ||
          (isArc(a) && isArc(b))
        )
      )
        return {
          notification:
            "Tangent needs a line + arc/circle, or two arcs/circles.",
        };
      if (
        type === "equal" &&
        !((isLine(a) && isLine(b)) || (isArc(a) && isArc(b)))
      )
        return {
          notification:
            "Equal needs two lines (length), or two circles/arcs (radius).",
        };
      // Midpoint: one POINT + one line/arc/bezier, order-independent.  The
      // point is any snappable point — a standalone point shape, or a keyed
      // point of another shape (endpoint / centre, named by opts.pointKey) —
      // pinned to the target's geometric middle so it tracks it.
      let midpointFields = null;
      if (type === "midpoint") {
        const MIDPOINT_TARGETS = ["line", "arc", "bezier"];
        let pointIdx;
        let pointKey = null;
        if (opts.pointIdx != null) {
          pointIdx = opts.pointIdx;
          if (shapes[pointIdx]?.type !== "point")
            pointKey = opts.pointKey ?? null;
        } else {
          pointIdx =
            a?.type === "point" ? idxA : b?.type === "point" ? idxB : null;
        }
        const targetIdx = pointIdx === idxA ? idxB : idxA;
        const target = shapes[targetIdx];
        if (
          pointIdx == null ||
          (shapes[pointIdx]?.type !== "point" && !pointKey) ||
          !MIDPOINT_TARGETS.includes(target?.type)
        )
          return {
            notification: "Midpoint needs a point and a line, arc or curve.",
          };
        if (
          (item.constraints || []).some(
            (c) =>
              c.type === "midpoint" &&
              c.pointShapeIdx === pointIdx &&
              (c.pointKey ?? null) === pointKey,
          )
        )
          return {
            notification: "That point already has a midpoint constraint.",
          };
        midpointFields = {
          pointShapeIdx: pointIdx,
          targetShapeIdx: targetIdx,
          ...(pointKey ? { pointKey } : {}),
        };
      }
      const dup = (c) =>
        c.type === type &&
        (type === "midpoint"
          ? c.pointShapeIdx === midpointFields.pointShapeIdx &&
            (c.pointKey ?? null) === (midpointFields.pointKey ?? null) &&
            c.targetShapeIdx === midpointFields.targetShapeIdx
          : (c.shapeAIdx === idxA && c.shapeBIdx === idxB) ||
            (c.shapeAIdx === idxB && c.shapeBIdx === idxA));
      const constraints = [
        ...(item.constraints || []).filter((c) => !dup(c)),
        type === "midpoint"
          ? { type, ...midpointFields }
          : { type, shapeAIdx: idxA, shapeBIdx: idxB },
      ];
      // Staged solve, minimising movement: first only the FIRST-picked shape
      // may move, then both picked shapes, then the whole sketch (idxA/idxB
      // arrive in pick order).
      const stagedFixed = (freeIdxs) => {
        const freeSet = new Set(freeIdxs);
        const fixed = new Set();
        shapes.forEach((sh, i) => {
          if (freeSet.has(i)) return;
          for (const f of varFields(sh)) fixed.add(`${i}:${f}`);
        });
        return fixed;
      };
      // Seed each stage at (or near) the solution, but only ever by moving a
      // shape that stage lets move: the point jumps to the target's middle
      // when it is free, otherwise the target translates its middle onto the
      // point.  The solver converges poorly from far seeds, so this matters.
      const seedShapes = (freeIdxs) => {
        const input = shapes.slice();
        if (!midpointFields) return input;
        const pi = midpointFields.pointShapeIdx;
        const ti = midpointFields.targetShapeIdx;
        const freeSet = freeIdxs ? new Set(freeIdxs) : null;
        const m = shapeMidpoint(input[ti]);
        if (!m) return input;
        if (!freeSet || freeSet.has(pi)) {
          const pt = input[pi];
          input[pi] =
            pt.type === "point"
              ? { ...pt, x: m.x, y: m.y }
              : moveShapePoint(pt, midpointFields.pointKey, m);
        } else if (freeSet.has(ti)) {
          const p = getShapePoint(
            input[pi],
            midpointFields.pointKey ?? "point",
          );
          if (p) input[ti] = translateShape(input[ti], p.x - m.x, p.y - m.y);
        }
        return input;
      };
      let solved = null;
      for (const free of [[idxA], [idxA, idxB], null]) {
        const res = solveConstraints(
          seedShapes(free),
          constraints,
          free ? { fixed: stagedFixed(free) } : undefined,
        );
        // As in applySketchHVConstraint: a pinned stage must solve exactly.
        if (res.ok && (!free || res.exact)) {
          solved = res.shapes;
          break;
        }
      }
      if (!solved)
        return {
          notification:
            "Can't apply that constraint — it would break another constraint",
        };
      pushSketchSnapshot(state, sketchId);
      const updatedItems = state.items.map((it) =>
        it.id === sketchId
          ? Object.assign({}, it, { shapes: solved, constraints })
          : it,
      );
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

  deleteSketchConstraint: (sketchId, constraintIdx) =>
    set((state) => {
      pushSketchSnapshot(state, sketchId);
      const updatedItems = state.items.map((item) => {
        if (item.id !== sketchId) return item;
        const oldShapes = item.shapes || [];
        const oldConstraints = item.constraints || [];
        const removed = oldConstraints[constraintIdx];

        // Deleting a `text` or `cog` constraint unlocks the shape: explode its
        // contours into ordinary editable line segments in place of the (now
        // unconstrained) primitive.
        if (
          removed &&
          (removed.type === "text" || removed.type === "cog") &&
          typeof removed.shapeIdx === "number" &&
          oldShapes[removed.shapeIdx]?.type === removed.type
        ) {
          const textIdx = removed.shapeIdx;
          // Absolute contours — for text, regenerated from the font when the
          // shape predates contour caching, so the text is never silently lost.
          const absContours =
            removed.type === "cog"
              ? cogShapeContours(oldShapes[textIdx])
              : textShapeContours(oldShapes[textIdx]);
          const keptShapes = oldShapes.filter((_, i) => i !== textIdx);
          const { shapes: lineShapes, constraints: lineCons } = explodeContours(
            absContours,
            keptShapes.length,
          );
          // No usable outlines → keep the text shape, just drop the constraint.
          // Never delete the geometry.
          if (lineShapes.length === 0) {
            return Object.assign({}, item, {
              constraints: oldConstraints.filter((_, i) => i !== constraintIdx),
            });
          }
          const indexMap = new Map();
          let ni = 0;
          oldShapes.forEach((_, i) =>
            indexMap.set(i, i === textIdx ? -1 : ni++),
          );
          const keptConstraints = oldConstraints
            .filter((_, i) => i !== constraintIdx)
            .map((c) => remapConstraintShapeIndices(c, indexMap))
            .filter(Boolean);
          return Object.assign({}, item, {
            shapes: [...keptShapes, ...lineShapes],
            constraints: [...keptConstraints, ...lineCons],
          });
        }

        // Deleting a mirror / pattern constraint removes the WHOLE operation —
        // every copy shape and its constraint — leaving only the source.  Its
        // copies are derived and otherwise non-selectable, so deleting one
        // constraint at a time would strand the copy geometry.  Group by the
        // same key the Edit flow uses.
        const groupOf = (c) => {
          if (c.type === "mirror")
            return (k) => k.type === "mirror" && k.lineIdx === c.lineIdx;
          if (c.type === "circularPattern")
            return (k) =>
              k.type === "circularPattern" &&
              k.centerShapeIdx === c.centerShapeIdx &&
              k.centerPointKey === c.centerPointKey &&
              k.count === c.count;
          if (c.type === "rectangularPattern")
            return (k) =>
              k.type === "rectangularPattern" &&
              k.dx === c.dx &&
              k.dy === c.dy &&
              k.countX === c.countX &&
              k.countY === c.countY;
          return null;
        };
        const inGroup = removed && groupOf(removed);
        if (inGroup) {
          const copyIndices = oldConstraints
            .filter(inGroup)
            .map((c) => c.shapeIdx);
          const { workShapes, workConstraints } = removeCopiesForEdit(
            oldShapes,
            oldConstraints,
            copyIndices,
          );
          return Object.assign({}, item, {
            shapes: workShapes,
            constraints: workConstraints,
          });
        }

        // Taking a join away can cut a text's path short.
        const constraints = oldConstraints.filter(
          (_, i) => i !== constraintIdx,
        );
        return Object.assign({}, item, {
          shapes: applyTextPathConstraints(oldShapes, constraints),
          constraints,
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

  updateSketchConstraintDistance: (sketchId, constraintIdx, newDistance) =>
    set((state) => {
      pushSketchSnapshot(state, sketchId);
      const updatedItems = state.items.map((item) => {
        if (item.id !== sketchId) return item;
        const constraints = (item.constraints || []).map((c, i) =>
          i === constraintIdx &&
          (c.type === "distance" || c.type === "pointLineDistance")
            ? Object.assign({}, c, { distance: newDistance })
            : c,
        );
        return Object.assign({}, item, { constraints });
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
});
