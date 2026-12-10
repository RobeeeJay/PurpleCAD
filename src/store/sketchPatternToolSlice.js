// The Mirror, Circular Pattern and Rectangular Pattern tools: their
// in-progress pick state (start / cancel / toggle-shape / set-param /
// begin-edit) and the commits that build the copies (confirmMirror /
// confirmCircularPattern / confirmRectangularPattern), with
// removeCopiesForEdit, which deleting a pattern's constraint uses too.  The
// commits stayed in sketchSlice.js at first, for that shared helper, and moved
// here when the file passed 900 lines.  Composed into sketchSlice via spread.

import { MM_PER_UNIT } from "../three/sceneObjects/dimensions.js";
import {
  pushSketchSnapshot,
  withOrphanFlags,
  saveTimeline,
  invalidateEdit,
  remapConstraintShapeIndices,
} from "./internals.js";
import { getShapePoint } from "../three/sceneObjects/sketchShapes.js";
import { variablesToMap } from "../utils/formulas.js";
import {
  MIRRORABLE_TYPES,
  mirrorShapeGeometry,
} from "../three/sketchMirror.js";
import {
  CIRCULAR_PATTERNABLE_TYPES,
  rotateShapeGeometry,
} from "../three/sketchCircularPattern.js";
import {
  RECTANGULAR_PATTERNABLE_TYPES,
  translateShapeGeometry,
  resolveRectPatternParams,
} from "../three/sketchRectangularPattern.js";

// Editing a mirror / pattern in place removes its old copy shapes and rebuilds
// fresh ones.  This drops `copyIndices`, reindexes every surviving constraint,
// and returns a `remapIdx` to bring any kept references (sources, a mirror line,
// a pattern centre) into the reduced frame.  remapIdx returns null for a
// removed index.
export const removeCopiesForEdit = (shapes, constraints, copyIndices) => {
  const copySet = new Set(copyIndices);
  const indexMap = new Map();
  let ni = 0;
  shapes.forEach((_, i) => indexMap.set(i, copySet.has(i) ? -1 : ni++));
  const workShapes = shapes.filter((_, i) => !copySet.has(i));
  const workConstraints = constraints
    .map((c) => remapConstraintShapeIndices(c, indexMap))
    .filter(Boolean);
  const remapIdx = (i) => {
    const m = indexMap.get(i);
    return m == null || m === -1 ? null : m;
  };
  return { workShapes, workConstraints, remapIdx };
};

