// Build a Fusion import plan (plan.js) into the open document: variables,
// sketches, extrudes, lofts, revolves and fillets, each through the same
// commit path its tool uses, waiting for the model to settle after every
// step.  Lofts and revolves are in sweeps.js.

import { placeTexts, textRegions } from "./texts.js";
import * as THREE from "three";
import { useStore } from "../../store";
import { maxItemId } from "../../store/internals.js";
import { buildExtrudeDef } from "../cameraControls/extrude.js";
import {
  runCutExtrudes,
  runExtrudeUnion,
  worldBox,
} from "../cameraControls/extrudeBoolean.js";
import { resolveItemDepth } from "../geometryParams.js";
import { variablesToMap } from "../../utils/formulas.js";
import { limitTime, touchingItems } from "../occClient.js";
import {
  addBevel,
  addEmboss,
  addPushPull,
  addDeleteFaces,
  localSelection,
} from "./bodyEdits.js";
import { withLiveDepth, withLivePolygons } from "../csgUtils.js";
import { readFaceProfile } from "../cameraControls/extrudeGeometry.js";
import { activePrecision } from "../resolution.js";
import { polyAreaCentroid } from "../sceneObjects/polygonUtil.js";
import { extrudeProfile } from "../../api/profiles.js";
import { waitForSettled } from "../../api/settle.js";
import { duplicateBody, mirrorBody, patternBody } from "../duplicateBody.js";
import { addLoft, addRevolve, addSweep, lumpNames } from "./sweeps.js";
import { addMeshStep } from "./meshes.js";
import { addSolids, removeBody } from "./solids.js";
import { canBring, stepCheck } from "./check.js";
import { addBevelSets, bevelParts, pickParts } from "./bevelSets.js";
import { nameNewBodies } from "./newBodyNames.js";
import { separateBodies, splitBody } from "./separate.js";
import { taperBody } from "./taper.js";
import { moveBody, pasteBodies, placeComponents } from "./components.js";
import { commitBoolean } from "../booleanCommit.js";
import {
  isSliver,
  matchRegion,
  regionArea,
  regionGroups,
} from "./regionMatch.js";

// How far a face's sampled outline may be from Fusion's area for it.
const FACE_AREA_MATCH = 0.02;

// How long a step may take when the dump has Fusion's own bodies for it: a
// combine with a tool of ten thousand faces runs for longer than anyone waits.
const STEP_SECONDS = 120;
const CHECK_SECONDS = 30;

