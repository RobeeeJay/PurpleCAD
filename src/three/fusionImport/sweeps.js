// Lofts, revolves and sweeps: bodies made from sketch regions by the tools
// that aren't the extrude, each committed the way its tool commits one.  Split
// out of execute.js.

import { useStore } from "../../store";
import { maxItemId } from "../../store/internals.js";
import {
  loftItem,
  pipeItem,
  revolveItem,
  withCommitGuard,
} from "../occClient.js";
import { chamferResultTransform } from "../cameraControls/chamferCommit.js";
import { activePrecision } from "../resolution.js";
import { extrudeProfile } from "../../api/profiles.js";
import { waitForSettled } from "../../api/settle.js";
import { commitBoolean } from "../booleanCommit.js";
import { matchRegion, shapesBetween } from "./regionMatch.js";

// The source a sweep tool builds from a picked region, keeping the region's
// loopShapes, which the tool's own copy drops: a section of several Fusion
// profiles is a region with its pieces inside it, and its anchor alone
// could land in a piece on a rebuild.
function sectionSource(sketch, section, name) {
  let profile;
  try {
    profile = extrudeProfile(sketch, matchRegion(sketch, section, name));
  } catch (err) {
    // A sketch too dense for the region finder to list every cycle offers
    // only its smallest regions (the holder's back section: 5 profiles in
    // a sketch of 31 shapes).  Each profile is one of those; together they
    // are a region among the shapes that bound them.
    if (section.profiles.length < 2) throw err;
    const faces = section.profiles.map((p) => matchRegion(sketch, p, name));
    let within = [
      ...new Set(
        faces.flatMap((f) => [
          ...f.loopShapes.outer,
          ...f.loopShapes.holes.flat(),
        ]),
      ),
    ].sort((a, b) => a - b);
    let region;
    try {
      region = matchRegion(sketch, section, name, within);
    } catch {
      // A shape running between two of the faces divides the section
      // without bounding it, and can keep a loop inside it from being its
      // hole: a square duct's top, its inner square tied to the outer by
      // two short lines.  Found among the rest it may close.
      const across = shapesBetween(sketch.shapes, within, faces);
      if (!across.size) throw err;
      within = within.filter((i) => !across.has(i));
      try {
        region = matchRegion(sketch, section, name, within);
      } catch {
        throw err;
      }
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
}

// The names a cut of `host` lists that are its lumps.  Fusion also lists a
// body the cut only met, which is another body here and stays one.
export function lumpNames(step, host, bodies) {
  const { items } = useStore.getState();
  return step.bodyNames.filter((n) => {
    const id = bodies.get(n);
    return (
      id === host || !items.some((i) => i.id === id && i.visible !== false)
    );
  });
}

// A body a sweep made, named and joined or cut as its step says.  The sweep
// tools only make new bodies, so a join or a cut is a Boolean step after
// it, as a person would do it.  Returns the ids it built, in order.
export async function finishBody(step, id, bodies) {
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
  const lumps =
    step.op === "cut"
      ? lumpNames(step, bodies.get(target), bodies)
      : step.bodyNames;
  const done = await commitBoolean(
    ordered,
    step.op === "join" ? "union" : "difference",
  );
  if (done == null)
    throw new Error(`${step.name}: the ${step.op} produced nothing`);
  for (const n of [target, ...lumps]) bodies.set(n, done);
  await waitForSettled();
  return [id, done];
}

// A loft the way the Loft tool commits one (cameraControls/sweep.js
// #commitLoft): a body of its own, rebuilt from both sections' live regions.
export async function addLoft(step, sketches, bodies, shown) {
  const store = useStore.getState();
  const [profileSource, secondProfileSource] = step.sections.map((section) =>
    sectionSource(
      store.items.find((i) => i.id === sketches.get(section.sketch)),
      section,
      step.name,
    ),
  );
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
    name: shown(step.op === "new" ? step.bodyNames[0] : step.name),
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
  return finishBody(step, id, bodies);
}

// A revolve the way the Revolve tool commits one (cameraControls/sweep.js
// #commitSweep): the profile's live region turned about the construction
// line the planner drew for its axis (sweepPlan.js#revolveStep).
export async function addRevolve(step, sketches, bodies, shown) {
  const store = useStore.getState();
  const sketchId = sketches.get(step.sketch);
  const source = sectionSource(
    store.items.find((i) => i.id === sketchId),
    step,
    step.name,
  );
  const axis = { sketchId, shapeIdx: step.axisIdx };
  const printPrecision = activePrecision();
  const recipe = {
    source,
    axis,
    angleRad: step.angle,
    prismSides: 0,
    offsetPerRotation: 0,
  };
  const result = await withCommitGuard(() =>
    revolveItem({
      ...recipe,
      allItems: useStore.getState().items,
      printPrecision,
    }),
  );
  if (!result) throw new Error(`${step.name}: the revolve produced nothing`);
  const { position } = chamferResultTransform(source, result.centerOffset);
  const id = maxItemId(useStore.getState().history) + 1;
  useStore.getState().addItem({
    id,
    name: shown(step.op === "new" ? step.bodyNames[0] : step.name),
    type: "csg",
    children: [],
    regenerator: {
      kind: "revolve",
      ...recipe,
      centerOffset: result.centerOffset,
      // The frame centerOffset is measured in (occOps.js#revolveArgs).
      centroid: "area",
      regeneratedAt: printPrecision,
    },
    geometryData: result.geometryData,
    position,
    rotation: source.rotation,
    scale: { x: 1, y: 1, z: 1 },
  });
  return finishBody(step, id, bodies);
}

// A sweep the way the Pipe tool commits one in place
// (cameraControls/sweep.js#commitPipe): built in world, so its position is
// its bounding box's centre and it has no rotation.
// A Fusion sweep or pipe, built by the Pipe tool.
export async function addSweep(step, sketches, bodies, shown) {
  const store = useStore.getState();
  const profileSource = sectionSource(
    store.items.find((i) => i.id === sketches.get(step.sketch)),
    step,
    step.name,
  );
  const pathRef = {
    sketchId: sketches.get(step.pathSketch),
    shapeIdx: step.pathIdx,
  };
  const printPrecision = activePrecision();
  const recipe = {
    profileSource,
    pathRef,
    twistTurns: 0,
    autoRotate: false,
    // A sweep leaves its profile where it is drawn; a pipe's section is
    // carried to the path's start, as Fusion's is.
    ...(step.kind === "sweep" && { inPlace: true }),
  };
  const result = await withCommitGuard(() =>
    pipeItem({
      ...recipe,
      allItems: useStore.getState().items,
      printPrecision,
    }),
  );
  if (!result)
    throw new Error(`${step.name}: the ${step.kind} produced nothing`);
  const id = maxItemId(useStore.getState().history) + 1;
  useStore.getState().addItem({
    id,
    name: shown(step.op === "new" ? step.bodyNames[0] : step.name),
    type: "csg",
    children: [],
    regenerator: {
      kind: "pipe",
      ...recipe,
      centerOffset: result.centerOffset,
      regeneratedAt: printPrecision,
    },
    geometryData: result.geometryData,
    position: result.position,
    rotation: { x: 0, y: 0, z: 0 },
    scale: { x: 1, y: 1, z: 1 },
  });
  return finishBody(step, id, bodies);
}
