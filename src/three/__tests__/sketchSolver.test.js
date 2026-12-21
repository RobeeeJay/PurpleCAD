import { describe, it, expect } from "vitest";
import {
  solveConstraints,
  fieldsForPoint,
  shapeHopDistance,
  varFields,
} from "../sketchSolver.js";
import { buildChamferEdit } from "../sketchGeometry.js";
import { findClosedLoopsWithShapes } from "../sceneObjects/closedLoops.js";

const L = (x1, y1, x2, y2) => ({ type: "line", x1, y1, x2, y2 });
const coin = (ai, pa, bi, pb) => ({
  type: "coincident",
  shapeAIdx: ai,
  pointA: pa,
  shapeBIdx: bi,
  pointB: pb,
});
const ang = (ai, bi) => ({
  type: "angle",
  shapeAIdx: ai,
  pointA: "end",
  shapeBIdx: bi,
  pointB: "start",
  angle: 90,
});
const fixed = (ai, pa, bi, pb, d) => ({
  type: "distance",
  shapeAIdx: ai,
  pointA: pa,
  shapeBIdx: bi,
  pointB: pb,
  distance: d,
});

// Unit square, CW: top, right, bottom, left, with coincident corners and a 90°
// angle at each corner (the rect tool's constraint set).
function squareWithAngles(extra = []) {
  const shapes = [L(0, 1, 1, 1), L(1, 1, 1, 0), L(1, 0, 0, 0), L(0, 0, 0, 1)];
  const constraints = [
    coin(0, "end", 1, "start"),
    coin(1, "end", 2, "start"),
    coin(2, "end", 3, "start"),
    coin(3, "end", 0, "start"),
    ang(0, 1),
    ang(1, 2),
    ang(2, 3),
    ang(3, 0),
    ...extra,
  ];
  return { shapes, constraints };
}

const sideLen = (s) => Math.hypot(s.x2 - s.x1, s.y2 - s.y1);

// Mirror the dimension-edit commit (SketchOverlays): pin a line's start, move its
// end to length `d` along the current direction, pin that too, add the distance
// constraint, and solve.
const dimensionLeg = (shapes, constraints, legIdx, d) => {
  const leg = shapes[legIdx];
  const dx = leg.x2 - leg.x1,
    dy = leg.y2 - leg.y1,
    cur = Math.hypot(dx, dy) || 1;
  const input = shapes.slice();
  input[legIdx] = {
    ...leg,
    x2: leg.x1 + (dx / cur) * d,
    y2: leg.y1 + (dy / cur) * d,
  };
  // Anchor only the start; the solver slides the far end so the SHARP length
  // (trimmed edge + any corner setback) equals the dimension.
  const fixed = new Set(["x1", "y1"].map((f) => `${legIdx}:${f}`));
  return solveConstraints(
    input,
    [
      ...constraints,
      {
        type: "distance",
        shapeAIdx: legIdx,
        pointA: "start",
        shapeBIdx: legIdx,
        pointB: "end",
        distance: d,
      },
    ],
    { fixed },
  );
};

describe("equal constraint", () => {
  it("equalises two lines' lengths", () => {
    const shapes = [L(0, 0, 4, 0), L(0, 2, 1, 2)]; // lengths 4 and 1
    const eq = { type: "equal", shapeAIdx: 0, shapeBIdx: 1 };
    const { shapes: r, ok } = solveConstraints(shapes, [eq]);
    expect(ok).toBe(true);
    expect(sideLen(r[0])).toBeCloseTo(sideLen(r[1]), 3);
  });

  it("equalises two circles' radii (covers bevels/arcs)", () => {
    const shapes = [
      { type: "circle", cx: 0, cy: 0, r: 3 },
      { type: "circle", cx: 10, cy: 0, r: 1 },
    ];
    const eq = { type: "equal", shapeAIdx: 0, shapeBIdx: 1 };
    const { shapes: r, ok } = solveConstraints(shapes, [eq]);
    expect(ok).toBe(true);
    expect(r[0].r).toBeCloseTo(r[1].r, 3);
  });

  it("couples the two shapes for drag stiffness", () => {
    expect(
      shapeHopDistance(
        2,
        [{ type: "equal", shapeAIdx: 0, shapeBIdx: 1 }],
        new Set([0]),
      ),
    ).toEqual([0, 1]);
  });
});

