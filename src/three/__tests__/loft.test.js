// Loft op (native addon path via occClient).  Two square loops on parallel
// planes (sketch A at z=0, sketch B raised on a plane 4 up) loft to a tapered
// solid; profiles re-derive live from their sketches.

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
import { loftItem } from "../occClient.js";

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

// Sketch A (id 1): a 2×2 square on the XY plane at z=0.
const sketchA = () => ({
  id: 1,
  type: "sketch",
  position: { x: 0, y: 0, z: 0 },
  rotation: { x: 0, y: 0, z: 0 },
  shapes: [
    { type: "line", x1: -1, y1: -1, x2: 1, y2: -1 },
    { type: "line", x1: 1, y1: -1, x2: 1, y2: 1 },
    { type: "line", x1: 1, y1: 1, x2: -1, y2: 1 },
    { type: "line", x1: -1, y1: 1, x2: -1, y2: -1 },
  ],
});

// Sketch B (id 2): a 1×1 square on a plane raised to z=4 (parallel to A).
const sketchB = () => ({
  id: 2,
  type: "sketch",
  position: { x: 0, y: 0, z: 4 },
  rotation: { x: 0, y: 0, z: 0 },
  shapes: [
    { type: "line", x1: -0.5, y1: -0.5, x2: 0.5, y2: -0.5 },
    { type: "line", x1: 0.5, y1: -0.5, x2: 0.5, y2: 0.5 },
    { type: "line", x1: 0.5, y1: 0.5, x2: -0.5, y2: 0.5 },
    { type: "line", x1: -0.5, y1: 0.5, x2: -0.5, y2: -0.5 },
  ],
});

const sourceFor = (sketchId, half, z) => ({
  type: "extrude",
  depth: 0,
  position: { x: 0, y: 0, z },
  rotation: { x: 0, y: 0, z: 0 },
  profile: {
    sketchId,
    profileCentroid: { x: 0, y: 0 },
    polygon2D: [
      { x: -half, y: -half },
      { x: half, y: -half },
      { x: half, y: half },
      { x: -half, y: half },
    ],
    holes: [],
    position: { x: 0, y: 0, z },
    rotation: { x: 0, y: 0, z: 0 },
    normalWorld: { x: 0, y: 0, z: 1 },
  },
});

describe("loftItem", () => {
  it("lofts a solid between two parallel square loops", async () => {
    const result = await loftItem({
      profileSource: sourceFor(1, 1, 0),
      secondProfileSource: sourceFor(2, 0.5, 4),
      allItems: [sketchA(), sketchB()],
      printPrecision: 0.05,
    });
    expect(result).toBeTruthy();
    const [ex, ey, ez] = extents(result.geometryData.positions);
    // The 2×2 base dominates X/Y; the loft spans z=0..4.
    expect(ex).toBeCloseTo(2, 1);
    expect(ey).toBeCloseTo(2, 1);
    expect(ez).toBeCloseTo(4, 1);
    expect(result.position).toBeTruthy();
    expect(result.centerOffset).toBeTruthy();
  });

  it("throws when a profile has no valid loop", async () => {
    // A source whose sketch is gone AND whose stored polygon is degenerate has
    // no loop to loft — loftArgs returns null and the op rejects.
    const empty = sourceFor(99, 0.5, 4);
    empty.profile.polygon2D = [{ x: 0, y: 0 }];
    await expect(
      loftItem({
        profileSource: sourceFor(1, 1, 0),
        secondProfileSource: empty,
        allItems: [sketchA()],
        printPrecision: 0.05,
      }),
    ).rejects.toThrow();
  });
});

const meshVolume = ({ positions: p, indices: idx }) => {
  let v = 0;
  for (let t = 0; t < idx.length; t += 3) {
    const [a, b, c] = [idx[t] * 3, idx[t + 1] * 3, idx[t + 2] * 3];
    v +=
      (p[a] * (p[b + 1] * p[c + 2] - p[b + 2] * p[c + 1]) -
        p[a + 1] * (p[b] * p[c + 2] - p[b + 2] * p[c]) +
        p[a + 2] * (p[b] * p[c + 1] - p[b + 1] * p[c])) /
      6;
  }
  return Math.abs(v);
};

const square = (cx, cy, half) => [
  { x: cx - half, y: cy - half },
  { x: cx + half, y: cy - half },
  { x: cx + half, y: cy + half },
  { x: cx - half, y: cy + half },
];

// A stored section with no sketch to re-derive it from, so its holes stay in
// the order given.
const holedSource = (z, holes) => {
  const src = sourceFor(98, 2, z);
  src.profile.polygon2D = square(0, 0, 2);
  src.profile.holes = holes;
  return src;
};

describe("a loft between holed sections", () => {
  // A duct or a sleeve is a loft of rings: lofting only the outlines filled
  // the bore, and a Fusion loft of a ring imported as a solid block.
  it("keeps each hole, paired by where it sits rather than by its order", async () => {
    const left = square(-1, 0, 0.5);
    const right = square(1, 0, 0.5);
    const result = await loftItem({
      profileSource: holedSource(0, [left, right]),
      // Listed the other way round: paired by order, the two bores would
      // cross each other through the middle of the duct.
      secondProfileSource: holedSource(3, [right, left]),
      allItems: [],
      printPrecision: 0.05,
    });
    const volume = meshVolume(result.geometryData);
    // A 4 x 4 block 3 tall less two straight 1 x 1 bores.
    expect(volume, `loft volume ${volume}`).toBeCloseTo((16 - 2) * 3, 3);
  });

  it("lofts only the outlines when the sections have different numbers of holes", async () => {
    const result = await loftItem({
      profileSource: holedSource(0, [square(0, 0, 0.5)]),
      secondProfileSource: holedSource(3, []),
      allItems: [],
      printPrecision: 0.05,
    });
    const volume = meshVolume(result.geometryData);
    expect(volume, `loft volume ${volume}`).toBeCloseTo(16 * 3, 3);
  });
});
