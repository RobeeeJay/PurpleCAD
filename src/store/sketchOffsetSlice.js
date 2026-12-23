// Sketch Offset tool: parallel-copy geometry (offsetSketchGeometry) and the
// live edit of an existing offset's distance (updateSketchOffsetDistance /
// previewSketchOffsetDistance), plus the pure offset-geometry helpers they use.
// Beziers can't be solver variables, so their offset copies are recomputed
// geometrically from the pinned original (recomputeBezierOffsets) around each
// re-solve.  Split out of sketchSlice.js and composed back via spread.

import {
  pushSketchSnapshot,
  withOrphanFlags,
  saveTimeline,
  invalidateEdit,
} from "./internals.js";
import { solveConstraints, varFields } from "../three/sketchSolver.js";
import { resolveValue } from "../three/geometryParams.js";
import { getShapePoint } from "../three/sceneObjects.js";

// Shape types the Offset tool can copy.
export const OFFSETTABLE_TYPES = ["line", "circle", "arc", "ellipse", "bezier"];

// Approximate parallel offset of a cubic bezier: shift each control point along
// the curve normal at its parameter (endpoints exact, interior approximate).
// A true offset of a bezier isn't a bezier, so this is the usual CAD
// approximation — good for the gentle curves sketches use.
const offsetBezierGeometry = (o, d) => {
  const { p0, p1, p2, p3 } = o;
  const deriv = (t) => {
    const mt = 1 - t;
    return {
      x:
        3 * mt * mt * (p1.x - p0.x) +
        6 * mt * t * (p2.x - p1.x) +
        3 * t * t * (p3.x - p2.x),
      y:
        3 * mt * mt * (p1.y - p0.y) +
        6 * mt * t * (p2.y - p1.y) +
        3 * t * t * (p3.y - p2.y),
    };
  };
  const off = (pt, t) => {
    const tg = deriv(t);
    let len = Math.hypot(tg.x, tg.y);
    if (len < 1e-9) {
      // Degenerate tangent (coincident control points) → use the chord.
      const cx = p3.x - p0.x,
        cy = p3.y - p0.y;
      len = Math.hypot(cx, cy) || 1e-9;
      return { x: pt.x + (d * cy) / len, y: pt.y + (d * -cx) / len };
    }
    // Right normal, matching the line-offset convention.
    return { x: pt.x + (d * tg.y) / len, y: pt.y + (d * -tg.x) / len };
  };
  return {
    type: "bezier",
    p0: off(p0, 0),
    p1: off(p1, 1 / 3),
    p2: off(p2, 2 / 3),
    p3: off(p3, 1),
    ...(o.dashed ? { dashed: true } : null),
  };
};

// Geometric offset of a sketch shape by a signed scene distance (right-normal
// = +d side, matching the line convention; circles/arcs/ellipses grow their
// radii by +d).  Returns null for types that can't be offset.
export const offsetShapeGeometry = (o, d) => {
  const dashed = o.dashed ? { dashed: true } : null;
  switch (o.type) {
    case "line": {
      const odx = o.x2 - o.x1,
        ody = o.y2 - o.y1;
      const len = Math.hypot(odx, ody) || 1e-9;
      const nx = ody / len,
        ny = -odx / len;
      return {
        type: "line",
        x1: o.x1 + d * nx,
        y1: o.y1 + d * ny,
        x2: o.x2 + d * nx,
        y2: o.y2 + d * ny,
        ...dashed,
      };
    }
    case "circle":
      return {
        type: "circle",
        cx: o.cx,
        cy: o.cy,
        r: Math.max(1e-4, (o.r ?? 0) + d),
        ...dashed,
      };
    case "arc":
      return {
        type: "arc",
        cx: o.cx,
        cy: o.cy,
        r: Math.max(1e-4, (o.r ?? 0) + d),
        startAngle: o.startAngle,
        endAngle: o.endAngle,
        ...dashed,
      };
    case "ellipse":
      return {
        type: "ellipse",
        cx: o.cx,
        cy: o.cy,
        rx: Math.max(1e-4, (o.rx ?? 0) + d),
        ry: Math.max(1e-4, (o.ry ?? 0) + d),
        rotation: o.rotation || 0,
        ...dashed,
      };
    case "bezier":
      return offsetBezierGeometry(o, d);
    default:
      return null;
  }
};