export const createSketchPatternToolSlice = (set) => ({
  // Mirror tool: pick a mirror line, then toggle geometry to preview/mirror
  // across it. { lineIdx: number|null, shapeIndices: number[] } | null
  sketchMirrorState: null,

  startMirrorTool: () =>
    set({
      activeSketchTool: "mirror",
      sketchMirrorState: { lineIdx: null, shapeIndices: [] },
    }),

  cancelMirrorTool: () =>
    set((state) => ({
      activeSketchTool:
        state.activeSketchTool === "mirror" ? null : state.activeSketchTool,
      sketchMirrorState: null,
    })),

  setMirrorLine: (lineIdx) =>
    set((state) => ({
      sketchMirrorState: { ...(state.sketchMirrorState || {}), lineIdx },
    })),

  reselectMirrorLine: () =>
    set((state) => ({
      sketchMirrorState: { ...(state.sketchMirrorState || {}), lineIdx: null },
    })),

  toggleMirrorShape: (shapeIdx) =>
    set((state) => {
      const cur = state.sketchMirrorState;
      if (!cur || cur.lineIdx == null) return {};
      const shapeIndices = cur.shapeIndices.includes(shapeIdx)
        ? cur.shapeIndices.filter((i) => i !== shapeIdx)
        : [...cur.shapeIndices, shapeIdx];
      return { sketchMirrorState: { ...cur, shapeIndices } };
    }),

  // Re-open the Mirror tool to edit an existing mirror, seeded from the
  // constraint the user double-clicked.  A "mirror" is the set of mirror
  // constraints sharing the same mirror line; its sources are their distinct
  // origIdx and its copies are their shapeIdx.  editCopyIndices is carried so
  // Confirm replaces those copies rather than adding a second mirror.
  beginMirrorEdit: (sketchId, constraintIdx) =>
    set((state) => {
      const item = state.items.find((i) => i.id === sketchId);
      const clicked = (item?.constraints || [])[constraintIdx];
      if (!clicked || clicked.type !== "mirror") return {};
      const group = (item.constraints || []).filter(
        (c) => c.type === "mirror" && c.lineIdx === clicked.lineIdx,
      );
      return {
        activeSketchTool: "mirror",
        sketchMirrorState: {
          lineIdx: clicked.lineIdx,
          shapeIndices: [...new Set(group.map((c) => c.origIdx))],
          editCopyIndices: group.map((c) => c.shapeIdx),
        },
      };
    }),

  // Circular Pattern tool: pick a centre point, then toggle geometry to
  // preview/copy as rotated repeats around it.
  // { centerShapeIdx, centerPointKey, shapeIndices: number[], count } | null
  sketchCircularPatternState: null,

  // Document default for the "instances per 360°" input — remembers the last
  // value entered so new circular patterns start from it.
  circularPatternDefaultCount: 4,

  startCircularPatternTool: () =>
    set((state) => ({
      activeSketchTool: "circularPattern",
      sketchCircularPatternState: {
        centerShapeIdx: null,
        centerPointKey: null,
        shapeIndices: [],
        count: state.circularPatternDefaultCount,
      },
    })),

  cancelCircularPatternTool: () =>
    set((state) => ({
      activeSketchTool:
        state.activeSketchTool === "circularPattern"
          ? null
          : state.activeSketchTool,
      sketchCircularPatternState: null,
    })),

  setCircularPatternCenter: (centerShapeIdx, centerPointKey) =>
    set((state) => ({
      sketchCircularPatternState: {
        ...(state.sketchCircularPatternState || {}),
        centerShapeIdx,
        centerPointKey,
      },
    })),

  reselectCircularPatternCenter: () =>
    set((state) => ({
      sketchCircularPatternState: {
        ...(state.sketchCircularPatternState || {}),
        centerShapeIdx: null,
        centerPointKey: null,
      },
    })),

  toggleCircularPatternShape: (shapeIdx) =>
    set((state) => {
      const cur = state.sketchCircularPatternState;
      if (!cur || cur.centerShapeIdx == null) return {};
      const shapeIndices = cur.shapeIndices.includes(shapeIdx)
        ? cur.shapeIndices.filter((i) => i !== shapeIdx)
        : [...cur.shapeIndices, shapeIdx];
      return { sketchCircularPatternState: { ...cur, shapeIndices } };
    }),

  setCircularPatternCount: (count) =>
    set((state) => {
      const cur = state.sketchCircularPatternState;
      if (!cur) return {};
      return { sketchCircularPatternState: { ...cur, count } };
    }),

  // Re-open the Circular Pattern tool to edit an existing pattern, seeded from
  // the constraint the user double-clicked.  A "pattern" is the set of
  // circularPattern constraints sharing the same centre point + count; its
  // sources are their distinct origIdx and its copies are their shapeIdx.
  beginCircularPatternEdit: (sketchId, constraintIdx) =>
    set((state) => {
      const item = state.items.find((i) => i.id === sketchId);
      const clicked = (item?.constraints || [])[constraintIdx];
      if (!clicked || clicked.type !== "circularPattern") return {};
      const group = (item.constraints || []).filter(
        (c) =>
          c.type === "circularPattern" &&
          c.centerShapeIdx === clicked.centerShapeIdx &&
          c.centerPointKey === clicked.centerPointKey &&
          c.count === clicked.count,
      );
      return {
        activeSketchTool: "circularPattern",
        sketchCircularPatternState: {
          centerShapeIdx: clicked.centerShapeIdx,
          centerPointKey: clicked.centerPointKey,
          count: clicked.count,
          shapeIndices: [...new Set(group.map((c) => c.origIdx))],
          editCopyIndices: group.map((c) => c.shapeIdx),
        },
      };
    }),

  // Rectangular Pattern tool: toggle geometry to preview/copy as a grid of
  // repeats offset in X and Y.
  // { shapeIndices: number[], countX, countY, offsetX, offsetY } | null
  sketchRectangularPatternState: null,

  // Document defaults for the rectangular pattern inputs — remember the last
  // values entered so new rectangular patterns start from them.
  rectangularPatternDefaultCountX: 2,
  rectangularPatternDefaultCountY: 2,
  // Offsets are mm (a number or a mm formula string); counts may be formulas.
  rectangularPatternDefaultOffsetX: 10,
  rectangularPatternDefaultOffsetY: 10,

  startRectangularPatternTool: () =>
    set((state) => ({
      activeSketchTool: "rectangularPattern",
      sketchRectangularPatternState: {
        shapeIndices: [],
        countX: state.rectangularPatternDefaultCountX,
        countY: state.rectangularPatternDefaultCountY,
        offsetX: state.rectangularPatternDefaultOffsetX,
        offsetY: state.rectangularPatternDefaultOffsetY,
      },
    })),

  cancelRectangularPatternTool: () =>
    set((state) => ({
      activeSketchTool:
        state.activeSketchTool === "rectangularPattern"
          ? null
          : state.activeSketchTool,
      sketchRectangularPatternState: null,
    })),

  toggleRectangularPatternShape: (shapeIdx) =>
    set((state) => {
      const cur = state.sketchRectangularPatternState;
      if (!cur) return {};
      const shapeIndices = cur.shapeIndices.includes(shapeIdx)
        ? cur.shapeIndices.filter((i) => i !== shapeIdx)
        : [...cur.shapeIndices, shapeIdx];
      return { sketchRectangularPatternState: { ...cur, shapeIndices } };
    }),

  setRectangularPatternCountX: (countX) =>
    set((state) => {
      const cur = state.sketchRectangularPatternState;
      if (!cur) return {};
      return { sketchRectangularPatternState: { ...cur, countX } };
    }),

  setRectangularPatternCountY: (countY) =>
    set((state) => {
      const cur = state.sketchRectangularPatternState;
      if (!cur) return {};
      return { sketchRectangularPatternState: { ...cur, countY } };
    }),

  setRectangularPatternOffsetX: (offsetX) =>
    set((state) => {
      const cur = state.sketchRectangularPatternState;
      if (!cur) return {};
      return { sketchRectangularPatternState: { ...cur, offsetX } };
    }),

  setRectangularPatternOffsetY: (offsetY) =>
    set((state) => {
      const cur = state.sketchRectangularPatternState;
      if (!cur) return {};
      return { sketchRectangularPatternState: { ...cur, offsetY } };
    }),

  // Re-open the Rectangular Pattern tool to edit an existing pattern, seeded
  // from the constraint the user double-clicked.  A "pattern" is the set of
  // rectangularPattern constraints sharing the same offsets + counts; its
  // sources are their distinct origIdx and its copies are their shapeIdx.
  // editCopyIndices is carried so Confirm replaces those copies rather than
  // appending a second pattern.  No-op (and no tool change) if the index isn't
  // a rectangularPattern constraint.
  beginRectangularPatternEdit: (sketchId, constraintIdx) =>
    set((state) => {
      const item = state.items.find((i) => i.id === sketchId);
      const clicked = (item?.constraints || [])[constraintIdx];
      if (!clicked || clicked.type !== "rectangularPattern") return {};
      const group = (item.constraints || []).filter(
        (c) =>
          c.type === "rectangularPattern" &&
          c.dx === clicked.dx &&
          c.dy === clicked.dy &&
          c.countX === clicked.countX &&
          c.countY === clicked.countY,
      );
      const sourceIndices = [...new Set(group.map((c) => c.origIdx))];
      const copyIndices = group.map((c) => c.shapeIdx);
      return {
        activeSketchTool: "rectangularPattern",
        sketchRectangularPatternState: {
          shapeIndices: sourceIndices,
          countX: clicked.countXFormula ?? clicked.countX,
          countY: clicked.countYFormula ?? clicked.countY,
          // Raw values are mm (or a mm formula); dx/dy are scene units.
          offsetX: clicked.dxFormula ?? clicked.dx * MM_PER_UNIT,
          offsetY: clicked.dyFormula ?? clicked.dy * MM_PER_UNIT,
          editCopyIndices: copyIndices,
        },
      };
    }),

  // Create mirrored copies of the picked shapes across the picked mirror
  // line, each linked to its original by a `mirror` constraint. The copies
  // are exact reflections (see sketchMirror.js) and stay in sync via
  // applyMirrorConstraints whenever the original or the mirror line moves —
  // until the `mirror` constraint is deleted, which leaves the copy as
  // ordinary independent geometry.
  confirmMirror: (sketchId) =>
    set((state) => {
      const item = state.items.find((i) => i.id === sketchId);
      const mirrorState = state.sketchMirrorState;
      if (!item || !mirrorState || mirrorState.lineIdx == null) return {};
      const done = { activeSketchTool: null, sketchMirrorState: null };

      // Edit mode: drop the old copies first, reindexing every surviving
      // constraint, and bring the line + source selection into the reduced
      // frame.
      let workShapes = item.shapes || [];
      let workConstraints = item.constraints || [];
      let lineIdx = mirrorState.lineIdx;
      let selRaw = mirrorState.shapeIndices || [];
      const copyIndices = mirrorState.editCopyIndices || [];
      const editing = copyIndices.length > 0;
      if (editing) {
        const r = removeCopiesForEdit(workShapes, workConstraints, copyIndices);
        workShapes = r.workShapes;
        workConstraints = r.workConstraints;
        lineIdx = r.remapIdx(lineIdx);
        selRaw = selRaw.map(r.remapIdx).filter((i) => i != null);
      }

      const lineShape = lineIdx == null ? null : workShapes[lineIdx];
      const sel = selRaw.filter(
        (idx) =>
          idx !== lineIdx && MIRRORABLE_TYPES.includes(workShapes[idx]?.type),
      );
      if (!lineShape || lineShape.type !== "line" || sel.length === 0) {
        // A valid edit that empties the mirror still commits the removal.
        if (!editing) return done;
      }

      const base = workShapes.length;
      const newShapes = [];
      const newConstraints = [];
      if (lineShape && lineShape.type === "line") {
        sel.forEach((origIdx) => {
          const copy = mirrorShapeGeometry(workShapes[origIdx], lineShape);
          if (!copy) return;
          const newIdx = base + newShapes.length;
          newShapes.push(copy);
          newConstraints.push({
            type: "mirror",
            shapeIdx: newIdx,
            origIdx,
            lineIdx,
          });
        });
      }
      if (newShapes.length === 0 && !editing) return done;

      pushSketchSnapshot(state, sketchId);
      const updatedItems = state.items.map((it) =>
        it.id === sketchId
          ? Object.assign({}, it, {
              shapes: [...workShapes, ...newShapes],
              constraints: [...workConstraints, ...newConstraints],
            })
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
        activeSketchTool: null,
        sketchMirrorState: null,
      };
    }),

  // Create `count - 1` rotated copies of the picked shapes around the picked
  // centre point, each linked to its original by a `circularPattern`
  // constraint (index 1..count-1, sharing centre + count). The copies are
  // exact rotations (see sketchCircularPattern.js) and stay in sync via
  // applyCircularPatternConstraints whenever the original or the centre point
  // moves — until the `circularPattern` constraint is deleted, which leaves
  // the copy as ordinary independent geometry. The chosen count becomes the
  // new document default for future circular patterns.
  confirmCircularPattern: (sketchId) =>
    set((state) => {
      const item = state.items.find((i) => i.id === sketchId);
      const patternState = state.sketchCircularPatternState;
      if (!item || !patternState || patternState.centerShapeIdx == null)
        return {};
      const count = Math.max(2, Math.round(patternState.count) || 2);
      const { centerPointKey } = patternState;
      const done = {
        activeSketchTool: null,
        sketchCircularPatternState: null,
        circularPatternDefaultCount: count,
      };

      // Edit mode: drop the old copies first, reindexing every surviving
      // constraint, and bring the centre + source selection into the reduced
      // frame.
      let workShapes = item.shapes || [];
      let workConstraints = item.constraints || [];
      let centerShapeIdx = patternState.centerShapeIdx;
      let selRaw = patternState.shapeIndices || [];
      const copyIndices = patternState.editCopyIndices || [];
      const editing = copyIndices.length > 0;
      if (editing) {
        const r = removeCopiesForEdit(workShapes, workConstraints, copyIndices);
        workShapes = r.workShapes;
        workConstraints = r.workConstraints;
        centerShapeIdx = r.remapIdx(centerShapeIdx);
        selRaw = selRaw.map(r.remapIdx).filter((i) => i != null);
      }

      const sel =
        centerShapeIdx == null
          ? []
          : selRaw.filter((idx) =>
              CIRCULAR_PATTERNABLE_TYPES.includes(workShapes[idx]?.type),
            );
      if (sel.length === 0 && !editing) return done;

      const base = workShapes.length;
      const newShapes = [];
      const newConstraints = [];
      if (centerShapeIdx != null) {
        const center = getShapePoint(
          workShapes[centerShapeIdx],
          centerPointKey,
        );
        sel.forEach((origIdx) => {
          for (let index = 1; index < count; index++) {
            const angle = (index * 2 * Math.PI) / count;
            const copy = rotateShapeGeometry(
              workShapes[origIdx],
              center,
              angle,
            );
            if (!copy) continue;
            const newIdx = base + newShapes.length;
            newShapes.push(copy);
            newConstraints.push({
              type: "circularPattern",
              shapeIdx: newIdx,
              origIdx,
              centerShapeIdx,
              centerPointKey,
              count,
              index,
            });
          }
        });
      }
      if (newShapes.length === 0 && !editing) return done;

      pushSketchSnapshot(state, sketchId);
      const updatedItems = state.items.map((it) =>
        it.id === sketchId
          ? Object.assign({}, it, {
              shapes: [...workShapes, ...newShapes],
              constraints: [...workConstraints, ...newConstraints],
            })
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
        activeSketchTool: null,
        sketchCircularPatternState: null,
        circularPatternDefaultCount: count,
      };
    }),

  // Create a grid of translated copies of the picked shapes, offset by
  // (offsetX, offsetY) per step in X/Y (skipping the (0,0) original cell),
  // each linked to its original by a `rectangularPattern` constraint (grid
  // position i,j sharing dx/dy/countX/countY). The copies are exact
  // translations (see sketchRectangularPattern.js) and stay in sync via
  // applyRectangularPatternConstraints whenever the original moves — until
  // the `rectangularPattern` constraint is deleted, which leaves the copy as
  // ordinary independent geometry. The chosen counts/offsets become the new
  // document defaults for future rectangular patterns.
  confirmRectangularPattern: (sketchId) =>
    set((state) => {
      const item = state.items.find((i) => i.id === sketchId);
      const patternState = state.sketchRectangularPatternState;
      if (!item || !patternState) return {};
      const shapes = item.shapes || [];
      // Raw params may be formulas (counts) / mm formulas (offsets); resolve
      // against the live variables, keeping the raws for the constraints.
      const { countX, countY, offsetX, offsetY } = resolveRectPatternParams(
        patternState,
        variablesToMap(state.variables),
      );
      const rawFormula = (v) => (typeof v === "string" ? v : null);
      const dxFormula = rawFormula(patternState.offsetX);
      const dyFormula = rawFormula(patternState.offsetY);
      const countXFormula = rawFormula(patternState.countX);
      const countYFormula = rawFormula(patternState.countY);
      const defaults = {
        activeSketchTool: null,
        sketchRectangularPatternState: null,
        rectangularPatternDefaultCountX: countXFormula ?? countX,
        rectangularPatternDefaultCountY: countYFormula ?? countY,
        rectangularPatternDefaultOffsetX: dxFormula ?? patternState.offsetX,
        rectangularPatternDefaultOffsetY: dyFormula ?? patternState.offsetY,
      };
      // Edit mode (double-clicked an existing pattern): drop the old copies
      // first, reindexing every surviving constraint, and carry the source
      // selection through the same remap so it still points at the originals.
      let workShapes = shapes;
      let workConstraints = item.constraints || [];
      let selRaw = patternState.shapeIndices || [];
      const copyIndices = patternState.editCopyIndices || [];
      const editing = copyIndices.length > 0;
      if (editing) {
        const copySet = new Set(copyIndices);
        const indexMap = new Map();
        let ni = 0;
        workShapes.forEach((_, i) =>
          indexMap.set(i, copySet.has(i) ? -1 : ni++),
        );
        workShapes = workShapes.filter((_, i) => !copySet.has(i));
        workConstraints = workConstraints
          .map((c) => remapConstraintShapeIndices(c, indexMap))
          .filter(Boolean);
        selRaw = selRaw
          .map((i) => indexMap.get(i))
          .filter((i) => i != null && i !== -1);
      }

      const sel = selRaw.filter((idx) =>
        RECTANGULAR_PATTERNABLE_TYPES.includes(workShapes[idx]?.type),
      );
      // Nothing to do only when we're not editing — an edit with no sources
      // (or counts of 1×1) still has to commit the removal of the old copies.
      if (sel.length === 0 && !editing) return defaults;

      const base = workShapes.length;
      const newShapes = [];
      const newConstraints = [];
      sel.forEach((origIdx) => {
        for (let i = 0; i < countX; i++) {
          for (let j = 0; j < countY; j++) {
            if (i === 0 && j === 0) continue;
            const copy = translateShapeGeometry(
              workShapes[origIdx],
              i * offsetX,
              j * offsetY,
            );
            if (!copy) continue;
            const newIdx = base + newShapes.length;
            newShapes.push(copy);
            newConstraints.push({
              type: "rectangularPattern",
              shapeIdx: newIdx,
              origIdx,
              i,
              j,
              dx: offsetX,
              dy: offsetY,
              countX,
              countY,
              ...(dxFormula ? { dxFormula } : {}),
              ...(dyFormula ? { dyFormula } : {}),
              ...(countXFormula ? { countXFormula } : {}),
              ...(countYFormula ? { countYFormula } : {}),
            });
          }
        }
      });
      if (newShapes.length === 0 && !editing) return defaults;

      pushSketchSnapshot(state, sketchId);
      const updatedItems = state.items.map((it) =>
        it.id === sketchId
          ? Object.assign({}, it, {
              shapes: [...workShapes, ...newShapes],
              constraints: [...workConstraints, ...newConstraints],
            })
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
        ...defaults,
      };
    }),
});