describe("lineAngle constraint (direction angle between two lines)", () => {
  const legAngle = (a, b) => {
    const ax = a.x2 - a.x1,
      ay = a.y2 - a.y1,
      bx = b.x2 - b.x1,
      by = b.y2 - b.y1;
    return (
      (Math.atan2(Math.abs(ax * by - ay * bx), ax * bx + ay * by) * 180) /
      Math.PI
    );
  };

  it("rotates the free leg to hold the locked angle when the other is moved", () => {
    // Two perpendicular legs sharing a corner; lock them at 90° between
    // directions (no shared-vertex angle).  Pin one leg rotated 30° and the other
    // must follow to keep them perpendicular.
    const shapes = [L(0, 0, 2, 0), L(0, 0, 0, 2)];
    const constraints = [
      coin(0, "start", 1, "start"),
      { type: "lineAngle", shapeAIdx: 0, shapeBIdx: 1, angle: 90 },
    ];
    const a = Math.PI / 6;
    const rotated = shapes.slice();
    rotated[0] = L(0, 0, 2 * Math.cos(a), 2 * Math.sin(a));
    const { shapes: r, ok } = solveConstraints(rotated, constraints, {
      fixed: new Set(["0:x1", "0:y1", "0:x2", "0:y2"]),
    });
    expect(ok).toBe(true);
    expect(legAngle(r[0], r[1])).toBeCloseTo(90, 1);
  });
});

