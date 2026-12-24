// The profile features of a Fusion probe dump as PurpleCAD build steps:
// extrude and loft (edits of a built body are in bodySteps.js, patterns in
// patterns.js).  Pure, like plan.js, which calls these in timeline order and
// owns the sketches.

import * as THREE from "three";
import { angleFormula, lengthFormula } from "./expressions.js";
import { fillTextBox, findText } from "./texts.js";

export const kind = (type) =>
  String(type ?? "")
    .split("::")
    .pop();

// A list as the probe writes it: {items: [...]}, a bare array (Offset Faces'
// inputFaces), or a single object.
export const items = (v) =>
  v?.items ?? (Array.isArray(v) ? v : v && !v.error && v.type ? [v] : []);

// A list the probe cut short: before version 5 it wrote at most 25 items of
// any list, and a medal's 33 letters came across as 25, silently.  Says which
// list, or null when it's whole.
export const shortOf = (v, what) =>
  typeof v?.count === "number" &&
  Array.isArray(v.items) &&
  v.count > v.items.length
    ? `the dump lists only ${v.items.length} of its ${v.count} ${what}; version 5 of the probe writes them all`
    : null;

// A Fusion parameter as a PurpleCAD length: its formula when the grammar can
// say it, else its value in mm.  `note` explains a fallback.
function length(param) {
  const formula = lengthFormula(param?.expression);
  if (formula != null) return { formula };
  return {
    formula: String(Number((param.value * 10).toPrecision(12))),
    note: `"${param.expression}" has no PurpleCAD formula; used its value`,
  };
}

// A Fusion face as a point on it and its outward normal there, in the scene
// frame: how a click records a face, and how the face extrude, push/pull and
// the bevels find it.
export const facePick = (face, toScene) => ({
  point: new THREE.Vector3(...face.point).applyMatrix4(toScene).toArray(),
  normal: new THREE.Vector3(...face.normal)
    .transformDirection(toScene)
    .toArray(),
});

// adsk.fusion.FeatureOperations
export const OPERATIONS = { 0: "join", 1: "cut", 3: "new" };

// How far off its sketch's plane a Fusion point may sit and still be on it:
// 0.1 um.  A PurpleCAD sketch is flat, and the planner leaves out curves
// further off than this, so a profile there has no region to be.
export const OFF_PLANE = 1e-5;
// Off the height its sketch is drawn at: the plane, unless every curve of the
// sketch lies at another one height (sketchPlan.js#sketchLevel).
export const offPlane = (profile, level = 0) =>
  Math.abs((profile.centroid?.[2] ?? 0) - level) > OFF_PLANE;

// How far a flat face parallel to a sketch lies along the sketch's normal
// (scene units), or null with a reason.
function faceAlong(face, sketchTransform, what) {
  const t = sketchTransform;
  const normal = [t[2], t[6], t[10]];
  const origin = [t[3], t[7], t[11]];
  const dot = (u, v) => u[0] * v[0] + u[1] * v[1] + u[2] * v[2];
  if (
    face.surface !== "Plane" ||
    Math.abs(Math.abs(dot(face.normal, normal)) - 1) > 1e-9
  )
    return {
      reason: `it ${what} a ${face.noun ?? "face"} that isn't parallel to its sketch`,
    };
  return {
    value: dot(
      face.point.map((v, i) => v - origin[i]),
      normal,
    ),
    facing: Math.sign(dot(face.normal, normal)),
  };
}

// A face, construction plane or vertex an extrude starts from or runs up to,
// as the flat face faceAlong measures: a vertex stands for the plane through
// it parallel to the sketch.  Undefined for anything else.
function entityFace(entity, sketchTransform) {
  const geometry = entity?.geometry;
  return {
    BRepFace: entity,
    ConstructionPlane: geometry?.origin && {
      noun: "plane",
      surface: "Plane",
      point: geometry.origin.array,
      normal: geometry.normal.array,
    },
    BRepVertex: geometry?.array && {
      noun: "vertex",
      surface: "Plane",
      point: geometry.array,
      normal: [sketchTransform[2], sketchTransform[6], sketchTransform[10]],
    },
  }[kind(entity?.type)];
}

