// Build a Fusion import plan (plan.js) into the open document: variables,
// sketches, extrudes, lofts and fillets, each through the same commit path its
// tool uses, waiting for the model to settle after every step.

import { placeTexts, textRegions } from "./texts.js";
import * as THREE from "three";
import { useStore } from "../../store";
import { maxItemId } from "../../store/internals.js";
import { buildExtrudeDef } from "../cameraControls/extrude.js";
import {
  runCutExtrudes,
  runExtrudeUnion,
} from "../cameraControls/extrudeBoolean.js";
import { resolveItemDepth } from "../geometryParams.js";
import { MOVED_AND_TURNED } from "../../store/uiToolReset.js";
import { variablesToMap } from "../../utils/formulas.js";
import {
  buildChamferSourceAndSubGeo,
  commitChamferResult,
} from "../cameraControls/chamferCommit.js";
import { commitPushPull } from "../cameraControls/pushPull.js";
import {
  chamferOrFilletItem,
  loftItem,
  withCommitGuard,
} from "../occClient.js";
import {
  buildBrushTransform,
  regionsAmong,
  withLiveDepth,
  withLivePolygons,
} from "../csgUtils.js";
import { readFaceProfile } from "../cameraControls/extrudeGeometry.js";
import { activePrecision } from "../resolution.js";
import { polyArea, polyAreaCentroid } from "../sceneObjects/polygonUtil.js";
import { extrudeProfile } from "../../api/profiles.js";
import { regionsWithShapes } from "../sceneObjects/closedLoops.js";
import { waitForSettled } from "../../api/settle.js";
import { duplicateBody, patternBody } from "../duplicateBody.js";
import { commitBoolean } from "../booleanCommit.js";

// How far a region's area may differ from the Fusion profile it stands for.
// Regions are measured off finely sampled polygons (MATCH_PRECISION_MM), so
// this covers Fusion's rounding, not sampling.
const AREA_TOLERANCE = 0.02;
// How far a region's centroid may sit from the profile's, as a fraction of
// the profile's size (the square root of its area).  A 32-segment polygon
// moves a centroid by far less; the medal's wrong match was 23% off.
const CENTROID_TOLERANCE = 0.05;
// Chord deviation the regions are sampled at for matching, in mm.
const MATCH_PRECISION_MM = 0.001;
// Fusion's areas and volumes are exact, so a body unchanged since its
// extrude agrees with its prism far inside this.
const VOLUME_MATCH = 1e-4;

const regionArea = (r) =>
  polyArea(r.polygon) - r.holes.reduce((s, h) => s + polyArea(h), 0);

// The centroid of what a region leaves once its holes are out, as Fusion
// measures a profile's: the outline's alone sat a plate's bore-side centroid
// 1.68 mm from Fusion's, past the match tolerance.
function regionCentroid(r) {
  const c = polyAreaCentroid(r.polygon);
  let a = polyArea(r.polygon);
  let x = a * c.x;
  let y = a * c.y;
  for (const h of r.holes) {
    const ha = polyArea(h);
    const hc = polyAreaCentroid(h);
    a -= ha;
    x -= ha * hc.x;
    y -= ha * hc.y;
  }
  return { x: x / a, y: y / a };
}

function addSketch(step) {
  const s = useStore.getState();
  const id = maxItemId(s.history) + 1;
  s.addItem({
    id,
    name: step.name,
    type: "sketch",
    children: [],
    parentId: null,
    position: step.position,
    rotation: step.rotation,
    scale: { x: 1, y: 1, z: 1 },
    shapes: step.shapes,
    constraints: step.constraints ?? [],
    ...(step.underlay ? { underlay: step.underlay } : {}),
  });
  // A selected sketch drops the viewport into sketch mode, which defers the
  // recalculation -- nothing would settle (src/api/README.md).
  useStore.getState().selectItem(null);
  return id;
}