describe("solveConstraints", () => {
  it("resizes one side of an angle-constrained square into a clean rectangle", () => {
    const { shapes, constraints } = squareWithAngles([
      fixed(0, "start", 0, "end", 2), // top length 2
    ]);
    const { shapes: r, ok } = solveConstraints(shapes, constraints);
    expect(ok).toBe(true);
    // Top & bottom = 2, sides = 1 (height preserved); all corners stay joined.
    expect(sideLen(r[0])).toBeCloseTo(2, 4);
    expect(sideLen(r[2])).toBeCloseTo(2, 4);
    expect(sideLen(r[1])).toBeCloseTo(1, 4);
    expect(sideLen(r[3])).toBeCloseTo(1, 4);
    // Right angle at TR: top horizontal-ish ⟂ right.
    const dot =
      (r[0].x2 - r[0].x1) * (r[1].x2 - r[1].x1) +
      (r[0].y2 - r[0].y1) * (r[1].y2 - r[1].y1);
    expect(dot).toBeCloseTo(0, 3);
  });

  it("anchors the dimension's reference point when it is fixed", () => {
    const { shapes, constraints } = squareWithAngles([
      fixed(0, "start", 0, "end", 2),
    ]);
    const fixedSet = new Set(
      fieldsForPoint(shapes[0], "start").map((f) => `0:${f}`),
    );
    const { shapes: r, ok } = solveConstraints(shapes, constraints, {
      fixed: fixedSet,
    });
    expect(ok).toBe(true);
    // top.start (the anchored reference) hasn't moved.
    expect(r[0].x1).toBeCloseTo(0, 5);
    expect(r[0].y1).toBeCloseTo(1, 5);
    // top.end is 2 away from it.
    expect(Math.hypot(r[0].x2 - 0, r[0].y2 - 1)).toBeCloseTo(2, 4);
  });

  it("resizes a ROTATED square just as cleanly (angles are rotation-invariant)", () => {
    // Rotate the unit square 30° about the origin, then dimension a side to 2.
    const a = Math.PI / 6,
      ca = Math.cos(a),
      sa = Math.sin(a);
    const rot = (x, y) => [x * ca - y * sa, x * sa + y * ca];
    const base = squareWithAngles([fixed(0, "start", 0, "end", 2)]);
    const shapes = base.shapes.map((s) => {
      const [x1, y1] = rot(s.x1, s.y1);
      const [x2, y2] = rot(s.x2, s.y2);
      return { type: "line", x1, y1, x2, y2 };
    });
    const { shapes: r, ok } = solveConstraints(shapes, base.constraints);
    expect(ok).toBe(true);
    expect(sideLen(r[0])).toBeCloseTo(2, 4);
    expect(sideLen(r[1])).toBeCloseTo(1, 4);
  });

  it("applying a horizontal constraint to a side resolves the angles", () => {
    // A 30°-rotated angle-square: making one side horizontal must rotate the
    // whole square axis-aligned while keeping every corner at 90°.
    const a = Math.PI / 6,
      ca = Math.cos(a),
      sa = Math.sin(a);
    const rot = (x, y) => [x * ca - y * sa, x * sa + y * ca];
    const base = squareWithAngles();
    const shapes = base.shapes.map((s) => {
      const [x1, y1] = rot(s.x1, s.y1);
      const [x2, y2] = rot(s.x2, s.y2);
      return L(x1, y1, x2, y2);
    });
    const my = (shapes[0].y1 + shapes[0].y2) / 2;
    shapes[0] = { ...shapes[0], y1: my, y2: my };
    const constraints = [
      ...base.constraints,
      { type: "horizontal", shapeIdx: 0 },
    ];
    const { shapes: r, ok } = solveConstraints(shapes, constraints);
    expect(ok).toBe(true);
    expect(r[0].y2 - r[0].y1).toBeCloseTo(0, 4); // top is horizontal
    const dot =
      (r[0].x2 - r[0].x1) * (r[1].x2 - r[1].x1) +
      (r[0].y2 - r[0].y1) * (r[1].y2 - r[1].y1);
    expect(dot).toBeCloseTo(0, 3); // top ⟂ right
  });

  it("reports failure for a contradictory system", () => {
    // The two endpoints are coincident (distance 0) AND constrained to distance
    // 5 — impossible, so the solver must report not-ok.
    const shapes = [L(0, 0, 1, 0), L(1, 0, 2, 0)];
    const constraints = [
      coin(0, "end", 1, "start"),
      fixed(0, "end", 1, "start", 5),
    ];
    const { ok } = solveConstraints(shapes, constraints);
    expect(ok).toBe(false);
  });
});

