// A revolved body must sit on the sketch it was spun from.  The revolve was
// built about its profile's VERTEX MEAN but placed by its AREA centroid (where
// buildBrushTransform puts every profile), so it landed off its sketch by the
// difference: 5 mm on the chess queen, 27 mm on the e2e trophy.  A triangle or
// a rectangle hides it, the two centres being the same point there, so the
// profile here is the queen's.
import { describe, it, expect, vi } from "vitest";
import { polyAreaCentroid } from "../sceneObjects/polygonUtil.js";

const placed = { x: 0, y: 0, z: 0 };
const item = (fields) => ({
  parentId: null,
  children: [],
  rotation: { ...placed },
  scale: { x: 1, y: 1, z: 1 },
  material: { color: "#cccccc", metalness: 0.3, roughness: 0.5, opacity: 1 },
  ...fields,
});
const create = (id, it) => ({
  id,
  label: "Added",
  itemId: it.id,
  instruction: { type: "create", item: it },
  hiddenIds: [],
});
const line = (x1, y1, x2, y2) => ({ type: "line", x1, y1, x2, y2 });

// The queen's profile in scene units: foot at y 0, top at 8.8, its inner edge
// on the axis x = 0.
const profile = [
  { x: 0, y: 0 },
  { x: 2, y: 0 },
  { x: 2, y: 1.2 },
  { x: 0.7, y: 2.6 },
  { x: 0.7, y: 6 },
  { x: 1.7, y: 7.4 },
  { x: 0.6, y: 8.8 },
  { x: 0, y: 8.8 },
];
const vertexMean = {
  x: profile.reduce((a, p) => a + p.x, 0) / profile.length,
  y: profile.reduce((a, p) => a + p.y, 0) / profile.length,
};
const areaCentroid = polyAreaCentroid(profile);

const doc = () => ({
  version: 1,
  activeHistoryId: null,
  variables: [],
  folders: [],
  history: [
    {
      id: 0,
      label: "Scene created",
      itemId: null,
      hiddenIds: [],
      instruction: { type: "scene_created" },
    },
    create(
      1,
      item({
        id: 400,
        type: "sketch",
        name: "Profile",
        position: { ...placed },
        shapes: profile
          .map((p, k) => {
            const q = profile[(k + 1) % profile.length];
            return line(p.x, p.y, q.x, q.y);
          })
          .concat([line(0, -1, 0, 10)]),
        constraints: [],
      }),
    ),
    create(
      2,
      item({
        id: 401,
        type: "csg",
        name: "Revolve",
        position: { ...placed },
        regenerator: {
          kind: "revolve",
          source: {
            type: "extrude",
            depth: 0,
            position: { ...placed },
            rotation: { ...placed },
            profile: {
              sketchId: 400,
              profileCentroid: vertexMean,
              polygon2D: profile,
              holes: [],
              position: { ...placed },
              rotation: { ...placed },
              normalWorld: { x: 0, y: 0, z: 1 },
            },
          },
          axis: { sketchId: 400, shapeIdx: profile.length },
          angleRad: 2 * Math.PI,
          prismSides: 0,
          offsetPerRotation: 0,
          regeneratedAt: "dirty",
        },
      }),
    ),
  ],
});

const bounds = (positions) => {
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < positions.length; i += 3)
    for (let k = 0; k < 3; k++) {
      lo[k] = Math.min(lo[k], positions[i + k]);
      hi[k] = Math.max(hi[k], positions[i + k]);
    }
  return { lo, hi, mid: lo.map((v, k) => (v + hi[k]) / 2) };
};

// Recalculate the document through whichever OCC path occClient picked, and
// measure the revolve where it is drawn.  Then make it a revolve saved before
// the fix -- its centre offset measured about the vertex mean, its position
// that far off -- and rebuild it the way a later op does.
async function measure() {
  const { useStore } = await import("../../store");
  const { recalculateTimeline } = await import("../regenerateOrchestrator.js");
  const { clearSolids } = await import("../solidCache.js");
  const { tessellateItem } = await import("../occClient.js");
  const { activePrecision } = await import("../resolution.js");
  useStore.getState().loadDocument(doc());
  clearSolids();
  useStore.setState({ activeHistoryId: null });
  const log = console.log;
  console.log = () => {};
  try {
    await recalculateTimeline(true);
  } finally {
    console.log = log;
  }
  const { items } = useStore.getState();
  const spun = items.find((i) => i.id === 401);
  const local = bounds(spun.geometryData.positions);
  const world = {
    lo: local.lo.map((v, k) => v + spun.position["xyz"[k]]),
    hi: local.hi.map((v, k) => v + spun.position["xyz"[k]]),
  };

  const shift = {
    x: areaCentroid.x - vertexMean.x,
    y: areaCentroid.y - vertexMean.y,
  };
  const { cx, cy, cz } = spun.regenerator.centerOffset;
  const { centroid: _, ...regenerator } = spun.regenerator;
  const old = {
    ...spun,
    position: {
      x: spun.position.x + shift.x,
      y: spun.position.y + shift.y,
      z: spun.position.z,
    },
    regenerator: {
      ...regenerator,
      centerOffset: { cx: cx + shift.x, cy: cy + shift.y, cz },
    },
  };
  const rebuilt = await tessellateItem({
    source: old,
    allItems: items,
    printPrecision: activePrecision(),
  });
  return {
    world,
    centroid: spun.regenerator.centroid,
    rebuiltMid: bounds(rebuilt.geometryData.positions).mid,
  };
}

describe("a revolved body", () => {
  it("sits on its sketch, and an older one rebuilds where it is drawn", async () => {
    expect(
      Math.hypot(areaCentroid.x - vertexMean.x, areaCentroid.y - vertexMean.y),
      "the profile must tell the two centres apart",
    ).toBeGreaterThan(0.3);
    const { ensureOcc } = await import("../occ/init.js");
    await ensureOcc();
    const inProcess = await measure();
    vi.resetModules();
    await import("./bridgeShim.js");
    const bridge = await measure();
    delete globalThis.window;
    for (const [path, m] of [
      ["occOps", inProcess],
      ["bridge", bridge],
    ]) {
      const at = `${path}: world ${JSON.stringify(m.world)}`;
      // Foot and top are flat faces, so these are exact; the sides are
      // tessellated, so the axis is checked to well under the 0.29 it was off.
      expect(m.world.lo[1], at).toBeCloseTo(0, 6);
      expect(m.world.hi[1], at).toBeCloseTo(8.8, 6);
      expect(Math.abs((m.world.lo[0] + m.world.hi[0]) / 2), at).toBeLessThan(
        5e-3,
      );
      expect(Math.abs((m.world.lo[2] + m.world.hi[2]) / 2), at).toBeLessThan(
        5e-3,
      );
      // Built about the area centroid, and recorded as such.
      expect(m.centroid, path).toBe("area");
      // A revolve saved before carries an offset measured about the vertex
      // mean.  A later op rebuilding it must use that centre too, or it works
      // on a body shifted from the one on screen until the revolve is rebuilt.
      const off = Math.hypot(...m.rebuiltMid);
      expect(off, `${path}: old revolve rebuilt ${m.rebuiltMid}`).toBeLessThan(
        5e-3,
      );
    }
  }, 120000);
});