// Where an extrude starts, as a distance along its sketch's normal (scene
// units), or null with a reason.  A start from a face is supported when the
// face is flat and parallel to the sketch, and so is one from a construction
// plane; one from a vertex starts on the plane through it parallel to the
// sketch.  Each is then PurpleCAD's startOffset.  Fusion's profile plane is
// `level` above the sketch's.
function startOffset(f, sketchTransform, level = 0, made = null) {
  const start = f.startExtent;
  const k = kind(start?.type);
  if (!start || k === "ProfilePlaneStartDefinition") return { value: level };
  const offset = start.offset?.value ?? 0;
  if (k === "OffsetStartDefinition") return { value: level + offset };
  if (k === "FromEntityStartDefinition") {
    const entity = start.entity;
    const face = entityFace(entity, sketchTransform);
    if (face) {
      const at = faceAlong(face, sketchTransform, "starts from");
      return at.reason ? at : { value: at.value + offset * at.facing };
    }
    // Fusion's API refuses to hand some of these back ("InternalValidation
    // Error: dataRef"), however the probe asks, so the dump can't say.  An
    // extrude of body faces records the faces it made, though, and when its
    // end faces are level and it runs a distance, the start is that far back
    // from them (a Pi case's hexes: one end face at 2.18, -0.1 mm, from 2.19).
    if (entity?.error) {
      // Probe version 17 writes the faces the extrude made at its start; a
      // join's can be missing, merged into the body it joined.
      const at = madeLevel(made?.startFaces, sketchTransform);
      if (at != null) return { value: at, fromMade: true };
      const back = startFromEnd(f, sketchTransform, made);
      if (back != null) return { value: back, fromEnd: true };
      return {
        reason:
          "Fusion wouldn't say what it starts from (its API raised an error)",
      };
    }
    if (entity) return { reason: `it starts from a ${kind(entity.type)}` };
  }
  return { reason: `it starts from a ${k}` };
}

// Where a set of faces an extrude made lies along its sketch's normal (scene
// units), when they are all there (the probe lists at most 25), flat,
// parallel to the sketch and level with each other; else null.
function madeLevel(faces, sketchTransform) {
  const list = faces?.items ?? [];
  if (!list.length || faces.count !== list.length) return null;
  const at = list.map((x) => faceAlong(x, sketchTransform, "makes"));
  if (at.some((x) => x.reason)) return null;
  const v = at[0].value;
  return at.every((x) => Math.abs(x.value - v) <= OFF_PLANE) ? v : null;
}

// Where an extrude started, from the level end faces it made and the
// distance it ran (scene units along the sketch's normal), else null.
function startFromEnd(f, sketchTransform, made) {
  if (
    kind(f.extentOne?.type) !== "DistanceExtentDefinition" ||
    f.hasTwoExtents ||
    f.symmetricExtent
  )
    return null;
  const end = madeLevel(made?.endFaces, sketchTransform);
  return end == null ? null : end - f.extentOne.distance.value;
}

// Where one side of an extrude ends, along its sketch's normal (scene units):
// `sign` 1 for side one, which runs along the normal, -1 for side two.  A
// distance, or the plane of a face, construction plane or vertex it runs up
// to, with the extent's offset the way the face looks (along the sketch for
// a vertex, assumed: no dump checks it).
function sideEnd(extent, sketchTransform, start, sign, made = null) {
  const k = kind(extent?.type);
  if (k === "DistanceExtentDefinition")
    return { value: start + sign * extent.distance.value };
  const face =
    k === "ToEntityExtentDefinition" &&
    entityFace(extent.entity, sketchTransform);
  if (face) {
    const at = faceAlong(face, sketchTransform, "runs up to");
    if (at.reason) return at;
    return {
      value: at.value + (extent.offset?.value ?? 0) * at.facing,
      toEntity: true,
    };
  }
  if (extent?.entity?.error) {
    // The end faces it made say where it got to (probe version 17), the
    // extent's offset included.  Only for one side: which side a two-sided
    // extrude's end faces belong to isn't known.
    const at = sign === 1 ? madeLevel(made?.endFaces, sketchTransform) : null;
    if (at != null) return { value: at, toEntity: true, fromMade: true };
    return {
      reason:
        "Fusion wouldn't say what it runs up to (its API raised an error)",
    };
  }
  if (extent?.entity)
    return { reason: `it runs up to a ${kind(extent.entity.type)}` };
  return { reason: `it extends to a ${k}, not a distance or a face` };
}

// An extrude's depth as a formula in mm, or a reason it can't be had.  One
// that runs up to a flat face parallel to its sketch is the distance from its
// start to that face -- a number, fixed at the import: Fusion's follows the
// face if the face later moves, PurpleCAD's stays put.
function extrudeDepth(f, sketchTransform, start, made = null) {
  const k = kind(f.extentOne?.type);
  if (k === "DistanceExtentDefinition") return length(f.extentOne.distance);
  const end = sideEnd(f.extentOne, sketchTransform, start, 1, made);
  if (end.reason) return end;
  const cm = end.value - start;
  const fixed = `its depth is fixed at ${Number((cm * 10).toPrecision(6))} mm`;
  if (end.fromMade)
    return {
      formula: mmText(cm),
      note: `Fusion wouldn't say what it runs up to, so it ends at the end faces it made, and ${fixed}`,
    };
  const noun = entityFace(f.extentOne.entity, sketchTransform)?.noun ?? "face";
  return { formula: mmText(cm), note: `runs up to a ${noun}, so ${fixed}` };
}

const mmText = (cm) => String(Number((cm * 10).toPrecision(12)));

