// The body features of a Fusion probe dump as PurpleCAD build steps: extrude,
// move, combine, copy and the bevels (patterns are in patterns.js).  Pure,
// like plan.js, which calls these in timeline order and owns the sketches.

import * as THREE from "three";
import { lengthFormula } from "./expressions.js";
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
const facePick = (face, toScene) => ({
  point: new THREE.Vector3(...face.point).applyMatrix4(toScene).toArray(),
  normal: new THREE.Vector3(...face.normal)
    .transformDirection(toScene)
    .toArray(),
});

// adsk.fusion.FeatureOperations
const OPERATIONS = { 0: "join", 1: "cut", 3: "new" };

// How far off its sketch's plane a Fusion point may sit and still be on it:
// 0.1 um.  A PurpleCAD sketch is flat, and the planner leaves out curves
// further off than this, so a profile there has no region to be.
export const OFF_PLANE = 1e-5;
// Off the height its sketch is drawn at: the plane, unless every curve of the
// sketch lies at another one height (plan.js#sketchLevel).
const offPlane = (profile, level = 0) =>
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
    return { reason: `it ${what} a face that isn't parallel to its sketch` };
  return {
    value: dot(
      face.point.map((v, i) => v - origin[i]),
      normal,
    ),
  };
}

// Where an extrude starts, as a distance along its sketch's normal (scene
// units), or null with a reason.  A start from a face is supported when the
// face is flat and parallel to the sketch: then it is PurpleCAD's startOffset.
// Fusion's profile plane is `level` above the sketch's.
function startOffset(f, sketchTransform, level = 0) {
  const start = f.startExtent;
  const k = kind(start?.type);
  if (!start || k === "ProfilePlaneStartDefinition") return { value: level };
  const offset = start.offset?.value ?? 0;
  if (k === "OffsetStartDefinition") return { value: level + offset };
  if (
    k === "FromEntityStartDefinition" &&
    kind(start.entity?.type) === "BRepFace"
  ) {
    const at = faceAlong(start.entity, sketchTransform, "starts from");
    return at.reason ? at : { value: at.value + offset };
  }
  return { reason: `it starts from a ${k}` };
}

// An extrude's depth as a formula in mm, or a reason it can't be had.  One
// that runs up to a flat face parallel to its sketch is the distance from its
// start to that face -- a number, fixed at the import: Fusion's follows the
// face if the face later moves, PurpleCAD's stays put.
function extrudeDepth(f, sketchTransform, start) {
  const k = kind(f.extentOne?.type);
  if (k === "DistanceExtentDefinition") return length(f.extentOne.distance);
  if (
    k === "ToEntityExtentDefinition" &&
    kind(f.extentOne.entity?.type) === "BRepFace"
  ) {
    const at = faceAlong(f.extentOne.entity, sketchTransform, "runs up to");
    if (at.reason) return at;
    const cm = at.value + (f.extentOne.offset?.value ?? 0) - start;
    return {
      formula: String(Number((cm * 10).toPrecision(12))),
      note: `runs up to a face, so its depth is fixed at ${Number((cm * 10).toPrecision(6))} mm`,
    };
  }
  return { reason: `it extends to a ${k}, not a distance or a face` };
}

// Where an extrude runs along its sketch's normal: where it starts and its
// depth from there.  Two sides run each way from Fusion's start, side one
// along the normal and side two against it (the edging stake's 80 and 60 mm
// sides span -60 to 80 mm); a symmetric one runs its distance each way, or
// half of it when that is the whole length.  PurpleCAD extrudes one way, so
// either becomes one extrude from side two's end, a start that is a number,
// fixed at the import.
function extrudeSpan(f, sketchTransform, start) {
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
    const depth = extrudeDepth(f, sketchTransform, start);
    return depth.reason ? depth : { start, ...depth };
  }
  const sides = [f.extentOne, f.extentTwo];
  const other = sides.find((e) => kind(e?.type) !== "DistanceExtentDefinition");
  if (other)
    return {
      reason: `a side of it extends to a ${kind(other?.type)}, not a distance`,
    };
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
  const start = startOffset(f, plane);
  if (start.reason) return skip(start.reason);
  let depth = extrudeDepth(f, plane, start.value);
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
    faces: faces.map((x) => facePick(x, toScene)),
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
  const tapers = [
    f.taperAngleOne,
    f.taperAngleTwo,
    f.symmetricExtent?.taperAngle,
  ];
  if (tapers.some((t) => Math.abs(t?.value ?? 0) > 1e-12))
    return skip("it is tapered");
  const cut =
    shortOf(f.profile, "profiles") ?? shortOf(entry.entity.bodies, "bodies");
  if (cut) return skip(cut);
  const all = items(f.profile);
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
  const other = all.find(
    (p) => !["Profile", "SketchText"].includes(kind(p.type)),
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
  const start = startOffset(f, sketchTransforms.get(sketch), level);
  if (start.reason) return skip(start.reason);
  const span = extrudeSpan(f, sketchTransforms.get(sketch), start.value);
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
  if (span.note) report.push(`${name}: ${span.note}`);
  extrudeLeaves(bodies, op, bodyNames, targets);
  return {
    kind: "extrude",
    name,
    op,
    bodyNames,
    targets,
    sketch,
    profiles: profiles.map((p) => ({
      centroid: p.centroid.slice(0, 2),
      area: p.area,
    })),
    // Indices into the sketch step's `texts`: each extruded whole.
    texts: texts.map((t) => t.index),
    // A negative depth extrudes the other way in both programs.
    depth: span.formula,
    startOffset: span.start,
  };
}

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

