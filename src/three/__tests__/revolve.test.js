// Revolve op (native addon path via occClient).  A unit square profile offset
// from the Y axis, revolved 360°, makes a washer ring; the axis is re-read live
// from the sketch, and prism mode yields a faceted solid.

import { describe, it, expect, vi, beforeAll } from "vitest";

vi.mock("../../store", () => {
  const state = {
    variables: [],
    pendingOperations: 0,
    beginOperation() {},
    endOperation() {},
  };
  const useStore = () => null;
  useStore.getState = () => state;
  return { useStore };
});

import { createRequire } from "module";
import { ensureOcc } from "../occ/init.js";
import { revolveItem } from "../occClient.js";

const occ = createRequire(import.meta.url)(
  "../../../native/occ-addon/build/Release/occ_addon.node",
);

beforeAll(async () => {
  await ensureOcc();
}, 60000);

const extents = (positions) => {
  let mn = [Infinity, Infinity, Infinity];
  let mx = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < positions.length; i += 3) {
    for (let k = 0; k < 3; k++) {
      mn[k] = Math.min(mn[k], positions[i + k]);
      mx[k] = Math.max(mx[k], positions[i + k]);
    }
  }
  return [mx[0] - mn[0], mx[1] - mn[1], mx[2] - mn[2]];
};

// Sketch: a unit square at x:[2,3] y:[0,1] (4 lines = the profile loop) plus an
// axis line on the Y axis (index 4).
const sketch = () => ({
  id: 1,
  type: "sketch",
  shapes: [
    { type: "line", x1: 2, y1: 0, x2: 3, y2: 0 },
    { type: "line", x1: 3, y1: 0, x2: 3, y2: 1 },
    { type: "line", x1: 3, y1: 1, x2: 2, y2: 1 },
    { type: "line", x1: 2, y1: 1, x2: 2, y2: 0 },
    { type: "line", x1: 0, y1: 0, x2: 0, y2: 1 }, // axis
  ],
});

const source = () => ({
  type: "extrude",
  depth: 0,
  position: { x: 0, y: 0, z: 0 },
  rotation: { x: 0, y: 0, z: 0 },
  profile: {
    sketchId: 1,
    profileCentroid: { x: 2.5, y: 0.5 },
    polygon2D: [
      { x: 2, y: 0 },
      { x: 3, y: 0 },
      { x: 3, y: 1 },
      { x: 2, y: 1 },
    ],
    holes: [],
    position: { x: 0, y: 0, z: 0 },
    rotation: { x: 0, y: 0, z: 0 },
    normalWorld: { x: 0, y: 0, z: 1 },
  },
});

const axis = { sketchId: 1, shapeIdx: 4 };

describe("revolveItem", () => {
  it("revolves a profile 360° into a washer ring (outer R=3)", async () => {
    const result = await revolveItem({
      source: source(),
      axis,
      angleRad: 2 * Math.PI,
      prismSides: 0,
      allItems: [sketch()],
      printPrecision: 0.05,
    });
    expect(result).toBeTruthy();
    const [ex, ey, ez] = extents(result.geometryData.positions);
    // Square x:[2,3] revolved about x=0 → ring spanning ±3 in X and Z, height 1.
    expect(ex).toBeCloseTo(6, 1);
    expect(ez).toBeCloseTo(6, 1);
    expect(ey).toBeCloseTo(1, 2);
  });

  it("prism mode produces a faceted (lower-poly) solid", async () => {
    const smooth = await revolveItem({
      source: source(),
      axis,
      angleRad: 2 * Math.PI,
      prismSides: 0,
      allItems: [sketch()],
      printPrecision: 0.05,
    });
    const prism = await revolveItem({
      source: source(),
      axis,
      angleRad: 2 * Math.PI,
      prismSides: 6,
      allItems: [sketch()],
      printPrecision: 0.05,
    });
    expect(prism).toBeTruthy();
    const smoothTris = smooth.geometryData.indices.length / 3;
    const prismTris = prism.geometryData.indices.length / 3;
    // A 6-sided faceted ring is far lower-poly than the smooth surface.
    expect(prismTris).toBeLessThan(smoothTris / 2);
    // Across-corners spans the full 6; across-flats of a hexagon (R=3) ≈ 5.196.
    const [ex, , ez] = extents(prism.geometryData.positions);
    expect(Math.max(ex, ez)).toBeCloseTo(6, 1);
    expect(Math.min(ex, ez)).toBeCloseTo(5.196, 1);
  });

  it("makes a helical coil when an offset per rotation is set", async () => {
    const coil = await revolveItem({
      source: source(),
      axis,
      angleRad: 3 * 2 * Math.PI, // 3 full turns
      prismSides: 0,
      offsetPerRotation: 2, // advance 2 along the Y axis per turn
      allItems: [sketch()],
      printPrecision: 0.05,
    });
    expect(coil).toBeTruthy();
    const [, ey] = extents(coil.geometryData.positions);
    // 3 turns × 2 advance = 6 along the axis, plus the profile's own height 1.
    expect(ey).toBeCloseTo(7, 0);
  });

  it("accepts an axis line from a different (coplanar) sketch", async () => {
    // Sketch 2 is offset +5 in X; its local line (-5,0)-(-5,1) sits on the world
    // Y axis — the same axis as the same-sketch case, just sourced elsewhere.
    const sketch2 = {
      id: 2,
      type: "sketch",
      position: { x: 5, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0 },
      shapes: [{ type: "line", x1: -5, y1: 0, x2: -5, y2: 1 }],
    };
    const result = await revolveItem({
      source: source(),
      axis: { sketchId: 2, shapeIdx: 0 },
      angleRad: 2 * Math.PI,
      prismSides: 0,
      allItems: [sketch(), sketch2],
      printPrecision: 0.05,
    });
    expect(result).toBeTruthy();
    const [ex, ey, ez] = extents(result.geometryData.positions);
    expect(ex).toBeCloseTo(6, 1);
    expect(ez).toBeCloseTo(6, 1);
    expect(ey).toBeCloseTo(1, 2);
  });

  it("throws when the axis line is missing", async () => {
    await expect(
      revolveItem({
        source: source(),
        axis: { sketchId: 1, shapeIdx: 99 },
        angleRad: 2 * Math.PI,
        prismSides: 0,
        allItems: [sketch()],
        printPrecision: 0.05,
      }),
    ).rejects.toThrow();
  });
});