// Where an extrude runs along its sketch's normal: where it starts and its
// depth from there.  Two sides run each way from Fusion's start, side one
// along the normal and side two against it (the edging stake's 80 and 60 mm
// sides span -60 to 80 mm); a symmetric one runs its distance each way, or
// half of it when that is the whole length.  PurpleCAD extrudes one way, so
// either becomes one extrude from side two's end, a start that is a number,
// fixed at the import.
function extrudeSpan(f, sketchTransform, start, made = null) {
  const fixed = (from, formulas, depth) => {
    const names = [...new Set(formulas.join(" ").match(/[A-Za-z_]\w*/g) ?? [])];
    return {
      start: from,
      formula: depth,
      note: names.length
        ? `runs both ways, so it starts at ${Number((from * 10).toPrecision(6))} mm, fixed at the import: a new ${names.join(" or ")} changes its length but not where it starts`
        : null,
    };
  };
  const sym = f.symmetricExtent;
  if (sym) {
    const d = length(sym.distance);
    const each = sym.isFullLength ? sym.distance.value / 2 : sym.distance.value;
    return fixed(
      start - each,
      [d.formula],
      sym.isFullLength ? d.formula : `2 * (${d.formula})`,
    );
  }
  if (!f.hasTwoExtents) {
    const depth = extrudeDepth(f, sketchTransform, start, made);
    return depth.reason ? depth : { start, ...depth };
  }
  const sides = [f.extentOne, f.extentTwo];
  const other = sides.find((e) => kind(e?.type) !== "DistanceExtentDefinition");
  if (other) {
    // A side up to a face (or a plane or vertex): both ends are places along
    // the normal, and the extrude spans them, a number fixed at the import.
    const ends = sides.map((e, i) =>
      sideEnd(e, sketchTransform, start, i ? -1 : 1),
    );
    const bad = ends.find((e) => e.reason);
    if (bad)
      return {
        reason: bad.reason.startsWith("it extends to")
          ? `a side of it extends to a ${kind(other?.type)}, not a distance`
          : bad.reason.replace(/^it /, "a side of it "),
      };
    const [e1, e2] = ends.map((e) => e.value);
    if ((e1 - start) * (e2 - start) > 0)
      return { reason: "its two sides run the same way" };
    const from = Math.min(e1, e2);
    return {
      start: from,
      formula: mmText(Math.abs(e1 - e2)),
      note: `runs both ways, up to a face on a side, so it spans ${Number((from * 10).toPrecision(6))} to ${Number((Math.max(e1, e2) * 10).toPrecision(6))} mm, fixed at the import`,
    };
  }
  const [one, two] = sides.map((e) => length(e.distance));
  const [a, b] = sides.map((e) => e.distance.value);
  // Side two against the normal: a side one along it the same way would
  // overlap it, and how Fusion takes that isn't known.
  if (a * b < 0) return { reason: "its two sides run the same way" };
  return fixed(
    start - b,
    [one.formula, two.formula],
    `(${one.formula}) + (${two.formula})`,
  );
}

// Which way a face extrude went in Fusion, from where its bodies gained or
// lost material half its distance either side of its start (the probe's
// `sides`, version 11): 1 the way its distance says along the outward normal,
// -1 the other way, 0 when they don't say.  For each way, what an extrude
// that way would leave at the two points is compared with what Fusion left.
// A join into material already there adds nothing, so it fits whichever way
// left the other point as it was.  Only the bodies it worked on count: a
// cut through a face of a body it leaves alone (LCR Meter's and Enclosure's
// cuts through a model of the part the case fits round) leaves that body as
// it was whichever way it went, which reads as "not this way".
export function sideDirection(sides, op, distance, start, participants = []) {
  const counted = (state) =>
    Object.entries(state ?? {})
      .filter(([b]) => !participants.length || participants.includes(b))
      .map(([, v]) => v);
  const held = (state) => counted(state).includes("inside");
  const votes = new Set();
  for (const face of sides?.faces ?? []) {
    // Each face is sampled from its own plane, level with the first to
    // OFF_PLANE when it starts from a face.
    const at = (t) => face.samples?.find((x) => Math.abs(x.t - t) < OFF_PLANE);
    const given = at(start + distance / 2);
    const other = at(start - distance / 2);
    if (!given || !other) continue;
    const states = [given, other].flatMap((x) => [x.before, x.after]);
    if (
      states.some((s) =>
        counted(s).some((v) => v !== "inside" && v !== "outside"),
      )
    )
      continue;
    const fits = (side, rest) =>
      held(side.after) === (op !== "cut") &&
      held(rest.after) === held(rest.before);
    const [one, two] = [fits(given, other), fits(other, given)];
    if (one !== two) votes.add(one ? 1 : -1);
  }
  return votes.size === 1 ? [...votes][0] : 0;
}