// The sketch region Fusion extruded: the one with the profile's area AND its
// centroid, nearest centroid first.  Centroid alone picked wrong: concentric
// rings (the medal's) all have theirs at the centre.  Area alone picked
// wrong too: the medal's hook band had no region, and the hole inside it was
// within 2% of its area, 1.2 mm off its centroid, so the hole was extruded
// as a solid disc and the failure surfaced two steps later at a fillet.
// `within` looks only among those sketch shapes (csgUtils.js#regionsAmong).
function matchRegion(sketch, profile, stepName, within = null) {
  const regionsAt = (precision) =>
    within
      ? regionsAmong(sketch.shapes, within, 32, precision)
      : regionsWithShapes(sketch.shapes, 32, precision);
  // Measured on finely sampled regions: at the document's resolution a
  // small circle is so few segments that a 4 mm bore reads 3% small.
  const fine = regionsAt(MATCH_PRECISION_MM).filter(
    (r) => r.polygon.length >= 3,
  );
  if (!fine.length)
    throw new Error(`${stepName}: the sketch has no closed region`);
  const [fx, fy] = profile.centroid;
  const scored = fine.map((r) => {
    const c = regionCentroid(r);
    const area = regionArea(r);
    return {
      r,
      area,
      off: Math.abs(area - profile.area) / profile.area,
      d: Math.hypot(c.x - fx, c.y - fy),
    };
  });
  const reach = CENTROID_TOLERANCE * Math.sqrt(profile.area);
  const fits = scored
    .filter((x) => x.off <= AREA_TOLERANCE && x.d <= reach)
    .sort((a, b) => a.d - b.d);
  if (!fits.length) {
    // Nothing PurpleCAD built from the sketch is Fusion's profile, so
    // whatever is extruded instead would be wrong.  Say how near it came.
    const near = scored.sort((a, b) => a.off - b.off)[0];
    throw new Error(
      `${stepName}: no sketch region matches Fusion's profile of ${(profile.area * 100).toFixed(1)} mm2; the nearest in area is ${(near.area * 100).toFixed(1)} mm2 with its centre ${(near.d * 10).toFixed(2)} mm away`,
    );
  }
  // The extrude takes the region as the document samples it, which is the
  // same region when bounded by the same shapes.
  const key = (r) => JSON.stringify(r.loopShapes);
  const want = regionCentroid(fits[0].r);
  const same = regionsAt(activePrecision())
    .filter((r) => r.polygon.length >= 3 && key(r) === key(fits[0].r))
    .map((r) => {
      const c = regionCentroid(r);
      return { r, d: Math.hypot(c.x - want.x, c.y - want.y) };
    })
    .sort((a, b) => a.d - b.d);
  if (!same.length)
    throw new Error(
      `${stepName}: the matching region has no counterpart at the document's resolution`,
    );
  return same[0].r;
}

const itemExists = (id) => useStore.getState().items.some((i) => i.id === id);

// Where a prism's middle sits in the world: its profile's centroid, half its
// depth along the profile's normal (a sketch's, or a face's).
function prismCentre(def) {
  const depth = resolveItemDepth(
    def,
    variablesToMap(useStore.getState().variables),
  );
  const c = polyAreaCentroid(def.profile.polygon2D);
  const { position: at, rotation: r } = def;
  return new THREE.Vector3(c.x, c.y, (def.startOffset ?? 0) + depth / 2)
    .applyEuler(new THREE.Euler(r.x, r.y, r.z))
    .add(new THREE.Vector3(at.x, at.y, at.z));
}

// A face extrude's profiles, as the Extrude tool takes a clicked face's:
// each face's own outline, read off the body that has it where Fusion has it
// (onFace), the bodies it works on tried first.  A body whose building
// failed is not searched: its faces may not be where Fusion's are.
async function faceProfiles(step, bodies, tainted) {
  const names = [...step.targets, ...bodies.keys()].filter(
    (n) => !tainted.has(`body:${n}`),
  );
  const ids = [...new Set(names.map((n) => bodies.get(n)))].filter(
    (id) => id != null,
  );
  const printPrecision = activePrecision();
  const profiles = [];
  for (const [k, face] of step.faces.entries()) {
    let profile = null;
    for (const id of ids) {
      const items = useStore.getState().items;
      const item = items.find((i) => i.id === id);
      if (!item) continue;
      const source = withLivePolygons(
        withLiveDepth({ ...item }, item.depth),
        items,
        printPrecision,
      );
      const [pick] = localSelection(source, { edges: [], faces: [face] }).faces;
      profile = await readFaceProfile(
        source,
        items,
        { ...pick, onFace: true },
        printPrecision,
      ).catch(() => null);
      if (profile) break;
    }
    if (!profile)
      throw new Error(
        `${step.name}: no body here has a flat face where Fusion's face ${k + 1} of ${step.faces.length} is`,
      );
    profiles.push(profile);
  }
  return profiles;
}

