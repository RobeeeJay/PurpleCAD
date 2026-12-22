// Fillets, chamfers and Offset Faces on a body the import has built:
// Fusion's edge and face picks moved into the body's frame and committed
// through the same tools a click uses.  Split out of execute.js.

import * as THREE from "three";
import { useStore } from "../../store";
import {
  buildChamferSourceAndSubGeo,
  commitChamferResult,
} from "../cameraControls/chamferCommit.js";
import { commitPushPull } from "../cameraControls/pushPull.js";
import {
  chamferOrFilletItem,
  splitItem,
  withCommitGuard,
} from "../occClient.js";
import { maxItemId } from "../../store/internals.js";
import { buildBrushTransform } from "../csgUtils.js";
import { activePrecision } from "../resolution.js";
import { waitForSettled } from "../../api/settle.js";

// World-frame points and normals into the frame the fillet searches: the
// body's OCC frame, which buildBrushTransform places in the world.  (A click
// records the same frame off the mesh; this needs no mesh, so it also runs
// under vitest.)
export function localSelection(item, step) {
  const { position, rotation, scale } = buildBrushTransform(item);
  const inv = new THREE.Matrix4()
    .compose(
      new THREE.Vector3(position.x, position.y, position.z),
      new THREE.Quaternion().setFromEuler(
        new THREE.Euler(rotation.x || 0, rotation.y || 0, rotation.z || 0),
      ),
      new THREE.Vector3(scale.x, scale.y, scale.z),
    )
    .invert();
  const at = (p) => new THREE.Vector3(...p).applyMatrix4(inv);
  const edges = step.edges.map(({ a, b, dir }) => {
    const pa = at(a);
    const pb = at(b);
    return {
      ax: pa.x,
      ay: pa.y,
      az: pa.z,
      bx: pb.x,
      by: pb.y,
      bz: pb.z,
      ...(dir && {
        dir: new THREE.Vector3(...dir).transformDirection(inv).toArray(),
      }),
    };
  });
  const faces = step.faces.map(({ point, normal }) => {
    const c = at(point);
    const n = new THREE.Vector3(...normal).transformDirection(inv);
    return { nx: n.x, ny: n.y, nz: n.z, cx: c.x, cy: c.y, cz: c.z };
  });
  return { itemId: item.id, edges, faces };
}

// The direction an edge leaves one of its ends (0 its start, 1 its end) in,
// into the edge: exact for a line and an arc (the circle through its start,
// middle and end), along the chord to its middle for any other curve.
function leaving(edge, which) {
  const sub = (p, q) => [p[0] - q[0], p[1] - q[1], p[2] - q[2]];
  const cross = (p, q) => [
    p[1] * q[2] - p[2] * q[1],
    p[2] * q[0] - p[0] * q[2],
    p[0] * q[1] - p[1] * q[0],
  ];
  const dot = (p, q) => p[0] * q[0] + p[1] * q[1] + p[2] * q[2];
  const unit = (p) => {
    const l = Math.hypot(...p);
    return l > 0 ? p.map((v) => v / l) : p;
  };
  const [s, t] = edge.ends;
  const p = which ? t : s;
  const m = edge.mid;
  if (edge.curve === "Line3D" || !m) return unit(sub(which ? s : t, p));
  if (edge.curve === "Arc3D") {
    // Centre of the circle through s, m, t, in the plane they span.
    const u = sub(m, s);
    const v = sub(t, s);
    const n = cross(u, v);
    const nn = dot(n, n);
    if (nn > 1e-24) {
      const k1 = dot(u, u);
      const k2 = dot(v, v);
      const w = cross(n, u).map((x) => x * k2);
      const z = cross(v, n).map((x) => x * k1);
      const c = s.map((x, i) => x + (w[i] + z[i]) / (2 * nn));
      const tangent = unit(cross(n, sub(p, c)));
      return dot(tangent, sub(m, p)) >= 0 ? tangent : tangent.map((x) => -x);
    }
  }
  return unit(sub(m, p));
}