describe("chamfering a square corner then dragging a side", () => {
  // Build the chamfered sketch from a square's constraint set, mirroring what
  // applySketchModify commits: apply the leg trims, append the bridge, drop the
  // removed constraints, append the new joins.
  const chamfer = (junc, dist = 0.2) => {
    const { shapes, constraints } = squareWithAngles();
    const edit = buildChamferEdit(shapes, junc, "chamfer", dist, constraints);
    const cShapes = shapes.map((s, i) => {
      const u = edit.updates.find(([idx]) => idx === i);
      return u ? u[1] : s;
    });
    cShapes.push(edit.newShape);
    const rm = new Set(edit.removeConstraints);
    const cCons = [
      ...constraints.filter((c) => !rm.has(c)),
      ...edit.newConstraints,
    ];
    return { edit, shapes: cShapes, constraints: cCons, bridge: shapes.length };
  };

  it("drops the corner's coincident AND its stale 90° angle lock", () => {
    // Chamfer the BR corner (L1.end ↔ L2.start). The rectangle's 90° angle at
    // that corner must go too — once the corner splits, an angle between two
    // now-separate points corrupts later solves.
    const { edit } = chamfer({ aIdx: 1, aKey: "end", bIdx: 2, bKey: "start" });
    expect(edit.removeConstraints).toContainEqual(coin(1, "end", 2, "start"));
    expect(edit.removeConstraints).toContainEqual(ang(1, 2));
    // a coincident at a different corner is untouched
    expect(edit.removeConstraints).not.toContainEqual(
      coin(0, "end", 1, "start"),
    );
  });

  it("keeps the chamfer joined to both legs when a far side is dragged", () => {
    const { shapes, constraints, bridge } = chamfer({
      aIdx: 1,
      aKey: "end",
      bIdx: 2,
      bKey: "start",
    });
    // Drag the top edge (idx 0) up by pinning both its endpoints higher.
    const dragged = shapes.slice();
    dragged[0] = L(0, 1.5, 1, 1.5);
    const fixedSet = new Set([
      ...fieldsForPoint(dragged[0], "start").map((f) => `0:${f}`),
      ...fieldsForPoint(dragged[0], "end").map((f) => `0:${f}`),
    ]);
    const { shapes: r, ok } = solveConstraints(dragged, constraints, {
      fixed: fixedSet,
    });
    expect(ok).toBe(true);
    const near = (p, q) => Math.hypot(p.x - q.x, p.y - q.y) < 1e-3;
    // bridge.start ↔ L1.end and bridge.end ↔ L2.start both still hold.
    expect(
      near({ x: r[bridge].x1, y: r[bridge].y1 }, { x: r[1].x2, y: r[1].y2 }),
    ).toBe(true);
    expect(
      near({ x: r[bridge].x2, y: r[bridge].y2 }, { x: r[2].x1, y: r[2].y1 }),
    ).toBe(true);
  });

  it("can dimension a chamfered leg's length (sharp corner)", () => {
    // Chamfer (setback 0.2) the BR corner, then dimension the right leg (idx 1)
    // to 0.5.  Sharp semantics: the dimension names the virtual corner, so the
    // trimmed edge comes out 0.5 − 0.2 = 0.3 with no false constraint break.
    const { shapes, constraints } = chamfer({
      aIdx: 1,
      aKey: "end",
      bIdx: 2,
      bKey: "start",
    });
    const { shapes: r, ok } = dimensionLeg(shapes, constraints, 1, 0.5);
    expect(ok).toBe(true);
    expect(sideLen(r[1])).toBeCloseTo(0.3, 3);
  });

  it("holds the chamfer's size when its OWN leg (the top edge) is dragged", () => {
    // Chamfer the top-left corner, then body-drag the top edge (idx 0 — a chamfer
    // leg) up.  Dragging a leg pins it just like a dimension, but with no length
    // constraint the corner must re-derive and keep its size, not grow.
    const { shapes, constraints, bridge } = chamfer(
      { aIdx: 3, aKey: "end", bIdx: 0, bKey: "start" },
      0.25,
    );
    const len0 = sideLen(shapes[bridge]);
    const top = shapes[0];
    const dragged = shapes.slice();
    dragged[0] = L(top.x1, top.y1 + 0.6, top.x2, top.y2 + 0.6);
    const fixedSet = new Set([
      ...fieldsForPoint(dragged[0], "start").map((f) => `0:${f}`),
      ...fieldsForPoint(dragged[0], "end").map((f) => `0:${f}`),
    ]);
    const { shapes: r, ok } = solveConstraints(dragged, constraints, {
      fixed: fixedSet,
    });
    expect(ok).toBe(true);
    expect(sideLen(r[bridge])).toBeCloseTo(len0, 3);
  });
});

