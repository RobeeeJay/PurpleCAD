// Fusion's box, cylinder, sphere and torus features, imported as PurpleCAD's
// own primitives from the faces of the bodies they made (probe version 17).

import { describe, it, expect, beforeAll } from "vitest";
import * as THREE from "three";
import { createRequire } from "module";
import { ensureOcc } from "../../occ/init.js";
import { useStore } from "../../../store";
import { planFromProbe, PROBE_VERSION } from "../plan.js";
import { executeFusionPlan } from "../execute.js";
import { buildItemShapeLocal } from "../../occOps.js";
import { activePrecision } from "../../resolution.js";

const occ = createRequire(import.meta.url)(
  "../../../../native/occ-addon/build/Release/occ_addon.node",
);

beforeAll(async () => {
  await ensureOcc();
}, 60000);

const v = (...a) => new THREE.Vector3(...a);
const arr = (p) => p.toArray();
// Fusion is Z-up, the scene Y-up: (x, y, z) goes to (x, z, -y).
const toScene = (p) => v(p.x, p.z, -p.y);

const plane = (c, n) => ({
  surface: "Plane",
  centroid: arr(c),
  normal: arr(n),
  geometry: { surface: "Plane", origin: arr(c), normal: arr(n) },
});

// The faces of a box about `c` whose edges run along a, b and a x b.
function boxFaces(c, a, b, sizes) {
  const axes = [a, b, a.clone().cross(b)];
  return axes.flatMap((n, i) =>
    [1, -1].map((s) =>
      plane(
        c.clone().addScaledVector(n, (s * sizes[i]) / 2),
        n.clone().multiplyScalar(s),
      ),
    ),
  );
}

function cylinderFaces(c, axis, r, h) {
  return [
    {
      surface: "Cylinder",
      centroid: arr(c),
      normal: [0, 0, 1],
      geometry: {
        surface: "Cylinder",
        origin: arr(c),
        axis: arr(axis),
        radius: r,
      },
    },
    plane(c.clone().addScaledVector(axis, h / 2), axis),
    plane(c.clone().addScaledVector(axis, -h / 2), axis.clone().negate()),
  ];
}

const one = (surface, c, geometry) => [
  {
    surface,
    centroid: arr(c),
    normal: [0, 0, 1],
    geometry: { surface, origin: arr(c), ...geometry },
  },
];

const primitive = (name, type, body, faces, volume) => ({
  name,
  entityType: `adsk::fusion::${type}Feature`,
  entity: {
    bodies: { items: [{ type: "adsk::fusion::BRepBody", name: body }] },
  },
  primitive: { bodies: [{ name: body, faces, volume }] },
});

const probe = (...timeline) => ({
  format: "purplecad-fusion-probe",
  version: PROBE_VERSION,
  userParameters: [],
  timeline,
});

// Each turned off every scene axis, so a rotation read the wrong way round
// moves the bounds.
const turn = new THREE.Quaternion().setFromEuler(
  new THREE.Euler(0.35, 0, 0.52),
);
const tilt = v(1, 1, 2).normalize();
const cases = [
  {
    entry: primitive(
      "BoxPrimitive1",
      "Box",
      "Block",
      boxFaces(
        v(1, 2, 3),
        v(1, 0, 0).applyQuaternion(turn),
        v(0, 1, 0).applyQuaternion(turn),
        [2, 1, 0.5],
      ),
      1,
    ),
    // A box's bounds are its corners'.
    bounds: () => {
      const a = v(1, 0, 0).applyQuaternion(turn);
      const b = v(0, 1, 0).applyQuaternion(turn);
      const c = a.clone().cross(b);
      const box = new THREE.Box3();
      for (const i of [-1, 1])
        for (const j of [-1, 1])
          for (const k of [-1, 1])
            box.expandByPoint(
              toScene(
                v(1, 2, 3)
                  .addScaledVector(a, i)
                  .addScaledVector(b, j * 0.5)
                  .addScaledVector(c, k * 0.25),
              ),
            );
      return box;
    },
    volume: 1,
  },
  {
    entry: primitive(
      "CylinderPrimitive1",
      "Cylinder",
      "Rod",
      cylinderFaces(v(-1, 0.5, 2), tilt, 0.5, 3),
      Math.PI * 0.75,
    ),
    // Half its length along each axis's share of its own, plus its radius
    // across the rest.
    bounds: () => {
      const a = toScene(tilt);
      const c = toScene(v(-1, 0.5, 2));
      const half = v(
        ...[a.x, a.y, a.z].map(
          (ai) => 1.5 * Math.abs(ai) + 0.5 * Math.sqrt(1 - ai * ai),
        ),
      );
      return new THREE.Box3(c.clone().sub(half), c.clone().add(half));
    },
    volume: Math.PI * 0.75,
  },
  {
    entry: primitive(
      "SpherePrimitive1",
      "Sphere",
      "Ball",
      one("Sphere", v(-1, 0, 2), { radius: 0.7 }),
      (4 / 3) * Math.PI * 0.343,
    ),
    bounds: () => {
      const c = toScene(v(-1, 0, 2));
      return new THREE.Box3(c.clone().subScalar(0.7), c.clone().addScalar(0.7));
    },
    volume: (4 / 3) * Math.PI * 0.343,
  },
  {
    entry: primitive(
      "TorusPrimitive1",
      "Torus",
      "Ring",
      one("Torus", v(0, 3, 1), {
        axis: arr(tilt),
        majorRadius: 2,
        minorRadius: 0.3,
      }),
      2 * Math.PI ** 2 * 2 * 0.09,
    ),
    // The ring of radius 2 square to the axis, thickened by 0.3.
    bounds: () => {
      const a = toScene(tilt);
      const c = toScene(v(0, 3, 1));
      const half = v(
        ...[a.x, a.y, a.z].map((ai) => 2 * Math.sqrt(1 - ai * ai) + 0.3),
      );
      return new THREE.Box3(c.clone().sub(half), c.clone().add(half));
    },
    volume: 2 * Math.PI ** 2 * 2 * 0.09,
  },
];

