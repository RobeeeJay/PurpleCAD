// Duplicate a body: one copy where it stands, as its own object and its own
// timeline step.  The copy is a 3D pattern of one ("copy"), so it carries a
// recipe that rebuilds it from its source the way a mirror or a pattern does,
// and a later change upstream of the duplicate reaches both.

import * as THREE from "three";
import { useStore } from "../store";
import { maxItemId } from "../store/internals.js";
import { pattern3dItem, withCommitGuard } from "./occClient.js";
import { activePrecision } from "./resolution.js";

// Item types a duplicate can be made of: the solid bodies.
const SOLID_TYPES = new Set([
  "cube",
  "sphere",
  "cylinder",
  "torus",
  "cone",
  "extrude",
  "csg",
]);

export const canDuplicate = (item) =>
  !!item && SOLID_TYPES.has(item.type) && item.visible !== false;

// "Cutout" -> "Cutout (1)", the first number no object has yet -- the name
// Fusion gives a copied body.
export function duplicateName(name, items) {
  const taken = new Set(items.map((i) => i.name));
  for (let n = 1; ; n++)
    if (!taken.has(`${name} (${n})`)) return `${name} (${n})`;
}

// Duplicate body `sourceId`; returns the new item's id.  `name` overrides the
// "(n)" name (the Fusion import gives Fusion's own).
export async function duplicateBody(sourceId, name) {
  const store = useStore.getState();
  const source = store.items.find((i) => i.id === sourceId);
  if (!canDuplicate(source))
    throw new Error("Only a visible solid body can be duplicated.");
  return patternBody(
    sourceId,
    "copy",
    {},
    {},
    name ?? duplicateName(source.name, store.items),
  );
}

// A 3D pattern of body `sourceId` as its own object and step, holding the
// copies (not the source); returns its id.  `params` are the pattern op's
// arguments and `recipe` what the regenerator keeps of them (the Fusion
// import's circular patterns pass the Pattern dialog's fields).
export async function patternBody(sourceId, patternType, params, recipe, name) {
  const store = useStore.getState();
  const source = store.items.find((i) => i.id === sourceId);
  if (!canDuplicate(source))
    throw new Error("Only a visible solid body can be patterned.");
  const printPrecision = activePrecision(store);
  // Guarded like the other commits: a preview superseding mid-op calls
  // cancelOcc, which would abort this and hand back nothing.
  const result = await withCommitGuard(() =>
    pattern3dItem({
      patternType,
      sourceId,
      params,
      allItems: store.items,
      printPrecision,
    }),
  );
  if (!result) throw new Error("The pattern produced nothing.");
  const now = useStore.getState();
  const id = maxItemId(now.history) + 1;
  now.addItem({
    id,
    name,
    type: "csg",
    children: [],
    position: result.position,
    rotation: { x: 0, y: 0, z: 0 },
    scale: { x: 1, y: 1, z: 1 },
    geometryData: result.geometryData,
    ...(source.material && { material: source.material }),
    regenerator: {
      kind: "pattern3d",
      patternType,
      sourceId,
      ...recipe,
      centerOffset: result.centerOffset,
      regeneratedAt: printPrecision,
    },
  });
  return id;
}

// Mirror body `sourceId` across Plane `planeId`, as the Mirror dialog commits
// one; returns the new item's id.
export function mirrorBody(sourceId, planeId, name) {
  const plane = useStore.getState().items.find((i) => i.id === planeId);
  const { x, y, z } = plane.rotation;
  const n = new THREE.Vector3(0, 0, 1).applyEuler(new THREE.Euler(x, y, z));
  return patternBody(
    sourceId,
    "mirror",
    { origin: plane.position, normal: { x: n.x, y: n.y, z: n.z } },
    { planeId },
    name,
  );
}
