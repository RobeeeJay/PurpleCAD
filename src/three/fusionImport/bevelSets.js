// Fusion rounds all of a fillet's edge sets at once, whatever their radii; a
// PurpleCAD fillet has one radius, so they are built one after the other, and
// where they meet, the order decides whether OCC can build them at all.
import * as THREE from "three";
import { useStore } from "../../store";
import { waitForSettled } from "../../api/settle.js";
import { worldBox } from "../cameraControls/extrudeBoolean.js";
import { tessellateItem } from "../occClient.js";
import { activePrecision } from "../resolution.js";
import { addBevel, localSelection } from "./bodyEdits.js";

// The orders worth trying, each a list of steps: Fusion's own; the sets of one
// radius as one fillet, the largest radius first, so a smaller round rolls
// along an edge that is already rounded (a frame's rim after its uprights);
// and Fusion's backwards.
export function bevelOrders(sets) {
  const bySize = new Map();
  for (const s of sets) {
    const same = bySize.get(s.size);
    bySize.set(
      s.size,
      same
        ? {
            ...same,
            edges: [...same.edges, ...s.edges],
            faces: [...same.faces, ...s.faces],
          }
        : s,
    );
  }
  const largestFirst = [...bySize.values()].sort((a, b) => b.size - a.size);
  const orders = [sets, largestFirst, [...sets].reverse()];
  const alike = (a, b) =>
    a.length === b.length && a.every((s, k) => s === b[k]);
  return orders.filter(
    (o, k) => !orders.slice(0, k).some((earlier) => alike(earlier, o)),
  );
}

// Builds the sets in the first of those orders OCC takes whole, leaving no
// trace of the others.  Returns what was built, or throws the first order's
// refusal.
export async function addBevelSets(sets, bodies) {
  let refusal = null;
  for (const order of bevelOrders(sets)) {
    const built = [];
    try {
      for (const step of order)
        for (const [id, part] of await bevelParts(step, bodies)) {
          await addBevel(part, id, true);
          built.push({ step: step.name, id });
        }
      return built;
    } catch (err) {
      refusal ??= err;
      await waitForSettled();
      for (let k = 0; k < built.length; k++) useStore.getState().undo();
      await waitForSettled();
    }
  }
  throw refusal;
}

const drawn = async (item, allItems) =>
  (
    await tessellateItem({
      source: item,
      allItems,
      printPrecision: activePrecision(),
    })
  )?.geometryData;

// A body's box in the scene.  A primitive holds only its measurements, so it
// is drawn first.
export async function bodyBox(id) {
  const { items } = useStore.getState();
  const item = items.find((i) => i.id === id);
  return (
    worldBox(item) ??
    worldBox({ ...item, geometryData: await drawn(item, items) })
  );
}

// The body in `ids` whose surface a pick lies on, or null when it lies on
// more than one of them as near as makes no difference.
async function touched(ids, { edges, faces }) {
  const { items } = useStore.getState();
  const gaps = [];
  for (const id of ids) {
    const item = items.find((i) => i.id === id);
    const mesh = await drawn(item, items);
    const local = localSelection(item, { edges, faces });
    const points = [
      ...local.edges.flatMap((e) => [
        [e.ax, e.ay, e.az],
        [e.bx, e.by, e.bz],
      ]),
      ...local.faces.map((f) => [f.cx, f.cy, f.cz]),
    ];
    gaps.push({ id, gap: mesh ? furthest(mesh, points) : Infinity });
  }
  const [near, next] = gaps.sort((a, b) => a.gap - b.gap);
  return next.gap > 1e-4 && near.gap < next.gap / 2 ? near.id : null;
}

// How far the furthest of `points` is from a mesh.
function furthest({ positions, indices }, points) {
  const corner = (k) =>
    new THREE.Vector3().fromArray(positions, 3 * indices[k]);
  const at = points.map((p) => new THREE.Vector3(...p));
  const gaps = at.map(() => Infinity);
  const triangle = new THREE.Triangle();
  const foot = new THREE.Vector3();
  for (let k = 0; k < indices.length; k += 3) {
    triangle.set(corner(k), corner(k + 1), corner(k + 2));
    at.forEach((q, n) => {
      const d = triangle.closestPointToPoint(q, foot).distanceTo(q);
      gaps[n] = Math.min(gaps[n], d);
    });
  }
  return Math.max(...gaps);
}

// A step Fusion ran on several bodies at once, as one step per body: each
// pick goes to the body whose bounds hold it.  A drum stick holder rounds a
// face of the holder and the same face of its copy in one fillet, and on the
// holder alone the copy's face was nowhere to be found.  Bounds overlap where
// bodies interlock, and there the pick goes to the body it touches: a
// keyboard case split along a stepped line lost the rounds of its whole left
// half, because three of its edges were in both halves' bounds and everything
// then went to the right one.  Null when a pick is still in no body, or in
// several.
export async function pickParts(step, bodies) {
  const ids = [
    ...new Set((step.bodyNames ?? []).map((n) => bodies.get(n))),
  ].filter((id) => id != null);
  if (ids.length < 2) return [[bodies.get(step.bodyName), step]];
  const boxes = [];
  for (const id of ids) boxes.push((await bodyBox(id))?.expandByScalar(1e-3));
  const owner = async (points, pick) => {
    const holds = ids.filter((_, k) =>
      points.every((p) => boxes[k]?.containsPoint(new THREE.Vector3(...p))),
    );
    return holds.length > 1 ? touched(holds, pick) : (holds[0] ?? null);
  };
  const edgeOwners = [];
  for (const e of step.edges ?? [])
    edgeOwners.push(await owner([e.a, e.b], { edges: [e], faces: [] }));
  const faceOwners = [];
  for (const f of step.faces)
    faceOwners.push(await owner([f.point], { edges: [], faces: [f] }));
  if ([...edgeOwners, ...faceOwners].includes(null)) return null;
  return ids
    .map((id) => [
      id,
      {
        ...step,
        edges: (step.edges ?? []).filter((_, k) => edgeOwners[k] === id),
        faces: step.faces.filter((_, k) => faceOwners[k] === id),
      },
    ])
    .filter(([, part]) => part.edges.length || part.faces.length);
}

// A bevel whose picks can't be shared out goes to its first body whole.
export const bevelParts = async (step, bodies) =>
  (await pickParts(step, bodies)) ?? [[bodies.get(step.bodyName), step]];
