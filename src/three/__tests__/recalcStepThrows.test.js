// A step whose input can no longer be built must settle as a failed step, not
// abort the recalculation.  A Boolean rebuilds its inputs from their recipes,
// and a revolve that OCC now refuses ("the axis may cross the profile") threw
// straight through regenerateBoolean and out of recalculateTimeline: the
// progress dialog stayed up, and nothing after the step was saved.  The chess
// queen's e2e document did this on every Recalculate, in occOps and in the
// app's bridge alike.  Here the revolve's axis really does cross its profile,
// so it fails whatever becomes of that particular refusal.
import { describe, it, expect, vi } from "vitest";

const placed = { x: 0, y: 0, z: 0 };
const item = (fields) => ({
  parentId: null,
  children: [],
  rotation: { ...placed },
  scale: { x: 1, y: 1, z: 1 },
  material: { color: "#cccccc", metalness: 0.3, roughness: 0.5, opacity: 1 },
  ...fields,
});
const create = (id, it, extra = {}) => ({
  id,
  label: "Added",
  itemId: it.id,
  instruction: { type: "create", item: it },
  hiddenIds: [],
  ...extra,
});
const line = (x1, y1, x2, y2) => ({ type: "line", x1, y1, x2, y2 });
const rect = [
  { x: 0, y: 0 },
  { x: 2, y: 0 },
  { x: 2, y: 3 },
  { x: 0, y: 3 },
];

// A 2 x 3 rectangle revolved about a line through its middle, fused with a
// sphere.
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
        shapes: rect.map((p, k) => {
          const q = rect[(k + 1) % rect.length];
          return line(p.x, p.y, q.x, q.y);
        }),
        constraints: [],
      }),
    ),
    create(
      2,
      item({
        id: 402,
        type: "sketch",
        name: "Axis",
        position: { ...placed },
        shapes: [line(1, -1, 1, 4)],
        constraints: [],
      }),
    ),
    create(
      3,
      item({
        id: 401,
        type: "csg",
        name: "Revolve",
        position: { x: 0, y: 1.5, z: 0 },
        regenerator: {
          kind: "revolve",
          source: {
            type: "extrude",
            depth: 0,
            position: { ...placed },
            rotation: { ...placed },
            profile: {
              sketchId: 400,
              profileCentroid: { x: 1, y: 1.5 },
              polygon2D: rect,
              holes: [],
              position: { ...placed },
              rotation: { ...placed },
              normalWorld: { x: 0, y: 0, z: 1 },
            },
          },
          axis: { sketchId: 402, shapeIdx: 0 },
          angleRad: 2 * Math.PI,
          prismSides: 0,
          offsetPerRotation: 0,
          regeneratedAt: "dirty",
        },
      }),
    ),
    create(
      4,
      item({
        id: 410,
        type: "sphere",
        name: "Ball",
        position: { x: 0, y: 3, z: 0 },
        dimensions: { radius: 0.9 },
      }),
    ),
    create(
      5,
      item({
        id: 411,
        type: "csg",
        name: "Union",
        position: { x: 0, y: 1.5, z: 0 },
        regenerator: {
          kind: "boolean",
          op: "union",
          inputIds: [401, 410],
          originalCenter: { x: 0, y: 1.5, z: 0 },
          regeneratedAt: "dirty",
        },
      }),
      { hiddenIds: [401, 410] },
    ),
  ],
});

// Recalculate the document from scratch through whichever OCC path occClient
// picked as it loaded; returns what each failing step settled as.
async function recalcOnce() {
  const { useStore } = await import("../../store");
  const { recalculateTimeline } = await import("../regenerateOrchestrator.js");
  const { clearSolids } = await import("../solidCache.js");
  useStore.getState().loadDocument(doc());
  clearSolids();
  useStore.setState({ activeHistoryId: null });
  const warn = console.warn;
  const log = console.log;
  console.warn = () => {};
  console.log = () => {};
  let error = null;
  try {
    await recalculateTimeline(true);
  } catch (err) {
    error = err.message;
  } finally {
    console.warn = warn;
    console.log = log;
  }
  const st = useStore.getState();
  const regenOf = (entryId) =>
    st.history.find((e) => e.id === entryId).instruction.item.regenerator;
  return {
    error,
    progress: st.regenProgress,
    revolve: regenOf(3),
    union: regenOf(5),
  };
}

describe("a step whose input can't be rebuilt", () => {
  it("settles as failed, in occOps and in the app's bridge", async () => {
    const { ensureOcc } = await import("../occ/init.js");
    await ensureOcc();
    const inProcess = await recalcOnce();
    vi.resetModules();
    await import("./bridgeShim.js");
    const bridge = await recalcOnce();
    delete globalThis.window;
    for (const [path, r] of [
      ["occOps", inProcess],
      ["bridge", bridge],
    ]) {
      expect(r.error, `${path}: the recalc threw "${r.error}"`).toBeNull();
      expect(r.progress, `${path}: the progress dialog was left up`).toBeNull();
      // The revolve itself fails and says so, as it always did.
      expect(r.revolve.regenFailed, `${path}: revolve`).toBe(true);
      // The union built on it can't be built either: flagged, and settled at
      // the resolution rather than left dirty to fail again on every pass.
      expect(r.union.regenFailed, `${path}: union`).toBe(true);
      expect(r.union.regeneratedAt, `${path}: union`).not.toBe("dirty");
    }
  }, 120000);
});