// An extrude the way the Extrude tool commits it: a lone prism is an item, a
// join or a multi-area body is one extrudeUnion step with the prisms embedded,
// a cut is one extrudeCut step per body it cuts.
async function addExtrude(
  step,
  sketchId,
  texts,
  bodies,
  finished,
  notes,
  tainted,
) {
  const sketch = useStore.getState().items.find((i) => i.id === sketchId);
  // A text Fusion extruded whole is every letter of it.  One that couldn't be
  // placed (its font isn't installed) leaves the extrude out, with the note
  // placeTexts already wrote, rather than building it without the letters.
  const textIdx = (step.texts ?? []).map((i) => texts?.textShapes[i]);
  if (textIdx.some((i) => i == null)) {
    notes.push(`${step.name}: not built, because its text wasn't placed`);
    return false;
  }
  const textSketch = useStore
    .getState()
    .items.find((i) => i.id === texts?.sketchId);
  const profiles = step.faces
    ? await faceProfiles(step, bodies, tainted)
    : [
        ...step.profiles.map((p) =>
          extrudeProfile(sketch, matchRegion(sketch, p, step.name)),
        ),
        ...textIdx.flatMap((i) =>
          textRegions(textSketch, i).map((r) => extrudeProfile(textSketch, r)),
        ),
      ];
  // Read after any face outlines: the store moves on while they're read.
  const store = useStore.getState();
  const isCut = step.op === "cut";
  const defsFrom = (firstId) =>
    profiles.map((profile, i) =>
      buildExtrudeDef(
        profile,
        step.depth,
        isCut,
        step.startOffset,
        firstId + i,
      ),
    );
  const named = (id, name) => {
    if (!itemExists(id))
      throw new Error(`${step.name}: the ${step.op} produced nothing`);
    useStore.getState().renameItem(id, name);
    bodies.set(name, id);
  };

  if (step.op === "new" && profiles.length === 1) {
    const id = maxItemId(store.history) + 1;
    store.addItem({ ...defsFrom(id)[0], name: step.bodyNames[0] });
    bodies.set(step.bodyNames[0], id);
  } else if (step.op === "new" && step.bodyNames.length === 1) {
    const maxId = maxItemId(store.history);
    await runExtrudeUnion(defsFrom(maxId + 2), [], maxId + 1);
    named(maxId + 1, step.bodyNames[0]);
  } else if (step.op === "new") {
    // One body per profile.  Fusion doesn't say which is which.  A body no
    // later step changes still has its prism's volume, so that names it
    // first; the rest take the nearest of Fusion's finished bodies.  Nearest
    // alone swapped the medal's spindle and ring: both prisms are centred
    // where the finished ring is, and the spindle grows taller later.
    const maxId = maxItemId(store.history);
    const defs = defsFrom(maxId + 1);
    const vars = variablesToMap(useStore.getState().variables);
    const names = new Array(defs.length);
    const free = new Set(step.bodyNames);
    defs.forEach((def, i) => {
      const v = step.profiles[i].area * Math.abs(resolveItemDepth(def, vars));
      const same = [...free].filter(
        (n) => Math.abs(finished.volumes[n] - v) <= VOLUME_MATCH * v,
      );
      if (same.length !== 1) return;
      names[i] = same[0];
      free.delete(same[0]);
    });
    const centre = (n) =>
      new THREE.Vector3(...(finished.centres[n] ?? [0, 0, 0]));
    defs.forEach((def, i) => {
      if (names[i]) return;
      const at = prismCentre(def);
      const [near] = [...free].sort(
        (a, b) => at.distanceTo(centre(a)) - at.distanceTo(centre(b)),
      );
      names[i] = near;
      free.delete(near);
    });
    // Named before they are added: a group step keeps the names it was
    // created with, and renaming afterwards doesn't reach it.
    const prisms = defs.map((def, i) => ({ ...def, name: names[i] }));
    store.addItems(prisms, "Extruded");
    for (const def of prisms) bodies.set(def.name, def.id);
    notes.push(
      `${step.name}: its ${defs.length} bodies were named by matching them to Fusion's by volume, then by position`,
    );
  } else if (step.op === "join") {
    const maxId = maxItemId(store.history);
    // A pattern's copies are one body here, named once.
    const hosts = [...new Set(step.targets.map((name) => bodies.get(name)))];
    await runExtrudeUnion(defsFrom(maxId + 2), hosts, maxId + 1);
    named(maxId + 1, step.bodyNames[0]);
  } else {
    // One cut step per body.  A pattern's copies are one body, cut once; it
    // keeps its own name, and every copy's name follows it.
    const hosts = new Map();
    for (const name of step.targets) {
      const id = bodies.get(name);
      hosts.set(id, [...(hosts.get(id) ?? []), name]);
    }
    for (const [host, names] of hosts) {
      const now = useStore.getState();
      const maxId = maxItemId(now.history);
      const keep =
        names.length === 1
          ? names[0]
          : now.items.find((i) => i.id === host).name;
      await runCutExtrudes(defsFrom(maxId + 2), host, maxId + 1);
      named(maxId + 1, keep);
      for (const n of names) bodies.set(n, maxId + 1);
    }
  }
  await waitForSettled();
}

