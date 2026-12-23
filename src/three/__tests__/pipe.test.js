// Pipe op (native addon path via occClient).  A small square profile (sketch A)
// is swept along a path polyline (sketch B); the path is re-derived live from
// the sketch's connected lines and mapped onto its world plane.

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

import { ensureOcc } from "../occ/init.js";
import { pipeItem } from "../occClient.js";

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

// Profile sketch (id 1): a 0.6×0.6 square (4 lines = the loop).
const profileSketch = () => ({
  id: 1,
  type: "sketch",
  position: { x: 0, y: 0, z: 0 },
  rotation: { x: 0, y: 0, z: 0 },
  shapes: [
    { type: "line", x1: -0.3, y1: -0.3, x2: 0.3, y2: -0.3 },
    { type: "line", x1: 0.3, y1: -0.3, x2: 0.3, y2: 0.3 },
    { type: "line", x1: 0.3, y1: 0.3, x2: -0.3, y2: 0.3 },
    { type: "line", x1: -0.3, y1: 0.3, x2: -0.3, y2: -0.3 },
  ],
});

const profileSource = () => ({
  type: "extrude",
  depth: 0,
  position: { x: 0, y: 0, z: 0 },
  rotation: { x: 0, y: 0, z: 0 },
  profile: {
    sketchId: 1,
    profileCentroid: { x: 0, y: 0 },
    polygon2D: [
      { x: -0.3, y: -0.3 },
      { x: 0.3, y: -0.3 },
      { x: 0.3, y: 0.3 },
      { x: -0.3, y: 0.3 },
    ],
    holes: [],
    position: { x: 0, y: 0, z: 0 },
    rotation: { x: 0, y: 0, z: 0 },
    normalWorld: { x: 0, y: 0, z: 1 },
  },
});

// Path sketch (id 2), in-plane (no rotation): a straight 5-long path, or an L.
const pathSketch = (shapes) => ({
  id: 2,
  type: "sketch",
  position: { x: 0, y: 0, z: 0 },
  rotation: { x: 0, y: 0, z: 0 },
  shapes,
});

