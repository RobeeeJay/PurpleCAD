// One body of ours that Fusion lists as several: a cut left it in lumps, and
// Fusion made each a body of its own.  They are separated the same way here,
// as a Split step whose pieces a recalculation finds again, so that a later
// step can remove, join or move one of them.

import * as THREE from "three";
import { useStore } from "../../store";
import { maxItemId } from "../../store/internals.js";
import { waitForSettled } from "../../api/settle.js";
import { separateItem, withCommitGuard } from "../occClient.js";
import { activePrecision } from "../resolution.js";
import { unpackGeometryData } from "../../store/geometryPack.js";
import { bodyBox } from "./bevelSets.js";
import { addSplit } from "./bodyEdits.js";
import { meshVolume } from "./meshes.js";
import { nameNewBodies } from "./newBodyNames.js";

// Every recalculation separates the body once more, and every later op on a
// piece does too: a flag cut into 174 pieces is left as one body.
const MAX_PIECES = 32;

// The lumps of the bodies `ids`, each a body under one of `names`.  Returns
// the names' ids, or null, with nothing changed, when there aren't as many
// lumps as names.
export async function separateBodies(ids, names, finished, shown) {
  if (names.length > MAX_PIECES) return null;
  const state = useStore.getState();
  const printPrecision = activePrecision(state);
  const made = [];
  for (const id of ids) {
    const target = state.items.find((i) => i.id === id);
    const { lumps, parts } = await withCommitGuard(() =>
      separateItem({ target, allItems: state.items, printPrecision }),
    );
    if (parts.includes(null)) return null;
    parts.forEach((part, lump) => made.push({ target, lumps, part, lump }));
  }
  if (made.length !== names.length) return null;
  const named = nameNewBodies(
    names,
    made.map(({ lumps, part, lump }) => ({
      // A lump's key ends in the cube root of its volume.
      volume: lumps[4 * lump + 3] ** 3,
      centre: new THREE.Vector3().copy(part.position),
    })),
    finished,
  );
  const out = new Map();
  for (const id of ids) {
    const own = made.flatMap((m, k) =>
      m.target.id === id ? [{ ...m, name: named[k] }] : [],
    );
    if (own.length === 1) {
      useStore.getState().renameItem(id, shown(own[0].name));
      out.set(own[0].name, id);
      continue;
    }
    const firstId = maxItemId(useStore.getState().history) + 1;
    const { target } = own[0];
    useStore.getState().splitIntoParts(
      id,
      own.map(({ part, lumps, lump, name }, i) => ({
        id: firstId + i,
        name: shown(name),
        type: "csg",
        children: [],
        parentId: target.parentId ?? null,
        position: part.position,
        rotation: { x: 0, y: 0, z: 0 },
        scale: { x: 1, y: 1, z: 1 },
        geometryData: part.geometryData,
        regenerator: {
          kind: "split",
          sourceId: id,
          lumps,
          lump,
          center: part.position,
          regeneratedAt: printPrecision,
        },
        ...(target.material && { material: target.material }),
      })),
    );
    own.forEach(({ name }, i) => out.set(name, firstId + i));
    await waitForSettled();
  }
  return out;
}

// Fusion's Split by a plane: each piece's name and id.  The +normal side's
// piece is a new body and the other keeps the name (bodySteps.js#splitStep).
export async function splitBody(step, bodies, finished, shown) {
  if (step.bodyNames) return splitBodies(step, bodies, finished, shown);
  const halves = await addSplit(step, bodies.get(step.bodyName), [
    shown(step.newNames[0]),
    shown(step.bodyName),
  ]);
  const all = [...step.newNames, step.bodyName];
  if (all.length === 2) return all.map((n, i) => [n, halves[i]]);
  // More than two: the plane left a side in lumps, each a body.
  const apart = await separateBodies(halves, all, finished, shown);
  if (!apart)
    throw new Error(
      `${step.name}: the cut doesn't leave Fusion's ${all.length} pieces`,
    );
  return apart;
}

// One plane through several bodies.  It can miss some of them: Fusion lists
// what was picked, and only what it cut comes back as two.
async function splitBodies(step, bodies, finished, shown) {
  const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(
    new THREE.Vector3(...step.normal).normalize(),
    new THREE.Vector3(...step.point),
  );
  const cut = [];
  for (const n of step.bodyNames) {
    const box = await bodyBox(bodies.get(n));
    // Shrunk, so a body that only touches the plane isn't cut.
    if (box?.expandByScalar(-1e-5).intersectsPlane(plane)) cut.push(n);
  }
  if (cut.length !== step.newNames.length)
    throw new Error(
      `${step.name}: the cut goes through ${cut.length} bodies, where Fusion's made ${step.newNames.length} new ones`,
    );
  const out = [];
  const made = [];
  for (const n of cut) {
    const [far, near] = await addSplit(step, bodies.get(n), [n, shown(n)]);
    out.push([n, near]);
    made.push(far);
  }
  const state = useStore.getState();
  const pieces = made.map((id) => state.items.find((i) => i.id === id));
  const named = nameNewBodies(
    step.newNames,
    pieces.map((item) => ({
      volume: Math.abs(meshVolume(unpackGeometryData(item.geometryData))),
      centre: new THREE.Vector3().copy(item.position),
    })),
    finished,
  );
  made.forEach((id, k) => {
    state.renameItem(id, shown(named[k]));
    out.push([named[k], id]);
  });
  return out;
}
