// Extruding a body's face extrudes the face itself: its outline read from the
// exact shape (faceOutline), with its holes and exact curves, placed where the
// body is.  The extrude tool used to take the convex hull of every mesh vertex
// facing the same way, which filled holes and notches -- a plate's bored top
// extruded as a solid square.

import { describe, it, expect, beforeAll } from "vitest";
import { createRequire } from "module";
import * as THREE from "three";
import { ensureOcc } from "../init.js";
import { ops } from "../../occOps.js";
import { buildBrushTransform } from "../../csgUtils.js";
import { faceProfileFromOutline } from "../../cameraControls/extrudeGeometry.js";
import { buildExtrudeDef } from "../../cameraControls/extrudeBoolean.js";

const bridge = createRequire(import.meta.url)(
  "../../../../electron/occ-bridge.cjs",
);
const addon = createRequire(import.meta.url)(
  "../../../../native/occ-addon/build/Release/occ_addon.node",
);

beforeAll(async () => {
  await ensureOcc();
}, 60000);

// A circle of radius 1 as a profile loop, with the arc run that makes it
// exact, as a sketch's region carries it.
const N = 48;
const circle = Array.from({ length: N }, (_, k) => ({
  x: Math.cos((2 * Math.PI * k) / N),
  y: Math.sin((2 * Math.PI * k) / N),
}));

// A 4 x 4 plate, 1 thick, bored through by that circle -- turned so its top
// (local +Z) faces world +Y, and moved 5 along X.
const plate = {
  id: 1,
  type: "extrude",
  depth: 1,
  position: { x: 5, y: 0, z: 0 },
  rotation: { x: -Math.PI / 2, y: 0, z: 0 },
  scale: { x: 1, y: 1, z: 1 },
  profile: {
    type: "face",
    polygon2D: [
      { x: -2, y: -2 },
      { x: 2, y: -2 },
      { x: 2, y: 2 },
      { x: -2, y: 2 },
    ],
    holes: [circle],
    curves2D: {
      outer: [],
      holes: [[{ start: 0, count: N, type: "arc", cx: 0, cy: 0, r: 1 }]],
    },
  },
};
// The plate's top, picked at a point on it beside the bore.
const top = { nx: 0, ny: 0, nz: 1, cx: 1.5, cy: 1.5, cz: 1, onFace: true };

const outlineOf = (impl, subGeo) =>
  impl.faceOutline({
    source: plate,
    subGeo: { faces: [subGeo] },
    allItems: [plate],
    printPrecision: 0.01,
  });

// World-space bounds and enclosed volume of an item's OCC rebuild.
async function worldBody(item) {
  const { geometryData: g } = await ops.tessellateItem({
    source: item,
    allItems: [item],
    printPrecision: 0.01,
  });
  const { position, rotation } = buildBrushTransform(item);
  const m = new THREE.Matrix4().compose(
    new THREE.Vector3(position.x, position.y, position.z),
    new THREE.Quaternion().setFromEuler(
      new THREE.Euler(rotation.x, rotation.y, rotation.z),
    ),
    new THREE.Vector3(1, 1, 1),
  );
  const box = new THREE.Box3();
  const p = g.positions;
  for (let i = 0; i < p.length; i += 3)
    box.expandByPoint(
      new THREE.Vector3(p[i], p[i + 1], p[i + 2]).applyMatrix4(m),
    );
  let vol = 0;
  const v = (i) => [p[3 * i], p[3 * i + 1], p[3 * i + 2]];
  for (let t = 0; t < g.indices.length; t += 3) {
    const [a, b, c] = [
      v(g.indices[t]),
      v(g.indices[t + 1]),
      v(g.indices[t + 2]),
    ];
    vol +=
      (a[0] * (b[1] * c[2] - b[2] * c[1]) +
        a[1] * (b[2] * c[0] - b[0] * c[2]) +
        a[2] * (b[0] * c[1] - b[1] * c[0])) /
      6;
  }
  return { box, vol: Math.abs(vol) };
}