// A fillet edge set: each Fusion edge as two points ON it (the ends of a
// straight edge, or an end and the middle of a curved one), and each face as
// a point on it with its normal.  World frame, scene units.
function selection(edgeSet, toScene) {
  const point = (p) => new THREE.Vector3(...p).applyMatrix4(toScene).toArray();
  const edges = [];
  const faces = [];
  for (const e of items(edgeSet.edges)) {
    if (kind(e.type) === "BRepEdge") {
      const straight = e.curve === "Line3D";
      const dir = runsAt(e);
      // a and b pick the edge (a curve by its start and middle).  The ends,
      // middle and curve say which edges run on into each other (edgeChains),
      // and `mm` how long it is, for the alert.  `dir` is the way the edge
      // runs at b, which an angle chamfer's distance face follows.
      edges.push({
        a: point(e.start),
        b: point(straight ? e.end : e.mid),
        ends: [point(e.start), point(e.end)],
        ...(e.mid && { mid: point(e.mid) }),
        ...(dir && {
          dir: new THREE.Vector3(...dir).transformDirection(toScene).toArray(),
        }),
        curve: e.curve,
        mm: (e.length ?? 0) * 10,
      });
    } else if (kind(e.type) === "BRepFace") faces.push(facePick(e, toScene));
  }
  return { edges, faces };
}

// Which way a Fusion edge runs at the point its pick's b stands for: a line
// from its start to its end, and an arc at its middle along its chord, which
// is parallel to it there.  A full circle starts and ends at one point, so
// it runs counterclockwise about its axis, as every arc's chord in the
// sample dumps agrees its curve does.  Null when the dump can't say.
function runsAt(e) {
  const [s, t, m, c, n] = [e.start, e.end, e.mid, e.center, e.axis];
  if (!s || !t) return null;
  const chord = [t[0] - s[0], t[1] - s[1], t[2] - s[2]];
  if (Math.hypot(...chord) > 1e-9)
    return e.curve === "Line3D" || e.curve === "Arc3D" ? chord : null;
  if (e.curve !== "Circle3D" || !m || !c || !n) return null;
  const r = [m[0] - c[0], m[1] - c[1], m[2] - c[2]];
  return [
    n[1] * r[2] - n[2] * r[1],
    n[2] * r[0] - n[0] * r[2],
    n[0] * r[1] - n[1] * r[0],
  ];
}

// Fusion's Offset Faces as the push/pull tool's Offset mode, on the same
// faces by the same distance: outward grows the body and inward shrinks it in
// both, and the faces around them are extended or trimmed to meet them.
export function offsetFacesStep(entry, bodies, toScene, report) {
  const f = { ...entry.entity, ...entry.inputs };
  const name = entry.name;
  const skip = (why) => {
    report.push(`${name}: not imported yet, because ${why}`);
    return null;
  };
  const cut = shortOf(f.inputFaces, "faces");
  if (cut) return skip(cut);
  const faces = items(f.inputFaces);
  if (
    !faces.length ||
    faces.some((x) => kind(x.type) !== "BRepFace" || !x.point || !x.normal)
  )
    return skip("the dump doesn't say where its faces are");
  const after = items(entry.entity.bodies).map((b) => b.name);
  if (after.length !== 1)
    return skip(`it offsets faces of ${after.length} bodies at once`);
  const [bodyName] = after;
  if (!bodies.has(bodyName))
    return skip(`its body ${bodyName} was not imported`);
  const param = f.distance;
  if (typeof param?.value !== "number")
    return skip("the dump doesn't give its distance");
  const mm = Number((param.value * 10).toPrecision(12));
  const formula = lengthFormula(param.expression);
  // Push/pull's distance is a number, so a formula stops driving it.
  if (formula == null || !Number.isFinite(Number(formula)))
    report.push(
      `${name}: its distance "${param.expression}" is fixed at ${Number(mm.toPrecision(6))} mm`,
    );
  return {
    kind: "pushpull",
    name,
    bodyName,
    faces: faces.map((x) => facePick(x, toScene)),
    distanceMm: mm,
    offset: true,
  };
}