// The bodies an extrude leaves.  Fusion's list is read at the END of its
// timeline, and can name lumps it split off a body as bodies of their own:
// the Ventnor flag's cut into 174 pieces, the Enclosure's Extrude10, which
// joins Body4 and lists Body11 beside it.  Here a body's lumps stay one body,
// and the executor gives every name the step lists to the body it made
// (execute.js#addExtrude) -- except for a cut of several bodies, which can't
// say whose lump is whose.  Counted as made, such a name had no body behind
// it, and a cut of it took every body in the document.
function extrudeLeaves(bodies, op, bodyNames, targets) {
  for (const b of bodyNames)
    if (op !== "cut" || targets.length === 1 || targets.includes(b))
      bodies.add(b);
  // A join merges the bodies it takes into the one Fusion reports after it;
  // the rest are gone (the cookie cutter's Extrude5 takes all 28 into Body2).
  if (op === "join")
    for (const t of targets) if (!bodyNames.includes(t)) bodies.delete(t);
}

// An extrude of flat faces of bodies, as the Extrude tool extrudes a picked
// face: the face's own outline, read from the body PurpleCAD built, is the
// profile, and the extrude goes along the face's outward normal -- Fusion's
// positive direction for a face too, by the faces each extrude made (the
// probe's `made`): in the 67 sample face extrudes with a made face level
// with either end, it is always at the signed distance along the outward
// normal from where the extrude starts, 17 of them on faces whose surface
// faces the other way (isParamReversed).  Made side faces say little: a join
// merges them into walls already there.  One join on a chess board's base
// went inward anyway: its direction is stored on the feature, where the API
// can't read it (edited to 8 mm and back to 4 mm, it goes outward), so where
// the probe measured which way an extrude went (sideDirection), that wins.
// The faces are found again where Fusion says they are, on whichever body has
// them.  The steps around a profile (start, extent, bodies) read as a sketch
// extrude's do, about the plane of the first face.
function faceExtrudeStep(entry, f, faces, op, bodies, toScene, report) {
  const name = entry.name;
  const skip = (why) => {
    report.push(`${name}: not imported yet, because ${why}`);
    return null;
  };
  const dot = (u, v) => u[0] * v[0] + u[1] * v[1] + u[2] * v[2];
  const [n, p] = [faces[0].normal, faces[0].point];
  if (
    faces.some(
      (x) =>
        x.surface !== "Plane" ||
        !x.normal ||
        !x.point ||
        Math.abs(dot(x.normal, n) - 1) > 1e-9,
    )
  )
    return skip("its faces aren't all flat and facing one way");
  // The first face's plane, laid out as a sketch transform (its normal and
  // origin where startOffset and extrudeDepth read them).
  const plane = [0, 0, n[0], p[0], 0, 0, n[1], p[1], 0, 0, n[2], p[2]];
  const start = startOffset(f, plane, 0, entry.made);
  if (start.reason) return skip(start.reason);
  if (start.fromMade)
    report.push(
      `${name}: Fusion wouldn't say what it starts from, so it starts at the start faces it made`,
    );
  let depth = extrudeDepth(f, plane, start.value, entry.made);
  if (depth.reason) return skip(depth.reason);
  const bodyNames = items(entry.entity.bodies).map((b) => b.name);
  const participants = Array.isArray(f.participantBodies)
    ? f.participantBodies.map((b) => b.name).filter(Boolean)
    : [];
  const targets = participants.length ? participants : bodyNames;
  if (
    kind(f.extentOne?.type) === "DistanceExtentDefinition" &&
    sideDirection(
      entry.sides,
      op,
      f.extentOne.distance.value,
      start.value,
      participants,
    ) < 0
  ) {
    const n = Number(depth.formula);
    const formula = Number.isFinite(n) ? String(-n) : `-(${depth.formula})`;
    depth = { ...depth, formula };
    report.push(
      `${name}: built the other way from its distance, which is the way Fusion built it`,
    );
  }
  // Measured from each face's own plane, a start or an end at another face
  // is only one distance when the faces are level.
  const level = faces.every(
    (x) =>
      Math.abs(
        dot(
          x.point.map((v, i) => v - p[i]),
          n,
        ),
      ) <= OFF_PLANE,
  );
  const startsAtFace =
    kind(f.startExtent?.type) === "FromEntityStartDefinition";
  const endsAtFace = kind(f.extentOne?.type) === "ToEntityExtentDefinition";
  if (!level && (startsAtFace || endsAtFace))
    return skip("its faces are at different heights and it runs to a face");
  if (op !== "new") {
    const missing = targets.filter((b) => !bodies.has(b));
    if (!targets.length || missing.length)
      return skip(`its body ${missing.join(", ")} was not imported`);
  }
  if (
    op === "new" &&
    bodyNames.length !== 1 &&
    bodyNames.length !== faces.length
  )
    return skip(
      `it makes ${bodyNames.length} bodies from ${faces.length} faces`,
    );
  if (depth.note) report.push(`${name}: ${depth.note}`);
  extrudeLeaves(bodies, op, bodyNames, targets);
  return {
    kind: "extrude",
    name,
    op,
    bodyNames,
    targets,
    // Areas in cm2, as a sketch profile's, for naming new bodies.
    profiles: faces.map((x) => ({ area: x.area })),
    faces: faces.map((x) => ({ ...facePick(x, toScene), area: x.area })),
    texts: [],
    depth: depth.formula,
    startOffset: start.value,
  };
}