function addSketch(step, hostSolidId) {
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
    ...(hostSolidId != null ? { hostSolidId } : {}),
    shapes: step.shapes,
    constraints: step.constraints ?? [],
    ...(step.underlay ? { underlay: step.underlay } : {}),
  });
  // A selected sketch drops the viewport into sketch mode, which defers the
  // recalculation -- nothing would settle (src/api/README.md).
  useStore.getState().selectItem(null);
  return id;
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
// (onFace), the bodies it works on tried first.  Two bodies can have a face
// there, one against the other, so it is the first of Fusion's area, or the
// nearest to it: a holder's new body was extruded from the smaller body beside
// the one Fusion took.  A body whose building failed is not searched: its
// faces may not be where Fusion's are.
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
    let off = Infinity;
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
      const found = await readFaceProfile(
        source,
        items,
        { ...pick, onFace: true },
        printPrecision,
      ).catch(() => null);
      if (!found) continue;
      const area = regionArea({
        polygon: found.polygon2D,
        holes: found.holes ?? [],
      });
      const miss = face.area ? Math.abs(area - face.area) / face.area : 0;
      if (miss < off) [profile, off] = [found, miss];
      if (off <= FACE_AREA_MATCH) break;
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
// Fusion's name for each body, to the item that is that body now.  Names
// Fusion gave apart that are one body here (a cut's lumps, a pattern's
// copies) stay together: when a step gives one of them a new item, the rest
// go with it.  Left behind, they named the item that step consumed, and a
// Remove of one deleted it from under the step: a filament slicer's spring
// lost its whole body to the join that had replaced it.
class BodyNames extends Map {
  set(name, id) {
    const old = this.get(name);
    if (old != null && old !== id)
      for (const [n, i] of this) if (i === old) super.set(n, id);
    return super.set(name, id);
  }
}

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
  const shown = (n) => finished.names[n] ?? n;
  // A text Fusion extruded whole is every letter of it.  One that couldn't be
  // placed (its font isn't installed, or it follows a curve) leaves an
  // extrude of nothing else out, with the note placeTexts already wrote.
  // Among other profiles it is left out of the extrude, which is built from
  // the rest and says so: leaving the whole extrude out lost a medal's body
  // to the one line of lettering set round its rim, and every step after it.
  const allText = (step.texts ?? []).map((i) => texts?.textShapes[i]);
  const textIdx = allText.filter((i) => i != null);
  const unplaced = allText.length - textIdx.length;
  if (unplaced && !textIdx.length && !step.profiles.length && !step.faces) {
    notes.push(`${step.name}: not built, because its text wasn't placed`);
    return false;
  }
  if (unplaced)
    notes.push(
      `${step.name}: built without ${unplaced === 1 ? "the text" : `the ${unplaced} texts`} that couldn't be placed`,
    );
  const textSketch = useStore
    .getState()
    .items.find((i) => i.id === texts?.sketchId);
  // A step from a sketch has its profiles there, and may have faces too.
  const matched = step.sketch
    ? step.profiles.map((p) => matchRegion(sketch, p, step.name))
    : [];
  const kept = matched.filter((r) => !isSliver(r));
  const regions = kept.length ? kept : matched;
  if (regions.length < matched.length)
    notes.push(
      `${step.name}: left out ${matched.length - regions.length} of its ${matched.length} profiles, slivers thinner than 0.1 um that hold no volume`,
    );
  const fromSketch = step.sketch
    ? [
        ...regions.map((r) => extrudeProfile(sketch, r)),
        ...textIdx.flatMap((i) =>
          textRegions(textSketch, i).map((r) => extrudeProfile(textSketch, r)),
        ),
      ]
    : [];
  const fromFaces = step.faces ? await faceProfiles(step, bodies, tainted) : [];
  const profiles = [...fromSketch, ...fromFaces];
  // A face picked with sketch profiles runs the profiles' way from their
  // start, along or against its own outward normal (features.js).
  const sideOf = (k) => step.faceSides?.[k - fromSketch.length];
  const farSide =
    step.textWay && textIdx.every((i) => texts.farSide.includes(i));
  const depthOf = (k) => {
    if (!farSide && (sideOf(k)?.sign ?? 1) > 0) return step.depth;
    const n = Number(step.depth);
    return Number.isFinite(n) ? String(-n) : `-(${step.depth})`;
  };
  // Read after any face outlines: the store moves on while they're read.
  const store = useStore.getState();
  const isCut = step.op === "cut";
  const defsFrom = (firstId, which = profiles.map((_, i) => i)) =>
    which.map((k, i) =>
      buildExtrudeDef(
        profiles[k],
        depthOf(k),
        isCut,
        sideOf(k)?.startOffset ?? step.startOffset,
        firstId + i,
      ),
    );
  const named = (id, name) => {
    if (!itemExists(id))
      throw new Error(`${step.name}: the ${step.op} produced nothing`);
    useStore.getState().renameItem(id, shown(name));
    bodies.set(name, id);
  };

  if (step.taperDeg) {
    // As a body of its own first, under the step's name when it is a tool.
    const maxId = maxItemId(store.history);
    const id = maxId + 1;
    const name = shown(step.op === "new" ? step.bodyNames[0] : step.name);
    if (profiles.length === 1) store.addItem({ ...defsFrom(id)[0], name });
    else {
      await runExtrudeUnion(defsFrom(maxId + 2), [], id);
      if (!itemExists(id))
        throw new Error(`${step.name}: its profiles don't make one body`);
      useStore.getState().renameItem(id, name);
    }
    const [def] = defsFrom(0);
    const vars = variablesToMap(useStore.getState().variables);
    const depth = resolveItemDepth(def, vars);
    await taperBody(step, id, { def, regions, depth }, bodies);
  } else if (step.op === "new" && profiles.length === 1) {
    const id = maxItemId(store.history) + 1;
    store.addItem({ ...defsFrom(id)[0], name: shown(step.bodyNames[0]) });
    bodies.set(step.bodyNames[0], id);
  } else if (step.op === "new" && step.bodyNames.length === 1) {
    const maxId = maxItemId(store.history);
    await runExtrudeUnion(defsFrom(maxId + 2), [], maxId + 1);
    named(maxId + 1, step.bodyNames[0]);
  } else if (step.op === "new" && step.bodyNames.length < profiles.length) {
    // Fewer bodies than profiles: the profiles that meet are one body.
    // Those sharing an edge are.  Those meeting only at a point were in the
    // one design that shows it (regionMatch.js#regionGroups); whether they
    // always are isn't known, so Fusion's count decides.  Joining at points
    // only merges edge groups, so where both counts fit, the groupings are
    // the same.
    const n = step.bodyNames.length;
    let groups = regionGroups(regions);
    if (groups.length !== n) {
      const joined = regionGroups(regions, { points: true });
      if (joined.length !== n)
        throw new Error(
          `${step.name}: its ${regions.length} profiles meet in ${groups.length} groups here (${joined.length} counting those that touch at a point), and Fusion made ${n} bodies of them`,
        );
      groups = joined;
    }
    const vars = variablesToMap(useStore.getState().variables);
    const probes = defsFrom(0);
    const names = nameNewBodies(
      step.bodyNames,
      groups.map((g) => {
        const areas = g.map((k) => regionArea(regions[k]));
        const total = areas.reduce((a, b) => a + b, 0);
        return {
          volume: total * Math.abs(resolveItemDepth(probes[g[0]], vars)),
          centre: g.reduce(
            (c, k, i) =>
              c.addScaledVector(prismCentre(probes[k]), areas[i] / total),
            new THREE.Vector3(),
          ),
        };
      }),
      finished,
    );
    for (const [u, g] of groups.entries()) {
      const maxId = maxItemId(useStore.getState().history);
      if (g.length === 1) {
        useStore
          .getState()
          .addItem({ ...defsFrom(maxId + 1, g)[0], name: shown(names[u]) });
        bodies.set(names[u], maxId + 1);
      } else {
        await runExtrudeUnion(defsFrom(maxId + 2, g), [], maxId + 1);
        named(maxId + 1, names[u]);
      }
    }
    notes.push(
      `${step.name}: its ${regions.length} profiles meet in ${groups.length} bodies, named by matching them to Fusion's by volume, then by position`,
    );
  } else if (step.op === "new") {
    // One body per profile (nameNewBodies).
    const maxId = maxItemId(store.history);
    const defs = defsFrom(maxId + 1);
    const vars = variablesToMap(useStore.getState().variables);
    const names = nameNewBodies(
      step.bodyNames,
      defs.map((def, i) => ({
        volume: step.profiles[i].area * Math.abs(resolveItemDepth(def, vars)),
        centre: prismCentre(def),
      })),
      finished,
    );
    // Named before they are added: a group step keeps the names it was
    // created with, and renaming afterwards doesn't reach it.
    const prisms = defs.map((def, i) => ({ ...def, name: shown(names[i]) }));
    store.addItems(prisms, "Extruded");
    prisms.forEach((def, i) => bodies.set(names[i], def.id));
    notes.push(
      `${step.name}: its ${defs.length} bodies were named by matching them to Fusion's by volume, then by position`,
    );
  } else if (step.op === "join") {
    // A pattern's copies are one body here, named once.
    const hosts = [...new Set(step.targets.map((name) => bodies.get(name)))];
    const probes = defsFrom(maxItemId(store.history) + 1);
    for (const group of await joinGroups(step, hosts, probes, bodies)) {
      // A body no piece touches is left as it was.
      if (!group.prisms.length) continue;
      const maxId = maxItemId(useStore.getState().history);
      await runExtrudeUnion(
        defsFrom(maxId + 2, group.prisms),
        group.hosts,
        maxId + 1,
      );
      named(maxId + 1, group.names[0]);
      // Every body Fusion lists is in one: lumps it named apart are one body
      // here (features.js#extrudeLeaves).
      for (const n of group.names) bodies.set(n, maxId + 1);
    }
  } else {
    // One cut step per body.  A pattern's copies are one body, cut once, as
    // are a body's lumps Fusion named apart; the cut keeps the body's name,
    // and every name follows it.  So do the lumps Fusion lists after a cut
    // of one body (features.js#extrudeLeaves).
    const hosts = new Map();
    for (const name of step.targets) {
      const id = bodies.get(name);
      hosts.set(id, [...(hosts.get(id) ?? []), name]);
    }
    for (const [host, names] of hosts) {
      const lumps =
        step.targets.length === 1 ? lumpNames(step, host, bodies) : [];
      const maxId = maxItemId(useStore.getState().history);
      await runCutExtrudes(defsFrom(maxId + 2), host, maxId + 1);
      if (!itemExists(maxId + 1))
        throw new Error(`${step.name}: the cut produced nothing`);
      const all = [...new Set([...names, ...lumps])];
      await waitForSettled();
      const apart =
        lumps.length && all.length > 1
          ? await separateBodies([maxId + 1], all, finished, shown)
          : null;
      for (const n of all) bodies.set(n, apart?.get(n) ?? maxId + 1);
    }
  }
  await waitForSettled();
}