// A Move of whole bodies, as the rigid motion it applies in the scene frame
// (a Matrix4's elements).  A free move is Fusion's own matrix; a rotation is
// built about its axis's line.  Anything else -- moving faces, a point-to-
// point move -- is skipped with its kind.
export function moveStep(entry, bodies, toScene, report) {
  const f = { ...entry.entity, ...entry.inputs };
  const name = entry.name;
  const skip = (why) => {
    report.push(`${name}: not imported yet, because ${why}`);
    return null;
  };
  const moved = items(f.inputEntities ?? entry.entity.bodies);
  const other = moved.find((m) => kind(m.type) !== "BRepBody");
  if (!moved.length || other)
    return skip(`it moves a ${kind(other?.type) || "selection"}, not bodies`);
  const bodyNames = moved.map((b) => b.name);
  const missing = bodyNames.filter((b) => !bodies.has(b));
  if (missing.length)
    return skip(`its body ${missing.join(", ")} was not imported`);
  const def = f.definition ?? {};
  const k = kind(def.type);
  let motion;
  if (k === "MoveFeatureFreeMoveDefinition" && def.transform?.array)
    motion = new THREE.Matrix4().set(...def.transform.array);
  else if (k === "MoveFeatureRotateDefinition" && def.axisEntity?.geometry) {
    const line = def.axisEntity.geometry;
    const o = new THREE.Vector3(...line.origin.array);
    const axis = new THREE.Vector3(...line.direction.array).normalize();
    motion = new THREE.Matrix4()
      .makeTranslation(o.x, o.y, o.z)
      .multiply(new THREE.Matrix4().makeRotationAxis(axis, def.angle.value))
      .multiply(new THREE.Matrix4().makeTranslation(-o.x, -o.y, -o.z));
  } else return skip(`it is a ${k || "move"} PurpleCAD can't read`);
  const scene = toScene
    .clone()
    .multiply(motion)
    .multiply(toScene.clone().invert());
  const scale = new THREE.Vector3();
  scene.decompose(new THREE.Vector3(), new THREE.Quaternion(), scale);
  if (scale.toArray().some((v) => Math.abs(Math.abs(v) - 1) > 1e-9))
    return skip("it scales as well as moving");
  return { kind: "move", name, bodyNames, matrix: scene.elements.slice() };
}

// Fusion's Combine as a PurpleCAD Boolean.  Its target and tools can only be
// read with the timeline rolled back to before it, so they are in the probe's
// `inputs`; read after the feature, Fusion refuses them ("Didn't roll editing
// feature back").
const COMBINE_OPERATIONS = { 0: "union", 1: "difference", 2: "intersection" };

export function combineStep(entry, bodies, report) {
  const f = { ...entry.entity, ...entry.inputs };
  const name = entry.name;
  const skip = (why) => {
    report.push(`${name}: not imported yet, because ${why}`);
    return null;
  };
  const cut = shortOf(f.toolBodies, "tool bodies");
  if (cut) return skip(cut);
  if (f.isNewComponent) return skip("it puts its result in a new component");
  const op = COMBINE_OPERATIONS[f.operation];
  if (!op)
    return skip(
      `its operation (${f.operation}) isn't a join, cut or intersect`,
    );
  const target = f.targetBody?.name;
  const tools = items(f.toolBodies).map((b) => b.name);
  if (!target || !tools.length)
    return skip("the dump doesn't name its target and tool bodies");
  const missing = [target, ...tools].filter((b) => !bodies.has(b));
  if (missing.length)
    return skip(`its body ${missing.join(", ")} was not imported`);
  // Tools that aren't kept are gone in Fusion from here on.
  if (!f.isKeepToolBodies) for (const t of tools) bodies.delete(t);
  return {
    kind: "combine",
    name,
    op,
    target,
    tools,
    keepTools: !!f.isKeepToolBodies,
  };
}