describe("drag locality (nearest connected points absorb the change)", () => {
  // A free-jointed chain of three unit bars: A–B–C–D, each length 1, joints
  // coincident.  Dragging end A should be taken up mostly by the near bar; the
  // far end D should move least.
  const chain = () => {
    const shapes = [L(0, 0, 1, 0), L(1, 0, 2, 0), L(2, 0, 3, 0)];
    const constraints = [
      coin(0, "end", 1, "start"),
      coin(1, "end", 2, "start"),
      fixed(0, "start", 0, "end", 1),
      fixed(1, "start", 1, "end", 1),
      fixed(2, "start", 2, "end", 1),
    ];
    return { shapes, constraints };
  };

  it("shapeHopDistance grows with constraint hops from the dragged shape", () => {
    const { constraints } = chain();
    expect(shapeHopDistance(3, constraints, new Set([0]))).toEqual([0, 1, 2]);
    // unreachable geometry is Infinity (maximally stiff)
    expect(
      shapeHopDistance(4, [coin(0, "end", 1, "start")], new Set([0])),
    ).toEqual([0, 1, Infinity, Infinity]);
  });

  it("a dragged end's near point moves more than the far point", () => {
    const { shapes, constraints } = chain();
    const dragged = shapes.slice();
    dragged[0] = { ...dragged[0], x1: 0.5, y1: 0 }; // pull A toward the chain
    const fixedSet = new Set(
      fieldsForPoint(dragged[0], "start").map((f) => `0:${f}`),
    );
    const { shapes: r, ok } = solveConstraints(dragged, constraints, {
      fixed: fixedSet,
    });
    expect(ok).toBe(true);
    const disp = (p, q) => Math.hypot(p.x - q.x, p.y - q.y);
    const dB = disp({ x: r[0].x2, y: r[0].y2 }, { x: 1, y: 0 });
    const dC = disp({ x: r[1].x2, y: r[1].y2 }, { x: 2, y: 0 });
    const dD = disp({ x: r[2].x2, y: r[2].y2 }, { x: 3, y: 0 });
    // Strictly decreasing with distance from the drag.
    expect(dB).toBeGreaterThan(dC);
    expect(dC).toBeGreaterThan(dD);
    // and a clear gap end-to-end, not a near-uniform shift.
    expect(dB - dD).toBeGreaterThan(0.1);
  });
});

describe("a drag that moves a whole outline", () => {
  // A stepped outline, every side horizontal or vertical and every length
  // held but two, so dragging a corner can only move the whole thing.  The
  // drag's stiffened far points held back, and the corners were left up to
  // 6e-4 apart: "solved", drawn closed, and no region to extrude, since the
  // region finder joins points within 1e-4.
  const outline = () => {
    const P = [
      [0, 0],
      [6, 0],
      [6, 1],
      [5, 1],
      [5, 2],
      [4, 2],
      [4, 3],
      [3, 3],
      [3, 4],
      [0, 4],
    ];
    const shapes = P.map((p, i) => L(...p, ...P[(i + 1) % P.length]));
    const constraints = shapes.flatMap((s, i) => [
      coin(i, "end", (i + 1) % shapes.length, "start"),
      { type: s.y1 === s.y2 ? "horizontal" : "vertical", shapeIdx: i },
      ...(i === 0 || i === 9
        ? []
        : [fixed(i, "start", i, "end", Math.hypot(s.x2 - s.x1, s.y2 - s.y1))]),
    ]);
    return { shapes, constraints };
  };

  it.each([0.05, 0.17, 0.3])(
    "leaves its corners joined and its region whole after a drag of %f",
    (dy) => {
      const { shapes, constraints } = outline();
      const dragged = shapes.slice();
      dragged[9] = { ...dragged[9], y2: dragged[9].y2 + dy };
      const fixedSet = new Set(
        fieldsForPoint(dragged[9], "end").map((f) => `9:${f}`),
      );
      const r = solveConstraints(dragged, constraints, { fixed: fixedSet });
      expect(r.ok).toBe(true);
      const gaps = r.shapes.map((a, i) => {
        const b = r.shapes[(i + 1) % r.shapes.length];
        return Math.hypot(a.x2 - b.x1, a.y2 - b.y1);
      });
      expect(Math.max(...gaps), `corner gaps ${gaps}`).toBeLessThan(1e-6);
      expect(findClosedLoopsWithShapes(r.shapes)).toHaveLength(1);
    },
  );
});

