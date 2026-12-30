// A Fusion probe dump (fusion-exports/PurpleCADProbe) as an ordered list of
// PurpleCAD build steps, plus a report of what could not be carried over.
//
// Pure: no store, no OCC.  The executor (execute.js) turns the steps into
// items.  Fusion works in cm, and a PurpleCAD scene unit is also 10 mm, so
// lengths cross unchanged.  Fusion can be set to Y up or Z up; `up` says
// which, defaulting to the preference a version 3 probe records.  A Y-up
// design's world IS the scene frame (Y up); a Z-up one is the user frame,
// internal (x, z, -y).

import { entriesPastMarker } from "./marker.js";
import { textBoxLines } from "./texts.js";
import {
  mirrorSteps,
  patternStep,
  rectangularPatternSteps,
} from "./patterns.js";
import {
  builtFrames,
  componentFrames,
  pastedMoves,
  planComponents,
} from "./components.js";
import { uniqueNames } from "./uniqueNames.js";
import {
  worldToScene,
  canvasImage,
  axisStep,
  liesOnPlane,
  placeCanvas,
  planeStep,
} from "./placement.js";
import * as THREE from "three";
import { angleFormula, lengthFormula } from "./expressions.js";
import { OPERATIONS, extrudeSteps, items, kind, shortOf } from "./features.js";
import { pipeSteps, sweepStep, loftStep, revolveStep } from "./sweepPlan.js";
import { primitiveStep } from "./primitivePlan.js";
import { keepDeletedTriangles, meshStepIO, meshSteps } from "./meshes.js";
import { broughtSteps, finishedSteps } from "./solids.js";
import { sketchLevel, sketchStep } from "./sketchPlan.js";
import {
  bevelSteps,
  combineSteps,
  copyStep,
  pasteStep,
  offsetFacesStep,
  deleteFacesStep,
  moveStep,
  removeStep,
  splitStep,
  embossStep,
} from "./bodySteps.js";

// The name a design's project takes: Fusion's own name for the document, as
// the probe records it, else the dump's file name without the probe's
// "-probe" suffix.
export function fusionDesignName(probe, fileName = "") {
  const fromFile = fileName.replace(/\.json$/i, "").replace(/-probe$/i, "");
  return (probe?.document || fromFile || "Fusion design").trim();
}

// The probe version this importer was written against: VERSION in
// tools/fusion-probe/PurpleCADProbe/PurpleCADProbe.py.
export const PROBE_VERSION = 21;

// A first line for the import's alert when the dump isn't from the current
// probe: an older one can't carry everything (and the notes below may come
// from that), a newer one may carry what this importer misreads.  Null when
// it is current.
export function probeVersionNote(version) {
  if (version < PROBE_VERSION)
    return `This dump was written by version ${version} of the PurpleCAD probe; the current one is ${PROBE_VERSION}. Running the current probe on the design again may bring across some of what is left out below.`;
  if (version > PROBE_VERSION)
    return `This dump was written by version ${version} of the PurpleCAD probe, newer than this PurpleCAD reads (${PROBE_VERSION}). Update PurpleCAD if anything below looks wrong.`;
  return null;
}

