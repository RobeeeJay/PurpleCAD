// Editing a Plane carries the sketches drawn on it, and the bodies made from
// them, through the real store and a full recalculation.  Each sketch and
// extrude keeps a COPY of the frame it was made in, so before this an edited
// plane moved alone and left its sketch and extrude where they were.
import { describe, it, expect, beforeAll } from "vitest";
import { createRequire } from "module";
import * as THREE from "three";
import { ensureOcc } from "../occ/init.js";
import { useStore } from "../../store";
import { buildItemShapeLocal } from "../occOps.js";
import { buildBrushTransform } from "../csgUtils.js";
import { extrudeProfile, sketchRegions } from "../../api/profiles.js";
import {
  buildExtrudeDef,
  runExtrudeUnion,
} from "../cameraControls/extrudeBoolean.js";
import { recalculateTimeline } from "../regenerateOrchestrator.js";
import { commitShell } from "../cameraControls/shell.js";
import { commitSimplify } from "../cameraControls/simplify.js";
import { activePrecision } from "../resolution.js";

const occ = createRequire(import.meta.url)(
  "../../../native/occ-addon/build/Release/occ_addon.node",
);

beforeAll(async () => {
  await ensureOcc();
}, 60000);

const line = (x1, y1, x2, y2) => ({ type: "line", x1, y1, x2, y2 });
const state = () => useStore.getState();
const item = (id) => state().items.find((i) => i.id === id);
const stepOf = (id) =>
  state().history.find((h) => h.instruction?.item?.id === id);

// A ground plane at height 1 (internal y) and a 2 x 1 rectangle sketched on
// it where it was clicked.  Ids: plane 1, sketch 2.
function planeAndSketch() {
  state().newDocument();
  const ground = { x: -Math.PI / 2, y: 0, z: 0 };
  state().addItem({
    id: 1,
    name: "Plane 1",
    type: "plane",
    children: [],
    position: { x: 0, y: 1, z: 0 },
    rotation: ground,
    scale: { x: 1, y: 1, z: 1 },
  });
  // As a click on the plane places it: the hit point, square to the normal.
  const q = new THREE.Quaternion().setFromUnitVectors(
    new THREE.Vector3(0, 0, 1),
    new THREE.Vector3(0, 1, 0),
  );
  const e = new THREE.Euler().setFromQuaternion(q);
  state().addItem({
    id: 2,
    name: "Sketch 2",
    type: "sketch",
    children: [],
    position: { x: 0.5, y: 1, z: -0.5 },
    rotation: { x: e.x, y: e.y, z: e.z },
    scale: { x: 1, y: 1, z: 1 },
    hostSolidId: 1,
    shapes: [
      line(0, 0, 2, 0),
      line(2, 0, 2, 1),
      line(2, 1, 0, 1),
      line(0, 1, 0, 0),
    ],
    constraints: [],
  });
}

// An extrude 0.5 deep from the sketch, then moved 3 along x.  Id 3.
function build() {
  planeAndSketch();
  const sketch = item(2);
  const profile = extrudeProfile(sketch, sketchRegions(sketch)[0]);
  state().addItem(buildExtrudeDef(profile, 0.5, false, 0, 3));
  state().selectItem(null);
  const moved = { ...item(3).position };
  moved.x += 3;
  useStore.setState({
    items: state().items.map((i) =>
      i.id === 3 ? { ...i, position: moved } : i,
    ),
  });
  state().recordTransformHistory(3, "Moved");
}

// The extrude's world bounds, as OCC builds and places it.
function worldBounds(id) {
  const items = state().items;
  const it = items.find((i) => i.id === id);
  const t = buildBrushTransform(it);
  const placed = occ.transformShape(
    buildItemShapeLocal(it, items, null),
    t.position.x,
    t.position.y,
    t.position.z,
    t.rotation.x,
    t.rotation.y,
    t.rotation.z,
  );
  const p = occ.tessellate(placed, 0.01).positions;
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let k = 0; k < p.length; k++) {
    min[k % 3] = Math.min(min[k % 3], p[k]);
    max[k % 3] = Math.max(max[k % 3], p[k]);
  }
  return { min, max };
}

const shell = async (thicknessMm) =>
  expect(
    await commitShell({
      item: item(3),
      items: state().items,
      thicknessMm,
      printPrecision: activePrecision(),
    }),
  ).toBe(true);

// The Edit lands on the plane's step; the sketch and extrude come after it.
const editPlane = (patch) => {
  state().updateCreatedEntry(stepOf(1).id, { item: patch });
  state().restoreToHistory(state().history.at(-1).id);
};

