// Regression: the Offset modify tool copies selected lines parallel to
// themselves, links each copy to its source with an `offset` constraint, and
// tags the batch with an offsetGroup so its dimension can be edited as a unit.
// updateSketchOffsetDistance then re-solves, moving only the copies.

import { describe, it, expect, vi } from "vitest";
import { create } from "zustand";

vi.mock("../../store.js", () => ({
  useStore: { getState: () => ({ variables: [] }) },
}));

import { createSketchSlice } from "../sketchSlice.js";
import { buildChamferEdit } from "../../three/sketchGeometry.js";
import { getShapePoint } from "../../three/sceneObjects.js";
import { findClosedLoopsWithShapes } from "../../three/sceneObjects/closedLoops.js";

const makeStore = (items) =>
  create((set) => ({
    items,
    history: [],
    activeHistoryId: null,
    undoStack: [],
    redoStack: [],
    ...createSketchSlice(set),
  }));

const L = (x1, y1, x2, y2) => ({ type: "line", x1, y1, x2, y2 });
const C = (cx, cy, r) => ({ type: "circle", cx, cy, r });

// Build a square with one filleted corner and return {shapes, constraints}.
// `cw` reverses the winding so the corner junction flips — the offset of a
// fillet has to stay tangent regardless of which way the loop is wound.
const beveledSquare = (cw) => {
  const shapes = cw
    ? [L(0, 0, 0, 10), L(0, 10, 10, 10), L(10, 10, 10, 0), L(10, 0, 0, 0)]
    : [L(0, 0, 10, 0), L(10, 0, 10, 10), L(10, 10, 0, 10), L(0, 10, 0, 0)];
  const junc = cw
    ? { aIdx: 0, aKey: "start", bIdx: 3, bKey: "end" }
    : { aIdx: 3, aKey: "end", bIdx: 0, bKey: "start" };
  const res = buildChamferEdit(shapes, junc, "bevel", 2, []);
  for (const [idx, sh] of res.updates) shapes[idx] = sh;
  shapes.push(res.newShape);
  return { shapes, constraints: res.newConstraints };
};

// An arc's start/end point in scene coords.
const arcPt = (a, which) => {
  const ang = which === "start" ? a.startAngle : a.endAngle;
  return { x: a.cx + a.r * Math.cos(ang), y: a.cy + a.r * Math.sin(ang) };
};
const legPt = (s, key) =>
  key === "start" ? { x: s.x1, y: s.y1 } : { x: s.x2, y: s.y2 };

// The rectangle the sketch Draw tool builds (top, right, bottom, left, joined
// end->start) with one corner chamfered.  Its chamfer bridge is wound opposite
// the loop, which is what exposed the offset-side bug — so this is the faithful
// reproduction of "square, chamfer top-left, offset".
const chamferedAppRect = (mode) => {
  const shapes = [
    { type: "line", x1: 0, y1: 0, x2: 10, y2: 0 }, // 0 top
    { type: "line", x1: 10, y1: 0, x2: 10, y2: 10 }, // 1 right
    { type: "line", x1: 10, y1: 10, x2: 0, y2: 10 }, // 2 bottom
    { type: "line", x1: 0, y1: 10, x2: 0, y2: 0 }, // 3 left
  ];
  const constraints = [
    {
      type: "coincident",
      shapeAIdx: 0,
      pointA: "end",
      shapeBIdx: 1,
      pointB: "start",
    },
    {
      type: "coincident",
      shapeAIdx: 1,
      pointA: "end",
      shapeBIdx: 2,
      pointB: "start",
    },
    {
      type: "coincident",
      shapeAIdx: 2,
      pointA: "end",
      shapeBIdx: 3,
      pointB: "start",
    },
    {
      type: "coincident",
      shapeAIdx: 3,
      pointA: "end",
      shapeBIdx: 0,
      pointB: "start",
    },
    { type: "horizontal", shapeIdx: 0 },
    { type: "vertical", shapeIdx: 1 },
    { type: "horizontal", shapeIdx: 2 },
    { type: "vertical", shapeIdx: 3 },
  ];
  // Corner where top.start meets left.end (the (0,0) corner).  findJunction
  // can report either leg as "a" depending on which the click snaps to; this
  // (legA = top.start) is the order that wound the bridge against the loop and
  // produced the wedge — so it's the faithful reproduction.
  const res = buildChamferEdit(
    shapes,
    { aIdx: 0, aKey: "start", bIdx: 3, bKey: "end" },
    mode,
    2,
    constraints,
  );
  for (const [idx, sh] of res.updates) shapes[idx] = sh;
  shapes.push(res.newShape);
  const kept = constraints.filter((c) => !res.removeConstraints.includes(c));
  return { shapes, constraints: [...kept, ...res.newConstraints] };
};
const bridgePts = (s) =>
  s.type === "arc"
    ? [arcPt(s, "start"), arcPt(s, "end")]
    : [legPt(s, "start"), legPt(s, "end")];

