import { describe, it, expect } from "vitest";
import { clampedNurbs, nurbsPoint, nurbsToCubics } from "../nurbs.js";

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

  // Two beziers in one curve, the first a thousandth of the length: cut from
  // one bezier at 0.001, so they run smoothly on.  An edge that short stops
  // any fillet along it.
  const cutEarly = (corner) => {
    const mix = (p, q, t) => p.map((v, i) => v + (q[i] - v) * t);
    const [p0, p1, p2, p3] = bezierAsNurbs.controlPoints;
    const t = 1e-3;
    const [a, b, c] = [mix(p0, p1, t), mix(p1, p2, t), mix(p2, p3, t)];
    const [d, e] = [mix(a, b, t), mix(b, c, t)];
    const at = mix(d, e, t);
    if (corner) e[1] += 1;
    return {
      ...bezierAsNurbs,
      controlPoints: [p0, a, d, at, e, c, p3],
      knots: [0, 0, 0, 0, t, t, t, 1, 1, 1, 1],
    };
  };
  it("joins a sliver of a spline to the piece it runs smoothly into", () => {
    const { cubics, maxDeviation } = nurbsToCubics(cutEarly(false), 1e-4);
    expect(cubics.length).toBe(1);
    expect(maxDeviation).toBeLessThanOrEqual(1e-4);
    const whole = bezierAsNurbs.controlPoints;
    expect(cubics[0][0]).toEqual(whole[0]);
    expect(cubics[0][3]).toEqual(whole[3]);
    for (let t = 0; t <= 1; t += 1 / 64) {
      const [x, y] = bezier(cubics[0], t);
      const [bx, by] = bezier(whole, t);
      expect(Math.hypot(x - bx, y - by), `at ${t}`).toBeLessThan(1e-4);
    }
  });
  it("keeps a sliver that turns a corner", () => {
    expect(nurbsToCubics(cutEarly(true), 1e-4).cubics.length).toBeGreaterThan(
      1,
    );
  });

  it("joins neighbouring cubics at the same point object", () => {
    const { cubics } = nurbsToCubics(quarterCircle, 1e-7);
    expect(cubics.length).toBeGreaterThan(1);
    for (let i = 1; i < cubics.length; i++)
      expect(cubics[i][0]).toBe(cubics[i - 1][3]);
  });
});

// A whole unit circle as a rational quadratic, written the way Fusion writes
// a closed spline: as many knots as control points, the start knot repeated
// `degree` times and the end knot once, the first control point again last.
// The clamped circle's knots are [0, 0, 0, .25, .25, ... .75, 1, 1, 1].
const s = Math.SQRT1_2;
const fusionClosedCircle = {
  degree: 2,
  controlPoints: [
    [1, 0, 0],
    [1, 1, 0],
    [0, 1, 0],
    [-1, 1, 0],
    [-1, 0, 0],
    [-1, -1, 0],
    [0, -1, 0],
    [1, -1, 0],
    [1, 0, 0],
  ],
  knots: [0, 0, 0.25, 0.25, 0.5, 0.5, 0.75, 0.75, 1],
  weights: [1, s, 1, s, 1, s, 1, s, 1],
  rational: true,
  periodic: true,
};

describe("clampedNurbs", () => {
  // Read as it stands, the periodic form has no end knot where a clamped
  // curve's would be, and the fit came back with no cubics at all, which
  // threw while planning seven of the sample designs.
  it("reads a closed spline in Fusion's form all the way round its loop", () => {
    const tol = 1e-5;
    const { cubics } = nurbsToCubics(clampedNurbs(fusionClosedCircle), tol);
    expect(cubics.length).toBeGreaterThan(0);
    let worst = 0;
    let turned = 0;
    let prev = null;
    for (const q of cubics)
      for (let t = 0; t <= 1; t += 1 / 64) {
        const [x, y] = bezier(q, t);
        worst = Math.max(worst, Math.abs(Math.hypot(x, y) - 1));
        const a = Math.atan2(y, x);
        if (prev !== null)
          turned += ((a - prev + 3 * Math.PI) % (2 * Math.PI)) - Math.PI;
        prev = a;
      }
    expect(worst, `worst radial error ${worst}`).toBeLessThanOrEqual(tol);
    expect(turned, `turned ${turned} rad`).toBeCloseTo(2 * Math.PI, 9);
    expect(cubics.at(-1)[3][0]).toBeCloseTo(cubics[0][0][0], 12);
    expect(cubics.at(-1)[3][1]).toBeCloseTo(cubics[0][0][1], 12);
  });

  it("leaves an open spline as it is", () => {
    expect(clampedNurbs(quarterCircle)).toBe(quarterCircle);
  });

  // Only one periodic form has been seen.  Another would be read as this one
  // and come out as some other curve, without a word.
  it("refuses a closed spline in any other form", () => {
    const longer = {
      ...fusionClosedCircle,
      knots: [0, ...fusionClosedCircle.knots, 1],
    };
    expect(clampedNurbs(longer)).toBe(null);
  });
});