// A copied body: Fusion's CopyPasteBody names its source (sourceBody) and
// the copy it made (bodies).  One body per copy: with several, nothing in the
// dump says which copy is which source's.
export function copyStep(entry, bodies, report) {
  const name = entry.name;
  const skip = (why) => {
    report.push(`${name}: not imported yet, because ${why}`);
    return null;
  };
  const from = items(entry.entity.sourceBody);
  const to = items(entry.entity.bodies);
  if (from.length !== 1 || to.length !== 1)
    return skip(
      from.length > 1
        ? "it copies more than one body, and the dump doesn't say which copy came from which"
        : "the dump doesn't say which body it copies",
    );
  if (!bodies.has(from[0].name))
    return skip(`its body ${from[0].name} was not imported`);
  bodies.add(to[0].name);
  return { kind: "copy", name, from: from[0].name, to: to[0].name };
}

// A Fusion Split by a plane as PurpleCAD's plane-cut Split: one body into
// the piece on each side.  The plane is a flat face's or a construction
// plane's, extended to cut the whole body.  Fusion keeps the body's name for
// one piece and names the other, and the dump doesn't say which is which.
// Wherever the dumps show both pieces where Fusion left them, the one that
// keeps the name lies on the side the face's normal points away from -- read
// off the finished bodies' boxes, not measured in Fusion.
export function splitStep(entry, bodies, toScene, report) {
  const f = { ...entry.entity, ...entry.inputs };
  const name = entry.name;
  const skip = (why) => {
    report.push(`${name}: not imported yet, because ${why}`);
    return null;
  };
  const split = items(f.splitBodies).map((b) => b.name);
  const made = items(entry.entity.bodies).map((b) => b.name);
  if (split.length !== 1)
    return skip(`it splits ${split.length} bodies at once`);
  if (!bodies.has(split[0]))
    return skip(`its body ${split[0]} was not imported`);
  if (made.length !== 2 || made[0] !== split[0])
    return skip(
      `it makes ${made.length} bodies, and PurpleCAD's Split makes two`,
    );
  if (!entry.entity.isSplittingToolExtended)
    return skip("its splitting tool isn't extended to cut the whole body");
  const tool = f.splittingTool;
  let point, normal;
  if (kind(tool?.type) === "BRepFace" && tool.surface === "Plane") {
    point = tool.point;
    normal = tool.normal;
  } else if (
    kind(tool?.type) === "ConstructionPlane" &&
    tool.transform?.array
  ) {
    // The plane's frame: its origin, and its Z axis as the normal.
    const a = tool.transform.array;
    point = [a[3], a[7], a[11]];
    normal = [a[2], a[6], a[10]];
  }
  if (!point || !normal)
    return skip(
      `it splits with a ${kind(tool?.type) || "tool"}${tool?.surface ? ` (${tool.surface})` : ""}, not a plane`,
    );
  bodies.add(made[1]);
  return {
    kind: "split",
    name,
    bodyName: split[0],
    newName: made[1],
    point: new THREE.Vector3(...point).applyMatrix4(toScene).toArray(),
    normal: new THREE.Vector3(...normal).transformDirection(toScene).toArray(),
  };
}

// Fusion's Remove of a body: deleted here, from that step on.
export function removeStep(entry, bodies, report) {
  const name = entry.name;
  const target = items(entry.inputs?.itemToRemove)[0];
  if (kind(target?.type) !== "BRepBody") {
    report.push(
      `${name}: not imported yet, because it removes a ${kind(target?.type) || "selection"}, not a body`,
    );
    return null;
  }
  if (!bodies.has(target.name)) {
    report.push(
      `${name}: not imported yet, because its body ${target.name} was not imported`,
    );
    return null;
  }
  bodies.delete(target.name);
  return { kind: "remove", name, bodyName: target.name };
}