describe("dragging an edge past a chamfer's feasible range", () => {
  // A unit-ish square (top0 right1 bottom2 left3) with H/V sides and the
  // top-left corner chamfered.
  const chamferedSquare = () => {
    const shapes = [L(0, 2, 2, 2), L(2, 2, 2, 0), L(2, 0, 0, 0), L(0, 0, 0, 2)];
    const base = [
      coin(0, "end", 1, "start"),
      coin(1, "end", 2, "start"),
      coin(2, "end", 3, "start"),
      coin(3, "end", 0, "start"),
      { type: "horizontal", shapeIdx: 0 },
      { type: "vertical", shapeIdx: 1 },
      { type: "horizontal", shapeIdx: 2 },
      { type: "vertical", shapeIdx: 3 },
    ];
    const edit = buildChamferEdit(
      shapes,
      { aIdx: 3, aKey: "end", bIdx: 0, bKey: "start" },
      "chamfer",
      0.5,
      base,
    );
    const cShapes = shapes.map((s, i) => {
      const u = edit.updates.find(([x]) => x === i);
      return u ? u[1] : s;
    });
    cShapes.push(edit.newShape);
    const rm = new Set(edit.removeConstraints);
    return {
      shapes: cShapes,
      constraints: [...base.filter((c) => !rm.has(c)), ...edit.newConstraints],
    };
  };

  // Solve with the top edge body-dragged left by xShift.
  const dragTopLeft = (constraints, xShift, warm) => {
    const input = warm.slice();
    input[0] = L(0.5 - xShift, 2, 2 - xShift, 2);
    const fixedSet = new Set(["x1", "y1", "x2", "y2"].map((f) => `0:${f}`));
    const { shapes: r, maxResidual } = solveConstraints(input, constraints, {
      fixed: fixedSet,
      maxIter: 60,
    });
    return { shapes: r, maxResidual };
  };

  it("stays feasible even on a far drag — the chamfer re-derives from its legs", () => {
    const { shapes, constraints } = chamferedSquare();
    // The chamfer no longer holds its shape by an angle lock that a connected-edge
    // drag can over-constrain; it re-derives from the leg intersection each solve,
    // so both a moderate and a far drag stay solvable.
    const moderate = dragTopLeft(constraints, 0.3, shapes);
    expect(moderate.maxResidual).toBeLessThan(1e-2);
    const far = dragTopLeft(constraints, 1.4, moderate.shapes);
    expect(far.maxResidual).toBeLessThan(1e-2);
  });

  it("keeps the chamfer joined to both legs after a far drag", () => {
    const { shapes, constraints } = chamferedSquare();
    const warm = dragTopLeft(constraints, 0.3, shapes).shapes;
    const r = dragTopLeft(constraints, 1.4, warm).shapes;
    const near = (p, q) => Math.hypot(p.x - q.x, p.y - q.y) < 1e-3;
    // chamfer (idx 4) start ↔ left-leg (3) end, end ↔ top-leg (0) start.
    expect(near({ x: r[4].x1, y: r[4].y1 }, { x: r[3].x2, y: r[3].y2 })).toBe(
      true,
    );
    expect(near({ x: r[4].x2, y: r[4].y2 }, { x: r[0].x1, y: r[0].y1 })).toBe(
      true,
    );
  });
});