// Beziers aren't solver variables, so re-solving can't move their offset
// copies — recompute them geometrically from the (pinned) original at the
// constraint's current distance.  Returns the same array ref when unchanged.
const recomputeBezierOffsets = (shapes, constraints) => {
  let out = shapes;
  constraints.forEach((c) => {
    if (c.type !== "offset") return;
    const orig = out[c.origIdx];
    const tgt = out[c.shapeIdx];
    if (orig?.type !== "bezier" || tgt?.type !== "bezier") return;
    const d = resolveValue(c.distance, 0) * (c.sideSign ?? 1);
    if (!Number.isFinite(d)) return;
    if (out === shapes) out = shapes.slice();
    out[c.shapeIdx] = offsetShapeGeometry(orig, d);
  });
  return out;
};

// The ends a shape is joined to others by, in the direction it runs (an arc
// runs counter-clockwise from its start angle).
const RUN_ENDS = {
  line: ["start", "end"],
  arc: ["start", "end"],
  bezier: ["p0", "p3"],
};

// Points along a shape in the direction it runs, enough to tell which way a
// loop of them turns.
const runPoints = (s) => {
  if (s.type === "line")
    return [
      { x: s.x1, y: s.y1 },
      { x: s.x2, y: s.y2 },
    ];
  const at = [];
  if (s.type === "arc") {
    let end = s.endAngle;
    while (end < s.startAngle) end += 2 * Math.PI;
    for (let k = 0; k <= 8; k++) {
      const a = s.startAngle + ((end - s.startAngle) * k) / 8;
      at.push({ x: s.cx + s.r * Math.cos(a), y: s.cy + s.r * Math.sin(a) });
    }
  } else {
    const { p0, p1, p2, p3 } = s;
    for (let k = 0; k <= 8; k++) {
      const t = k / 8,
        m = 1 - t;
      const w = [m * m * m, 3 * m * m * t, 3 * m * t * t, t * t * t];
      at.push({
        x: w[0] * p0.x + w[1] * p1.x + w[2] * p2.x + w[3] * p3.x,
        y: w[0] * p0.y + w[1] * p1.y + w[2] * p2.y + w[3] * p3.y,
      });
    }
  }
  return at;
};

// Which side each selected shape offsets to: +1 along its own right normal
// (an arc grows), -1 the other way.  A shape's own direction says nothing
// about the outline it belongs to -- a hand-drawn outline's lines run every
// which way -- and offsetting each by its own normal sent some sides out and
// some in, so the copy came out as the outline MOVED, its sides no longer.
// Shapes whose ends meet (within JOIN_EPS, or held together by a coincident
// constraint) are walked as one run instead, and each takes its side from
// the walk.  A closed run is walked counter-clockwise, so +d enlarges it and
// -d shrinks it, as it does a circle; an open one runs the way its first
// selected shape does.  Also returns the junctions: the groups of ends that
// meet, which are where the copies are joined.
const JOIN_EPS = 1e-4;
export function offsetRuns(shapes, constraints, sel) {
  const ends = [];
  sel.forEach((i) =>
    (RUN_ENDS[shapes[i]?.type] ?? []).forEach((key, k) =>
      ends.push({ i, key, last: k === 1, p: getShapePoint(shapes[i], key) }),
    ),
  );
  const root = ends.map((_, k) => k);
  const find = (k) => (root[k] === k ? k : (root[k] = find(root[k])));
  const join = (a, b) => {
    if (ends[a].i !== ends[b].i) root[find(a)] = find(b);
  };
  for (let a = 0; a < ends.length; a++)
    for (let b = a + 1; b < ends.length; b++)
      if (
        Math.hypot(ends[a].p.x - ends[b].p.x, ends[a].p.y - ends[b].p.y) <=
        JOIN_EPS
      )
        join(a, b);
  const endAt = new Map(ends.map((e, k) => [`${e.i}:${e.key}`, k]));
  for (const c of constraints) {
    if (c.type !== "coincident") continue;
    const a = endAt.get(`${c.shapeAIdx}:${c.pointA}`);
    const b = endAt.get(`${c.shapeBIdx}:${c.pointB}`);
    if (a != null && b != null) join(a, b);
  }
  const byRoot = new Map();
  ends.forEach((e, k) => {
    const r = find(k);
    if (!byRoot.has(r)) byRoot.set(r, []);
    byRoot.get(r).push(e);
  });
  const junctionOf = (i, last) =>
    byRoot.get(
      find(endAt.get(`${i}:${RUN_ENDS[shapes[i].type][last ? 1 : 0]}`)),
    );

  const side = new Map();
  for (const first of sel) {
    if (side.has(first) || !RUN_ENDS[shapes[first]?.type]) continue;
    // Walk out from `first`: a shape met where another leaves runs on from
    // there (its start end there), one met where another arrives ran into it.
    const run = [first];
    side.set(first, 1);
    for (let n = 0; n < run.length; n++) {
      const i = run[n],
        d = side.get(i);
      // [which end of i, which end of a neighbour there runs it forward]
      for (const [lastEnd, wantLast] of [
        [d > 0, false],
        [d < 0, true],
      ])
        for (const e of junctionOf(i, lastEnd)) {
          if (side.has(e.i)) continue;
          side.set(e.i, e.last === wantLast ? 1 : -1);
          run.push(e.i);
        }
    }
    const closed =
      run.length > 1 &&
      run.every((i) => junctionOf(i, false).length === 2) &&
      run.every((i) => junctionOf(i, true).length === 2);
    if (!closed) continue;
    let area = 0;
    for (const i of run) {
      const pts = runPoints(shapes[i]);
      if (side.get(i) < 0) pts.reverse();
      for (let k = 0; k + 1 < pts.length; k++)
        area += pts[k].x * pts[k + 1].y - pts[k + 1].x * pts[k].y;
    }
    if (area < 0) for (const i of run) side.set(i, -side.get(i));
  }
  return { side, junctions: [...byRoot.values()] };
}