// What a planned step reads and writes, as "sketch:<name>" and
// "body:<name>".  The executor skips a step that reads anything a failed step
// wrote, so this has to be everything: a step reads only what it names (an
// extrude's start or end face is a number by now), and a step kind missing
// here throws rather than run unguarded.
export function stepIO(step) {
  const bodies = (names) => names.filter(Boolean).map((n) => `body:${n}`);
  const sketches = (names) => names.map((n) => `sketch:${n}`);
  const targets = step.op === "new" ? [] : (step.targets ?? []);
  switch (step.kind) {
    case "sketch":
      return { reads: [], writes: sketches([step.name]) };
    case "mesh":
    case "meshConvert":
      return meshStepIO(step);
    case "solids":
      return { reads: [], writes: bodies(step.bodies.map((b) => b.name)) };
    // A sketch on a plane that failed is still drawn where Fusion's is,
    // just not on the plane.
    case "plane":
      return { reads: [], writes: [] };
    case "extrude":
      return {
        // A face extrude reads its faces off bodies, found when it is built.
        reads: [
          ...(step.sketch ? sketches([step.sketch]) : []),
          ...bodies(targets),
        ],
        // A join merges its targets into the body Fusion reports after it.
        writes: bodies([...step.bodyNames, ...targets]),
      };
    case "revolve":
      return {
        reads: [...sketches([step.sketch]), ...bodies(targets)],
        writes: bodies([...step.bodyNames, ...targets]),
      };
    case "sweep":
    case "pipe":
      return {
        reads: [
          ...sketches([step.sketch, step.pathSketch]),
          ...bodies(targets),
        ],
        writes: bodies([...step.bodyNames, ...targets]),
      };
    case "loft":
      return {
        reads: [
          ...sketches(step.sections.map((x) => x.sketch)),
          ...bodies(targets),
        ],
        writes: bodies([...step.bodyNames, ...targets]),
      };
    case "combine":
      return {
        reads: bodies([step.target, ...step.tools]),
        writes: bodies([
          step.target,
          ...(step.lumps ?? []),
          ...(step.keepTools ? [] : step.tools),
        ]),
      };
    case "copy":
      return { reads: bodies([step.from]), writes: bodies([step.to]) };
    case "mirror":
      return { reads: bodies([step.source]), writes: bodies([step.to]) };
    case "paste":
      return {
        reads: bodies(step.pairs.map(([from]) => from)),
        writes: bodies(step.pairs.flat()),
      };
    case "primitive":
      return { reads: [], writes: bodies(step.bodyNames) };
    case "move":
      return { reads: bodies(step.bodyNames), writes: bodies(step.bodyNames) };
    case "split":
      return {
        reads: bodies(step.bodyNames ?? [step.bodyName]),
        writes: bodies([
          ...(step.bodyNames ?? [step.bodyName]),
          ...step.newNames,
        ]),
      };
    case "remove":
      return {
        reads: bodies([step.bodyName]),
        writes: bodies([step.bodyName]),
      };
    case "pattern":
      return { reads: bodies([step.source]), writes: bodies(step.copies) };
    case "emboss":
      return {
        reads: [...sketches([step.sketch]), ...bodies([step.bodyName])],
        writes: bodies([step.bodyName]),
      };
    case "pushpull":
    case "deleteFaces":
    case "fillet":
    case "chamfer":
      return {
        reads: bodies(step.bodyNames ?? [step.bodyName]),
        writes: bodies(step.bodyNames ?? [step.bodyName]),
      };
  }
  throw new Error(`no reads and writes for a ${step.kind} step`);
}

// Why a planned step can't take a pattern's copies, or null.  The copies are
// one body here, so a step must take all of them or none: turning one copy
// would turn them all.
function splitPattern(step, patterns) {
  const takes = new Set([
    ...stepIO(step)
      .reads.filter((r) => r.startsWith("body:"))
      .map((r) => r.slice("body:".length)),
    ...(step.kind === "solids"
      ? step.bodies.filter((b) => b.replaces).map((b) => b.name)
      : []),
  ]);
  for (const [name, copies] of patterns) {
    const n = copies.filter((c) => takes.has(c)).length;
    if (n > 0 && n < copies.length)
      return { name, why: `it changes only some of ${name}'s copies` };
  }
  return null;
}

const NOT_IMPORTED = ": not imported yet, because ";

// Timeline entries that make no body, so nothing is lost when they plan none.
const NO_BODIES = new Set([
  "Sketch",
  "Canvas",
  "Occurrence",
  "ConstructionPlane",
  "ConstructionAxis",
  "ConstructionPoint",
  "Snapshot",
  "Joint",
  "AsBuiltJoint",
  "RigidGroup",
]);