describe("bevel fillet survives a connected-line drag", () => {
  // Bevel the top-left corner (L3.end ↔ L0.start) of the unit square.
  const bevel = (dist = 0.25) => {
    const { shapes, constraints } = squareWithAngles();
    const junc = { aIdx: 3, aKey: "end", bIdx: 0, bKey: "start" };
    const edit = buildChamferEdit(shapes, junc, "bevel", dist, constraints);
    const bShapes = shapes.map((s, i) => {
      const u = edit.updates.find(([idx]) => idx === i);
      return u ? u[1] : s;
    });
    bShapes.push(edit.newShape);
    const rm = new Set(edit.removeConstraints);
    return {
      shapes: bShapes,
      constraints: [
        ...constraints.filter((c) => !rm.has(c)),
        ...edit.newConstraints,
      ],
      arcIdx: shapes.length,
    };
  };

  it("keeps a proper tangent arc (radius preserved, ends on the legs)", () => {
    const { shapes, constraints, arcIdx } = bevel(0.25);
    const r0 = shapes[arcIdx].r;
    expect(shapes[arcIdx].type).toBe("arc");
    // Drag the bottom edge (idx 2) down — a CONNECTED line, not a bevel leg.
    const dragged = shapes.slice();
    dragged[2] = L(1, -0.5, 0, -0.5);
    const fixedSet = new Set([
      ...fieldsForPoint(dragged[2], "start").map((f) => `2:${f}`),
      ...fieldsForPoint(dragged[2], "end").map((f) => `2:${f}`),
    ]);
    const { shapes: r, ok } = solveConstraints(dragged, constraints, {
      fixed: fixedSet,
    });
    expect(ok).toBe(true);
    const arc = r[arcIdx];
    expect(arc.type).toBe("arc");
    // The fillet didn't collapse or blow up: same radius, real arc.
    expect(arc.r).toBeCloseTo(r0, 3);
    // Its endpoints still sit on the two legs' trimmed corners.
    const aEnd = {
      x: arc.cx + arc.r * Math.cos(arc.startAngle),
      y: arc.cy + arc.r * Math.sin(arc.startAngle),
    };
    const bEnd = {
      x: arc.cx + arc.r * Math.cos(arc.endAngle),
      y: arc.cy + arc.r * Math.sin(arc.endAngle),
    };
    const near = (p, q) => Math.hypot(p.x - q.x, p.y - q.y) < 1e-3;
    const c3 = { x: r[3].x2, y: r[3].y2 }; // L3.end
    const c0 = { x: r[0].x1, y: r[0].y1 }; // L0.start
    expect(near(aEnd, c3) || near(aEnd, c0)).toBe(true);
    expect(near(bEnd, c3) || near(bEnd, c0)).toBe(true);
  });

  it("can dimension a bevelled leg's length (sharp corner)", () => {
    const { shapes, constraints } = bevel(0.25);
    // Dimension the top leg (idx 0, trimmed at its start by the fillet, leg
    // setback 0.25 at this 90° corner) to 0.5.  Sharp semantics: trimmed edge
    // comes out 0.5 − 0.25 = 0.25.
    const { shapes: r, ok } = dimensionLeg(shapes, constraints, 0, 0.5);
    expect(ok).toBe(true);
    expect(sideLen(r[0])).toBeCloseTo(0.25, 3);
  });
});