describe("offsetSketchGeometry + updateSketchOffsetDistance", () => {
  it("offsets a line and groups its constraint, then edits the distance", () => {
    const store = makeStore([
      { id: 1, type: "sketch", shapes: [L(0, 0, 10, 0)], constraints: [] },
    ]);
    // 20mm = 2 scene units to the right-normal (below, +y down convention).
    store.getState().offsetSketchGeometry(1, [0], "20");

    let item = store.getState().items.find((i) => i.id === 1);
    expect(item.shapes).toHaveLength(2);
    const off = item.constraints.find((c) => c.type === "offset");
    expect(off).toBeTruthy();
    expect(off.offsetGroup).toBe(1);
    // The copy sits 2 units off the original.
    const copy = item.shapes[off.shapeIdx];
    expect(Math.abs((copy.y1 + copy.y2) / 2)).toBeCloseTo(2, 2);

    // Edit the group's distance to 50mm = 5 units; original stays put.
    store.getState().updateSketchOffsetDistance(1, off.offsetGroup, null, "50");
    item = store.getState().items.find((i) => i.id === 1);
    expect(item.shapes[0].y1).toBeCloseTo(0);
    expect(item.shapes[0].y2).toBeCloseTo(0);
    const moved = item.shapes[off.shapeIdx];
    expect(Math.abs((moved.y1 + moved.y2) / 2)).toBeCloseTo(5, 2);
  });

  it("offsets a circle into a concentric copy and edits the radius gap", () => {
    const store = makeStore([
      { id: 1, type: "sketch", shapes: [C(0, 0, 3)], constraints: [] },
    ]);
    // +20mm = +2 scene units → a larger concentric circle (r = 3 + 2 = 5).
    store.getState().offsetSketchGeometry(1, [0], "20");

    let item = store.getState().items.find((i) => i.id === 1);
    expect(item.shapes).toHaveLength(2);
    const off = item.constraints.find((c) => c.type === "offset");
    expect(off).toBeTruthy();
    const copy = item.shapes[off.shapeIdx];
    expect(copy.type).toBe("circle");
    expect(copy.cx).toBeCloseTo(0);
    expect(copy.cy).toBeCloseTo(0);
    expect(copy.r).toBeCloseTo(5, 2);
    // No corners to chain — the only new constraint is the offset itself.
    expect(
      item.constraints.filter((c) => c.type === "coincident"),
    ).toHaveLength(0);

    // Editing the gap re-solves the copy's radius; the original is untouched.
    store
      .getState()
      .updateSketchOffsetDistance(1, off.offsetGroup, null, "-10");
    item = store.getState().items.find((i) => i.id === 1);
    expect(item.shapes[0].r).toBeCloseTo(3, 2);
    expect(item.shapes[off.shapeIdx].r).toBeCloseTo(2, 2); // 3 + (-1)
  });

  it("offsets an arc concentrically, keeping its angles, and edits the gap", () => {
    const arc = {
      type: "arc",
      cx: 0,
      cy: 0,
      r: 3,
      startAngle: 0,
      endAngle: Math.PI / 2,
    };
    const store = makeStore([
      { id: 1, type: "sketch", shapes: [arc], constraints: [] },
    ]);
    store.getState().offsetSketchGeometry(1, [0], "20"); // +2 units

    let item = store.getState().items.find((i) => i.id === 1);
    const off = item.constraints.find((c) => c.type === "offset");
    const copy = item.shapes[off.shapeIdx];
    expect(copy.type).toBe("arc");
    expect(copy.cx).toBeCloseTo(0);
    expect(copy.cy).toBeCloseTo(0);
    expect(copy.r).toBeCloseTo(5, 2);
    expect(copy.startAngle).toBeCloseTo(0);
    expect(copy.endAngle).toBeCloseTo(Math.PI / 2);

    store.getState().updateSketchOffsetDistance(1, off.offsetGroup, null, "10");
    item = store.getState().items.find((i) => i.id === 1);
    expect(item.shapes[0].r).toBeCloseTo(3, 2); // original untouched
    expect(item.shapes[off.shapeIdx].r).toBeCloseTo(4, 2); // 3 + 1
  });

  it("offsets an ellipse by growing both semi-axes", () => {
    const ell = { type: "ellipse", cx: 1, cy: 2, rx: 4, ry: 2, rotation: 0.3 };
    const store = makeStore([
      { id: 1, type: "sketch", shapes: [ell], constraints: [] },
    ]);
    store.getState().offsetSketchGeometry(1, [0], "20"); // +2 units

    let item = store.getState().items.find((i) => i.id === 1);
    const off = item.constraints.find((c) => c.type === "offset");
    const copy = item.shapes[off.shapeIdx];
    expect(copy.type).toBe("ellipse");
    expect(copy.cx).toBeCloseTo(1);
    expect(copy.cy).toBeCloseTo(2);
    expect(copy.rx).toBeCloseTo(6, 2);
    expect(copy.ry).toBeCloseTo(4, 2);
    expect(copy.rotation).toBeCloseTo(0.3);
  });

  // Regression: a fillet (bevel) corner offset as part of a closed profile must
  // become a CONCENTRIC arc whose radius follows the offset side (grows moving
  // outward, shrinks moving inward) so it stays joined to its offset legs.  The
  // bug: offsetShapeGeometry always did r+d, so on a reversed-wound loop the arc
  // grew while the legs moved inward, tearing it off the legs — and the distance
  // edit then failed to converge, leaving the fillet stuck at the seed value.
  for (const cw of [false, true]) {
    it(`offsets a filleted corner concentric to its legs (${cw ? "CW" : "CCW"} loop)`, () => {
      const { shapes, constraints } = beveledSquare(cw);
      const arc0 = shapes.find((s) => s.kind === "bevel");
      const cx = arc0.cx,
        cy = arc0.cy;
      expect(arc0.r).toBeCloseTo(2, 6);

      const store = makeStore([{ id: 1, type: "sketch", shapes, constraints }]);
      const offsetAll = (mm) =>
        store.getState().offsetSketchGeometry(
          1,
          store
            .getState()
            .items.find((i) => i.id === 1)
            .shapes.map((_, i) => i),
          mm,
        );

      // +5mm enlarges the closed profile whichever way it was drawn.  It used
      // to take each leg's own normal, moving a CW loop inward and a CCW one
      // outward; either way the fillet must stay attached.
      offsetAll("5");
      let item = store.getState().items.find((i) => i.id === 1);
      const off = item.constraints.find(
        (c) => c.type === "offset" && shapes[c.origIdx]?.kind === "bevel",
      );
      const checkConnected = (it) => {
        const arc = it.shapes[off.shapeIdx];
        expect(arc.type).toBe("arc");
        // Stays concentric with the original fillet centre.
        expect(arc.cx).toBeCloseTo(cx, 3);
        expect(arc.cy).toBeCloseTo(cy, 3);
        // Each endpoint sits on some offset leg's endpoint (still joined).
        const legEnds = it.shapes
          .filter((s, i) => s.type === "line" && i >= shapes.length)
          .flatMap((s) => [legPt(s, "start"), legPt(s, "end")]);
        for (const p of [arcPt(arc, "start"), arcPt(arc, "end")]) {
          const near = legEnds.some(
            (q) => Math.hypot(p.x - q.x, p.y - q.y) < 1e-3,
          );
          expect(near).toBe(true);
        }
        return arc;
      };
      // Outward, so the fillet's radius grows to 2.5 on both loops.
      const arc1 = checkConnected(item);
      expect(arc1.r).toBeCloseTo(2.5, 2);

      // The distance edit (the real second step of the tool) must re-size the
      // fillet, not stall — bump to 8mm and re-check the radius and the joins.
      store
        .getState()
        .updateSketchOffsetDistance(1, off.offsetGroup, null, "8");
      item = store.getState().items.find((i) => i.id === 1);
      const arc2 = checkConnected(item);
      expect(arc2.r).toBeCloseTo(2.8, 2);
    });
  }

  // Regression for the reported bug: square, chamfer/bevel the top-left corner
  // with the modify tool, offset the result.  The Draw-tool rectangle winds its
  // chamfer bridge opposite the loop, so the bridge used to offset to the WRONG
  // side and stretch into a big wedge off the corner.  The offset bridge must
  // stay a sane parallel offset: connected to its legs and roughly the size of
  // the original (a 2-setback 90deg chamfer spans 2*sqrt2 ~= 2.83; the wedge bug
  // pushed it past 5).
  for (const mode of ["chamfer", "bevel"]) {
    it(`offsets the app rectangle's ${mode} corner without a wedge`, () => {
      const { shapes, constraints } = chamferedAppRect(mode);
      const store = makeStore([{ id: 1, type: "sketch", shapes, constraints }]);
      const idxs = shapes.map((_, i) => i);
      const bridgeOf = (it) =>
        it.shapes[
          it.constraints.find(
            (c) =>
              c.type === "offset" &&
              (shapes[c.origIdx]?.kind === "chamfer" ||
                shapes[c.origIdx]?.kind === "bevel"),
          ).shapeIdx
        ];

      for (const dist of ["5", "-5"]) {
        const s2 = makeStore([
          {
            id: 1,
            type: "sketch",
            shapes: shapes.map((s) => ({ ...s })),
            constraints: constraints.map((c) => ({ ...c })),
          },
        ]);
        s2.getState().offsetSketchGeometry(1, idxs, dist);
        const item = s2.getState().items.find((i) => i.id === 1);
        const bridge = bridgeOf(item);
        const [p, q] = bridgePts(bridge);
        const span = Math.hypot(p.x - q.x, p.y - q.y);
        // Outward (+) grows the corner a little, inward (-) shrinks it; either
        // way it stays near 2.83, never the >5 wedge the bug produced.
        expect(span).toBeGreaterThan(1.5);
        expect(span).toBeLessThan(4);
        // Both bridge ends meet an offset leg (closed loop, no escaping wedge).
        const legEnds = item.shapes
          .filter((s, i) => s.type === "line" && i >= shapes.length)
          .flatMap((s) => [legPt(s, "start"), legPt(s, "end")]);
        for (const e of [p, q]) {
          expect(
            legEnds.some((g) => Math.hypot(e.x - g.x, e.y - g.y) < 1e-3),
          ).toBe(true);
        }
      }
    });
  }

  // Regression for the exact reported case (a clockwise-wound square chamfered
  // at the top-left).  The tool winds the chamfer bridge against the loop, so a
  // plain offset threw it to the wrong side and it ballooned into a multi-unit
  // wedge outside the square.  Correcting the offset side makes the tool chamfer
  // behave exactly like a hand-drawn one: a smaller chamfer going inward, a
  // larger one going outward — always connected, never a wedge.
  it("offsets a CW square's top-left chamfer like a hand-drawn one", () => {
    const shapes = [
      { type: "line", x1: -5.75, y1: 4.5, x2: 7.5, y2: 4.5 },
      { type: "line", x1: 7.5, y1: 4.5, x2: 7.5, y2: -3.5 },
      { type: "line", x1: 7.5, y1: -3.5, x2: -6, y2: -3.5 },
      { type: "line", x1: -6, y1: -3.5, x2: -6, y2: 4.25 },
      {
        type: "line",
        x1: -5.75,
        y1: 4.5,
        x2: -6,
        y2: 4.25,
        kind: "chamfer",
        chamferData: {
          aIdx: 0,
          aKey: "start",
          bIdx: 3,
          bKey: "end",
          dist: 0.25,
        },
      },
    ];
    const constraints = [
      {
        type: "coincident",
        shapeAIdx: 0,
        pointA: "end",
        shapeBIdx: 1,
        pointB: "start",
      },
      {
        type: "coincident",
        shapeAIdx: 1,
        pointA: "end",
        shapeBIdx: 2,
        pointB: "start",
      },
      {
        type: "coincident",
        shapeAIdx: 2,
        pointA: "end",
        shapeBIdx: 3,
        pointB: "start",
      },
      { type: "horizontal", shapeIdx: 0 },
      { type: "vertical", shapeIdx: 1 },
      { type: "horizontal", shapeIdx: 2 },
      { type: "vertical", shapeIdx: 3 },
      {
        type: "coincident",
        shapeAIdx: 4,
        pointA: "start",
        shapeBIdx: 0,
        pointB: "start",
      },
      {
        type: "coincident",
        shapeAIdx: 4,
        pointA: "end",
        shapeBIdx: 3,
        pointB: "end",
      },
      { type: "lineAngle", shapeAIdx: 0, shapeBIdx: 3, angle: 90 },
    ];
    const closedLoop = (item) => {
      const ns = item.shapes.slice(5);
      for (const s of ns) {
        for (const a of [legPt(s, "start"), legPt(s, "end")]) {
          const near = ns.some(
            (t) =>
              t !== s &&
              [legPt(t, "start"), legPt(t, "end")].some(
                (b) => Math.hypot(a.x - b.x, a.y - b.y) < 1e-3,
              ),
          );
          expect(near).toBe(true);
        }
      }
    };
    const lastSpan = (item) => {
      const ch = item.shapes[item.shapes.length - 1];
      return Math.hypot(ch.x1 - ch.x2, ch.y1 - ch.y2);
    };

    // 2mm inward shrinks the 0.354-long chamfer; 5mm outward grows it.  Each
    // stays a CLOSED loop with a sane chamfer — never the multi-unit wedge.
    // A positive distance enlarges a closed outline now; on this CW square it
    // used to shrink it, so the signs here were the other way round.
    for (const [d, lo, hi] of [
      ["-2", 0.05, 0.354],
      ["5", 0.354, 1],
    ]) {
      const store = makeStore([
        {
          id: 1,
          type: "sketch",
          shapes: shapes.map((s) => ({ ...s })),
          constraints: constraints.map((c) => ({ ...c })),
        },
      ]);
      store.getState().offsetSketchGeometry(1, [0, 1, 2, 3, 4], d);
      const item = store.getState().items.find((i) => i.id === 1);
      closedLoop(item);
      const span = lastSpan(item);
      expect(span).toBeGreaterThanOrEqual(lo);
      expect(span).toBeLessThan(hi);
    }

    // The two-step tool flow: a 5mm seed, then the distance editor.  Editing the
    // value must actually move the offset (it was getting pinned before) and stay
    // a closed loop.  The top edge (copy 5) sits `d` above its 4.5 original:
    // outward, as a positive offset of a closed outline now always is.
    const store = makeStore([
      {
        id: 1,
        type: "sketch",
        shapes: shapes.map((s) => ({ ...s })),
        constraints: constraints.map((c) => ({ ...c })),
      },
    ]);
    store.getState().offsetSketchGeometry(1, [0, 1, 2, 3, 4], "5");
    const off = store
      .getState()
      .items.find((i) => i.id === 1)
      .constraints.find((c) => c.type === "offset");
    for (const [mm, expY] of [
      ["1", 4.6],
      ["3", 4.8],
    ]) {
      store.getState().updateSketchOffsetDistance(1, off.offsetGroup, null, mm);
      const item = store.getState().items.find((i) => i.id === 1);
      expect(item.shapes[5].y1).toBeCloseTo(expY, 2); // value respected
      closedLoop(item);
      expect(lastSpan(item)).toBeGreaterThan(0.05); // a real chamfer, not gone
    }
  });

  it("offsets a bezier and recomputes its geometry when the gap changes", () => {
    // A straight horizontal bezier so the offset is a simple vertical shift.
    const bez = {
      type: "bezier",
      p0: { x: 0, y: 0 },
      p1: { x: 3, y: 0 },
      p2: { x: 6, y: 0 },
      p3: { x: 9, y: 0 },
    };
    const store = makeStore([
      { id: 1, type: "sketch", shapes: [bez], constraints: [] },
    ]);
    store.getState().offsetSketchGeometry(1, [0], "20"); // +2 units

    let item = store.getState().items.find((i) => i.id === 1);
    expect(item.shapes).toHaveLength(2);
    const off = item.constraints.find((c) => c.type === "offset");
    const copy = item.shapes[off.shapeIdx];
    expect(copy.type).toBe("bezier");
    // Right normal of a left-to-right curve points -y (same convention as the
    // line offset); all control points shift by the full offset.
    [copy.p0, copy.p1, copy.p2, copy.p3].forEach((p) =>
      expect(p.y).toBeCloseTo(-2, 2),
    );

    // Beziers aren't solver-linked — the distance edit recomputes geometry.
    store.getState().updateSketchOffsetDistance(1, off.offsetGroup, null, "50");
    item = store.getState().items.find((i) => i.id === 1);
    const moved = item.shapes[off.shapeIdx];
    [moved.p0, moved.p1, moved.p2, moved.p3].forEach((p) =>
      expect(p.y).toBeCloseTo(-5, 2),
    );
    // Original bezier stays put.
    expect(item.shapes[0].p0.y).toBeCloseTo(0);
  });
});

