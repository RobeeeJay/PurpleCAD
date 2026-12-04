// Duplicate: a copy of a body where it stands, as its own object.  What
// matters is that the copy is the body as DRAWN -- the same place, the same
// stretch and turn -- that it rebuilds from its source, and that it is an
// object of its own (its own name and material).

import { describe, it, expect, beforeAll } from "vitest";
import * as THREE from "three";
import { ensureOcc } from "../occ/init.js";
import { useStore } from "../../store";
import { duplicateBody, duplicateName } from "../duplicateBody.js";
import { pattern3dItem } from "../occClient.js";
import { regenerateItemsForResolution } from "../regenerateItems.js";
import { resolveItemMaterial } from "../objectMaterials.js";

beforeAll(async () => {
  await ensureOcc();
}, 60000);

const O = { x: 0, y: 0, z: 0 };
const S = { x: 1, y: 1, z: 1 };

// An item's world bounding box as the renderer places it: T * R * S.
function worldBox(item) {
  const p = item.geometryData.positions;
  const s = item.scale ?? S;
  const r = item.rotation ?? O;
  const m = new THREE.Matrix4().compose(
    new THREE.Vector3(item.position.x, item.position.y, item.position.z),
    new THREE.Quaternion().setFromEuler(new THREE.Euler(r.x, r.y, r.z)),
    new THREE.Vector3(s.x, s.y, s.z),
  );
  const box = new THREE.Box3();
  const v = new THREE.Vector3();
  for (let i = 0; i < p.length; i += 3)
    box.expandByPoint(v.set(p[i], p[i + 1], p[i + 2]).applyMatrix4(m));
  return [...box.min.toArray(), ...box.max.toArray()];
}

const expectSameBox = (a, b, what) =>
  a.forEach((v, k) =>
    expect(
      v,
      `${what}: ${a.map((n) => n.toFixed(4))} against ${b.map((n) => n.toFixed(4))}`,
    ).toBeCloseTo(b[k], 6),
  );

// A body with a baked mesh, stretched and turned: a cube's mesh, off-centre.
async function meshBody(id) {
  const cube = { id: 99, type: "cube", position: O, rotation: O, scale: S };
  const r = await pattern3dItem({
    patternType: "copy",
    sourceId: 99,
    params: {},
    allItems: [cube],
    printPrecision: 0.1,
  });
  return {
    id,
    name: "Cutout",
    type: "csg",
    children: [],
    position: { x: 1, y: 2, z: 3 },
    rotation: { x: 0.3, y: 0, z: 0 },
    scale: { x: 2, y: 1, z: 0.5 },
    geometryData: r.geometryData,
    material: { color: "#ff0000" },
  };
}

describe("duplicateBody", () => {
  it("names a copy as Fusion does, with the first free number", () => {
    const items = [{ name: "Cutout" }, { name: "Cutout (1)" }];
    expect(duplicateName("Cutout", items)).toBe("Cutout (2)");
    expect(duplicateName("Lid", items)).toBe("Lid (1)");
  });

  // Only scale.x used to reach a pattern of a mesh body, so a stretched one
  // came out the wrong shape.
  it("copies a stretched, turned body exactly where and as it is drawn", async () => {
    useStore.getState().newDocument();
    const source = await meshBody(1);
    useStore.getState().addItem(source);

    const id = await duplicateBody(1);

    const items = useStore.getState().items;
    const copy = items.find((i) => i.id === id);
    expect(copy.name).toBe("Cutout (1)");
    expectSameBox(worldBox(copy), worldBox(source), "copy against source");
    // The source stays: a duplicate adds, it doesn't replace.
    expect(items.find((i) => i.id === 1).visible).not.toBe(false);
  });

  it("copies a primitive, through OCC, in the same place", async () => {
    useStore.getState().newDocument();
    useStore.getState().addItem({
      id: 1,
      name: "Cube 1",
      type: "cube",
      children: [],
      position: { x: 3, y: -1, z: 2 },
      rotation: O,
      scale: { x: 2, y: 1, z: 1 },
    });

    const id = await duplicateBody(1);

    const copy = useStore.getState().items.find((i) => i.id === id);
    const b = worldBox(copy);
    const centre = [0, 1, 2].map((k) => (b[k] + b[k + 3]) / 2);
    const size = [0, 1, 2].map((k) => b[k + 3] - b[k]);
    expect(centre[0]).toBeCloseTo(3, 6);
    expect(centre[1]).toBeCloseTo(-1, 6);
    expect(centre[2]).toBeCloseTo(2, 6);
    // Twice as wide as it is deep or tall, as the stretched cube is drawn.
    expect(size[0] / size[1], `size ${size}`).toBeCloseTo(2, 6);
    expect(size[2] / size[1], `size ${size}`).toBeCloseTo(1, 6);
  });

  it("rebuilds from its source at another resolution, in the same place", async () => {
    const source = await meshBody(1);
    useStore.getState().newDocument();
    useStore.getState().addItem(source);
    const id = await duplicateBody(1);
    const copy = useStore.getState().items.find((i) => i.id === id);

    const out = await regenerateItemsForResolution([source, copy], 0.05);

    const rebuilt = out.find((i) => i.id === id);
    expect(rebuilt.regenerator.regenFailed).toBeFalsy();
    expect(rebuilt.regenerator.regeneratedAt).toBe(0.05);
    expectSameBox(
      worldBox(rebuilt),
      worldBox(source),
      "rebuilt against source",
    );
  });

  // Pattern clones always show their source's material; a duplicate starts
  // with it and can be given its own.
  it("keeps a material of its own, unlike a pattern clone", async () => {
    const source = await meshBody(1);
    useStore.getState().newDocument();
    useStore.getState().addItem(source);
    const id = await duplicateBody(1);
    const copy = useStore.getState().items.find((i) => i.id === id);
    expect(copy.material).toEqual(source.material);

    const blue = { color: "#0000ff" };
    expect(
      resolveItemMaterial({ ...copy, material: blue }, [source], {}),
    ).toEqual(blue);
    const clone = {
      ...copy,
      material: blue,
      regenerator: { ...copy.regenerator, patternType: "mirror" },
    };
    expect(resolveItemMaterial(clone, [source], {})).toEqual(source.material);
  });

  it("refuses a sketch", async () => {
    useStore.getState().newDocument();
    useStore.getState().addItem({
      id: 1,
      name: "Sketch1",
      type: "sketch",
      children: [],
      position: O,
      rotation: O,
      scale: S,
    });
    await expect(duplicateBody(1)).rejects.toThrow(/solid body/);
  });
});