describe("extruding a body's face", () => {
  it("reads a flat face's outline with its hole and the hole's exact circle", async () => {
    const out = await outlineOf(ops, top);
    expect(out.normal).toEqual([0, 0, 1]);
    expect(out.loops.length, "outer loop and one hole").toBe(2);
    expect(out.loops[0].pts.length / 3, "the square's corners").toBe(4);
    expect(out.loops[0].runs.length, "a square has no curves").toBe(0);
    const hole = out.loops[1];
    expect(hole.runs.length / 15, "one curve run round the bore").toBe(1);
    const [start, count, kind, , , , r] = hole.runs;
    expect({ start, count, kind }).toEqual({
      start: 0,
      count: hole.pts.length / 3,
      kind: 1,
    });
    expect(r).toBeCloseTo(1, 9);
  });

  it("gives the same outline through the app's OCC bridge", async () => {
    expect(await outlineOf(bridge, top)).toEqual(await outlineOf(ops, top));
  });

  // A per-axis scale rebuilds a body through a general transform, which turns
  // its planes into planar B-spline surfaces and its circles into B-spline
  // curves, and the bore of a boolean between two such bodies is the
  // approximate curve where they meet.  The outline refused such a face as
  // "not flat", so clicking it made no profile at all.  (A box, cylinder or
  // extrusion is now built at its size instead, so the plate here is an
  // imported body -- its recipe its exact shape, which still stretches as a
  // solid -- a 4 x 4 square made 8 x 8 x 0.5, cut by a radius-1 circle
  // extruded and made radius 0.5.)
  it("reads a stretched body's flat face, its bore still an exact circle", async () => {
    const at0 = { x: 0, y: 0, z: 0 };
    const extrude = (id, profile, scale, z) => ({
      id,
      type: "extrude",
      depth: 1,
      position: { x: 0, y: 0, z },
      rotation: at0,
      scale,
      profile: { type: "face", holes: [], ...profile },
    });
    const block = addon.makeBox(-2, -2, 0, 2, 2, 1);
    const square = {
      id: 600,
      type: "csg",
      position: at0,
      rotation: at0,
      scale: { x: 2, y: 2, z: 0.5 },
      regenerator: { kind: "importedShape", brep: addon.shapeToBrep(block) },
    };
    addon.releaseShape(block);
    const bore = extrude(
      601,
      {
        polygon2D: circle,
        curves2D: {
          outer: [{ start: 0, count: N, type: "arc", cx: 0, cy: 0, r: 1 }],
          holes: [],
        },
      },
      { x: 0.5, y: 0.5, z: 2 },
      -0.5,
    );
    const stretched = {
      id: 602,
      type: "csg",
      position: at0,
      rotation: at0,
      scale: { x: 1, y: 1, z: 1 },
      regenerator: {
        kind: "boolean",
        op: "difference",
        inputIds: [600, 601],
        originalCenter: at0,
      },
    };
    const pick = { nx: 0, ny: 0, nz: 1, cx: 3, cy: 3, cz: 0.5 };
    const read = (impl) =>
      impl.faceOutline({
        source: stretched,
        subGeo: { faces: [{ ...pick, onFace: true }] },
        allItems: [square, bore, stretched],
        printPrecision: 0.01,
      });
    const out = await read(ops);
    expect(out, "the stretched plate's top has an outline").not.toBeNull();
    expect(out.loops.length, "outer loop and one hole").toBe(2);
    expect(out.loops[0].pts.length / 3, "the square's corners").toBe(4);
    expect(out.loops[0].runs.length, "its sides read as lines").toBe(0);
    // The rim comes as arcs of one circle (OCC splits it at the bore's seam),
    // together all the way round.
    const runs = out.loops[1].runs;
    const n = runs.length / 15;
    let covered = 0;
    for (let k = 0; k < n; k++) {
      const [, count, kind, cx, cy, cz, r] = runs.slice(15 * k, 15 * k + 7);
      covered += count;
      expect(kind, `run ${k} is a circle`).toBe(1);
      expect(
        [cx, cy, cz, r].map((v) => Math.round(v * 1e6) / 1e6 + 0),
        `run ${k} centre and radius ${[cx, cy, cz, r]}`,
      ).toEqual([0, 0, 0.5, 0.5]);
    }
    expect(covered, "the runs cover the bore").toBe(
      out.loops[1].pts.length / 3,
    );
    expect(await read(bridge)).toEqual(out);
  });

  // A face extrude needs a flat face: the bore's wall has no profile.
  it("finds no outline on a curved face", async () => {
    const wall = { nx: -1, ny: 0, nz: 0, cx: 1, cy: 0, cz: 0.5, onFace: true };
    expect(await outlineOf(ops, wall)).toBeNull();
  });

  // Extruded 0.5 off the top, the face makes a bored slab standing on the
  // plate where the plate is: world Y 1 to 1.5 over its 4 x 4, and the volume
  // of the square less the circle -- the hull made it 8, bore filled.
  it("extrudes the face as a bored slab standing on the body", async () => {
    const out = await outlineOf(ops, top);
    const profile = faceProfileFromOutline(out, plate, top);
    expect(profile.sourceItemId).toBe(1);
    expect(profile.holes.length).toBe(1);
    expect(profile.curves2D.holes[0][0]).toMatchObject({ type: "arc" });
    expect(profile.curves2D.holes[0][0].r).toBeCloseTo(1, 9);
    const slab = buildExtrudeDef(profile, 0.5, false, 0, 2);
    const { box, vol } = await worldBody(slab);
    const near = (a, b) => Math.abs(a - b) < 1e-6;
    const got = [
      box.min.x,
      box.min.y,
      box.min.z,
      box.max.x,
      box.max.y,
      box.max.z,
    ];
    expect(
      [3, 1, -2, 7, 1.5, 2].every((v, i) => near(v, got[i])),
      `slab bounds ${got.map((v) => v.toFixed(6))}`,
    ).toBe(true);
    // The mesh's bore is a polygon inside the circle, so it reads a little
    // over (0.001 measured); the hull, bore filled, is 1.57 over.  Whether
    // the bore is exact is the outline test's to say: built from the
    // outline's samples instead, it reads 0.002 over, too close to tell here.
    const exact = (16 - Math.PI) * 0.5;
    expect(vol - exact, `slab volume ${vol}`).toBeGreaterThanOrEqual(0);
    expect(vol - exact, `slab volume ${vol}`).toBeLessThan(0.002);
  });
});