// A new-body extrude of faces with only the bodies it made in its list.
// Fusion's list also names the body whose face it took (an LCR meter's
// Extrude13 makes Body9 off the LCR Meter), and the step then seems to make
// two bodies from one face.  A body an earlier step listed was there already,
// and so was one the probe found before the step (`sides`, version 11).
function withBodiesItMade(entry, listed) {
  const f = entry.entity;
  const op = entry.inputs?.operation ?? f?.operation;
  if (OPERATIONS[op] !== "new" || shortOf(f.bodies, "bodies")) return entry;
  // Only a picked face brings its body along.  A sketch's extrude can share a
  // name with an earlier step that is a body moved in from elsewhere since.
  const faces = items(entry.inputs?.profile ?? f.profile);
  if (!faces.some((p) => kind(p.type) === "BRepFace")) return entry;
  const all = items(f.bodies);
  const before = new Set(
    (entry.sides?.faces ?? []).flatMap((x) =>
      (x.samples ?? []).flatMap((s) => Object.keys(s.before ?? {})),
    ),
  );
  // The samples go by Fusion's own names, so one that two of these share
  // tells neither.
  const own = (b) => b.fusionName ?? b.name;
  const made = all.filter(
    (b) =>
      !listed.has(b.name) &&
      !(before.has(own(b)) && all.filter((x) => own(x) === own(b)).length < 2),
  );
  if (!made.length || made.length === all.length) return entry;
  return {
    ...entry,
    entity: { ...f, bodies: { ...f.bodies, count: made.length, items: made } },
  };
}

// The same for a Combine that cuts or intersects a pattern's copies with
// each other: Fusion keeps the target copy apart from the ones it takes, and
// here there is nothing to keep apart.
function patternWithItself(step, patterns) {
  if (step.kind !== "combine" || step.op === "union") return null;
  for (const [name, copies] of patterns)
    if (
      copies.includes(step.target) &&
      step.tools.some((t) => copies.includes(t))
    )
      return {
        name,
        why: `it ${step.op === "difference" ? "cuts" : "intersects"} ${name}'s copies with each other`,
      };
  return null;
}

// Every parameter expression anywhere under `node`.
function forEachExpression(node, visit) {
  if (Array.isArray(node)) for (const v of node) forEachExpression(v, visit);
  else if (node && typeof node === "object")
    for (const [k, v] of Object.entries(node))
      if (k === "expression" && typeof v === "string") visit(v);
      else forEachExpression(v, visit);
}

// A revolve's axis as a construction line in its profile's sketch, where the
// Revolve tool reads it (sweepPlan.js#revolveStep says which way it runs).
// When Fusion's axis is a line of that sketch, the copy's ends are held on
// the line's, so it follows the line when the sketch changes.
function addAxisLine(step, steps, sketchCurves) {
  const sketch = steps.findLast(
    (s) => s.kind === "sketch" && s.name === step.sketch,
  );
  const axisIdx = sketch.shapes.length;
  const { x1, y1, x2, y2 } = step.axis;
  sketch.shapes.push({ type: "line", x1, y1, x2, y2, dashed: true });
  const own = sketchCurves.get(step.sketch)?.get(step.axisToken);
  const line = own?.type === "line" && sketch.shapes[own.shapeIdx];
  if (line) {
    sketch.constraints ??= [];
    // The copy may run the other way from the line it copies.
    const along =
      Math.hypot(line.x1 - x1, line.y1 - y1) <=
      Math.hypot(line.x1 - x2, line.y1 - y2);
    const ends = along ? ["start", "end"] : ["end", "start"];
    for (const [k, key] of ["start", "end"].entries())
      sketch.constraints.push({
        type: "coincident",
        shapeAIdx: axisIdx,
        pointA: key,
        shapeBIdx: own.shapeIdx,
        pointB: ends[k],
      });
  }
  step.axisIdx = axisIdx;
  delete step.axisToken;
}