describe("pipeItem", () => {
  it("sweeps a profile along a straight path", async () => {
    const result = await pipeItem({
      profileSource: profileSource(),
      pathRef: { sketchId: 2, shapeIdx: 0 },
      allItems: [
        profileSketch(),
        pathSketch([{ type: "line", x1: 0, y1: 0, x2: 0, y2: 5 }]),
      ],
      printPrecision: 0.05,
    });
    expect(result).toBeTruthy();
    const [ex, ey, ez] = extents(result.geometryData.positions);
    // 0.6 cross-section swept 5 along the path → a 0.6 × 5 × 0.6 tube.
    expect(ey).toBeCloseTo(5, 1);
    expect(Math.max(ex, ez)).toBeCloseTo(0.6, 1);
  });

  it("follows a connected multi-segment (L) path", async () => {
    const result = await pipeItem({
      profileSource: profileSource(),
      pathRef: { sketchId: 2, shapeIdx: 0 },
      allItems: [
        profileSketch(),
        pathSketch([
          { type: "line", x1: 0, y1: 0, x2: 0, y2: 3 },
          { type: "line", x1: 0, y1: 3, x2: 2, y2: 3 },
        ]),
      ],
      printPrecision: 0.05,
    });
    expect(result).toBeTruthy();
    const [ex, ey] = extents(result.geometryData.positions);
    // Up 3 then across 2 → spans ~3 in Y and ~2 in X (plus the section width).
    expect(ey).toBeCloseTo(3, 0);
    expect(ex).toBeGreaterThan(2);
    // Built in world, so position equals the world bbox centre.
    expect(result.position).toBeTruthy();
    expect(result.centerOffset).toBeTruthy();
  });

  it("sweeps along a bezier-curve path", async () => {
    // A cubic bezier from (0,0) up and over to (4,4), bowing through +X.
    const result = await pipeItem({
      profileSource: profileSource(),
      pathRef: { sketchId: 2, shapeIdx: 0 },
      allItems: [
        profileSketch(),
        pathSketch([
          {
            type: "bezier",
            p0: { x: 0, y: 0 },
            p1: { x: 4, y: 0 },
            p2: { x: 4, y: 4 },
            p3: { x: 4, y: 4 },
          },
        ]),
      ],
      printPrecision: 0.05,
    });
    expect(result).toBeTruthy();
    const [ex, ey] = extents(result.geometryData.positions);
    // The curve spans ~4 in both X and Y; the tube follows it (well past a
    // straight chord, which would be the section width only in one axis).
    expect(ex).toBeGreaterThan(3);
    expect(ey).toBeGreaterThan(3);
  });

  it("twists the profile along a straight sweep", async () => {
    // A 1.0 × 0.4 rectangle twisted one full turn sweeps a ~1.0 envelope in
    // BOTH cross-section axes (un-twisted it's only ~0.4 in one).
    const rectSketch = {
      id: 1,
      type: "sketch",
      position: { x: 0, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0 },
      shapes: [
        { type: "line", x1: -0.5, y1: -0.2, x2: 0.5, y2: -0.2 },
        { type: "line", x1: 0.5, y1: -0.2, x2: 0.5, y2: 0.2 },
        { type: "line", x1: 0.5, y1: 0.2, x2: -0.5, y2: 0.2 },
        { type: "line", x1: -0.5, y1: 0.2, x2: -0.5, y2: -0.2 },
      ],
    };
    const rectSource = {
      type: "extrude",
      depth: 0,
      position: { x: 0, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0 },
      profile: {
        sketchId: 1,
        profileCentroid: { x: 0, y: 0 },
        polygon2D: [
          { x: -0.5, y: -0.2 },
          { x: 0.5, y: -0.2 },
          { x: 0.5, y: 0.2 },
          { x: -0.5, y: 0.2 },
        ],
        holes: [],
        position: { x: 0, y: 0, z: 0 },
        rotation: { x: 0, y: 0, z: 0 },
        normalWorld: { x: 0, y: 0, z: 1 },
      },
    };
    const result = await pipeItem({
      profileSource: rectSource,
      pathRef: { sketchId: 2, shapeIdx: 0 },
      twistTurns: 1,
      allItems: [
        rectSketch,
        pathSketch([{ type: "line", x1: 0, y1: 0, x2: 0, y2: 5 }]),
      ],
      printPrecision: 0.05,
    });
    expect(result).toBeTruthy();
    const [ex, ey, ez] = extents(result.geometryData.positions);
    expect(ey).toBeCloseTo(5, 1);
    expect(Math.min(ex, ez)).toBeGreaterThan(0.8);
  });

  it("auto-rotates the section along a bezier path", async () => {
    const result = await pipeItem({
      profileSource: profileSource(),
      pathRef: { sketchId: 2, shapeIdx: 0 },
      autoRotate: true,
      allItems: [
        profileSketch(),
        pathSketch([
          {
            type: "bezier",
            p0: { x: 0, y: 0 },
            p1: { x: 4, y: 0 },
            p2: { x: 4, y: 4 },
            p3: { x: 4, y: 4 },
          },
        ]),
      ],
      printPrecision: 0.05,
    });
    expect(result).toBeTruthy();
  });

  it("subdivides a bezier path more finely at print precision", async () => {
    const bezier = pathSketch([
      {
        type: "bezier",
        p0: { x: 0, y: 0 },
        p1: { x: 4, y: 0 },
        p2: { x: 4, y: 4 },
        p3: { x: 4, y: 4 },
      },
    ]);
    const run = (printPrecision) =>
      pipeItem({
        profileSource: profileSource(),
        pathRef: { sketchId: 2, shapeIdx: 0 },
        allItems: [profileSketch(), bezier],
        printPrecision,
      });
    // preview (null → coarse path) vs print (fine path); the swept tube along a
    // curved path should gain vertices when the path resolution increases.
    const coarse = await run(null);
    const fine = await run(0.01);
    expect(fine.geometryData.positions.length).toBeGreaterThan(
      coarse.geometryData.positions.length,
    );
  });

  // Fusion's Sweep leaves its profile where its sketch has it and carries
  // it along the path from there; the Pipe tool moves the profile to the
  // path's start, square to it.  A 0.6 square standing 1 outside the top of
  // a stadium-shaped loop (two 6-long sides, ends of radius 5), swept in
  // place, makes a loop of section 0.6 x 0.6 round a centre line 1 further
  // out: 18.6 by 12.6, 0.36 x (12 + 2 pi 6) cm3, from wherever the path
  // starts.  Moved to the path's start, as the Pipe tool does, it would be
  // 16.6 by 10.6.
  describe("in place", () => {
    const quarter = Math.PI / 2;
    const at = { x: 0, y: 0, z: 6 };
    const turned = { x: 0, y: quarter, z: 0 };
    const placedSource = () => {
      const src = profileSource();
      return {
        ...src,
        position: at,
        rotation: turned,
        // With exact curves the ring path reaches OCC as a circle.  As a
        // polyline OCC's pipe carries the section along each straight piece
        // without turning it (the Pipe tool's plain mode does the same),
        // which no sweep in place can use.
        profile: {
          ...src.profile,
          position: at,
          rotation: turned,
          curves2D: { outer: [], holes: [] },
        },
      };
    };
    const placedSketch = () => ({
      ...profileSketch(),
      position: at,
      rotation: turned,
    });
    // A sketch on the XZ plane: its y runs along world z.
    const ringSketch = (shapes) => ({
      ...pathSketch(shapes),
      rotation: { x: quarter, y: 0, z: 0 },
    });
    const meshVolume = ({ positions: p, indices: ix }) => {
      let v = 0;
      for (let i = 0; i < ix.length; i += 3) {
        const [a, b, c] = [ix[i], ix[i + 1], ix[i + 2]].map((k) => 3 * k);
        v +=
          p[a] * (p[b + 1] * p[c + 2] - p[b + 2] * p[c + 1]) -
          p[a + 1] * (p[b] * p[c + 2] - p[b + 2] * p[c]) +
          p[a + 2] * (p[b] * p[c + 1] - p[b + 1] * p[c]);
      }
      return Math.abs(v / 6);
    };

    it("sweeps a profile in place round a closed path, wherever the path starts", async () => {
      const half = Math.PI / 2;
      const stadium = [
        { type: "line", x1: -3, y1: 5, x2: 3, y2: 5 },
        { type: "arc", cx: 3, cy: 0, r: 5, startAngle: -half, endAngle: half },
        { type: "line", x1: 3, y1: -5, x2: -3, y2: -5 },
        {
          type: "arc",
          cx: -3,
          cy: 0,
          r: 5,
          startAngle: half,
          endAngle: 3 * half,
        },
      ];
      const result = await pipeItem({
        profileSource: placedSource(),
        // The bottom side: the path starts across the loop from the profile.
        // (OCC finds where the profile sits along it; a re-ordering of the
        // path to start there was tried first and changed nothing.)
        pathRef: { sketchId: 2, shapeIdx: 2 },
        inPlace: true,
        allItems: [placedSketch(), ringSketch(stadium)],
        printPrecision: 0.01,
      });
      const [ex, ey, ez] = extents(result.geometryData.positions);
      expect([ex, ey, ez].map((v) => +v.toFixed(2))).toEqual([18.6, 0.6, 12.6]);
      const volume = meshVolume(result.geometryData);
      expect(volume, `volume ${volume}`).toBeCloseTo(
        0.36 * (12 + 2 * Math.PI * 6),
        1,
      );
    });

    // Beside an open path, drawn from its far end towards the profile, the
    // square stays 1 to the side, swept up 5 from where it is.
    it("keeps a profile beside an open path where its sketch has it", async () => {
      const src = profileSource();
      const beside = { x: 1, y: 0, z: 0 };
      const result = await pipeItem({
        profileSource: {
          ...src,
          position: beside,
          profile: {
            ...src.profile,
            position: beside,
            curves2D: { outer: [], holes: [] },
          },
        },
        pathRef: { sketchId: 2, shapeIdx: 0 },
        inPlace: true,
        allItems: [
          { ...profileSketch(), position: beside },
          ringSketch([{ type: "line", x1: 0, y1: 5, x2: 0, y2: 0 }]),
        ],
        printPrecision: 0.05,
      });
      const { positions } = result.geometryData;
      const at = [result.position.x, result.position.y, result.position.z];
      const lo = [Infinity, Infinity, Infinity];
      const hi = [-Infinity, -Infinity, -Infinity];
      for (let i = 0; i < positions.length; i += 3)
        for (let k = 0; k < 3; k++) {
          lo[k] = Math.min(lo[k], positions[i + k] + at[k]);
          hi[k] = Math.max(hi[k], positions[i + k] + at[k]);
        }
      // x 0.7 to 1.3 (moved onto the path it would be -0.3 to 0.3), z 0 to 5.
      expect([lo[0], hi[0], lo[2], hi[2]].map((v) => +v.toFixed(6))).toEqual([
        0.7, 1.3, 0, 5,
      ]);
    });
  });

  it("throws when the path sketch is missing", async () => {
    await expect(
      pipeItem({
        profileSource: profileSource(),
        pathRef: { sketchId: 99, shapeIdx: 0 },
        allItems: [profileSketch()],
        printPrecision: 0.05,
      }),
    ).rejects.toThrow();
  });
});