// An emboss's profiles as the emboss tool takes them: the sketch's regions
// Fusion's profiles match, and every letter of its texts.  A text that
// couldn't be placed (null) leaves the emboss out, with the note placeTexts
// wrote: embossed without it, the rest would be centred somewhere else.  The
// body goes on without it, as it did before embosses were imported; failing
// it lost a chamfer jig's eleven later steps to a text with no font.
function embossProfiles(step, sketches, sketchTexts) {
  const items = useStore.getState().items;
  const sketch = items.find((i) => i.id === sketches.get(step.sketch));
  const texts = sketchTexts.get(sketches.get(step.sketch));
  const shapes = step.texts.map((i) => texts?.textShapes[i]);
  if (shapes.some((i) => i == null)) return null;
  const textSketch = items.find((i) => i.id === texts?.sketchId);
  return [
    ...step.profiles.map((p) =>
      extrudeProfile(sketch, matchRegion(sketch, p, step.name)),
    ),
    ...shapes.flatMap((i) =>
      textRegions(textSketch, i).map((r) => extrudeProfile(textSketch, r)),
    ),
  ];
}

// Which prisms of a join go into which body.  A join that Fusion says leaves
// several of its bodies apart joins each piece only to the bodies it
// touches: a chamfer jig's Extrude8 adds a rim to the jig and two pads to
// its blade guard, and fused as one the guard vanished into the jig.  The
// pieces are grouped by contact, piece to body and piece to piece; one that
// touches nothing goes with the first body, as the whole join did before.
// A join that leaves one body merged everything it took, as before.
async function joinGroups(step, hosts, defs, bodies) {
  const all = {
    prisms: defs.map((_, i) => i),
    hosts,
    names: step.bodyNames,
  };
  if (hosts.length < 2 || step.bodyNames.length < 2) return [all];
  const store = useStore.getState();
  const hostItems = hosts.map((id) => store.items.find((i) => i.id === id));
  const ask = (items, candidates) =>
    touchingItems({
      items,
      candidates,
      allItems: store.items,
      printPrecision: activePrecision(store),
      tolerance: 1e-4,
    });
  // Union-find over prisms 0..n-1 and hosts n..n+h-1.
  const n = defs.length;
  const parent = [...Array(n + hosts.length).keys()];
  const find = (k) => (parent[k] === k ? k : (parent[k] = find(parent[k])));
  const join = (a, b) => (parent[find(a)] = find(b));
  for (let i = 0; i < n; i++) {
    for (const id of await ask([defs[i]], hostItems))
      join(i, n + hosts.indexOf(id));
    const later = defs.slice(i + 1);
    if (later.length)
      for (const id of await ask([defs[i]], later))
        join(
          i,
          defs.findIndex((d) => d.id === id),
        );
  }
  const groups = new Map();
  hosts.forEach((id, h) => {
    const g = groups.get(find(n + h)) ?? { prisms: [], hosts: [], names: [] };
    g.hosts.push(id);
    groups.set(find(n + h), g);
  });
  // Each group keeps the names of the bodies in it.  A name Fusion lists
  // that no body had before, or a group left with no name at all, means
  // Fusion joined differently than contact says: join everything, as before.
  for (const name of step.bodyNames) {
    const g = [...groups.values()].find((x) =>
      x.hosts.includes(bodies.get(name)),
    );
    if (!g) return [all];
    g.names.push(name);
  }
  if (groups.size < 2 || [...groups.values()].some((g) => !g.names.length))
    return [all];
  const [first] = [...groups.values()].filter((g) =>
    g.names.includes(step.bodyNames[0]),
  );
  for (let i = 0; i < n; i++) (groups.get(find(i)) ?? first).prisms.push(i);
  return [...groups.values()];
}