export function planFromProbe(probe, { up, apart = new Set() } = {}) {
  const report = [];
  // Told, else the preference the probe recorded (version 3), else Z.
  up = up ?? probe?.upPreference ?? "Z";
  const toScene = worldToScene(up);
  if (probe?.format !== "purplecad-fusion-probe" || probe.version < 2)
    throw new Error("Not a PurpleCAD probe dump of version 2 or later.");
  const versionNote = probeVersionNote(probe.version);
  if (versionNote) report.push(versionNote);
  // Every step below knows a body, sketch or feature by its name.
  const given = probe;
  const unique = uniqueNames(probe);
  probe = unique.probe;
  const past = entriesPastMarker(probe);
  if (past.length) {
    probe = { ...probe, timeline: probe.timeline.slice(0, -past.length) };
    report.push(
      `${past.map((e) => e.name).join(", ")}: left out, because the design was saved with Fusion's timeline marker before ${past.length > 1 ? "them" : "it"}`,
    );
  }

  // Fusion makes a model parameter for every dimension and feature, named
  // like d36, and an expression can name one: four of the EMC probes' offsets
  // are "d36".  One that is named becomes a variable too, or the expression
  // names nothing here and its dimension holds nothing.  The dimension that
  // owns it is then set by the variable (constraints.js), so a new value
  // moves them all, as editing that dimension does in Fusion.
  const model = new Map(
    (probe.allParameters ?? [])
      .filter((p) => kind(p.type) === "ModelParameter")
      .map((p) => [p.name, p]),
  );
  const named = new Set();
  const nameIn = (expression) => {
    for (const n of String(expression).match(/[A-Za-z_]\w*/g) ?? [])
      if (model.has(n) && !named.has(n)) {
        named.add(n);
        nameIn(model.get(n).expression);
      }
  };
  for (const p of probe.userParameters) nameIn(p.expression);
  forEachExpression(probe.timeline, nameIn);
  // An angle is a variable like any other: PurpleCAD's are plain numbers, and
  // an angle dimension reads its formula in degrees.
  const variables = [];
  for (const p of [
    ...probe.userParameters,
    ...[...model.values()].filter((p) => named.has(p.name)),
  ]) {
    const formula = lengthFormula(p.expression) ?? angleFormula(p.expression);
    if (formula == null)
      report.push(
        `Parameter ${p.name} (${p.expression}) is not a length or angle formula; left out`,
      );
    else variables.push({ name: p.name, formula });
  }

  const steps = [];
  const bodies = new Set();
  const sketchTransforms = new Map();
  const sketchLevels = new Map();
  // Each sketch's curves by token: which shape each became.
  const sketchCurves = new Map();
  // And every curve's run of shapes, splines included (sweepPlan.js).
  const sketchPieces = new Map();
  // The same in Fusion's world, for canvases to find the sketches on their
  // plane whatever component either is in.
  const sketchWorld = new Map();
  // Where each component's occurrence puts it (components.js).
  const frames = componentFrames(probe);
  // Each sketch's texts as planned, for the extrudes of text to find.
  const sketchTexts = new Map();
  const boxLines = textBoxLines(probe);
  const canvases = [];
  // Each imported pattern's copies, which are one body here.
  const patterns = new Map();
  const patternAt = new Map();
  // The construction planes planned so far, by token, for the sketches on
  // them; by name where a sketch's plane token matches none (nine sample
  // sketches name a plane by a token its own entry doesn't carry).
  const planes = new Map();
  const planeNames = new Map();
  // Each mesh body's file as the timeline stands (meshes.js).
  const meshes = new Map();
  const frameOf = (component) => {
    const f = frames.get(component);
    return f ? toScene.clone().multiply(f) : toScene;
  };
  // Which entry of the timeline each step is from; Fusion's own bodies after
  // an entry, for when a step of it can't be built (execute.js); and the
  // entries that left nothing here, for the probe to bring their bodies.
  const entryOf = new Map();
  const fallbacks = new Map();
  const skipped = [];
  // What each entry's bodies measured in Fusion just after it (version 20).
  const measured = new Map();
  // Every body a step so far has listed as its own, imported or not.
  const listed = new Set();
  for (const [at, read] of (probe.timeline ?? []).entries()) {
    const entry = withBodiesItMade(read, listed);
    for (const b of items(read.entity?.bodies)) listed.add(b.name);
    // Probes before version 7 didn't write a group's features at all, and
    // nothing else in the dump says what they were.
    if (entry.isGroup && (probe.version ?? 0) < 7)
      report.push(
        `${entry.name}: the features in this timeline group aren't in the dump, which a probe before version 7 couldn't read`,
      );
    if (entry.isSuppressed || entry.isGroup) continue;
    if (entry.volumes?.length) measured.set(at, entry.volumes);
    const k = kind(entry.entityType);
    const before = new Set(bodies);
    const reported = report.length;
    // A feature's geometry is in its component's frame, placed where the
    // component's occurrence puts it; a dump before version 12 doesn't say
    // which component, and builds in the root's.
    const frame = frames.get(entry.component);
    const here = frame ? toScene.clone().multiply(frame) : toScene;
    const tag = entry.component ? { component: entry.component } : {};
    let planned = [];
    if (k === "Sketch") {
      sketchTransforms.set(entry.entity.name, entry.entity.transform);
      sketchLevels.set(entry.entity.name, sketchLevel(entry.entity));
      sketchWorld.set(
        entry.entity.name,
        frame
          ? frame
              .clone()
              .multiply(new THREE.Matrix4().set(...entry.entity.transform))
              .transpose().elements
          : entry.entity.transform,
      );
      const step = sketchStep(
        entry,
        here,
        variables,
        report,
        boxLines,
        sketchCurves,
        sketchPieces,
      );
      sketchTexts.set(step.name, step.texts);
      // On a construction plane: hosted on its Plane, so a Plane Edit moves
      // the sketch too.  Only one it lies on, as a check on both placements.
      const on = entry.entity.plane;
      if (kind(on?.type) === "ConstructionPlane") {
        const plane = planes.get(on.entityToken) ?? planeNames.get(on.name);
        if (plane && liesOnPlane(step, plane)) step.hostPlane = plane.token;
        else if (plane)
          report.push(
            `${step.name}: not put on ${plane.name}, because it doesn't lie on it here`,
          );
      }
      steps.push(Object.assign(step, tag));
      entryOf.set(step, at);
    } else if (k === "ExtrudeFeature")
      planned = extrudeSteps(
        entry,
        bodies,
        sketchTransforms,
        sketchTexts,
        here,
        report,
        sketchLevels,
      );
    else if (k === "LoftFeature") planned = [loftStep(entry, bodies, report)];
    else if (k === "ConstructionPlane") {
      // A plane's entry names no component; the plane itself does.
      const own = frames.get(entry.entity?.component?.name);
      const plane = planeStep(
        entry,
        own ? toScene.clone().multiply(own) : here,
        report,
      );
      if (plane) {
        planes.set(plane.token, plane);
        // A name two planes share names neither.
        planeNames.set(plane.name, planeNames.has(plane.name) ? null : plane);
      }
      planned = [plane];
    } else if (k === "ConstructionAxis") {
      const own = frames.get(entry.entity?.component?.name);
      planned = [
        axisStep(
          entry,
          own ? toScene.clone().multiply(own) : here,
          probe.bodies,
          report,
        ),
      ];
    } else if (k === "RevolveFeature")
      planned = [
        revolveStep(entry, bodies, sketchTransforms, sketchLevels, report),
      ];
    else if (k === "SweepFeature")
      planned = [
        sweepStep(
          entry,
          bodies,
          sketchTransforms,
          sketchLevels,
          sketchPieces,
          steps,
          report,
        ),
      ];
    else if (k === "PipeFeature")
      planned = pipeSteps(
        entry,
        bodies,
        sketchTransforms,
        sketchLevels,
        sketchPieces,
        steps,
        here,
        report,
      );
    else if (
      [
        "BoxFeature",
        "CylinderFeature",
        "SphereFeature",
        "TorusFeature",
      ].includes(k)
    )
      planned = [primitiveStep(entry, bodies, here, report)];
    else if (k === "EmbossFeature")
      planned = [
        embossStep(
          entry,
          bodies,
          sketchTransforms,
          sketchTexts,
          here,
          report,
          sketchLevels,
        ),
      ];
    else if (k === "FilletFeature")
      planned = bevelSteps(entry, bodies, here, report);
    else if (k === "ChamferFeature")
      planned = bevelSteps(entry, bodies, here, report, true);
    else if (k === "CombineFeature")
      planned = combineSteps(entry, bodies, report);
    else if (k === "CopyPasteBody") planned = [copyStep(entry, bodies, report)];
    // The probe writes the pasted body where it came out of a component the
    // design has since lost: nothing says where that component stood, and the
    // body itself was still in its frame (taken below).
    else if (k === "CutPasteBody" && !entry.solids?.files)
      planned = [pasteStep(entry, bodies, patterns, report)];
    else if (k === "OffsetFacesFeature")
      planned = [offsetFacesStep(entry, bodies, here, report)];
    else if (k === "DeleteFaceFeature")
      planned = [deleteFacesStep(entry, bodies, here, report)];
    else if (k === "MoveFeature")
      planned = [moveStep(entry, bodies, here, report)];
    else if (k === "SplitBodyFeature")
      planned = [splitStep(entry, bodies, here, report)];
    else if (k === "RemoveFeature")
      planned = [removeStep(entry, bodies, report)];
    else if (k === "CircularPatternFeature")
      planned = [patternStep(entry, bodies, here, report)];
    else if (k === "RectangularPatternFeature")
      planned = rectangularPatternSteps(entry, bodies, here, report);
    else if (k === "MirrorFeature")
      planned = mirrorSteps(entry, bodies, here, report, (token, own) => {
        const plane = planes.get(token);
        return plane && liesOnPlane(own, plane) ? token : null;
      });
    // A generic Feature is a mesh inserted only if it brought a new mesh
    // body; Fusion lists other kinds the same way (Modify, MoveFace).
    else if (
      k === "MeshConvertFeature" ||
      (entry.meshBodies &&
        k.startsWith("Mesh") &&
        k !== "MeshConvertFeature") ||
      (k === "Feature" && entry.meshBodies?.some((b) => !meshes.has(b.name)))
    )
      planned = meshSteps(entry, meshes, bodies, frameOf, report);
    // Bodies with no recipe in the dump, whatever kind of step it was.
    else if (entry.solids?.files)
      planned = broughtSteps(entry, bodies, frameOf, report);
    // Made from the design's occurrences at the end (planComponents).
    else if (k === "Occurrence") continue;
    else if (k === "Canvas") {
      const c = canvasImage(entry, report);
      if (c && frame) {
        const turn = new THREE.Matrix3().setFromMatrix4(frame);
        c.centre.applyMatrix4(frame);
        c.along.applyMatrix3(turn);
        c.up.applyMatrix3(turn);
      }
      if (c) canvases.push({ ...c, at: steps.length });
    } else
      report.push(`${entry.name}: ${k || "this step"} is not imported yet`);
    if (apart.has(at)) {
      report.push(
        `${entry.name}${NOT_IMPORTED}a later step changes only some of its copies`,
      );
      planned = [];
      bodies.clear();
      for (const b of before) bodies.add(b);
    }
    planned = planned.filter(Boolean);
    const clash = (made) =>
      made
        .flatMap((s) => [
          splitPattern(s, patterns),
          patternWithItself(s, patterns),
        ])
        .find(Boolean);
    const clashing = clash(planned);
    const why = clashing?.why;
    // One body can't do for the copies then, so the pattern is planned again
    // from Fusion's, each a body, where the probe has them.
    const patternOf = patternAt.get(clashing?.name);
    if (probe.timeline[patternOf]?.solids?.files && !apart.has(patternOf))
      return planFromProbe(given, {
        up,
        apart: new Set([...apart, patternOf]),
      });
    // A fillet of two bodies plans the one that was imported.
    const partial = report
      .slice(reported)
      .some((line) => line.includes("not imported"));
    if (entry.solids?.files && !planned.some((s) => s.kind === "solids")) {
      const after = new Set(before);
      const said = [];
      const brought = broughtSteps(entry, after, frameOf, said);
      const usable = brought.length > 0 && !clash(brought);
      if (usable && planned.length && !why && !partial)
        fallbacks.set(
          at,
          brought.map((s) => ({ ...s, ...(s.component ? {} : tag) })),
        );
      else if (usable) {
        if (why)
          report.push(
            `${entry.name}: not rebuilt, because ${why}, which PurpleCAD makes as one body`,
          );
        for (let i = reported; i < report.length; i++)
          report[i] = report[i].replace(
            NOT_IMPORTED,
            ": not rebuilt, because ",
          );
        report.push(...said);
        bodies.clear();
        for (const b of after) bodies.add(b);
        for (const s of brought) {
          entryOf.set(s, at);
          steps.push(Object.assign(s, s.component ? {} : tag));
        }
        continue;
      }
    }
    if ((!planned.length || why || partial) && !NO_BODIES.has(k))
      skipped.push(at);
    if (why) {
      report.push(
        `${entry.name}: not imported yet, because ${why}, which PurpleCAD makes as one body`,
      );
      bodies.clear();
      for (const b of before) bodies.add(b);
      continue;
    }
    for (const s of planned) {
      if (s.kind === "pattern") {
        patterns.set(s.bodyName ?? s.name, s.copies);
        patternAt.set(s.bodyName ?? s.name, at);
      }
      if (s.kind === "revolve") addAxisLine(s, steps, sketchCurves);
      entryOf.set(s, at);
      // A step that names its component is in that one, not the entry's.
      steps.push(Object.assign(s, s.component ? {} : tag));
    }
  }
  if (!probe.timeline?.length)
    steps.push(
      ...finishedSteps(probe, bodies, meshes, frames, toScene, frameOf, report),
    );
  // Last, so a canvas also reaches the sketches drawn after it; insertions
  // go from the back so earlier positions stay put.
  for (const c of canvases.reverse())
    placeCanvas(c, steps, sketchWorld, toScene, report);
  keepDeletedTriangles(steps);
  const withIO = (s) => ({ ...s, ...stepIO(s) });
  const { moves, endsIn } = pastedMoves(steps.map(withIO), frames, toScene);
  for (const [k, move] of moves.reverse()) {
    const paste = steps[k];
    entryOf.set(move, entryOf.get(paste));
    steps.splice(k + 1, 0, Object.assign(move, { component: paste.component }));
  }
  const finished = steps.map(withIO);
  const builtIn = builtFrames(finished, frames);
  // Where Fusion's finished bodies sit, to tell apart the bodies one extrude
  // makes from several separate profiles.  Fusion gives them in their
  // component's frame, so each is placed as the body was built.
  const bodyCentres = Object.fromEntries(
    (probe.bodies ?? [])
      .filter((b) => b.min && b.max)
      .map((b) => [
        b.name,
        new THREE.Vector3(...b.min.map((v, i) => (v + b.max[i]) / 2))
          .applyMatrix4(builtIn.get(b.name) ?? new THREE.Matrix4())
          .applyMatrix4(toScene)
          .toArray(),
      ]),
  );
  // And how big they are: a body nothing changes after its extrude keeps
  // the prism's volume, which tells it apart where the centres can't.
  const bodyVolumes = Object.fromEntries(
    (probe.bodies ?? [])
      .filter((b) => b.volume > 0)
      .map((b) => [b.name, b.volume]),
  );
  const components = planComponents(
    probe,
    toScene,
    bodies,
    endsIn,
    report,
    finished,
  );
  return {
    variables,
    steps: finished,
    // Entry by entry of the timeline, for a step that can't be built.
    entries: steps.map((s) => entryOf.get(s)),
    fallbacks,
    skipped,
    measured,
    components,
    report,
    bodyCentres,
    bodyVolumes,
    // Fusion's name for each name made unique, for the items to show.
    names: unique.names,
  };
}