// The built shape, placed as its mesh is drawn: turned (Euler XYZ) about its
// centre, then moved there.
function drawnBounds(item, items) {
  const id = buildItemShapeLocal(item, items, activePrecision());
  const volume = Math.abs(occ.shapeVolume(id, 1e-7));
  const { positions } = occ.tessellate(id, 1e-4);
  occ.releaseShape(id);
  const r = item.rotation;
  const q = new THREE.Quaternion().setFromEuler(
    new THREE.Euler(r.x, r.y, r.z, "XYZ"),
  );
  const box = new THREE.Box3();
  for (let i = 0; i < positions.length; i += 3)
    box.expandByPoint(
      v(positions[i], positions[i + 1], positions[i + 2])
        .applyQuaternion(q)
        .add(item.position),
    );
  return { box, volume };
}

describe("Fusion primitives", () => {
  it("builds each primitive where Fusion's stands, turned the same way", async () => {
    useStore.getState().newDocument();
    const plan = planFromProbe(probe(...cases.map((c) => c.entry)));
    expect(plan.report.filter((r) => /Primitive/.test(r))).toEqual([]);
    const result = await executeFusionPlan(plan);
    expect(result.failed, result.notes.join("\n")).toEqual([]);
    const items = useStore.getState().items;
    for (const c of cases) {
      const name = c.entry.primitive.bodies[0].name;
      const item = items.find((i) => i.name === name);
      const { box, volume } = drawnBounds(item, items);
      const want = c.bounds();
      // Within the tessellation's deflection; a box's corners are exact.
      const gap = Math.max(
        ...["x", "y", "z"].flatMap((k) => [
          Math.abs(box.min[k] - want.min[k]),
          Math.abs(box.max[k] - want.max[k]),
        ]),
      );
      expect(
        gap,
        `${name} (${item.type}) bounds ${JSON.stringify(box)} against ${JSON.stringify(want)}`,
      ).toBeLessThan(2e-4);
      expect(volume, `${name} volume`).toBeCloseTo(c.volume, 6);
    }
  }, 60000);

  // Fusion's API gives a primitive no operation, so one that joined or cut
  // another body can't be told from one that made its own: both are left
  // out, saying why.
  it("leaves out a primitive whose body has more than the primitive's faces", () => {
    const [box, rod] = cases;
    const twice = { ...box.entry, name: "BoxPrimitive2" };
    const joined = primitive(
      "CylinderPrimitive2",
      "Cylinder",
      "Rod",
      [...rod.entry.primitive.bodies[0].faces, plane(v(0, 0, 9), v(0, 0, 1))],
      1,
    );
    const old = { ...rod.entry, primitive: undefined };
    const plan = planFromProbe(probe(box.entry, twice, joined, old));
    expect(plan.steps.map((s) => s.name)).toEqual(["BoxPrimitive1"]);
    expect(plan.report).toEqual(
      expect.arrayContaining([
        "BoxPrimitive2: not imported yet, because it changes Block, and Fusion doesn't say whether it joins, cuts or intersects",
        "CylinderPrimitive2: not imported yet, because its body isn't the cylinder alone, so it joined or cut another, and Fusion doesn't say which",
        "CylinderPrimitive1: not imported yet, because its size and place aren't in the dump, which version 17 of the probe writes",
      ]),
    );
  });
});
