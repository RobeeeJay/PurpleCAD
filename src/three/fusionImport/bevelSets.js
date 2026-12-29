// Fusion rounds all of a fillet's edge sets at once, whatever their radii.
// Here they are one fillet with several radii, or one after the other, where
// the order decides whether OCC can build them at all.
import * as THREE from "three";
import { useStore } from "../../store";
import { waitForSettled } from "../../api/settle.js";
import { worldBox } from "../cameraControls/extrudeBoolean.js";
import { tessellateItem } from "../occClient.js";
import { activePrecision } from "../resolution.js";
import { addBevel, localSelection } from "./bodyEdits.js";
import { offFusion } from "./check.js";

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

// Near enough to Fusion's volume to look no further, as a share of the body.
const EXACT = 1e-6;

// Builds the sets, leaving no trace of the ways not taken.  Where two edges of
// different radii cross and the third stays sharp, Fusion makes each on the
// sharp body; where the third is rounded too, or two rounds share a narrow
// face, its body is the one the largest or the smallest leaves for the next
// (fusionImport/README.md).  So the sets are tried together as one fillet and
// then in turn, in the first order OCC takes whole, and the nearer to
// Fusion's volumes for the step (`measured`) stays, or the way in turn when
// those aren't known.  Returns what was built, or throws the first order's
// refusal.
export async function addBevelSets(sets, bodies, measured) {
  const off = offFusion(measured, bodies);
  let refusal = null;
  const build = async (steps) => {
    const built = [];
    try {
      for (const step of steps)
        for (const [id, part] of await bevelParts(step, bodies)) {
          await addBevel(part, id, true);
          built.push({ step: step.name, id });
        }
      return built;
    } catch (err) {
      refusal = err;
      await takeBack(built);
      return null;
    }
  };
  const takeBack = async (built) => {
    await waitForSettled();
    for (let k = 0; k < built.length; k++) useStore.getState().undo();
    await waitForSettled();
  };

  const together = await asOne(sets, bodies);
  const first = together && (await build([together]));
  const firstOff = first && (await off(first));
  if (firstOff != null && firstOff <= EXACT) return first;
  if (first) await takeBack(first);

  refusal = null;
  let firstRefusal = null;
  for (const order of bevelOrders(sets)) {
    const built = await build(order);
    firstRefusal ??= refusal;
    if (!built) continue;
    const inTurn = await off(built);
    if (firstOff == null || inTurn == null || inTurn <= firstOff) return built;
    await takeBack(built);
    break;
  }
  if (first) return build([together]);
  throw firstRefusal;
}

// The sets as one fillet of several radii, those of one radius joined; null
// when they have only one, or run on several bodies.
async function asOne(sets, bodies) {
  const bySize = bevelOrders(sets).find(
    (o) => new Set(o.map((s) => s.size)).size === o.length,
  );
  if (!bySize || bySize.length < 2) return null;
  for (const s of sets)
    if ((await bevelParts(s, bodies)).length > 1) return null;
  const [first, ...more] = bySize;
  return { ...first, name: sets[0].name.replace(/ \(\d+\)$/, ""), more };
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
// then went to the right one.  Null when a pick is still in several, or in no
// body; with `strays`, one in no body goes to the first.
export async function pickParts(step, bodies, strays = false) {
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
    if (!holds.length) return strays ? ids[0] : null;
    return holds.length > 1 ? touched(holds, pick) : holds[0];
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

// A bevel whose picks can't be shared out goes to its first body whole.  One
// pick on a body the import never made mustn't bring that about: a fillet
// under three chess pieces left the second sharp, 0.07% out, and said nothing.
export const bevelParts = async (step, bodies) =>
  (await pickParts(step, bodies, true)) ?? [[bodies.get(step.bodyName), step]];