// The edges of a Fusion fillet or chamfer in chains, as OCC groups them into
// contours: edges that meet end to end AND run on into each other smoothly
// (within 2 degrees).  Where two edges meet at an angle, OCC has to build a
// corner, and that is where it can fail.  Indices into `edges`, chains in the
// order their first edge comes.
export function edgeChains(edges) {
  const parent = edges.map((_, k) => k);
  const root = (k) => (parent[k] === k ? k : (parent[k] = root(parent[k])));
  const same = (p, q) =>
    Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]) < 1e-6;
  const smooth = Math.cos((2 * Math.PI) / 180);
  for (let i = 0; i < edges.length; i++)
    for (let j = i + 1; j < edges.length; j++)
      for (const a of [0, 1])
        for (const b of [0, 1]) {
          if (!edges[i].ends || !edges[j].ends) continue;
          if (!same(edges[i].ends[a], edges[j].ends[b])) continue;
          const di = leaving(edges[i], a);
          const dj = leaving(edges[j], b);
          if (di[0] * dj[0] + di[1] * dj[1] + di[2] * dj[2] < -smooth)
            parent[root(j)] = root(i);
        }
  const chains = new Map();
  edges.forEach((_, k) => {
    const r = root(k);
    if (!chains.has(r)) chains.set(r, []);
    chains.get(r).push(k);
  });
  return [...chains.values()];
}

// When OCC refuses a bevel whole, as much of it as OCC will build: its
// chains added one at a time, each kept if the bevel still builds with it.
// OCC can't join two fillets where they meet over an inside corner -- the
// Fusion medal's rim and the outline of its hook, at the hook's legs -- though
// it builds each on its own.  Returns null when no chain builds, or when
// there is only one (nothing to split).
export async function partialBevel(step, subGeo, run) {
  const chains = edgeChains(step.edges);
  if (chains.length < 2) return null;
  let kept = [];
  let result = null;
  const left = [];
  for (const chain of chains) {
    const trying = [...kept, ...chain];
    try {
      const r = await run(false, {
        edges: trying.map((k) => subGeo.edges[k]),
        faces: [],
      });
      if (r) {
        kept = trying;
        result = r;
      } else left.push(chain);
    } catch {
      left.push(chain);
    }
  }
  if (!result) return null;
  return {
    result,
    picked: { edges: kept.map((k) => subGeo.edges[k]), faces: [] },
    left: left.flat(),
  };
}

// A fillet or chamfer the way the bevel tool commits it.  A chamfer is the
// same op with one segment, and an angle or a second distance when its two
// sides differ.  Returns
// a note for the alert when only part of it could be built, else null.
export async function addBevel(step, itemId) {
  const state = useStore.getState();
  const item = state.items.find((i) => i.id === itemId);
  const printPrecision = activePrecision();
  const amount = step.size;
  const angleRad = step.angle ?? null;
  // The second of two distances, on the face the edges' directions don't
  // name.
  const amount2 = step.size2 ?? null;
  const chamfer = step.kind === "chamfer";
  const segments = chamfer ? 1 : 3;
  // Fusion's face points lie on their faces, so they are matched onFace, as
  // push/pull's are: the nearest face, however far, rounded the wall beside
  // an emboss the import never built.
  const local = localSelection(item, step);
  const { source, subGeo } = buildChamferSourceAndSubGeo({
    item,
    items: state.items,
    selectedSubGeometry: {
      ...local,
      faces: local.faces.map((x) => ({ ...x, onFace: true })),
    },
    amount,
    segments,
    printPrecision,
    editing: false,
    append: false,
  });
  const run = (fullRound, picked) =>
    withCommitGuard(() =>
      chamferOrFilletItem({
        source,
        subGeo: picked,
        amount,
        angleRad,
        fusionAngle: angleRad != null,
        amount2,
        segments,
        fullRound,
        allItems: state.items,
        printPrecision,
      }),
    );
  let result;
  let fullRound = false;
  let picked = subGeo;
  let note = null;
  try {
    result = await run(false, subGeo);
  } catch (err) {
    if (step.edges.length && !step.faces.length) {
      const partial = await partialBevel(step, subGeo, run);
      if (!partial) throw err;
      ({ result, picked } = partial);
      const what = chamfer ? "chamfer" : "fillet";
      const left = partial.left.map((k) => step.edges[k]);
      const mm = left.reduce((t, e) => t + (e.mm ?? 0), 0);
      note =
        `${step.name}: ${step.edges.length - left.length} of its ${step.edges.length} edges have the ${what}; ` +
        `the other ${left.length} (${Number(mm.toPrecision(3))} mm of edge) are left sharp, because OCC ` +
        `couldn't join their ${what} to the rest where they meet.`;
    }
    // Fusion fillets the faces it was given; when their width is twice the
    // radius that rounds them off completely (the coaster holder's wall top),
    // which OCC's fillet can't build.  The full round only accepts a radius
    // of half the faces' width, so it can't stand in for any other fillet.
    else if (chamfer || step.edges.length || !step.faces.length) throw err;
    else {
      // Grown along smooth edges: Fusion names each face by one point, and a
      // face in Fusion can be many here (one per bezier of a
      // converted spline), so the round finds the rest of its strip itself.
      const grown = {
        ...subGeo,
        faces: subGeo.faces.map((f) => ({ ...f, smoothDeg: 1 })),
      };
      try {
        result = await run(true, grown);
        fullRound = true;
        picked = grown;
      } catch (round) {
        throw new Error(`${err.message} As a full round: ${round.message}`);
      }
    }
  }
  if (!result)
    throw new Error(
      `${step.name}: the ${chamfer ? "chamfer" : "fillet"} was refused`,
    );
  commitChamferResult(
    item,
    source,
    result,
    picked,
    {
      kind: "chamfer",
      amount,
      segments,
      angleRad,
      ...(angleRad != null && { fusionAngle: true }),
      ...(amount2 != null && { amount2 }),
      ...(fullRound && { fullRound: true }),
      regeneratedAt: printPrecision,
    },
    chamfer ? "Chamfered" : fullRound ? "Rounded off" : "Filleted",
  );
  await waitForSettled();
  return note;
}