export function extrudeStep(
  entry,
  bodies,
  sketchTransforms,
  sketchTexts,
  toScene,
  report,
  sketchLevels = new Map(),
) {
  const f = { ...entry.entity, ...entry.inputs };
  const name = entry.name;
  const op = OPERATIONS[f.operation];
  const skip = (why) => {
    report.push(`${name}: not imported yet, because ${why}`);
    return null;
  };
  if (!op) return skip("only new-body, join and cut extrudes are imported");
  if (f.isThinExtrude) return skip("it is thin");
  const tapered = (t) => Math.abs(t?.value ?? 0) > 1e-12;
  const taper = tapered(f.taperAngleOne) ? f.taperAngleOne.value : 0;
  if (tapered(f.taperAngleTwo) || tapered(f.symmetricExtent?.taperAngle))
    return skip("it is tapered both ways");
  if (taper && (f.hasTwoExtents || f.symmetricExtent))
    return skip("it is tapered and runs both ways");
  const cut =
    shortOf(f.profile, "profiles") ?? shortOf(entry.entity.bodies, "bodies");
  if (cut) return skip(cut);
  const all = items(f.profile);
  if (taper && all.some((p) => kind(p.type) !== "Profile"))
    return skip("it tapers faces or text");
  if (all.length && all.every((p) => kind(p.type) === "BRepFace"))
    return f.hasTwoExtents || f.symmetricExtent
      ? skip("it extrudes faces both ways")
      : faceExtrudeStep(entry, f, all, op, bodies, toScene, report);
  // Fusion can also extrude a sketch text object itself.  Its items name no
  // sketch; they're found by their characters and place among the sketches'
  // texts.  (Unchecked, a text's missing sketch passed the one-sketch check
  // below as a single `undefined` sketch, and the planner threw.)
  const profiles = all.filter((p) => kind(p.type) === "Profile");
  const textItems = all.filter((p) => kind(p.type) === "SketchText");
  // Faces picked along with profiles: each is one more profile on the
  // sketch's plane (checked below, once the sketch is known).
  const faceItems = all.filter((p) => kind(p.type) === "BRepFace");
  const other = all.find(
    (p) => !["Profile", "SketchText", "BRepFace"].includes(kind(p.type)),
  );
  if (other)
    return skip(`it extrudes a ${kind(other.type)} rather than profiles`);
  const level = sketchLevels.get(profiles[0]?.sketch) ?? 0;
  if (profiles.some((p) => offPlane(p, level)))
    return skip("its profile lies off its sketch's plane");
  // A text's start counts from the sketch's plane, a profile's from its own.
  if (level && textItems.length)
    return skip("its profiles and texts start from different planes");
  const texts = textItems.map((t) => findText(t, sketchTexts));
  if (texts.includes(null))
    return skip("its text isn't in any sketch the dump has");
  texts.forEach((t, i) =>
    fillTextBox(sketchTexts.get(t.sketch), t.index, textItems[i]),
  );
  const sketches = new Set([
    ...profiles.map((p) => p.sketch),
    ...texts.map((t) => t.sketch),
  ]);
  if (!all.length || sketches.size !== 1)
    return skip("its profiles are not all from one sketch");
  const [sketch] = sketches;
  // In a Base Feature, or a timeline group an older probe didn't list.
  if (!sketchTransforms.has(sketch))
    return skip(`its sketch ${sketch} wasn't imported`);
  const st = sketchTransforms.get(sketch);
  const start = startOffset(f, st, level, entry.made);
  if (start.reason) return skip(start.reason);
  if (start.fromEnd)
    report.push(
      `${name}: Fusion wouldn't say what it starts from, so it starts the distance back from the end faces it made`,
    );
  if (start.fromMade)
    report.push(
      `${name}: Fusion wouldn't say what it starts from, so it starts at the start faces it made`,
    );
  // A face picked with the profiles runs the way they do, from the same
  // start: Fusion's end faces sit where the sketch's normal takes them (an
  // EMC probe's three faces at z 0, from a face at 0.22, end at 0.26).  So
  // each must lie on the profiles' plane, square to the sketch; one whose
  // outward normal looks against the sketch extrudes against it.
  const faceSides = [];
  for (const x of faceItems) {
    const at = faceAlong(x, st, "extrudes");
    if (at.reason) return skip(at.reason);
    if (Math.abs(at.value - level) > OFF_PLANE)
      return skip("a face it extrudes isn't on its profiles' plane");
    faceSides.push({ sign: at.facing, level: at.value });
  }
  if (faceItems.length && op === "new" && bodyNamesOf(entry).length !== 1)
    return skip(
      `it makes ${bodyNamesOf(entry).length} bodies from profiles and faces`,
    );
  const span = extrudeSpan(f, st, start.value, entry.made);
  if (span.reason) return skip(span.reason);
  const bodyNames = items(entry.entity.bodies).map((b) => b.name);
  // A join or cut works on bodies that exist already: the ones Fusion was
  // told to (participantBodies, readable from probe version 3), or, when
  // that is empty or unreadable, the bodies it reports afterwards, which
  // have the same names.
  const participants = Array.isArray(f.participantBodies)
    ? f.participantBodies.map((b) => b.name).filter(Boolean)
    : [];
  const targets = participants.length ? participants : bodyNames;
  if (op !== "new") {
    const missing = targets.filter((b) => !bodies.has(b));
    if (!targets.length || missing.length)
      return skip(`its body ${missing.join(", ")} was not imported`);
  }
  if (op === "new" && texts.length && bodyNames.length !== 1)
    return skip(`it makes ${bodyNames.length} bodies from text`);
  // Fewer bodies than profiles: those that meet are fused, which the
  // import works out once it has the regions (execute.js).
  if (
    op === "new" &&
    bodyNames.length !== 1 &&
    bodyNames.length > profiles.length
  )
    return skip(
      `it makes ${bodyNames.length} bodies from ${profiles.length} profiles`,
    );
  if (taper && (op === "new" ? bodyNames : targets).length !== 1)
    return skip(
      `it tapers ${op === "new" ? "into" : "on"} several bodies at once`,
    );
  if (span.note) report.push(`${name}: ${span.note}`);
  extrudeLeaves(bodies, op, bodyNames, targets);
  return {
    kind: "extrude",
    name,
    op,
    bodyNames,
    targets,
    sketch,
    ...(taper && { taperDeg: THREE.MathUtils.radToDeg(taper) }),
    profiles: profiles.map((p) => ({
      centroid: p.centroid.slice(0, 2),
      area: p.area,
    })),
    // Indices into the sketch step's `texts`: each extruded whole.
    texts: texts.map((t) => t.index),
    // A negative depth extrudes the other way in both programs.
    depth: span.formula,
    startOffset: span.start,
    // Faces extruded with the profiles, each from its own plane (the
    // profiles' plane) along its outward normal: `sign` -1 runs against it.
    ...(faceItems.length
      ? {
          faces: faceItems.map((x) => ({
            ...facePick(x, toScene),
            area: x.area,
          })),
          faceSides: faceSides.map(({ sign, level: l }) => ({
            sign,
            // `|| 0`: a face level with the start would otherwise be -0.
            startOffset: sign * (span.start - l) || 0,
          })),
        }
      : null),
  };
}