// A bezier used to have no solver variables: the solver held it where it was.
// In a sketch of nothing but beziers (a spline, a Fusion import's chain of
// them) there was then nothing to solve, and a dragged curve came away from
// the one joined to it, the coincident ignored; with a line in the sketch, a
// drag that needed the bezier to follow failed and froze.  The pins below are
// the ones a drag sets (sketchDragLifecycle's solveDrag): every variable of a
// shape moved whole, the dragged point's for a point.
describe("dragging beziers keeps them joined", () => {
  const B = (x0, y0, x3, y3) => ({
    type: "bezier",
    p0: { x: x0, y: y0 },
    p1: { x: x0 + 2, y: y0 + 3 },
    p2: { x: x3 - 2, y: y3 + 3 },
    p3: { x: x3, y: y3 },
  });
  const pinShape = (idx, s) => new Set(varFields(s).map((f) => `${idx}:${f}`));
  const pinPoint = (idx, s, key) =>
    new Set(fieldsForPoint(s, key).map((f) => `${idx}:${f}`));

  it("pulls the next bezier of a chain along when one is dragged whole", () => {
    const next = B(10, 0, 20, 0);
    const moved = { ...B(0, 0, 10, 0) };
    for (const k of ["p0", "p1", "p2", "p3"])
      moved[k] = { x: moved[k].x, y: moved[k].y + 4 };
    const { shapes, ok } = solveConstraints(
      [moved, next],
      [coin(0, "p3", 1, "p0")],
      { fixed: pinShape(0, moved) },
    );
    expect(ok).toBe(true);
    // Pins are heavy weights, not locks: the dragged curve stays within a
    // hair of where it was put.
    for (const k of ["p0", "p1", "p2", "p3"]) {
      expect(shapes[0][k].x, `dragged ${k}.x`).toBeCloseTo(moved[k].x, 6);
      expect(shapes[0][k].y, `dragged ${k}.y`).toBeCloseTo(moved[k].y, 6);
    }
    const after = shapes[1];
    expect(after.p0.x).toBeCloseTo(10, 6);
    expect(after.p0.y, "the joined end followed").toBeCloseTo(4, 6);
    // Its handle rides with its end, as dragging the end does; the far end
    // and its handle stay.
    expect(after.p1.x - after.p0.x).toBeCloseTo(next.p1.x - next.p0.x, 6);
    expect(after.p1.y - after.p0.y).toBeCloseTo(next.p1.y - next.p0.y, 6);
    for (const k of ["p2", "p3"]) {
      expect(after[k].x, `far ${k}.x`).toBeCloseTo(next[k].x, 6);
      expect(after[k].y, `far ${k}.y`).toBeCloseTo(next[k].y, 6);
    }
  });

  it("pulls a bezier's end along with the end of a line dragged away from it", () => {
    const bez = B(10, 0, 20, 0);
    const line = { ...L(0, 0, 10, -5) };
    const { shapes, ok, maxResidual } = solveConstraints(
      [line, bez],
      [coin(0, "end", 1, "p0")],
      { fixed: pinPoint(0, line, "end") },
    );
    expect(ok, `residual ${maxResidual}`).toBe(true);
    expect(shapes[0].x2).toBeCloseTo(10, 6);
    expect(shapes[0].y2, "the line's end where it was dragged").toBeCloseTo(
      -5,
      6,
    );
    expect(shapes[1].p0.x).toBeCloseTo(10, 6);
    expect(shapes[1].p0.y, "the bezier's end followed").toBeCloseTo(-5, 6);
    expect(shapes[1].p3.x).toBeCloseTo(bez.p3.x, 6);
    expect(shapes[1].p3.y).toBeCloseTo(bez.p3.y, 6);
  });

  // An imported spline is dozens of beziers with no constraint between its
  // pieces.  Given variables, 300 of them made a 1200-variable dense solve of
  // every drag (a joined chain of 100 already takes 4 s, as 100 lines do).
  it("leaves out of the solve the beziers no constraint names, so a long spline costs nothing", () => {
    const pieces = Array.from({ length: 300 }, (_, i) => B(i, 0, i + 1, 0));
    const line = L(-1, -0.5, 0, -0.5);
    const t = performance.now();
    const { shapes, ok } = solveConstraints(
      [line, ...pieces],
      [coin(0, "end", 1, "p0")],
      { fixed: pinShape(0, line) },
    );
    const ms = performance.now() - t;
    expect(ok).toBe(true);
    expect(shapes[1].p0.y, "the joined piece followed").toBeCloseTo(-0.5, 6);
    expect(shapes[2], "an unjoined piece").toEqual(pieces[1]);
    expect(ms, `solve took ${ms.toFixed(0)} ms`).toBeLessThan(1000);
  });

  it("pins only the dragged end of a bezier, not its handles", () => {
    const bez = B(0, 0, 10, 0);
    expect(fieldsForPoint(bez, "p0")).toEqual(["p0.x", "p0.y"]);
    expect(fieldsForPoint(bez, "p3")).toEqual(["p3.x", "p3.y"]);
    expect(fieldsForPoint(bez, "p1")).toEqual([]);
  });
});