// Offset Faces, the way the push/pull tool commits it in its Offset mode.
// Fusion's points lie on its faces, so they are matched onFace: only a face
// the point is on will do, and a face that isn't there (it is on another
// body, or this body came out different) fails the step instead of moving
// the nearest face that faces the same way.
export async function addPushPull(step, itemId) {
  const state = useStore.getState();
  const item = state.items.find((i) => i.id === itemId);
  const picks = localSelection(item, { edges: [], faces: step.faces });
  const done = await commitPushPull({
    item,
    items: state.items,
    selectedSubGeometry: {
      faces: picks.faces.map((x) => ({ ...x, onFace: true })),
    },
    distanceMm: step.distanceMm,
    offset: !!step.offset,
    printPrecision: activePrecision(),
  });
  if (!done) throw new Error(`${step.name}: the push/pull was refused`);
  await waitForSettled();
}

// A plane Split as the Split dialog commits one: both pieces carry the
// re-cut recipe and the body is hidden from the step on.  `names` are the
// pieces' names, the +normal side's first.  Returns their ids in that order.
// No mesh fallback: a piece OCC can't cut can't be re-cut on a recalc
// either.
export async function addSplit(step, itemId, names) {
  const state = useStore.getState();
  const target = state.items.find((i) => i.id === itemId);
  // The turn that takes +Z onto the normal, read off the normal with atan2:
  // Rx(a) Ry(b) takes +Z to (sin b, -sin a cos b, cos a cos b).  Through a
  // quaternion the Euler comes back by asin, which near a quarter turn about
  // Y (a plane facing along X) loses half its digits, and the cut leaned
  // 2e-8 rad.
  const [nx, ny, nz] = new THREE.Vector3(...step.normal).normalize().toArray();
  const [x, y, z] = step.point;
  const plane = {
    position: { x, y, z },
    rotation: {
      x: Math.atan2(-ny, nz),
      y: Math.atan2(nx, Math.hypot(ny, nz)),
      z: 0,
    },
  };
  const printPrecision = activePrecision();
  const result = await withCommitGuard(() =>
    splitItem({ target, plane, allItems: state.items, printPrecision }),
  );
  if (!result?.partA || !result?.partB)
    throw new Error(
      `${step.name}: the plane doesn't cut ${target.name} in two`,
    );
  const firstId = maxItemId(state.history) + 1;
  const parts = [result.partA, result.partB].map((p, i) => ({
    id: firstId + i,
    name: names[i],
    type: "csg",
    children: [],
    parentId: target.parentId ?? null,
    position: p.position,
    rotation: { x: 0, y: 0, z: 0 },
    scale: { x: 1, y: 1, z: 1 },
    geometryData: p.geometryData,
    regenerator: {
      kind: "split",
      sourceId: target.id,
      plane,
      side: i === 0 ? "a" : "b",
      center: p.position,
      regeneratedAt: printPrecision,
    },
    ...(target.material && { material: target.material }),
  }));
  state.splitIntoParts(target.id, parts);
  await waitForSettled();
  return parts.map((p) => p.id);
}