// An extrude's steps: one, or for a join or cut of profiles from several
// sketches one for each sketch, since an extrude here takes its profiles from
// one.  All of them or none, as part of a cut is no nearer Fusion's.
export function extrudeSteps(entry, bodies, ...rest) {
  const whole = () => [extrudeStep(entry, bodies, ...rest)];
  const f = { ...entry.entity, ...entry.inputs };
  const all = items(f.profile);
  const sketches = [...new Set(all.map((p) => p.sketch))];
  if (
    sketches.length < 2 ||
    !["join", "cut"].includes(OPERATIONS[f.operation]) ||
    all.some((p) => kind(p.type) !== "Profile" || !p.sketch) ||
    shortOf(f.profile, "profiles")
  )
    return whole();
  const after = new Set(bodies);
  const steps = [];
  for (const [k, sketch] of sketches.entries()) {
    const profile = { items: all.filter((p) => p.sketch === sketch) };
    const step = extrudeStep(
      {
        ...entry,
        name: `${entry.name} (${k + 1})`,
        inputs: { ...entry.inputs, profile },
      },
      after,
      ...rest,
    );
    if (!step) return [];
    steps.push(step);
  }
  bodies.clear();
  for (const b of after) bodies.add(b);
  return steps;
}

const bodyNamesOf = (entry) => items(entry.entity.bodies).map((b) => b.name);

