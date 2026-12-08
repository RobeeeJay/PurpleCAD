// A multi-area extrude fused into ONE object: the prism recipes are embedded in
// an `extrudeUnion` regenerator (so it's one timeline entry), it rebuilds on
// regen, and the fused body can chain into further booleans.

import { describe, it, expect, beforeAll } from "vitest";
import { createRequire } from "module";
import * as THREE from "three";
import { ensureOcc } from "../occ/init.js";
import { performCsg } from "../occClient.js";
import { regenerateItemsForResolution } from "../regenerateItems.js";
import { buildExtrudeSelectGroup } from "../sceneObjects/sketchOverlays.js";
import { makeTextShape } from "../sketchText.js";
import { buildItemShapeLocal } from "../occOps.js";

const occ = createRequire(import.meta.url)(
  "../../../native/occ-addon/build/Release/occ_addon.node",
);

beforeAll(async () => {
  await ensureOcc();
}, 60000);

const O = { x: 0, y: 0, z: 0 };
const S = { x: 1, y: 1, z: 1 };
const ring = (cx) => {
  const o = Array.from({ length: 24 }, (_, i) => {
    const a = (i / 24) * 2 * Math.PI;
    return { x: cx + Math.cos(a) * 2, y: Math.sin(a) * 2 };
  });
  const h = Array.from({ length: 24 }, (_, i) => {
    const a = (i / 24) * 2 * Math.PI;
    return { x: cx + Math.cos(a) * 1, y: Math.sin(a) * 1 };
  });
  return {
    type: "sketchLoop",
    sketchId: 50,
    polygon2D: o,
    holes: [h],
    position: O,
    rotation: O,
    normalWorld: { x: 0, y: 0, z: 1 },
  };
};
const def = (id, cx) => ({
  id,
  type: "extrude",
  profile: ring(cx),
  depth: "20",
  position: O,
  rotation: O,
  scale: S,
});
const verts = (g) => g?.positions?.length || 0;

// World bounds of a flat position array placed at `o`.
const boundsAt = (P, o) => {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let k = 0; k < P.length; k++) {
    const v = P[k] + [o.x, o.y, o.z][k % 3];
    min[k % 3] = Math.min(min[k % 3], v);
    max[k % 3] = Math.max(max[k % 3], v);
  }
  return { min, max };
};

describe("extrudeUnion", () => {
  it("regenerates the fused geometry from its embedded prism recipes", async () => {
    const sketch = {
      id: 50,
      type: "sketch",
      shapes: [],
      position: O,
      rotation: O,
    };
    const item = {
      id: 100,
      type: "csg",
      position: O,
      scale: S,
      rotation: O,
      geometryData: { positions: [], normals: null, indices: null },
      regenerator: {
        kind: "extrudeUnion",
        extrudeDefs: [def(101, 0), def(102, 6)],
        inputIds: [],
        originalCenter: O,
        regeneratedAt: 0.5,
      },
    };
    const out = await regenerateItemsForResolution([sketch, item], 0.05);
    const u = out.find((i) => i.id === 100);
    expect(verts(u.geometryData)).toBeGreaterThan(0);
    expect(u.regenerator.regeneratedAt).toBe(0.05);
  });

  // The fused mesh is local to the first prism's position, and a sketch edit
  // can move that prism.  The OCC rebuild localises by originalCenter, so a
  // regen that moved the anchor and kept the old originalCenter rebuilt the
  // whole body shifted by the move: a later chamfer, shell or boolean then
  // worked on a body that wasn't where it was drawn.
  it("rebuilds where it is drawn after its first prism moved", async () => {
    const sketch = {
      id: 50,
      type: "sketch",
      shapes: [],
      position: O,
      rotation: O,
    };
    const item = {
      id: 100,
      type: "csg",
      position: O,
      scale: S,
      rotation: O,
      geometryData: { positions: [], normals: null, indices: null },
      regenerator: {
        kind: "extrudeUnion",
        // Made with the first ring at x = 0; it is at x = 6 now.
        extrudeDefs: [def(101, 6), def(102, 12)],
        inputIds: [],
        originalCenter: O,
        regeneratedAt: 0.5,
      },
    };
    const out = await regenerateItemsForResolution([sketch, item], 0.05);
    const u = out.find((i) => i.id === 100);
    const drawn = boundsAt(u.geometryData.positions, u.position);
    const rebuilt = boundsAt(
      occ.tessellate(buildItemShapeLocal(u, out, 0.05), 0.01).positions,
      u.position,
    );
    for (const k of [0, 1, 2]) {
      expect(rebuilt.min[k], `min along ${k}`).toBeCloseTo(drawn.min[k], 4);
      expect(rebuilt.max[k], `max along ${k}`).toBeCloseTo(drawn.max[k], 4);
    }
  });

  it("the fused body chains into a downstream boolean", async () => {
    const item = {
      id: 100,
      type: "csg",
      position: O,
      scale: S,
      rotation: O,
      geometryData: { positions: [0, 0, 0], normals: null, indices: null },
      regenerator: {
        kind: "extrudeUnion",
        extrudeDefs: [def(101, 0), def(102, 6)],
        inputIds: [],
        originalCenter: O,
      },
    };
    const cube = { id: 200, type: "cube", position: O, rotation: O, scale: S };
    const items = [item, cube];
    const res = await performCsg({
      selectedItems: items,
      allItems: items,
      operation: "union",
      printPrecision: 0.1,
    });
    expect(res).toBeTruthy();
    expect(verts(res.geometryData)).toBeGreaterThan(0);
  });

  it("a real text glyph profile extrudes (no zero-length closing segment)", async () => {
    // Glyph contours repeat the start point at the end; that closing duplicate
    // made OCC's extrude wire-builder reject the profile.  Build the actual
    // profiles a text sketch produces and fuse them.
    const text = makeTextShape({
      text: "AB",
      height: 4,
      font: "helvetiker",
      x: 0,
      y: 0,
    });
    const item = { id: 50, type: "sketch", shapes: [text], visible: true };
    const grp = buildExtrudeSelectGroup(
      [item],
      { current: { 50: new THREE.Object3D() } },
      16,
      null,
    );
    const defs = grp.children.map((f, i) => ({
      id: 100 + i,
      type: "extrude",
      profile: f.userData.extrudeProfile,
      depth: "40",
      position: f.userData.extrudeProfile.position,
      rotation: f.userData.extrudeProfile.rotation,
      scale: S,
    }));
    expect(defs.length).toBe(2); // A and B, counters kept as holes
    const res = await performCsg({
      selectedItems: defs,
      allItems: defs,
      operation: "union",
      printPrecision: 0.1,
    });
    expect(res).toBeTruthy();
    expect(verts(res.geometryData)).toBeGreaterThan(0);
  });
});