// A profile edge drawn on its axis is only as exact as the sketch solver
// leaves it, and OCC refuses a profile that crosses its axis by any amount.
// The chess queen's left edge, re-solved after its variables changed, crossed
// a 4e-6-tilted axis by 3.9e-6 at the top, and every recalculation refused
// it.  These call the addon directly, the code both OCC paths share, and
// measure volume, which tells an exact arc from the segments it can fall back
// to.
describe("a profile drawn on its axis", () => {
  const FULL = 2 * Math.PI;
  const revolve = (pts, ax, runs = null) =>
    occ.shapeVolume(
      occ.makeRevolve(
        new Float64Array(pts.flat()),
        [],
        0,
        0,
        ax[0],
        ax[1],
        0,
        ax[2],
        ax[3],
        0,
        FULL,
        0,
        0,
        runs,
        [],
      ),
    );
  // A 2 x 3 rectangle against the y axis, its left edge `dx` off it at the top.
  const block = (dx) => [
    [0, 0],
    [2, 0],
    [2, 3],
    [dx, 3],
  ];
  // An arc of the circle centred (cx, 0), radius r, from its lower crossing
  // of x = 0 round to its upper one, closed by the axis; each end moved by
  // `nudge` in x.  Returns the polygon and the arc as a packed curve run.
  const arcProfile = (cx, r, nudge, n = 16) => {
    const y = Math.sqrt(r * r - cx * cx);
    const a0 = Math.atan2(-y, -cx);
    const a1 = Math.atan2(y, -cx);
    const pts = [];
    for (let k = 0; k <= n; k++) {
      const a = a0 + ((a1 - a0) * k) / n;
      pts.push([cx + r * Math.cos(a), r * Math.sin(a)]);
    }
    pts[0][0] += nudge;
    pts[n][0] += nudge;
    const runs = new Float64Array(11);
    runs.set([0, n, 1, cx, 0, r]);
    return { pts, runs };
  };

  it("revolves when solver noise puts the edge a hair across the axis", () => {
    const clean = revolve(block(0), [0, -1, 0, 4]);
    // The tilted axis sits about 1e-6 nearer the far wall, which alone
    // changes the volume by about 2e-5.
    const v = revolve(block(-3.9e-6), [0, -1, 4.1e-6, 10]);
    expect(Math.abs(v - clean), `${v} against ${clean}`).toBeLessThan(1e-4);
  });

  it("keeps an arc that ends on the axis exact", () => {
    // A semicircle: a sphere of radius 1.
    const semi = arcProfile(0, 1, -3e-6);
    const sphere = revolve(semi.pts, [0, -2, 0, 2], semi.runs);
    expect(
      Math.abs(sphere - (4 / 3) * Math.PI),
      `sphere ${sphere}`,
    ).toBeLessThan(1e-5);
    // An arc meeting the axis at 60 degrees: moving its ends onto the axis
    // takes them off the circle, and without a tolerance covering that the
    // arc became straight segments, 0.785 against 0.791.
    let lens = 0;
    for (let k = 0, N = 100000; k < N; k++) {
      const x = (0.5 * (k + 0.5)) / N;
      lens += 4 * Math.PI * x * Math.sqrt(1 - (x + 0.5) ** 2) * (0.5 / N);
    }
    for (const nudge of [-3e-6, 3e-6]) {
      const cap = arcProfile(-0.5, 1, nudge);
      const v = revolve(cap.pts, [0, -2, 0, 2], cap.runs);
      expect(
        Math.abs(v - lens),
        `nudge ${nudge}: ${v} against ${lens}`,
      ).toBeLessThan(1e-5);
    }
  });

  it("still refuses a profile the axis really crosses", () => {
    expect(() => revolve(block(0), [1, -1, 1, 4])).toThrow(/axis/);
  });
});