// A Fusion fillet's or chamfer's edge sets, one step each: a PurpleCAD
// bevel has one size.  A fillet set needs a constant radius; a chamfer set an
// equal distance, a distance and an angle, or two distances.
export function bevelSteps(entry, bodies, toScene, report, chamfer = false) {
  const cut = shortOf(entry.inputs?.edgeSets, "edge sets");
  if (cut) {
    report.push(`${entry.name}: not imported, because ${cut}`);
    return [];
  }
  const sets = items(entry.inputs?.edgeSets);
  const bodyName = items(entry.entity.bodies)[0]?.name;
  if (!bodies.has(bodyName)) {
    report.push(`${entry.name}: its body "${bodyName}" was not imported`);
    return [];
  }
  const want = chamfer
    ? [
        "EqualDistanceChamferEdgeSet",
        "DistanceAndAngleChamferEdgeSet",
        "TwoDistancesChamferEdgeSet",
      ]
    : ["ConstantRadiusFilletEdgeSet"];
  const steps = [];
  sets.forEach((set, i) => {
    if (!want.includes(kind(set.type))) {
      report.push(`${entry.name}: a ${kind(set.type)} is not imported yet`);
      return;
    }
    const sided = sideOf(set);
    if (sided?.skip) {
      report.push(
        `${entry.name}: edge set ${i + 1} not imported, because ${sided.skip}`,
      );
      return;
    }
    const short = shortOf(set.edges, "edges and faces");
    if (short) {
      report.push(
        `${entry.name}: edge set ${i + 1} not imported, because ${short}`,
      );
      return;
    }
    const sel = selection(set, toScene);
    if (!sel.edges.length && !sel.faces.length) {
      report.push(`${entry.name}: edge set ${i + 1} gave no edges`);
      return;
    }
    // isFlipped puts the distance on the other face; the edges' directions
    // turned round say the same thing to the chamfer.
    const flip = (e) => ({ ...e, dir: e.dir.map((v) => -v) });
    steps.push({
      kind: chamfer ? "chamfer" : "fillet",
      name: sets.length > 1 ? `${entry.name} (${i + 1})` : entry.name,
      bodyName,
      // Every body the bevel ran on: one Fusion fillet can round faces of
      // several (fusionImport/execute.js#bevelParts).
      bodyNames: items(entry.entity.bodies).map((b) => b.name),
      size: chamfer
        ? (set.distance ?? set.distanceOne).value
        : set.radius.value,
      ...sel,
      ...(sided && {
        ...(sided.angle != null && { angle: sided.angle }),
        ...(sided.size2 != null && { size2: sided.size2 }),
        edges: set.isFlipped ? sel.edges.map(flip) : sel.edges,
      }),
    });
  });
  return steps;
}

// A chamfer set's second side: a distance-and-angle set's angle, or a
// two-distance set's second distance, or null when it builds as an equal
// chamfer.  At 45 degrees the distance goes both ways, as the chamfer tool
// has it.  (That holds where both faces run straight across the edge, as
// every 45-degree set in the corpus does; on a face curved across it, a
// 45-degree chamfer that fits is not an equal one.)  Otherwise the result
// depends on which face the (first) distance is on, which follows each
// edge's direction, so every pick must be an edge whose way the dump gives.
// An angle builds by Fusion's rule, `fusionAngle` in the chamfer op: the
// angle where it fits, and d and d tan(a) where it doesn't.  The first of two
// distances goes on the face a distance-and-angle set's distance would, as
// measured on a design built for it (fusionImport/README.md).
function sideOf(set) {
  let side;
  if (kind(set.type) === "DistanceAndAngleChamferEdgeSet") {
    const angle = set.angle?.value;
    if (typeof angle !== "number")
      return { skip: "the dump doesn't give its angle" };
    if (Math.abs(angle - Math.PI / 4) < 1e-9) return null;
    side = { angle };
  } else if (kind(set.type) === "TwoDistancesChamferEdgeSet") {
    const one = set.distanceOne?.value;
    const two = set.distanceTwo?.value;
    if (typeof one !== "number" || typeof two !== "number")
      return { skip: "the dump doesn't give both its distances" };
    if (Math.abs(one - two) < 1e-12) return null;
    side = { size2: two };
  } else return null;
  const picks = items(set.edges);
  if (picks.some((e) => kind(e.type) !== "BRepEdge"))
    return {
      skip: `it chamfers a face's edges ${side.angle != null ? "at an angle" : "by two distances"}, and which side of each edge its distance goes is decided edge by edge`,
    };
  if (picks.some((e) => !runsAt(e)))
    return {
      skip: "the dump doesn't say which way one of its edges runs, which decides the face its distance is measured on",
    };
  // Reading isFlipped can raise in Fusion's API (reported on Autodesk's
  // forum), which the probe writes as an error object: truthy, so it would
  // flip the chamfer without saying so.
  if (typeof set.isFlipped !== "boolean")
    return {
      skip: "the dump doesn't say whether it is flipped, which decides the face its distance is measured on",
    };
  return side;
}