export const createSketchOffsetSlice = (set) => ({
  // Offset the selected lines: create parallel copies at a signed distance,
  // each linked to its original by an `offset` constraint (so edits to the
  // original flow through the solver to the copy), with coincident constraints
  // where the originals shared a corner.  `distance` is an mm formula; its
  // sign picks the side.
  offsetSketchGeometry: (sketchId, lineIndices, distance) =>
    set((state) => {
      const item = state.items.find((i) => i.id === sketchId);
      if (!item) return {};
      const shapes = item.shapes || [];
      const sel = (lineIndices || []).filter((idx) =>
        OFFSETTABLE_TYPES.includes(shapes[idx]?.type),
      );
      if (sel.length === 0) return {};
      const dScene = resolveValue(distance, 0.5);
      if (!Number.isFinite(dScene) || dScene === 0) return {};

      // One group id for this whole offset so editing its dimension changes
      // every copy together.
      const offsetGroup =
        1 +
        (item.constraints || []).reduce(
          (m, c) => (c.type === "offset" ? Math.max(m, c.offsetGroup ?? 0) : m),
          0,
        );

      const base = shapes.length;
      const newShapes = [];
      const newConstraints = [];
      const newIdxOf = new Map();
      const { side, junctions } = offsetRuns(
        shapes,
        item.constraints || [],
        sel,
      );
      const sideOf = (i) => side.get(i) ?? 1;
      sel.forEach((origIdx) => {
        const copy = offsetShapeGeometry(
          shapes[origIdx],
          dScene * sideOf(origIdx),
        );
        if (!copy) return;
        const newIdx = base + newShapes.length;
        newIdxOf.set(origIdx, newIdx);
        newShapes.push(copy);
        newConstraints.push({
          type: "offset",
          shapeIdx: newIdx,
          origIdx,
          distance,
          offsetGroup,
          ...(sideOf(origIdx) < 0 ? { sideSign: -1 } : null),
        });
      });

      // Chamfer / fillet corners need their offset SIDE corrected.  Every other
      // edge of a closed loop offsets to a consistent side via its own
      // right-normal because the loop is consistently wound, but a chamfer
      // line / bevel arc bridge is built from the junction's (arbitrary) a/b
      // order, so its own normal can point the opposite way.  Then the
      // perpendicular-offset residual drives it to the wrong side while the
      // corner coincidents pull it to the legs — it stretches into a huge wedge
      // off the corner.  Decide the correct side here (where the legs are) and
      // record `sideSign` on the bridge's offset constraint so the solver and
      // later distance edits keep it.  A bevel additionally needs coincidents
      // tying its arc ends to the legs (the corner chaining below only links
      // lines, so the arc would otherwise float and the re-solve under-determine);
      // a chamfer's line bridge is already chained.
      const rightNormal = (s) => {
        const dx = s.x2 - s.x1,
          dy = s.y2 - s.y1;
        const l = Math.hypot(dx, dy) || 1e-9;
        return { x: dy / l, y: -dx / l };
      };
      // Intersection of two infinite lines (each given as a segment), or null.
      const lineLineIntersect = (p, q) => {
        const r1x = p.x2 - p.x1,
          r1y = p.y2 - p.y1;
        const r2x = q.x2 - q.x1,
          r2y = q.y2 - q.y1;
        const den = r1x * r2y - r1y * r2x;
        if (Math.abs(den) < 1e-12) return null;
        const t = ((q.x1 - p.x1) * r2y - (q.y1 - p.y1) * r2x) / den;
        return { x: p.x1 + t * r1x, y: p.y1 + t * r1y };
      };
      sel.forEach((origIdx) => {
        const o = shapes[origIdx];
        const data = o?.chamferData || o?.bevelData;
        if ((o?.kind !== "chamfer" && o?.kind !== "bevel") || !data) return;
        const { aIdx, aKey, bIdx, bKey } = data;
        if (!newIdxOf.has(aIdx) || !newIdxOf.has(bIdx)) return;
        const copyIdx = newIdxOf.get(origIdx);
        const oc = newConstraints.find(
          (c) => c.type === "offset" && c.origIdx === origIdx,
        );

        if (o.kind === "bevel" && o.type === "arc") {
          // Concentric arc: its radius is the original centre's perpendicular
          // distance to the offset leg, so the sign follows from rNew vs r.
          const legA = newShapes[newIdxOf.get(aIdx) - base];
          const lx = legA.x2 - legA.x1,
            ly = legA.y2 - legA.y1;
          const len = Math.hypot(lx, ly) || 1e-9;
          const rNew = Math.abs(
            ((o.cx - legA.x1) * ly - (o.cy - legA.y1) * lx) / len,
          );
          const sideSign = rNew - o.r >= 0 === dScene >= 0 ? 1 : -1;
          newShapes[copyIdx - base].r = Math.max(1e-4, rNew);
          if (oc) oc.sideSign = sideSign;
          newConstraints.push(
            {
              type: "coincident",
              shapeAIdx: copyIdx,
              pointA: "start",
              shapeBIdx: newIdxOf.get(aIdx),
              pointB: aKey,
            },
            {
              type: "coincident",
              shapeAIdx: copyIdx,
              pointA: "end",
              shapeBIdx: newIdxOf.get(bIdx),
              pointB: bKey,
            },
          );
        } else if (o.type === "line") {
          // Chamfer line.  A tool-built chamfer's bridge is wound opposite the
          // loop, so a plain +d offset throws it to the far side (the wedge).
          // Record sideSign so the offset residual sides it correctly, and seed
          // the copy at the true parallel offset — the chamfer line shifted to
          // the legs' side, clipped to where it crosses the two offset legs — so
          // the solver starts at the answer and converges (a bare translation can
          // fail, leaving every edge merely shifted with nothing rejoined).  The
          // bridge keeps its offset constraint so the distance editor moves it.
          const nC = rightNormal(o);
          const nA = rightNormal(shapes[aIdx]);
          const sideSign =
            (nC.x * nA.x + nC.y * nA.y >= 0 ? 1 : -1) * sideOf(aIdx);
          if (oc) oc.sideSign = sideSign;
          const chamOff = offsetShapeGeometry(o, dScene * sideSign);
          const legACopy = newShapes[newIdxOf.get(aIdx) - base];
          const legBCopy = newShapes[newIdxOf.get(bIdx) - base];
          const s = lineLineIntersect(chamOff, legACopy);
          const e = lineLineIntersect(chamOff, legBCopy);
          if (s && e)
            newShapes[copyIdx - base] = {
              type: "line",
              x1: s.x,
              y1: s.y,
              x2: e.x,
              y2: e.y,
            };
          else newShapes[copyIdx - base] = chamOff;
        }
      });

      // Carry shared corners over to the copies: a coincident between the
      // copies' ends at each junction of the originals.  Lines meeting lines
      // always (the solve then lengthens or shortens them to the new corner);
      // a curve's copy keeps its original's angles, so it is joined only where
      // the copies already meet, as at a tangent -- elsewhere the join could
      // not hold, and the failed solve would leave every corner unjoined.
      const copyEnd = (e) =>
        getShapePoint(newShapes[newIdxOf.get(e.i) - base], e.key);
      junctions.forEach((grp) => {
        const a = grp[0];
        for (const b of grp.slice(1)) {
          if (!newIdxOf.has(a.i) || !newIdxOf.has(b.i)) continue;
          const curve =
            shapes[a.i].type !== "line" || shapes[b.i].type !== "line";
          if (curve) {
            if (shapes[a.i].kind === "bevel" || shapes[b.i].kind === "bevel")
              continue; // tied to its legs above
            const p = copyEnd(a),
              q = copyEnd(b);
            const gap = Math.hypot(a.p.x - b.p.x, a.p.y - b.p.y);
            if (Math.hypot(p.x - q.x, p.y - q.y) > gap + 1e-4) continue;
          }
          newConstraints.push({
            type: "coincident",
            shapeAIdx: newIdxOf.get(a.i),
            pointA: a.key,
            shapeBIdx: newIdxOf.get(b.i),
            pointB: b.key,
          });
        }
      });

      const allShapes = [...shapes, ...newShapes];
      const allConstraints = [...(item.constraints || []), ...newConstraints];
      // Pin every existing shape so ONLY the new copies move — the offset is
      // measured relative to the originals, so without this the solver could
      // satisfy it by nudging the originals instead.
      const fixed = new Set();
      for (let i = 0; i < base; i++)
        for (const f of varFields(shapes[i])) fixed.add(`${i}:${f}`);
      // Solve so the offset corners meet (line lengths adjust to the new
      // intersections); keep the raw placement if it can't converge.
      const { shapes: solved, ok } = solveConstraints(
        allShapes,
        allConstraints,
        {
          fixed,
        },
      );
      const finalShapes = ok ? solved : allShapes;

      pushSketchSnapshot(state, sketchId);
      const updatedItems = state.items.map((it) =>
        it.id === sketchId
          ? Object.assign({}, it, {
              shapes: finalShapes,
              constraints: allConstraints,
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
      };
    }),

  // Change the offset distance (whole group, or one constraint) and re-solve so
  // only the offset copies move.  `formula` is a signed mm string.
  updateSketchOffsetDistance: (sketchId, offsetGroup, constraintIdx, formula) =>
    set((state) => {
      const item = state.items.find((i) => i.id === sketchId);
      if (!item) return {};
      const constraints = (item.constraints || []).map((c, i) => {
        if (c.type !== "offset") return c;
        const inGroup =
          offsetGroup != null
            ? c.offsetGroup === offsetGroup
            : i === constraintIdx;
        return inGroup ? { ...c, distance: formula } : c;
      });
      const offsetTargets = new Set(
        constraints.filter((c) => c.type === "offset").map((c) => c.shapeIdx),
      );
      const fixed = new Set();
      (item.shapes || []).forEach((s, i) => {
        if (offsetTargets.has(i)) return;
        for (const f of varFields(s)) fixed.add(`${i}:${f}`);
      });
      // Beziers first too: the copies joined to a bezier's copy are solved
      // against where it will be, not where it was.
      const start = recomputeBezierOffsets(item.shapes, constraints);
      const { shapes: solved, ok } = solveConstraints(start, constraints, {
        fixed,
      });
      const finalShapes = recomputeBezierOffsets(
        ok ? solved : start,
        constraints,
      );

      pushSketchSnapshot(state, sketchId);
      const updatedItems = state.items.map((it) =>
        it.id === sketchId
          ? Object.assign({}, it, { shapes: finalShapes, constraints })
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

  // Live preview of an offset-distance edit: re-solve and update ONLY the live
  // items (geometry + the shown constraint value) — no snapshot, history, or CSG
  // dirtying.  Enter commits via updateSketchOffsetDistance; Escape restores by
  // previewing the original value.
  previewSketchOffsetDistance: (
    sketchId,
    offsetGroup,
    constraintIdx,
    formula,
  ) =>
    set((state) => {
      const item = state.items.find((i) => i.id === sketchId);
      if (!item) return {};
      const constraints = (item.constraints || []).map((c, i) => {
        if (c.type !== "offset") return c;
        const inGroup =
          offsetGroup != null
            ? c.offsetGroup === offsetGroup
            : i === constraintIdx;
        return inGroup ? { ...c, distance: formula } : c;
      });
      const offsetTargets = new Set(
        constraints.filter((c) => c.type === "offset").map((c) => c.shapeIdx),
      );
      const fixed = new Set();
      (item.shapes || []).forEach((s, i) => {
        if (offsetTargets.has(i)) return;
        for (const f of varFields(s)) fixed.add(`${i}:${f}`);
      });
      // Beziers first too: the copies joined to a bezier's copy are solved
      // against where it will be, not where it was.
      const start = recomputeBezierOffsets(item.shapes, constraints);
      const { shapes: solved, ok } = solveConstraints(start, constraints, {
        fixed,
      });
      const finalShapes = recomputeBezierOffsets(
        ok ? solved : start,
        constraints,
      );
      return {
        items: state.items.map((it) =>
          it.id === sketchId
            ? Object.assign({}, it, {
                shapes: finalShapes,
                constraints,
              })
            : it,
        ),
      };
    }),
});