describe("editing a Plane", () => {
  it("raises the sketch on it and the moved extrude made from that", async () => {
    build();
    const before = worldBounds(3);
    editPlane({ position: { x: 0, y: 3, z: 0 } });
    await recalculateTimeline(true);
    expect(item(2).position.y, "sketch height").toBeCloseTo(3, 9);
    const after = worldBounds(3);
    for (const k of [0, 1, 2]) {
      const rise = k === 1 ? 2 : 0;
      expect(after.min[k] - before.min[k], `min along ${k}`).toBeCloseTo(
        rise,
        6,
      );
      expect(after.max[k] - before.max[k], `max along ${k}`).toBeCloseTo(
        rise,
        6,
      );
    }
    // The move after it is kept: 3 along x from where the extrude now is.
    expect(after.min[0]).toBeCloseTo(3.5, 6);
  }, 120000);

  // Stood up on its x axis, the plane turns everything on it about the
  // plane's origin: the 0.5 prism that rose from the ground now runs along z.
  it("turns them with it when the plane is turned", async () => {
    build();
    editPlane({ rotation: { x: 0, y: 0, z: 0 } });
    await recalculateTimeline(true);
    const n = stepOf(3).instruction.item.profile.normalWorld;
    expect([n.x, n.y, n.z].map((v) => +v.toFixed(9))).toEqual([0, 0, 1]);
    const { min, max } = worldBounds(3);
    expect(max[2] - min[2], "depth now along z").toBeCloseTo(0.5, 6);
    expect(max[1] - min[1], "the sketch's 1 now along y").toBeCloseTo(1, 6);
    expect(min[2], "rising from the plane, z = 0").toBeCloseTo(0, 6);
  }, 120000);

  // A step built on the extrude rebuilds on the moved one: the Shell's
  // frozen source is relinked, and its position re-anchored to it.
  it("carries a step made from the extrude too", async () => {
    build();
    await shell(1);
    const before = worldBounds(3);
    editPlane({ position: { x: 0, y: 3, z: 0 } });
    await recalculateTimeline(true);
    expect(item(3).regenerator.kind).toBe("shell");
    const after = worldBounds(3);
    for (const k of [0, 1, 2]) {
      const rise = k === 1 ? 2 : 0;
      expect(after.min[k] - before.min[k], `min along ${k}`).toBeCloseTo(
        rise,
        6,
      );
      expect(after.max[k] - before.max[k], `max along ${k}`).toBeCloseTo(
        rise,
        6,
      );
    }
  }, 120000);

  // Turned, the shell must turn with the extrude under it.  Its stored
  // position is the box's centre; shifting that by how far the extrude's
  // origin moved leaves it where the unturned box's centre would be.
  it("turns a step made from the extrude with it", async () => {
    build();
    editPlane({ rotation: { x: 0, y: 0, z: 0 } });
    await recalculateTimeline(true);
    const plain = worldBounds(3);

    build();
    await shell(1);
    editPlane({ rotation: { x: 0, y: 0, z: 0 } });
    await recalculateTimeline(true);
    const shelled = worldBounds(3);
    for (const k of [0, 1, 2]) {
      expect(shelled.min[k], `min along ${k}`).toBeCloseTo(plain.min[k], 6);
      expect(shelled.max[k], `max along ${k}`).toBeCloseTo(plain.max[k], 6);
    }
  }, 240000);

  // The Simplify keeps a copy of the shell's result, which names no sketch:
  // it is taken again from the moved steps before it.
  it("carries a chain of steps made from the extrude", async () => {
    build();
    await shell(1);
    expect(
      await commitSimplify({
        item: item(3),
        params: { mode: "deviation", toleranceMm: 0.01, targetTriangles: 0 },
        printPrecision: activePrecision(),
      }),
    ).toBe(true);
    const before = worldBounds(3);
    editPlane({ position: { x: 0, y: 3, z: 0 } });
    await recalculateTimeline(true);
    const after = worldBounds(3);
    for (const k of [0, 1, 2]) {
      const rise = k === 1 ? 2 : 0;
      expect(after.min[k] - before.min[k], `min along ${k}`).toBeCloseTo(
        rise,
        6,
      );
      expect(after.max[k] - before.max[k], `max along ${k}`).toBeCloseTo(
        rise,
        6,
      );
    }
  }, 240000);

  // A boss joined onto a body is a copy of the prism inside the union's
  // recipe: it rises with the plane, the body under it stays.
  it("carries an extrude joined onto another body", async () => {
    planeAndSketch();
    state().addItem({
      id: 3,
      name: "Cube 3",
      type: "cube",
      children: [],
      position: { x: 1.5, y: 0, z: -1 },
      rotation: { x: 0, y: 0, z: 0 },
      scale: { x: 1, y: 1, z: 1 },
    });
    const sketch = item(2);
    const def = buildExtrudeDef(
      extrudeProfile(sketch, sketchRegions(sketch)[0]),
      0.5,
      false,
      0,
      4,
    );
    await runExtrudeUnion([def], [3], 5);
    expect(item(5)?.regenerator?.kind).toBe("extrudeUnion");
    const before = worldBounds(5);
    expect(before.max[1], "the boss on the cube's top").toBeCloseTo(1.5, 6);
    editPlane({ position: { x: 0, y: 3, z: 0 } });
    await recalculateTimeline(true);
    const after = worldBounds(5);
    expect(after.max[1], "the boss raised").toBeCloseTo(3.5, 6);
    expect(after.min[1], "the cube where it was").toBeCloseTo(-1, 6);
  }, 120000);

  // Only sketches placed ON the plane follow it.
  it("leaves a sketch that was placed elsewhere", () => {
    build();
    useStore.setState({
      history: state().history.map((h) =>
        h.instruction?.item?.id === 2
          ? {
              ...h,
              instruction: {
                ...h.instruction,
                item: { ...h.instruction.item, hostSolidId: null },
              },
            }
          : h,
      ),
    });
    editPlane({ position: { x: 0, y: 3, z: 0 } });
    expect(stepOf(2).instruction.item.position.y).toBe(1);
  });
});
