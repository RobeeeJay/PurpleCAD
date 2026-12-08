// A point held on the sketch origin.  Nothing else fixes a sketch in place, so
// a drawing with no such hold is free to drift as it is solved: a Fusion
// cookie cutter's ring moved 8 mm when its diameter changed, because moving
// the ring cost the solver less than moving the bead held on it.
import { describe, it, expect, vi } from "vitest";
import * as THREE from "three";

vi.mock("../../store", () => ({
  useStore: { getState: () => ({ theme: "dark" }) },
}));

import { solveConstraints, solveJoinPoints } from "../sketchSolver.js";
import { allConstraintsSatisfied } from "../sketchConstraints.js";
import { addConstraintIconsToGroup } from "../sceneObjects/constraintIcons.js";

const atOrigin = (pointShapeIdx, pointKey) => ({
  type: "atOrigin",
  pointShapeIdx,
  pointKey,
});

// A ring, its wall 2 mm inside it, and a bead held on the wall: the cookie
// cutter's sketch in miniature.  The ring's radius is a dimension, in mm.
const cookie = (radiusMm) => ({
  shapes: [
    { type: "circle", cx: 0, cy: 0, r: 5 },
    { type: "circle", cx: 0, cy: 0, r: 4.8 },
    { type: "circle", cx: 4.8, cy: 0, r: 0.3 },
  ],
  constraints: [
    { type: "offset", shapeIdx: 1, origIdx: 0, distance: "-2", offsetGroup: 1 },
    {
      type: "onLine",
      pointShapeIdx: 2,
      pointKey: "center",
      lineShapeIdx: 1,
    },
    {
      type: "distance",
      shapeAIdx: 0,
      pointA: "center",
      shapeBIdx: 0,
      pointB: "edge",
      distance: String(radiusMm),
    },
  ],
});

describe("a point held on the origin", () => {
  it("keeps a ring on the origin when its size changes, where it would drift without it", () => {
    const free = cookie(70);
    const loose = solveConstraints(free.shapes, free.constraints);
    expect(loose.ok).toBe(true);
    // Why the hold exists: unheld, the solver moves the ring to spare the bead.
    expect(
      Math.hypot(loose.shapes[0].cx, loose.shapes[0].cy),
      `unheld ring centre ${JSON.stringify(loose.shapes[0])}`,
    ).toBeGreaterThan(0.1);

    const held = cookie(70);
    held.constraints.push(atOrigin(0, "center"));
    const res = solveConstraints(held.shapes, held.constraints);
    expect(res.ok).toBe(true);
    const [ring, wall, bead] = res.shapes;
    expect(
      Math.hypot(ring.cx, ring.cy),
      `held ring centre ${JSON.stringify(ring)}`,
    ).toBeLessThan(1e-5);
    expect(ring.r).toBeCloseTo(7, 5);
    expect(wall.r).toBeCloseTo(6.8, 5);
    expect(
      Math.hypot(bead.cx - wall.cx, bead.cy - wall.cy),
      `bead ${JSON.stringify(bead)}`,
    ).toBeCloseTo(6.8, 5);
  });

  it("counts as satisfied only on the origin", () => {
    const line = { type: "line", x1: 0, y1: 0, x2: 3, y2: 0 };
    expect(allConstraintsSatisfied([line], [atOrigin(0, "start")])).toBe(true);
    expect(
      allConstraintsSatisfied([{ ...line, x1: 0.01 }], [atOrigin(0, "start")]),
    ).toBe(false);
  });

  it("is joined by moving the point and what hangs off it, keeping the rest", () => {
    // An L of two lines meeting at (3, 2); the horizontal one is held level.
    const shapes = [
      { type: "line", x1: 3, y1: 2, x2: 6, y2: 2 },
      { type: "line", x1: 3, y1: 2, x2: 3, y2: 5 },
    ];
    const constraints = [
      {
        type: "coincident",
        shapeAIdx: 0,
        pointA: "start",
        shapeBIdx: 1,
        pointB: "start",
      },
      { type: "horizontal", shapeIdx: 0 },
    ];
    const joined = solveJoinPoints(
      shapes,
      constraints,
      { shapeIdx: 0, pointKey: "start" },
      { origin: true },
    );
    expect(joined, "the join was refused").not.toBeNull();
    const after = shapes.map((s, i) => joined.get(i) ?? s);
    expect(
      Math.hypot(after[0].x1, after[0].y1),
      `corner ${JSON.stringify(after[0])}`,
    ).toBeLessThan(1e-5);
    expect(
      allConstraintsSatisfied(
        after,
        constraints.concat([atOrigin(0, "start")]),
      ),
      JSON.stringify(after),
    ).toBe(true);
  });

  it("is refused when another constraint forbids it", () => {
    // Two points 10 mm apart, one already held on the origin.
    const shapes = [
      { type: "point", x: 0, y: 0 },
      { type: "point", x: 1, y: 0 },
    ];
    const constraints = [
      atOrigin(0, "point"),
      {
        type: "distance",
        shapeAIdx: 0,
        pointA: "point",
        shapeBIdx: 1,
        pointB: "point",
        distance: "10",
      },
    ];
    expect(
      solveJoinPoints(
        shapes,
        constraints,
        { shapeIdx: 1, pointKey: "point" },
        { origin: true },
      ),
    ).toBeNull();
  });

  it("is marked at the origin with the Coincident icon", () => {
    const group = new THREE.Group();
    addConstraintIconsToGroup(
      group,
      [atOrigin(0, "center")],
      [{ type: "circle", cx: 0, cy: 0, r: 5 }],
      (x, y, z = 0) => new THREE.Vector3(x, y, z),
      new THREE.Vector2(1000, 800),
    );
    const marker = group.children.find(
      (o) => o.userData.constraintType === "atOrigin",
    );
    expect(marker, "no marker drawn").toBeDefined();
    expect(marker.userData.constraintIconLocalPos).toEqual({ x: 0, y: 0 });
    expect(marker.userData.constraintShapeIndices).toEqual([0]);
  });
});
