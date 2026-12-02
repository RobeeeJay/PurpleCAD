import { describe, it, expect } from "vitest";
import { nurbsPoint, nurbsToCubics } from "../nurbs.js";

// A clamped cubic with one segment IS a bezier: the evaluator must give the
// bezier's own points, or every spline the import builds starts from a wrong
// curve.
const bezierAsNurbs = {
  degree: 3,
  controlPoints: [
    [0, 0, 0],
    [1, 2, 0],
    [3, 2, 0],
    [4, 0, 0],
  ],
  knots: [0, 0, 0, 0, 1, 1, 1, 1],
  weights: null,
};

const bezier = (q, s) => {
  const m = 1 - s;
  return [0, 1].map(
    (i) =>
      m * m * m * q[0][i] +
      3 * m * m * s * q[1][i] +
      3 * m * s * s * q[2][i] +
      s * s * s * q[3][i],
  );
};

// A quarter circle as a rational quadratic: the weights are what make it a
// circle, so a fit that ignored them would sit visibly off radius 1.
const quarterCircle = {
  degree: 2,
  controlPoints: [
    [1, 0, 0],
    [1, 1, 0],
    [0, 1, 0],
  ],
  knots: [0, 0, 0, 1, 1, 1],
  weights: [1, Math.SQRT1_2, 1],
};

describe("nurbsPoint", () => {
  it("matches the bezier a one-span clamped cubic is", () => {
    for (const s of [0, 0.25, 0.5, 0.8, 1]) {
      const [x, y] = nurbsPoint(bezierAsNurbs, s);
      const [bx, by] = bezier(bezierAsNurbs.controlPoints, s);
      expect([x, y], `at ${s}`).toEqual([
        expect.closeTo(bx, 12),
        expect.closeTo(by, 12),
      ]);
    }
  });

  it("puts a rational quarter circle's points on the circle", () => {
    for (const s of [0.1, 0.3, 0.5, 0.9]) {
      const [x, y] = nurbsPoint(quarterCircle, s);
      expect(Math.hypot(x, y), `radius at ${s}`).toBeCloseTo(1, 12);
    }
  });
});

describe("nurbsToCubics", () => {
  it("returns a cubic bezier unchanged as one cubic", () => {
    const { cubics, maxDeviation } = nurbsToCubics(bezierAsNurbs, 1e-6);
    expect(cubics.length).toBe(1);
    expect(maxDeviation).toBeLessThan(1e-6);
  });

  it("fits a quarter circle within the tolerance, checked off the circle itself", () => {
    const tol = 1e-5;
    const { cubics, maxDeviation } = nurbsToCubics(quarterCircle, tol);
    expect(maxDeviation).toBeLessThanOrEqual(tol);
    // Independent of the fitter's own measure: every cubic's points lie on
    // the unit circle to within the tolerance.
    let worst = 0;
    for (const q of cubics)
      for (let s = 0; s <= 1; s += 1 / 64) {
        const [x, y] = bezier(q, s);
        worst = Math.max(worst, Math.abs(Math.hypot(x, y) - 1));
      }
    expect(worst, `worst radial error ${worst}`).toBeLessThanOrEqual(tol);
  });

  it("joins neighbouring cubics at the same point object", () => {
    const { cubics } = nurbsToCubics(quarterCircle, 1e-7);
    expect(cubics.length).toBeGreaterThan(1);
    for (let i = 1; i < cubics.length; i++)
      expect(cubics[i][0]).toBe(cubics[i - 1][3]);
  });
});
