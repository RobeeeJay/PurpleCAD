// Fillets, chamfers, Offset Faces and embosses on a body the import has built:
// Fusion's edge and face picks moved into the body's frame and committed
// through the same tools a click uses.  Split out of execute.js.

import * as THREE from "three";
import { useStore } from "../../store";
import {
  buildChamferSourceAndSubGeo,
  commitChamferResult,
} from "../cameraControls/chamferCommit.js";
import { commitPushPull } from "../cameraControls/pushPull.js";
import { commitDeleteFaces } from "../cameraControls/deleteFaces.js";
import { commitEmboss } from "../cameraControls/emboss.js";
import {
  chamferOrFilletItem,
  splitItem,
  tessellateItem,
  withCommitGuard,
} from "../occClient.js";
import {
  extractDevelopableProfile,
  fitCylinderToFaceSet,
  fitSphereToFaceSet,
  triData,
} from "../embossFaceSet.js";
import { MM_PER_UNIT } from "../sceneObjects.js";
import { developableAnchor } from "../embossGeometry.js";
import { reviveDevelopable } from "../regenerateItems.js";
import { maxItemId } from "../../store/internals.js";
import { buildBrushTransform, withLivePolygons } from "../csgUtils.js";
import { activePrecision } from "../resolution.js";
import { waitForSettled } from "../../api/settle.js";
import { worldBox } from "../cameraControls/extrudeBoolean.js";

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
// a note for the alert when only part of it could be built, else null; with
// `whole`, a bevel that can't be built in full fails instead.
export async function addBevel(step, itemId, whole = false) {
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
      const partial = whole ? null : await partialBevel(step, subGeo, run);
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
    // radius that rounds them off completely, which our fillet builds on a
    // flat top but not on one that dips (the coaster holder's).  The full round only accepts a radius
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

// Delete Face, onFace for the same reason as Offset Faces.  OCC's refusal
// (the faces round them can't be extended) is the step's reason.
export async function addDeleteFaces(step, itemId) {
  const state = useStore.getState();
  const item = state.items.find((i) => i.id === itemId);
  const picks = localSelection(item, { edges: [], faces: step.faces });
  const done = await commitDeleteFaces({
    item,
    items: state.items,
    faces: picks.faces.map((x) => ({ ...x, onFace: true })),
    printPrecision: activePrecision(),
  });
  if (!done) throw new Error(`${step.name}: the Delete Face was refused`);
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

// The body's faces as OCC meshed them, each a list of its triangles' first
// index.  OCC meshes each face with nodes of its own, so triangles sharing a
// node are on one face and no two faces share one.
function meshFaces({ positions, indices }) {
  const parent = Array.from({ length: positions.length / 3 }, (_, k) => k);
  const root = (k) => {
    while (parent[k] !== k) k = parent[k] = parent[parent[k]];
    return k;
  };
  for (let t = 0; t < indices.length; t += 3) {
    parent[root(indices[t + 1])] = root(indices[t]);
    parent[root(indices[t + 2])] = root(indices[t]);
  }
  const faces = new Map();
  for (let t = 0; t < indices.length; t += 3) {
    const r = root(indices[t]);
    if (!faces.has(r)) faces.set(r, []);
    faces.get(r).push(t);
  }
  return faces;
}

const corner = ({ positions, indices }, t, j) =>
  new THREE.Vector3().fromArray(positions, 3 * indices[t + j]);

// The faces Fusion's picks name, whole.  Growing from the picked triangle
// across the curve-detection angle, as a click does, ran over the fillets
// round a tape dispenser's wall onto the whole body, and only a sphere
// fitted what it took.
function pickedFaces(mesh, faces, picks) {
  const tri = new THREE.Triangle();
  const at = new THREE.Vector3();
  const out = new Set();
  for (const { cx, cy, cz, nx, ny, nz } of picks) {
    const p = new THREE.Vector3(cx, cy, cz);
    const n = new THREE.Vector3(nx, ny, nz).normalize();
    let seed = null;
    let best = Infinity;
    for (const [face, tris] of faces)
      for (const t of tris) {
        tri.set(corner(mesh, t, 0), corner(mesh, t, 1), corner(mesh, t, 2));
        // Within the mesher's angle (0.3 rad) of the face's normal there.
        if (tri.getNormal(at).dot(n) < 0.9) continue;
        const d = tri.closestPointToPoint(p, at).distanceTo(p);
        if (d < best) [best, seed] = [d, face];
      }
    // A pick lies on its face; the mesh strays from a curved one by no more
    // than its deflection, a tenth of the Resolution.
    if (seed == null || best > activePrecision() / 10 + 1e-6) return null;
    out.add(seed);
  }
  return out;
}

// The picked faces and every wall face joined to them edge to edge that runs
// straight along `axis` as they do.  Fusion wraps a profile on past the faces
// it was given: a tape dispenser's three slots, 26.7 mm apart across a flat
// and the curved wall beside it, put the third on the curved wall at the
// flat's other side, which wasn't picked.  A fillet or a floor stops it.
function wallBand(mesh, faces, picked, axis) {
  const A = new THREE.Vector3(...axis).normalize();
  const n = new THREE.Vector3();
  const tri = new THREE.Triangle();
  const straight = (face) =>
    faces.get(face).every((t) => {
      tri.set(corner(mesh, t, 0), corner(mesh, t, 1), corner(mesh, t, 2));
      return tri.getArea() < 1e-12 || Math.abs(tri.getNormal(n).dot(A)) < 0.05;
    });
  // Faces meet where their nodes coincide: a grid of 1e-4 cells, and each
  // node looked for in its own cell and the ones round it.
  const h = 1e-4;
  const { positions, indices } = mesh;
  const faceOf = new Map();
  for (const [face, tris] of faces)
    for (const t of tris)
      for (let j = 0; j < 3; j++) faceOf.set(indices[t + j], face);
  const cells = new Map();
  const cell = (x, y, z) => `${x},${y},${z}`;
  for (const [k, face] of faceOf) {
    const c = cell(
      ...[0, 1, 2].map((d) => Math.round(positions[3 * k + d] / h)),
    );
    if (!cells.has(c)) cells.set(c, []);
    cells.get(c).push([k, face]);
  }
  const touching = (face) => {
    const count = new Map();
    const nodes = new Set(
      faces.get(face).flatMap((t) => [0, 1, 2].map((j) => indices[t + j])),
    );
    for (const k of nodes) {
      const [x, y, z] = [0, 1, 2].map((d) => positions[3 * k + d]);
      const [i, j, l] = [x, y, z].map((v) => Math.round(v / h));
      const met = new Set();
      for (let a = -1; a <= 1; a++)
        for (let b = -1; b <= 1; b++)
          for (let c = -1; c <= 1; c++)
            for (const [m, other] of cells.get(cell(i + a, j + b, l + c)) ??
              []) {
              if (other === face || met.has(other)) continue;
              const d = Math.hypot(
                positions[3 * m] - x,
                positions[3 * m + 1] - y,
                positions[3 * m + 2] - z,
              );
              if (d < h / 10) met.add(other);
            }
      for (const other of met) count.set(other, (count.get(other) ?? 0) + 1);
    }
    // Two nodes in common make an edge; one is only a corner.
    return [...count].filter(([, c]) => c >= 2).map(([f]) => f);
  };
  const band = new Set(picked);
  const queue = [...picked];
  while (queue.length) {
    for (const other of touching(queue.shift()))
      if (!band.has(other) && straight(other)) {
        band.add(other);
        queue.push(other);
      }
  }
  return band;
}

// Faces as flat x,y,z per triangle.
function faceSoup(mesh, faces, chosen) {
  const out = [];
  for (const face of chosen)
    for (const t of faces.get(face))
      for (let j = 0; j < 3; j++) out.push(...corner(mesh, t, j).toArray());
  return out;
}

// Where a line through `origin` along `dir` first meets the triangles, either
// way along it: { point, normal } or null.
function lineHit(soup, origin, dir) {
  let found = null;
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const c = new THREE.Vector3();
  const hit = new THREE.Vector3();
  for (const d of [dir, dir.clone().negate()]) {
    const ray = new THREE.Ray(origin, d);
    for (let k = 0; k < soup.length; k += 9) {
      a.fromArray(soup, k);
      b.fromArray(soup, k + 3);
      c.fromArray(soup, k + 6);
      if (!ray.intersectTriangle(a, b, c, false, hit)) continue;
      const t = hit.distanceTo(origin);
      if (found && t >= found.t) continue;
      const normal = new THREE.Triangle(a, b, c).getNormal(new THREE.Vector3());
      found = { t, point: hit.clone(), normal };
    }
  }
  return found;
}

// The directions PurpleCAD's emboss lays a profile's x and y along at its
// anchor, with no turn: the face's own frame (embossGeometry.js), and for a
// developable wall how far the anchor is from the height it centres on.
function embossFrame(faceSet, face) {
  const P = new THREE.Vector3(face.cx, face.cy, face.cz);
  if (faceSet?.developable) {
    const dev = faceSet.developable;
    const A = new THREE.Vector3(...dev.axis);
    const e1 = new THREE.Vector3(...dev.e1);
    const e2 = new THREE.Vector3(...dev.e2);
    const { a, b } = developableAnchor(dev, P.dot(e1), P.dot(e2));
    const du = dev.curve[b].u - dev.curve[a].u;
    const dv = dev.curve[b].v - dev.curve[a].v;
    const T = e1.clone().multiplyScalar(du).addScaledVector(e2, dv).normalize();
    const along = P.dot(A);
    const mid =
      Number.isFinite(dev.aMin) && Number.isFinite(dev.aMax)
        ? (dev.aMin + dev.aMax) / 2
        : along;
    return { T, B: A, axial: along - mid };
  }
  if (faceSet?.cylinder) {
    const cyl = faceSet.cylinder;
    const A = new THREE.Vector3(cyl.ax, cyl.ay, cyl.az).normalize();
    const C = new THREE.Vector3(cyl.cx || 0, cyl.cy || 0, cyl.cz || 0);
    const r = P.clone().sub(C);
    const e1 = r.addScaledVector(A, -r.dot(A)).normalize();
    return { T: A.clone().cross(e1).normalize(), B: A, axial: 0 };
  }
  const q = new THREE.Quaternion().setFromUnitVectors(
    new THREE.Vector3(0, 0, 1),
    new THREE.Vector3(face.nx, face.ny, face.nz).normalize(),
  );
  return {
    T: new THREE.Vector3(1, 0, 0).applyQuaternion(q),
    B: new THREE.Vector3(0, 1, 0).applyQuaternion(q),
    axial: 0,
  };
}

// A Fusion emboss the way the emboss tool commits one: the profiles, the
// faces a click on each of Fusion's would select, and the anchor put where
// the profiles' middle projects onto those faces along the sketch's normal.
// The turn and mirror lay the sketch's own axes along the faces' frame there.
export async function addEmboss(step, itemId, profiles) {
  const state = useStore.getState();
  const item = state.items.find((i) => i.id === itemId);
  const printPrecision = activePrecision();
  const mesh = (
    await tessellateItem({
      source: item,
      allItems: state.items,
      printPrecision,
    })
  )?.geometryData;
  if (!mesh) throw new Error(`${step.name}: its body has no surface`);
  const { faces: picks } = localSelection(item, {
    edges: [],
    faces: step.faces,
  });
  const faces = meshFaces(mesh);
  const picked = pickedFaces(mesh, faces, picks);
  if (!picked)
    throw new Error(`${step.name}: its faces weren't found on ${item.name}`);
  // The profiles project onto the picked faces alone; the wrap runs on
  // round the wall beyond them.
  const soup = faceSoup(mesh, faces, picked);
  const { normals, centroids } = triData(soup);
  let dev = extractDevelopableProfile(soup, normals);
  let cyl = dev ? null : fitCylinderToFaceSet(normals, centroids);
  const wallAxis = dev?.axis ?? (cyl && [cyl.ax, cyl.ay, cyl.az]);
  const band = wallAxis && wallBand(mesh, faces, picked, wallAxis);
  if (band?.size > picked.size) {
    const wide = faceSoup(mesh, faces, band);
    const wideDev = extractDevelopableProfile(wide, triData(wide).normals);
    if (wideDev) [dev, cyl] = [wideDev, null];
  }
  const sph = dev || cyl ? null : fitSphereToFaceSet(normals, soup);
  if (sph)
    throw new Error(
      `${step.name}: its faces are a sphere, which the import doesn't wrap onto yet`,
    );
  // The wall's curve as the emboss will wrap it: rebuilt from the live sketch
  // polygon (emboss.js#buildEmbossRecipe), not the mesh it was found on.
  const faceSet = dev
    ? reviveDevelopable(
        { developable: dev },
        withLivePolygons({ ...item }, state.items, printPrecision),
      )
    : cyl
      ? { cylinder: cyl }
      : null;

  // The profiles' middle, as the emboss centres them, and the sketch's axes,
  // all in the body's frame.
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
  const first = profiles[0];
  const turn = new THREE.Quaternion().setFromEuler(
    new THREE.Euler(first.rotation.x, first.rotation.y, first.rotation.z),
  );
  const box = new THREE.Box2();
  for (const p of profiles)
    for (const q of p.polygon2D) box.expandByPoint(new THREE.Vector2(q.x, q.y));
  const mid = box.getCenter(new THREE.Vector2());
  const origin = new THREE.Vector3(mid.x, mid.y, 0)
    .applyQuaternion(turn)
    .add(
      new THREE.Vector3(first.position.x, first.position.y, first.position.z),
    )
    .applyMatrix4(inv);
  const axis = (x, y, z) =>
    new THREE.Vector3(x, y, z).applyQuaternion(turn).transformDirection(inv);
  const sx = axis(1, 0, 0);
  const sy = axis(0, 1, 0);
  const hit = lineHit(soup, origin, axis(0, 0, 1));
  if (!hit)
    throw new Error(
      `${step.name}: its profiles don't project onto the faces it embosses`,
    );
  const face = {
    nx: hit.normal.x,
    ny: hit.normal.y,
    nz: hit.normal.z,
    cx: hit.point.x,
    cy: hit.point.y,
    cz: hit.point.z,
  };
  const frame = embossFrame(faceSet, face);
  // The sketch's axes in the frame's: a mirror where they turn the other way
  // round the face's normal, as a sketch facing into the body does.
  const m = [
    [sx.dot(frame.T), sy.dot(frame.T)],
    [sx.dot(frame.B), sy.dot(frame.B)],
  ];
  const mirror = m[0][0] * m[1][1] - m[0][1] * m[1][0] < 0;
  const mx = mirror ? -1 : 1;
  const mm = MM_PER_UNIT * (item.scale?.x ?? 1);
  const params = {
    deboss: step.depthMm < 0,
    distanceMm: Math.abs(step.depthMm),
    projection: faceSet ? "conform" : "center",
    angleDeg: (Math.atan2(mx * m[1][0], mx * m[0][0]) * 180) / Math.PI,
    offsetMm: 0,
    offsetVMm: frame.axial * mm,
    scale: 1,
    mirrorH: mirror,
    mirrorV: false,
  };
  const store = useStore.getState();
  store.startEmbossTool();
  store.setEmbossProfiles(profiles);
  store.setEmbossFaceSelection({
    itemId,
    face,
    faceSet,
    faceTris: soup,
    faceCount: step.faces.length,
    valid: true,
    keepPicking: false,
  });
  store.updateEmbossParams(params);
  const done = await commitEmboss({
    items: useStore.getState().items,
    printPrecision,
  });
  if (!done) {
    const why = useStore.getState().toolError;
    useStore.getState().cancelEmbossTool();
    useStore.getState().setToolError(null);
    throw new Error(
      `${step.name}: the emboss was refused${why ? ` (${why})` : ""}`,
    );
  }
  await waitForSettled();
}

// A bevel Fusion ran on several bodies at once, as one bevel per body: each
// pick goes to the body whose bounds hold it.  A drum stick holder rounds a
// face of the holder and the same face of its copy in one fillet, and on the
// holder alone the copy's face was nowhere to be found.  When a pick is in no
// body's bounds, or in several, the whole bevel goes to the first body, as
// it always did.
export function bevelParts(step, bodies) {
  const first = bodies.get(step.bodyName);
  const ids = [
    ...new Set((step.bodyNames ?? []).map((n) => bodies.get(n))),
  ].filter((id) => id != null);
  if (ids.length < 2) return [[first, step]];
  const items = useStore.getState().items;
  const boxes = ids.map((id) =>
    worldBox(items.find((i) => i.id === id))?.expandByScalar(1e-3),
  );
  const owner = (points) => {
    const holds = ids.filter((_, k) =>
      points.every((p) => boxes[k]?.containsPoint(new THREE.Vector3(...p))),
    );
    return holds.length === 1 ? holds[0] : null;
  };
  const edgeOwners = step.edges.map((e) => owner([e.a, e.b]));
  const faceOwners = step.faces.map((f) => owner([f.point]));
  if ([...edgeOwners, ...faceOwners].includes(null)) return [[first, step]];
  return ids
    .map((id) => [
      id,
      {
        ...step,
        edges: step.edges.filter((_, k) => edgeOwners[k] === id),
        faces: step.faces.filter((_, k) => faceOwners[k] === id),
      },
    ])
    .filter(([, part]) => part.edges.length || part.faces.length);
}
