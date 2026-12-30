// Fusion rounds all of a fillet's edge sets at once, whatever their radii.
// Here they are one fillet with several radii, or one after the other, where
// the order decides whether OCC can build them at all.
import * as THREE from "three";
import { useStore } from "../../store";
import { waitForSettled } from "../../api/settle.js";
import { worldBox } from "../cameraControls/extrudeBoolean.js";
import { tessellateItem } from "../occClient.js";
import { activePrecision } from "../resolution.js";
import { MM_PER_UNIT } from "../sceneObjects/dimensions.js";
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

// The bodies in `ids` a pick may be on: one, or several when it is as near one
// as another.  Two bodies that touch share the edge between them, so where the
// pick itself is on both, the faces either side of it decide.  `mesh` draws a
// body.
async function touched(ids, { edges, faces }, mesh) {
  const { items } = useStore.getState();
  const beside = edges.flatMap((e) => e.beside ?? []);
  // How far off a body it is on a point can be: what is straight or flat is
  // drawn exactly, and anything else only to the drawing's precision.
  const off = (exact) => (exact ? 1e-4 : activePrecision() / MM_PER_UNIT);
  const facing = (picks) => (f, k) => ({
    at: [f.cx, f.cy, f.cz],
    normal: [f.nx, f.ny, f.nz],
    off: off(picks[k].flat),
  });
  const gaps = [];
  for (const id of ids) {
    const item = items.find((i) => i.id === id);
    const own = localSelection(item, { edges, faces });
    const next = localSelection(item, { edges: [], faces: beside });
    const drawing = await mesh(id);
    gaps.push({
      id,
      own: furthest(drawing, [
        ...own.edges.flatMap((e, k) => {
          const to = off(edges[k].curve === "Line3D");
          return [
            { at: [e.ax, e.ay, e.az], off: to },
            { at: [e.bx, e.by, e.bz], off: to },
          ];
        }),
        ...own.faces.map(facing(faces)),
      ]),
      beside: furthest(drawing, next.faces.map(facing(beside))),
    });
  }
  const nearest = (held, by) => {
    const least = Math.min(...held.map((g) => g[by]));
    return held.filter((g) => g[by] <= Math.max(1, 2 * least));
  };
  return nearest(nearest(gaps, "own"), "beside").map((g) => g.id);
}

// How far the furthest of `points` is from a mesh, against how far it may be
// (`off`); one with a normal, from the triangles that face its way: a body
// touching this one there faces back.
function furthest(mesh, points) {
  if (!mesh) return Infinity;
  const { positions, indices } = mesh;
  const corner = (k) =>
    new THREE.Vector3().fromArray(positions, 3 * indices[k]);
  const at = points.map((p) => new THREE.Vector3(...p.at));
  const normals = points.map((p) => p.normal && new THREE.Vector3(...p.normal));
  const gaps = at.map(() => Infinity);
  const triangle = new THREE.Triangle();
  const foot = new THREE.Vector3();
  const way = new THREE.Vector3();
  for (let k = 0; k < indices.length; k += 3) {
    triangle.set(corner(k), corner(k + 1), corner(k + 2)).getNormal(way);
    at.forEach((q, n) => {
      if (normals[n] && normals[n].dot(way) < 0.5) return;
      const d = triangle.closestPointToPoint(q, foot).distanceTo(q);
      gaps[n] = Math.min(gaps[n], d);
    });
  }
  return Math.max(0, ...gaps.map((d, n) => d / points[n].off));
}

// A step Fusion ran on several bodies at once, as one step per body: each
// pick goes to the body whose bounds hold it.  A drum stick holder rounds a
// face of the holder and the same face of its copy in one fillet, and on the
// holder alone the copy's face was nowhere to be found.  Bounds overlap where
// bodies interlock, and there the pick goes to the body it touches: a
// keyboard case split along a stepped line lost the rounds of its whole left
// half, because three of its edges were in both halves' bounds and everything
// then went to the right one.
//
// Null when a pick is still in several, or in no body.  With `unsure`, one in
// no body goes to the first, and one in several to the one of them no other
// pick is on, since Fusion lists only bodies the step changed: a scanner has
// the same row of holes in two bodies, and rounds eight on one and six on the
// other.
export async function pickParts(step, bodies, unsure = false) {
  const ids = [
    ...new Set((step.bodyNames ?? []).map((n) => bodies.get(n))),
  ].filter((id) => id != null);
  if (ids.length < 2) return [[bodies.get(step.bodyName), step]];
  const boxes = [];
  for (const id of ids) boxes.push((await bodyBox(id))?.expandByScalar(1e-3));
  const meshes = new Map();
  const mesh = async (id) => {
    const { items } = useStore.getState();
    if (!meshes.has(id))
      meshes.set(
        id,
        await drawn(
          items.find((i) => i.id === id),
          items,
        ),
      );
    return meshes.get(id);
  };
  const owners = async (points, pick) => {
    const holds = ids.filter((_, k) =>
      points.every((p) => boxes[k]?.containsPoint(new THREE.Vector3(...p))),
    );
    return holds.length > 1 ? touched(holds, pick, mesh) : holds;
  };
  const edgeOwners = [];
  for (const e of step.edges ?? [])
    edgeOwners.push(await owners([e.a, e.b], { edges: [e], faces: [] }));
  const faceOwners = [];
  for (const f of step.faces)
    faceOwners.push(await owners([f.point], { edges: [], faces: [f] }));
  const all = [...edgeOwners, ...faceOwners];
  if (!unsure && all.some((o) => o.length !== 1)) return null;
  const sure = new Set(all.filter((o) => o.length === 1).flat());
  const ownerOf = (o) => o.find((id) => !sure.has(id)) ?? o[0] ?? ids[0];
  return ids
    .map((id) => [
      id,
      {
        ...step,
        edges: (step.edges ?? []).filter(
          (_, k) => ownerOf(edgeOwners[k]) === id,
        ),
        faces: step.faces.filter((_, k) => ownerOf(faceOwners[k]) === id),
      },
    ])
    .filter(([, part]) => part.edges.length || part.faces.length);
}

// A bevel is made with every pick, whether or not it is certain whose it is.
// One pick on a body the import never made mustn't stop the rest: a fillet
// under three chess pieces left the second sharp, 0.07% out, and said nothing.
export const bevelParts = (step, bodies) => pickParts(step, bodies, true);