// A loft the way the Loft tool commits one (cameraControls/sweep.js
// #commitLoft): a body of its own, rebuilt from both sections' live regions.
// The Loft tool only makes new bodies, so a join or a cut is a Boolean step
// after it, as a person would do it.  Returns the ids it built, in order.
async function addLoft(step, sketches, bodies) {
  const store = useStore.getState();
  // The source the tool builds from a picked region, keeping the region's
  // loopShapes, which the tool's own copy drops: a section of several Fusion
  // profiles is a region with its pieces inside it, and its anchor alone
  // could land in a piece on a rebuild.
  const [profileSource, secondProfileSource] = step.sections.map((section) => {
    const sketch = store.items.find(
      (i) => i.id === sketches.get(section.sketch),
    );
    let profile;
    try {
      profile = extrudeProfile(sketch, matchRegion(sketch, section, step.name));
    } catch (err) {
      // A sketch too dense for the region finder to list every cycle offers
      // only its smallest regions (the holder's back section: 5 profiles in
      // a sketch of 31 shapes).  Each profile is one of those; together they
      // are a region among the shapes that bound them.
      if (section.profiles.length < 2) throw err;
      const faces = section.profiles.map((p) =>
        matchRegion(sketch, p, step.name),
      );
      const within = [
        ...new Set(
          faces.flatMap((f) => [
            ...f.loopShapes.outer,
            ...f.loopShapes.holes.flat(),
          ]),
        ),
      ].sort((a, b) => a - b);
      let region;
      try {
        region = matchRegion(sketch, section, step.name, within);
      } catch {
        throw err;
      }
      profile = { ...extrudeProfile(sketch, region), withinShapes: within };
    }
    return {
      type: "extrude",
      depth: 0,
      position: profile.position,
      rotation: profile.rotation,
      profile,
    };
  });
  const printPrecision = activePrecision();
  const result = await withCommitGuard(() =>
    loftItem({
      profileSource,
      secondProfileSource,
      allItems: useStore.getState().items,
      printPrecision,
    }),
  );
  if (!result) throw new Error(`${step.name}: the loft produced nothing`);
  const id = maxItemId(useStore.getState().history) + 1;
  useStore.getState().addItem({
    id,
    name: step.op === "new" ? step.bodyNames[0] : step.name,
    type: "csg",
    children: [],
    regenerator: {
      kind: "loft",
      profileSource,
      secondProfileSource,
      centerOffset: result.centerOffset,
      regeneratedAt: printPrecision,
    },
    geometryData: result.geometryData,
    position: result.position,
    rotation: { x: 0, y: 0, z: 0 },
    scale: { x: 1, y: 1, z: 1 },
  });
  await waitForSettled();
  if (step.op === "new") {
    bodies.set(step.bodyNames[0], id);
    return [id];
  }
  const s = useStore.getState();
  const [target] = step.targets;
  const ordered = [bodies.get(target), id].map((n) =>
    s.items.find((i) => i.id === n),
  );
  const done = await commitBoolean(
    ordered,
    step.op === "join" ? "union" : "difference",
  );
  if (done == null)
    throw new Error(`${step.name}: the ${step.op} produced nothing`);
  bodies.set(target, done);
  await waitForSettled();
  return [id, done];
}