// A loft as PurpleCAD's Loft tool makes one: between two closed regions on
// two sketches.  Fusion lets a section be several adjacent profiles at once
// (the Glow Worm holder's ramps loft 2 into 5); together they bound a single
// region of the sketch, so a section is planned as that region's area and
// centre, and the executor finds it like an extrude's profile.
export function loftStep(entry, bodies, report) {
  const f = { ...entry.entity, ...entry.inputs };
  const name = entry.name;
  const op = OPERATIONS[f.operation];
  const skip = (why) => {
    report.push(`${name}: not imported yet, because ${why}`);
    return null;
  };
  if (!op) return skip("only new-body, join and cut lofts are imported");
  if (f.isSolid === false) return skip("it makes a surface, not a solid");
  if (f.isClosed) return skip("it closes back on its first section");
  if (items(f.centerLineOrRails).length)
    return skip("it follows a centre line or rails");
  const cut =
    shortOf(f.loftSections, "sections") ??
    shortOf(entry.entity.bodies, "bodies");
  if (cut) return skip(cut);
  const sections = items(f.loftSections);
  if (sections.length !== 2)
    return skip(
      `it has ${sections.length} sections, and PurpleCAD lofts between two`,
    );
  const planned = [];
  for (const s of sections) {
    // A held end bends the loft towards a direction PurpleCAD can't give.
    const end = kind(s.endCondition?.type);
    if (end && end !== "LoftFreeEndCondition")
      return skip(`a section's end is held (${end})`);
    const short = shortOf(s.entity, "profiles");
    if (short) return skip(short);
    const profiles = items(s.entity);
    const other = profiles.find((p) => kind(p.type) !== "Profile");
    if (!profiles.length || other)
      return skip(
        `a section is a ${kind(other?.type) || "nothing"} rather than profiles`,
      );
    if (new Set(profiles.map((p) => p.sketch)).size !== 1)
      return skip("a section's profiles are not all from one sketch");
    if (profiles.some((p) => offPlane(p)))
      return skip("a section lies off its sketch's plane");
    const area = profiles.reduce((a, p) => a + p.area, 0);
    planned.push({
      sketch: profiles[0].sketch,
      // Each on its own too, for a sketch that offers only the pieces.
      profiles: profiles.map((p) => ({
        area: p.area,
        centroid: p.centroid.slice(0, 2),
      })),
      area,
      centroid: [0, 1].map(
        (k) => profiles.reduce((a, p) => a + p.area * p.centroid[k], 0) / area,
      ),
    });
  }
  if (planned[0].sketch === planned[1].sketch)
    return skip("both its sections are in one sketch");
  const bodyNames = items(entry.entity.bodies).map((b) => b.name);
  // As for an extrude: the bodies Fusion was told to work on, else the ones
  // it reports afterwards.
  const participants = Array.isArray(f.participantBodies)
    ? f.participantBodies.map((b) => b.name).filter(Boolean)
    : [];
  const targets = participants.length ? participants : bodyNames;
  if (op !== "new") {
    const missing = targets.filter((b) => !bodies.has(b));
    if (!targets.length || missing.length)
      return skip(`its body ${missing.join(", ")} was not imported`);
    if (targets.length !== 1)
      return skip(`it ${op}s ${targets.length} bodies at once`);
  } else if (bodyNames.length !== 1)
    return skip(`it makes ${bodyNames.length} bodies`);
  for (const b of bodyNames) bodies.add(b);
  return { kind: "loft", name, op, bodyNames, targets, sections: planned };
}

// A Fusion revolve's axis as two points in Fusion's frame, cm: a sketch
// line's ends, or two points along a construction axis (an infinite line),
// with the line's token when it is a sketch line.  Null for an axis the
// import can't place (a body edge, a construction axis the dump has no
// geometry for).
function axisPoints(axis) {
  const k = kind(axis?.type);
  if (k === "SketchLine") {
    const g = axis.worldGeometry ?? axis.geometry;
    const [s, e] = [g?.startPoint?.array, g?.endPoint?.array];
    return s && e ? { points: [s, e], token: axis.entityToken } : null;
  }
  if (k === "ConstructionAxis") {
    const [o, d] = [axis.geometry?.origin?.array, axis.geometry?.direction];
    const dir = d?.array;
    if (!o || !dir || Math.hypot(...dir) < 1e-12) return null;
    return { points: [o, o.map((v, i) => v + dir[i])], infinite: true };
  }
  return null;
}