// An outline offsets as ONE outline: every side out (or in) by the distance,
// each copy lengthened or shortened to meet its neighbours.  Each shape used
// to take its side from its own direction, which says nothing about the
// outline: drawn by hand, sides run every which way, and the copy came out as
// the outline moved, half its sides out and half in, lengths unchanged.
describe("offsetting a whole outline", () => {
  const join = (a, pa, b, pb) => ({
    type: "coincident",
    shapeAIdx: a,
    pointA: pa,
    shapeBIdx: b,
    pointB: pb,
  });
  const offsetAll = (shapes, constraints, mm) => {
    const store = makeStore([{ id: 1, type: "sketch", shapes, constraints }]);
    store.getState().offsetSketchGeometry(
      1,
      shapes.map((_, i) => i),
      mm,
    );
    return store;
  };
  const sketchOf = (store) => store.getState().items.find((i) => i.id === 1);
  const copies = (store, n) => sketchOf(store).shapes.slice(n);
  // Every end of the copies meets an end of another copy.
  const unjoined = (cs, keysOf) =>
    cs.flatMap((s, i) =>
      keysOf(s)
        .map((k) => [k, getShapePoint(s, k)])
        .filter(
          ([, p]) =>
            !cs.some(
              (t, j) =>
                j !== i &&
                keysOf(t).some((k2) => {
                  const q = getShapePoint(t, k2);
                  return Math.hypot(p.x - q.x, p.y - q.y) < 1e-6;
                }),
            ),
        )
        .map(([k]) => `${i}.${k}`),
    );
  const ENDS = {
    line: ["start", "end"],
    arc: ["start", "end"],
    bezier: ["p0", "p3"],
  };
  const endsOf = (s) => ENDS[s.type];

  // A stepped outline, its sides drawn in no particular direction, one corner
  // 2e-4 apart and held only by its coincident constraint (as a hand-drawn
  // sketch's corners can be, beyond the 1e-4 at which ends meet by position).
  const stepped = () => ({
    shapes: [
      L(0, 0, 6, 0),
      L(6, 2, 6, 0),
      L(3, 2, 6, 2),
      L(3, 2, 3, 4),
      L(0, 4, 3, 4),
      L(0, 4, 0, 2e-4),
    ],
    constraints: [
      join(0, "end", 1, "end"),
      join(1, "start", 2, "end"),
      join(2, "start", 3, "start"),
      join(3, "end", 4, "end"),
      join(4, "start", 5, "start"),
      join(5, "end", 0, "start"),
    ],
  });

  it.each([
    ["5", [-0.5, 2.5, 4.5], [-0.5, 3.5, 6.5]],
    ["-5", [0.5, 1.5, 3.5], [0.5, 2.5, 5.5]],
  ])(
    "offsets a stepped outline drawn every which way by %s mm, every side the same way",
    (mm, ys, xs) => {
      const { shapes, constraints } = stepped();
      const store = offsetAll(shapes, constraints, mm);
      const cs = copies(store, shapes.length);
      const level = cs
        .filter((s) => Math.abs(s.y1 - s.y2) < 1e-6)
        .map((s) => +s.y1.toFixed(4))
        .sort((a, b) => a - b);
      const upright = cs
        .filter((s) => Math.abs(s.x1 - s.x2) < 1e-6)
        .map((s) => +s.x1.toFixed(4))
        .sort((a, b) => a - b);
      expect({ level, upright }).toEqual({ level: ys, upright: xs });
      expect(unjoined(cs, endsOf), "copy ends meeting nothing").toEqual([]);
      expect(findClosedLoopsWithShapes(cs).length).toBe(1);
    },
  );

  it("offsets a slot of lines and arcs as one, and keeps it joined through a distance edit", () => {
    // Bottom drawn right to left, top left to right; the arcs run
    // counter-clockwise, as every arc does.
    const shapes = [
      L(4, 0, 0, 0),
      L(0, 2, 4, 2),
      {
        type: "arc",
        cx: 4,
        cy: 1,
        r: 1,
        startAngle: -Math.PI / 2,
        endAngle: Math.PI / 2,
      },
      {
        type: "arc",
        cx: 0,
        cy: 1,
        r: 1,
        startAngle: Math.PI / 2,
        endAngle: (3 * Math.PI) / 2,
      },
    ];
    const constraints = [
      join(0, "start", 2, "start"),
      join(2, "end", 1, "end"),
      join(1, "start", 3, "start"),
      join(3, "end", 0, "end"),
    ];
    const store = offsetAll(shapes, constraints, "5");
    const check = (grow) => {
      const [bottom, top, right, left] = copies(store, 4);
      expect(
        [bottom.y1, bottom.y2, top.y1, top.y2].map((v) => +v.toFixed(4)),
      ).toEqual([-grow, -grow, 2 + grow, 2 + grow]);
      expect([right.r, left.r].map((v) => +v.toFixed(4))).toEqual([
        1 + grow,
        1 + grow,
      ]);
      expect(
        unjoined(copies(store, 4), endsOf),
        "copy ends meeting nothing",
      ).toEqual([]);
    };
    check(0.5);
    // The lines' copies are held at the arcs' ends, so they stay there when
    // the distance changes rather than sliding along themselves.
    const c = sketchOf(store).constraints.filter(
      (k) => k.type === "coincident" && k.shapeAIdx >= 4,
    );
    expect(c.length).toBe(4);
    const group = sketchOf(store).constraints.find(
      (k) => k.type === "offset",
    ).offsetGroup;
    store.getState().updateSketchOffsetDistance(1, group, null, "10");
    check(1);
  });

  it("offsets an outline with bezier ends outward, and keeps them outward through a distance edit", () => {
    // A stadium with bezier ends tangent to its sides; the right end and the
    // top run against the outline.
    const shapes = [
      L(0, 0, 4, 0),
      {
        type: "bezier",
        p0: { x: 4, y: 2 },
        p1: { x: 16 / 3, y: 2 },
        p2: { x: 16 / 3, y: 0 },
        p3: { x: 4, y: 0 },
      },
      L(0, 2, 4, 2),
      {
        type: "bezier",
        p0: { x: 0, y: 2 },
        p1: { x: -4 / 3, y: 2 },
        p2: { x: -4 / 3, y: 0 },
        p3: { x: 0, y: 0 },
      },
    ];
    const constraints = [
      join(0, "end", 1, "p3"),
      join(1, "p0", 2, "end"),
      join(2, "start", 3, "p0"),
      join(3, "p3", 0, "start"),
    ];
    const store = offsetAll(shapes, constraints, "5");
    const mid = (b) => (b.p0.x + 3 * b.p1.x + 3 * b.p2.x + b.p3.x) / 8;
    const check = (grow) => {
      const [bottom, right, top, left] = copies(store, 4);
      expect(+bottom.y1.toFixed(4), "bottom").toBe(-grow);
      expect(+top.y1.toFixed(4), "top").toBe(2 + grow);
      // The ends' middles lie 1 out from the sides; offset, further out (by
      // less than the distance: a bezier's offset moves its control points).
      expect(mid(right), "right end's middle").toBeGreaterThan(5 + grow * 0.5);
      expect(mid(left), "left end's middle").toBeLessThan(-1 - grow * 0.5);
      expect(
        unjoined(copies(store, 4), endsOf),
        "copy ends meeting nothing",
      ).toEqual([]);
    };
    check(0.5);
    const group = sketchOf(store).constraints.find(
      (k) => k.type === "offset",
    ).offsetGroup;
    store.getState().updateSketchOffsetDistance(1, group, null, "10");
    check(1);
  });

  it("still joins an outline's straight corners where an arc meets it at a sharp corner", () => {
    // Three sides of a box and an arch over it: the arch's copy keeps its
    // angles, so it can't reach the side copies -- joining it would fail the
    // solve, and leave the straight corners unjoined with it.
    const r = Math.SQRT2 * 2;
    const shapes = [
      L(0, 0, 4, 0),
      L(4, 0, 4, 2),
      {
        type: "arc",
        cx: 2,
        cy: 0,
        r,
        startAngle: Math.PI / 4,
        endAngle: (3 * Math.PI) / 4,
      },
      L(0, 2, 0, 0),
    ];
    const constraints = [
      join(0, "end", 1, "start"),
      join(1, "end", 2, "start"),
      join(2, "end", 3, "start"),
      join(3, "end", 0, "start"),
    ];
    const store = offsetAll(shapes, constraints, "5");
    const [bottom, right, arch, left] = copies(store, 4);
    const gaps = [
      Math.hypot(bottom.x1 - left.x2, bottom.y1 - left.y2),
      Math.hypot(bottom.x2 - right.x1, bottom.y2 - right.y1),
    ];
    expect(Math.max(...gaps), `bottom corner gaps ${gaps}`).toBeLessThan(1e-6);
    expect([bottom.y1, right.x1, left.x1].map((v) => +v.toFixed(4))).toEqual([
      -0.5, 4.5, -0.5,
    ]);
    expect(arch.r).toBeCloseTo(r + 0.5, 6);
  });
});