// Returns what was built, every note on the way, and the steps that failed.
// A step that throws taints what it writes (plan.js#stepIO): a later step
// that reads any of it is skipped, saying why, and every other step is built.
// `meshFiles`: the probe's mesh and STEP files by name (ArrayBuffer or bytes),
// which sit beside the dump and are chosen with it.  `stepSeconds`: how long a
// step may take before Fusion's bodies are used, and `patience` the same for a
// step the dump has none for, which then fails.  `checkSeconds`: how long
// working out one body's volume may take before it goes unchecked.
export async function executeFusionPlan(
  plan,
  {
    meshFiles,
    stepSeconds = STEP_SECONDS,
    patience = 0,
    checkSeconds = CHECK_SECONDS,
  } = {},
) {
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

  // Items show Fusion's names; the plan's own tell apart what shares one.
  const shown = (n) => plan.names[n] ?? n;
  const sketches = new Map();
  // Each imported construction plane's id by its token, and the planes and
  // axes Fusion has hidden, to hide once everything on them is built.
  const planes = new Map();
  const hiddenRefs = [];
  const meshes = new Map();
  // Each STEP file's solids, read once however many components are in it.
  const read = new Map();
  // Per sketch id, the shape each of its planned texts became (or null).
  const sketchTexts = new Map();
  const bodies = new BodyNames();
  // Each name a failed step wrote, with the step it failed at.
  const tainted = new Map();
  const failed = [];
  // The timeline entries with a step that wasn't built, and those whose
  // bodies came from Fusion's result instead.
  const unbuilt = new Set(plan.skipped);
  const replaced = new Set();
  // The fillets whose edge sets were all built with the first of them.
  const together = new Set();
  const addBrought = async (step) => {
    const { made, missing } = await addSolids(step, {
      files: meshFiles,
      read,
      bodies,
      notes,
      shown,
    });
    for (const id of made) built.push({ step: step.name, id });
    // Fusion's own result, so a step that failed on one before is mended by
    // it.
    for (const b of step.bodies) tainted.delete(`body:${b.name}`);
    for (const n of missing) tainted.set(`body:${n}`, step.name);
  };
  // Brings Fusion's own bodies after a step that can't be built here, so what
  // follows has something right to work on.  False if the dump has none.
  const bringInstead = async (step, entry, why) => {
    unbuilt.add(entry);
    const steps = plan.fallbacks?.get(entry);
    if (!steps) return false;
    // A Combine that built has already used up its tools.
    const used = useStore
      .getState()
      .items.find((i) => i.id === bodies.get(step.target))
      ?.regenerator?.inputIds;
    try {
      for (const s of steps)
        if (s.kind === "remove") {
          if (used?.includes(bodies.get(s.bodyName))) bodies.delete(s.bodyName);
          else if (bodies.has(s.bodyName)) await removeBody(s, bodies, notes);
          tainted.delete(`body:${s.bodyName}`);
        } else
          await addBrought({
            ...s,
            bodies: s.bodies.map((b) => ({
              ...b,
              replaces: bodies.has(b.name),
            })),
          });
    } catch (err) {
      notes.push(err.message);
      return false;
    }
    replaced.add(entry);
    notes.push(
      `${step.name}: taken from Fusion's result instead, because ${why}`,
    );
    return true;
  };
  const checkStep = stepCheck({
    plan,
    bodies,
    files: meshFiles,
    read,
    notes,
    shown,
    unbuilt,
    bringInstead,
    seconds: checkSeconds,
  });
  let gaveUp = 0;
  for (const [i, step] of plan.steps.entries()) {
    const entry = plan.entries?.[i];
    if (replaced.has(entry)) continue;
    const blocked = step.reads.find((r) => tainted.has(r));
    if (blocked) {
      const at = tainted.get(blocked);
      const why = `${blocked.replace(/^\w+:/, "")} failed at ${at}`;
      if (await bringInstead(step, entry, why)) continue;
      notes.push(`${step.name}: not built, because ${why}`);
      for (const w of step.writes) tainted.set(w, at);
      continue;
    }
    const finished = {
      centres: plan.bodyCentres ?? {},
      volumes: plan.bodyVolumes ?? {},
      names: plan.names,
      measured: plan.measured?.get(entry),
    };
    // Each step given up halves the wait for the next: a lamp shade's six
    // Combines are alike, and waited 12 minutes to give up on them all.
    const limit =
      (plan.fallbacks?.has(entry) ? stepSeconds : patience) / 2 ** gaveUp;
    const tooLong = `it took longer than ${Number(limit.toPrecision(2))} s`;
    if (limit) await limitTime(limit);
    try {
      if (step.kind === "sketch") {
        const id = addSketch(
          { ...step, name: shown(step.name) },
          planes.get(step.hostPlane),
        );
        sketches.set(step.name, id);
        if (step.hideAtEnd) hiddenRefs.push(id);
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
            ? addSketch(
                {
                  ...step,
                  name: `${shown(step.name)} text`,
                  ...placed,
                },
                planes.get(step.hostPlane),
              )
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
          finished,
          notes,
          tainted,
        );
        if (done !== false)
          for (const id of new Set(step.bodyNames.map((n) => bodies.get(n))))
            built.push({ step: step.name, id });
        // A new body it would have made doesn't exist, so a later step on it
        // has nothing to work on: a fillet of a medal's unplaced lettering
        // threw reading the missing body's rotation.
        else
          for (const n of step.bodyNames)
            if (!bodies.has(n)) tainted.set(`body:${n}`, step.name);
      } else if (["loft", "revolve", "sweep", "pipe"].includes(step.kind)) {
        const add = {
          loft: addLoft,
          revolve: addRevolve,
          sweep: addSweep,
          pipe: addSweep,
        }[step.kind];
        for (const id of await add(step, sketches, bodies, shown))
          built.push({ step: step.name, id });
      } else if (step.kind === "plane") {
        // As the Plane dialog adds one.
        const store = useStore.getState();
        const id = maxItemId(store.history) + 1;
        store.addItem({
          id,
          name: step.name,
          type: "plane",
          children: [],
          position: step.position,
          rotation: step.rotation,
          scale: { x: 1, y: 1, z: 1 },
          planeInputs: step.planeInputs,
        });
        useStore.getState().selectItem(null);
        planes.set(step.token, id);
        if (!step.visible) hiddenRefs.push(id);
        built.push({ step: step.name, id });
      } else if (step.kind === "mesh" || step.kind === "meshConvert") {
        const id = await addMeshStep(step, {
          meshes,
          bodies,
          meshFiles,
          notes,
          shown,
        });
        built.push({ step: step.name, id });
      } else if (step.kind === "solids") {
        await addBrought(step);
      } else if (step.kind === "primitive") {
        // As the Box dialog adds one, placed and turned where Fusion's is.
        const store = useStore.getState();
        const id = maxItemId(store.history) + 1;
        store.addItem({
          id,
          name: shown(step.bodyNames[0]),
          type: step.type,
          children: [],
          position: step.position,
          rotation: step.rotation,
          scale: { x: 1, y: 1, z: 1 },
          dimensions: step.dimensions,
        });
        bodies.set(step.bodyNames[0], id);
        built.push({ step: step.name, id });
        await waitForSettled();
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
        await waitForSettled();
        // Lumps Fusion gave names of their own.  When ours aren't as many,
        // they stay one body under all the names, as a cut's do.
        const all = [step.target, ...(step.lumps ?? [])];
        const apart = step.lumps?.length
          ? await separateBodies([id], all, finished, shown)
          : null;
        for (const n of all) {
          bodies.set(n, apart?.get(n) ?? id);
          if (apart) built.push({ step: step.name, id: apart.get(n) });
        }
        if (!apart) built.push({ step: step.name, id });
      } else if (step.kind === "copy") {
        // A copy in place, under the name Fusion gave it.
        const id = await duplicateBody(bodies.get(step.from), shown(step.to));
        bodies.set(step.to, id);
        built.push({ step: step.name, id });
        await waitForSettled();
      } else if (step.kind === "paste") {
        for (const id of pasteBodies(step, bodies, shown))
          built.push({ step: step.name, id });
      } else if (step.kind === "mirror") {
        const id = await mirrorBody(
          bodies.get(step.source),
          planes.get(step.plane),
          shown(step.to),
        );
        bodies.set(step.to, id);
        built.push({ step: step.name, id });
        await waitForSettled();
      } else if (step.kind === "move") {
        for (const id of new Set(step.bodyNames.map((n) => bodies.get(n)))) {
          moveBody(id, step.matrix);
          built.push({ step: step.name, id });
        }
        await waitForSettled();
      } else if (step.kind === "split") {
        for (const [n, id] of await splitBody(step, bodies, finished, shown)) {
          bodies.set(n, id);
          built.push({ step: step.name, id });
        }
      } else if (step.kind === "remove") {
        await removeBody(step, bodies, notes);
      } else if (step.kind === "pattern") {
        // As the Pattern dialog commits one.  Fusion's copies are separate
        // bodies; here every copy's name stands for this one.
        const label = shown(step.bodyName ?? step.name);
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
      } else if (step.kind === "pushpull" || step.kind === "deleteFaces") {
        const edit = step.kind === "pushpull" ? addPushPull : addDeleteFaces;
        const parts = await pickParts(step, bodies);
        if (!parts) throw new Error("its faces can't be told apart by body");
        for (const [id, part] of parts) {
          await edit(part, id);
          built.push({ step: step.name, id });
        }
      } else if (step.kind === "emboss") {
        const id = bodies.get(step.bodyName);
        const profiles = embossProfiles(step, sketches, sketchTexts);
        if (profiles) {
          await addEmboss(step, id, profiles);
          built.push({ step: step.name, id });
        } else
          notes.push(`${step.name}: not built, because its text wasn't placed`);
      } else if (step.kind === "fillet" || step.kind === "chamfer") {
        // Part of a bevel is only worth having where Fusion's isn't.
        const whole = canBring(plan, entry, meshFiles);
        const sets = plan.steps.filter(
          (s, k) => s.kind === "fillet" && plan.entries?.[k] === entry,
        );
        if (sets.length > 1 && sets[0] === step)
          try {
            const made = await addBevelSets(sets, bodies, finished.measured);
            built.push(...made);
            together.add(entry);
          } catch (err) {
            if (whole) throw err;
          }
        if (!together.has(entry))
          for (const [id, part] of await bevelParts(step, bodies)) {
            const note = await addBevel(part, id, whole);
            if (note) {
              notes.push(note);
              unbuilt.add(entry);
            }
            built.push({ step: step.name, id });
          }
      }
      // Work given up can come back as an empty body and no error.
      if (limit && (await limitTime(0))) throw new Error(tooLong);
    } catch (err) {
      const late = (limit && (await limitTime(0))) || err.message === tooLong;
      if (late) gaveUp++;
      // Some failures name their step and some don't.
      const why = late
        ? tooLong
        : err.message.startsWith(`${step.name}: `)
          ? err.message.slice(step.name.length + 2)
          : err.message;
      await waitForSettled();
      if (await bringInstead(step, entry, why)) continue;
      notes.push(`Failed: ${step.name}: ${why}`);
      failed.push(step.name);
      for (const w of step.writes) tainted.set(w, step.name);
      // It may have failed part-way through a commit; the next step starts
      // on a settled model.
      await waitForSettled();
    }
    if (plan.entries?.[i + 1] !== entry) await checkStep(step, entry);
  }
  // Hidden at the end only, so a plane or axis shows at the steps that use it.
  for (const id of hiddenRefs) useStore.getState().toggleItemVisibility(id);
  await placeComponents(plan.components ?? [], bodies, notes, (ref) =>
    ref.plane !== undefined ? planes.get(ref.plane) : sketches.get(ref.sketch),
  );
  // These are in the document and look finished, so the alert says they
  // aren't.
  const unfinished = [...tainted]
    .filter(([w]) => w.startsWith("body:") && bodies.has(w.slice(5)))
    .map(([w, at]) => `${w.slice(5)} (${at})`);
  if (unfinished.length)
    notes.push(
      `Not finished, left as they were before the step that failed: ${unfinished.join(", ")}`,
    );
  return {
    ok: failed.length === 0,
    built,
    notes,
    failed,
    unbuilt: [...unbuilt].filter((e) => e != null),
  };
}