// A rigid motion applied to a body the way the gizmo would, as a transform
// step.  An item's world placement is T(position) R(rotation) of a frame
// fixed to it (an extrude's profile centroid rides inside that frame), so
// the motion M gives rotation M.R and position M.position.
function moveBody(id, elements) {
  const store = useStore.getState();
  const item = store.items.find((i) => i.id === id);
  const m = new THREE.Matrix4().fromArray(elements);
  const turn = new THREE.Quaternion().setFromRotationMatrix(m);
  const r = item.rotation ?? { x: 0, y: 0, z: 0 };
  const q = turn
    .clone()
    .multiply(
      new THREE.Quaternion().setFromEuler(new THREE.Euler(r.x, r.y, r.z)),
    );
  const e = new THREE.Euler().setFromQuaternion(q, "XYZ");
  const p = new THREE.Vector3(
    item.position.x,
    item.position.y,
    item.position.z,
  ).applyMatrix4(m);
  const turned = Math.abs(turn.w) < 1 - 1e-12;
  store.setItemTransform(id, { x: p.x, y: p.y, z: p.z }, item.scale, {
    x: e.x,
    y: e.y,
    z: e.z,
  });
  store.recordTransformHistory(id, turned ? MOVED_AND_TURNED : "Moved");
}

// World-frame points and normals into the frame the fillet searches: the
// body's OCC frame, which buildBrushTransform places in the world.  (A click
// records the same frame off the mesh; this needs no mesh, so it also runs
// under vitest.)
function localSelection(item, step) {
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
  const edges = step.edges.map(({ a, b }) => {
    const pa = at(a);
    const pb = at(b);
    return { ax: pa.x, ay: pa.y, az: pa.z, bx: pb.x, by: pb.y, bz: pb.z };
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
// same op with one segment.  Returns a note for the alert when only part of
// it could be built, else null.
async function addBevel(step, itemId) {
  const state = useStore.getState();
  const item = state.items.find((i) => i.id === itemId);
  const printPrecision = activePrecision();
  const amount = step.size;
  const chamfer = step.kind === "chamfer";
  const segments = chamfer ? 1 : 3;
  const { source, subGeo } = buildChamferSourceAndSubGeo({
    item,
    items: state.items,
    selectedSubGeometry: localSelection(item, step),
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
        angleRad: null,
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
      angleRad: null,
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
async function addPushPull(step, itemId) {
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

// Returns what was built, every note on the way, and the steps that failed.
// A step that throws taints what it writes (plan.js#stepIO): a later step
// that reads any of it is skipped, saying why, and every other step is built.
export async function executeFusionPlan(plan) {
  const notes = [...plan.report];
  const built = [];
  const s = useStore.getState();
  const names = new Set(plan.variables.map((v) => v.name));
  const clashes = s.variables.filter((v) => names.has(v.name));
  if (clashes.length)
    notes.push(
      `Replaced existing variables: ${clashes.map((v) => v.name).join(", ")}`,
    );
  s.setVariables([
    ...s.variables.filter((v) => !names.has(v.name)),
    ...plan.variables,
  ]);
  await waitForSettled();

  const sketches = new Map();
  // Per sketch id, the shape each of its planned texts became (or null).
  const sketchTexts = new Map();
  const bodies = new Map();
  // Each name a failed step wrote, with the step it failed at.
  const tainted = new Map();
  const failed = [];
  for (const step of plan.steps) {
    const blocked = step.reads.find((r) => tainted.has(r));
    if (blocked) {
      const at = tainted.get(blocked);
      notes.push(
        `${step.name}: not built, because ${blocked.replace(/^\w+:/, "")} failed at ${at}`,
      );
      for (const w of step.writes) tainted.set(w, at);
      continue;
    }
    try {
      if (step.kind === "sketch") {
        const id = addSketch(step);
        sketches.set(step.name, id);
        // Its texts go in a sketch of their own on the same plane: in Fusion
        // a text doesn't divide the sketch's profiles, and in PurpleCAD its
        // letters would be holes in whatever region they sit in -- the
        // medal's boss under its lettering then matched no Fusion profile.
        if (step.texts?.length) {
          const placed = await placeTexts(
            { ...step, shapes: [], constraints: [] },
            notes,
          );
          const textSketch = placed.textShapes.some((i) => i != null)
            ? addSketch({ ...step, name: `${step.name} text`, ...placed })
            : null;
          sketchTexts.set(id, { sketchId: textSketch, ...placed });
          if (textSketch) built.push({ step: step.name, id: textSketch });
        }
        built.push({ step: step.name, id });
        if (step.splineDeviationMm > 0)
          notes.push(
            `${step.name}: splines rebuilt as cubic beziers within ${step.splineDeviationMm.toExponential(1)} mm`,
          );
        await waitForSettled();
      } else if (step.kind === "extrude") {
        const done = await addExtrude(
          step,
          sketches.get(step.sketch),
          sketchTexts.get(sketches.get(step.sketch)),
          bodies,
          {
            centres: plan.bodyCentres ?? {},
            volumes: plan.bodyVolumes ?? {},
          },
          notes,
          tainted,
        );
        if (done !== false)
          for (const id of new Set(step.bodyNames.map((n) => bodies.get(n))))
            built.push({ step: step.name, id });
      } else if (step.kind === "loft") {
        for (const id of await addLoft(step, sketches, bodies))
          built.push({ step: step.name, id });
      } else if (step.kind === "combine") {
        const store = useStore.getState();
        const ids = new Set(
          [step.target, ...step.tools].map((n) => bodies.get(n)),
        );
        const ordered = [...ids].map((id) =>
          store.items.find((i) => i.id === id),
        );
        const id = await commitBoolean(ordered, step.op, {
          keepTools: step.keepTools,
        });
        if (id == null) throw new Error(`${step.name} produced nothing`);
        bodies.set(step.target, id);
        built.push({ step: step.name, id });
        await waitForSettled();
      } else if (step.kind === "copy") {
        // A copy in place, under the name Fusion gave it.
        const id = await duplicateBody(bodies.get(step.from), step.to);
        bodies.set(step.to, id);
        built.push({ step: step.name, id });
        await waitForSettled();
      } else if (step.kind === "move") {
        for (const id of new Set(step.bodyNames.map((n) => bodies.get(n)))) {
          moveBody(id, step.matrix);
          built.push({ step: step.name, id });
        }
        await waitForSettled();
      } else if (step.kind === "pattern") {
        // As the Pattern dialog commits one.  Fusion's copies are separate
        // bodies; here every copy's name stands for this one.
        const label = step.bodyName ?? step.name;
        const circle = {
          count: step.count,
          angleRad: step.angleRad,
          axialOffset: 0,
        };
        const id =
          step.patternType === "rectangular"
            ? await patternBody(
                bodies.get(step.source),
                "rectangular",
                step.grid,
                step.grid,
                label,
              )
            : await patternBody(
                bodies.get(step.source),
                "circular",
                { origin: step.axisOrigin, axis: step.axisDir, ...circle },
                {
                  axisOrigin: step.axisOrigin,
                  axisDir: step.axisDir,
                  ...circle,
                },
                label,
              );
        for (const c of step.copies) bodies.set(c, id);
        built.push({ step: step.name, id });
        notes.push(
          `${step.name}: Fusion's ${step.copies.length} copies (${step.copies[0]} to ${step.copies.at(-1)}) are one body here, "${label}"`,
        );
        await waitForSettled();
      } else if (step.kind === "pushpull") {
        const id = bodies.get(step.bodyName);
        await addPushPull(step, id);
        built.push({ step: step.name, id });
      } else if (step.kind === "fillet" || step.kind === "chamfer") {
        const id = bodies.get(step.bodyName);
        const note = await addBevel(step, id);
        if (note) notes.push(note);
        built.push({ step: step.name, id });
      }
    } catch (err) {
      // Some failures name their step and some don't.
      const why = err.message.startsWith(`${step.name}: `)
        ? err.message.slice(step.name.length + 2)
        : err.message;
      notes.push(`Failed: ${step.name}: ${why}`);
      failed.push(step.name);
      for (const w of step.writes) tainted.set(w, step.name);
      // It may have failed part-way through a commit; the next step starts
      // on a settled model.
      await waitForSettled();
    }
  }
  // These are in the document and look finished, so the alert says they
  // aren't.
  const unfinished = [...tainted]
    .filter(([w]) => w.startsWith("body:") && bodies.has(w.slice(5)))
    .map(([w, at]) => `${w.slice(5)} (${at})`);
  if (unfinished.length)
    notes.push(
      `Not finished, left as they were before the step that failed: ${unfinished.join(", ")}`,
    );
  return { ok: failed.length === 0, built, notes, failed };
}