// A revolve as PurpleCAD's Revolve tool makes one: a closed region turned
// about a line.  The axis becomes a construction line in the profile's
// sketch (plan.js#addAxisLine; dashed, so it bounds no region), and since
// the tool turns right-handed about its line from start to end, the line
// runs with the profile on its left.  That is the way Fusion's revolves set
// off, towards their sketch's normal, whichever way their axis runs: the
// Drill Dust Catcher's two half turns both go +Z off an XY sketch, one about
// the Y axis and one about a sketch line drawn along -Y.  (Two revolves are
// all the dumps hold that turn less than a full turn; a full turn ends
// where it starts either way.)  Fusion's profiles are taken together, as a
// loft's section is.
export function revolveStep(
  entry,
  bodies,
  sketchTransforms,
  sketchLevels,
  report,
) {
  const f = { ...entry.entity, ...entry.inputs };
  const name = entry.name;
  const op = OPERATIONS[f.operation];
  const skip = (why) => {
    report.push(`${name}: not imported yet, because ${why}`);
    return null;
  };
  if (!op) return skip("only new-body, join and cut revolves are imported");
  if (f.isSolid === false) return skip("it makes a surface, not a solid");
  const extent = f.extentDefinition;
  if (kind(extent?.type) !== "AngleExtentDefinition")
    return skip(
      `it turns to a ${kind(extent?.type) || "limit the dump doesn't give"}, not through an angle`,
    );
  if (extent.isSymmetric) return skip("it turns both ways from its profile");
  const angle = extent.angle?.value;
  if (!Number.isFinite(angle) || Math.abs(angle) < 1e-9)
    return skip("its angle isn't in the dump");
  const cut =
    shortOf(f.profile, "profiles") ?? shortOf(entry.entity.bodies, "bodies");
  if (cut) return skip(cut);
  const profiles = items(f.profile);
  const other = profiles.find((p) => kind(p.type) !== "Profile");
  if (!profiles.length || other)
    return skip(
      `it turns a ${kind(other?.type) || "nothing"} rather than profiles`,
    );
  const sketches = new Set(profiles.map((p) => p.sketch));
  if (sketches.size !== 1)
    return skip("its profiles are not all from one sketch");
  const [sketch] = sketches;
  if (!sketchTransforms.has(sketch))
    return skip(`its sketch ${sketch} wasn't imported`);
  const level = sketchLevels.get(sketch) ?? 0;
  if (profiles.some((p) => offPlane(p, level)))
    return skip("its profile lies off its sketch's plane");
  const axis = axisPoints(f.axis);
  if (!axis)
    return skip(
      `its axis is a ${kind(f.axis?.type) || "kind the dump doesn't give"}`,
    );
  const toSketch = new THREE.Matrix4()
    .set(...sketchTransforms.get(sketch))
    .invert();
  let [p, q] = axis.points.map((v) =>
    new THREE.Vector3(...v).applyMatrix4(toSketch),
  );
  if ([p, q].some((v) => Math.abs(v.z - level) > OFF_PLANE))
    return skip("its axis is off its profile's sketch plane");
  const area = profiles.reduce((a, x) => a + x.area, 0);
  const centroid = [0, 1].map(
    (k) => profiles.reduce((a, x) => a + x.area * x.centroid[k], 0) / area,
  );
  const along = new THREE.Vector2(q.x - p.x, q.y - p.y).normalize();
  // The profile's centre's signed distance from the axis: left is positive.
  const left = along.x * (centroid[1] - p.y) - along.y * (centroid[0] - p.x);
  if (Math.abs(left) < OFF_PLANE)
    return skip("its profile's centre lies on its axis");
  if (axis.infinite) {
    // A construction axis is endless; draw it across the profile.
    const t = along.x * (centroid[0] - p.x) + along.y * (centroid[1] - p.y);
    const half = Math.max(Math.sqrt(area), 0.5);
    const at = (s) =>
      new THREE.Vector3(p.x + along.x * (t + s), p.y + along.y * (t + s), p.z);
    [p, q] = [at(-half), at(half)];
  }
  // A negative angle turns the other way.
  if (left > 0 !== angle > 0) [p, q] = [q, p];
  const bodyNames = items(entry.entity.bodies).map((b) => b.name);
  const participants = Array.isArray(f.participantBodies)
    ? f.participantBodies.map((b) => b.name).filter(Boolean)
    : [];
  const targets = participants.length ? participants : bodyNames;
  if (op !== "new") {
    const missing = targets.filter((b) => !bodies.has(b));
    if (!targets.length || missing.length)
      return skip(`its body ${missing.join(", ")} was not imported`);
    if (targets.length !== 1)
      return skip(`it ${op}s ${targets.length} bodies at once`);
  } else if (bodyNames.length !== 1)
    return skip(`it makes ${bodyNames.length} bodies`);
  // PurpleCAD's revolve angle is a number: one Fusion works out from a
  // parameter is held at its value.
  const formula = angleFormula(extent.angle.expression ?? "");
  if (extent.angle.expression && !/^-?\d+(\.\d+)?$/.test(formula ?? ""))
    report.push(
      `${name}: its angle "${extent.angle.expression}" is held at ${((Math.abs(angle) * 180) / Math.PI).toPrecision(6)} deg, as PurpleCAD's revolve angle takes no formula`,
    );
  for (const b of bodyNames) bodies.add(b);
  return {
    kind: "revolve",
    name,
    op,
    bodyNames,
    targets,
    sketch,
    // Each on its own too, for a sketch that offers only the pieces.
    profiles: profiles.map((x) => ({
      area: x.area,
      centroid: x.centroid.slice(0, 2),
    })),
    area,
    centroid,
    angle: Math.abs(angle),
    axis: { x1: p.x, y1: p.y, x2: q.x, y2: q.y },
    ...(axis.token && { axisToken: axis.token }),
  };
}
