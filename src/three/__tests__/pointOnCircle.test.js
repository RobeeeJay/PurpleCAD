// A point held on a circle or arc, as on a line.  The Coincident tool only
// took a line for its second pick, so a point picked onto a circle was left
// unconstrained without a word, and the Fusion import dropped every point held
// on a circle or arc (24 of them across the sample designs).
import { describe, it, expect, vi } from "vitest";
import * as THREE from "three";

vi.mock("../../store", () => ({
  useStore: { getState: () => ({ theme: "dark" }) },
}));

import { solveConstraints } from "../sketchSolver.js";
import {
  allConstraintsSatisfied,
  enforceConstraints,
} from "../sketchConstraints.js";
import { addConstraintIconsToGroup } from "../sceneObjects/constraintIcons.js";

const onCurve = (curveIdx) => ({
  type: "onLine",
  pointShapeIdx: 1,
  pointKey: "point",
  lineShapeIdx: curveIdx,
});
// A radius dimension, in mm (a scene unit is 10 mm).
const radius = (mm) => ({
  type: "distance",
  shapeAIdx: 0,
  pointA: "center",
  shapeBIdx: 0,
  pointB: "edge",
  distance: String(mm),
});
const off = (shapes) =>
  Math.hypot(shapes[1].x - shapes[0].cx, shapes[1].y - shapes[0].cy) -
  shapes[0].r;

describe("a point held on a circle or arc", () => {
  for (const curve of [
    { type: "circle", cx: 0, cy: 0, r: 5 },
    { type: "arc", cx: 0, cy: 0, r: 5, startAngle: 0, endAngle: 2 },
  ])
    it(`stays on its ${curve.type} when the radius changes`, () => {
      const shapes = [curve, { type: "point", x: 3, y: 4 }];
      const constraints = [onCurve(0), radius(80)];
      const res = solveConstraints(shapes, constraints);
      expect(res.ok).toBe(true);
      // To the solver's tolerance, which the Fusion import holds sketches to.
      expect(res.shapes[0].r, "the dimension took").toBeCloseTo(8, 5);
      expect(
        Math.abs(off(res.shapes)),
        `point ${JSON.stringify(res.shapes[1])} on ${JSON.stringify(res.shapes[0])}`,
      ).toBeLessThan(1e-5);
      expect(allConstraintsSatisfied(res.shapes, [onCurve(0)])).toBe(true);
    });

  it("counts as satisfied on the circle and not off it", () => {
    const circle = { type: "circle", cx: 0, cy: 0, r: 5 };
    expect(
      allConstraintsSatisfied(
        [circle, { type: "point", x: 3, y: 4 }],
        [onCurve(0)],
      ),
    ).toBe(true);
    expect(
      allConstraintsSatisfied(
        [circle, { type: "point", x: 3, y: 4.2 }],
        [onCurve(0)],
      ),
    ).toBe(false);
  });

  it("comes along when the circle is dragged", () => {
    const shapes = [
      { type: "circle", cx: 0, cy: 0, r: 5 },
      { type: "point", x: 3, y: 4 },
    ];
    const moved = { ...shapes[0], cx: 2 };
    const updated = enforceConstraints(shapes, [onCurve(0)], 0, moved);
    const after = shapes.map((s, i) => updated.get(i) ?? s);
    expect(
      Math.abs(off(after)),
      `point ${JSON.stringify(after[1])}`,
    ).toBeLessThan(1e-9);
  });

  it("is marked by a tick across the circle, along its radius", () => {
    const group = new THREE.Group();
    addConstraintIconsToGroup(
      group,
      [onCurve(0)],
      [
        { type: "circle", cx: 0, cy: 0, r: 5 },
        { type: "point", x: 3, y: 4 },
      ],
      (x, y, z = 0) => new THREE.Vector3(x, y, z),
      new THREE.Vector2(1000, 800),
    );
    const tick = group.children.find(
      (o) => o.userData.constraintType === "onLine",
    );
    expect(tick, "no marker drawn").toBeDefined();
    const p = tick.geometry.attributes.position;
    const along = { x: p.getX(1) - p.getX(0), y: p.getY(1) - p.getY(0) };
    // Parallel to the radius through (3, 4), to float32.
    expect(Math.abs(along.x * 4 - along.y * 3)).toBeLessThan(1e-5);
  });
});
