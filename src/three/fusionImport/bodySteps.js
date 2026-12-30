// The Fusion features that edit bodies already built, as PurpleCAD build
// steps: Offset Faces, move, combine, copy, split, remove, the bevels and
// emboss.
// Pure, like plan.js, which calls these in timeline order.  Split out of
// features.js.

import * as THREE from "three";
import { lengthFormula } from "./expressions.js";
import { OFF_PLANE, facePick, items, kind, shortOf } from "./features.js";
import { fillTextBox, findText } from "./texts.js";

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
      // runs at b, which an angle chamfer's distance face follows, and
      // `beside` a point on the face either side, which says whose edge it is
      // where two bodies share it.
      edges.push({
        a: point(e.start),
        b: point(straight ? e.end : e.mid),
        ends: [point(e.start), point(e.end)],
        ...(e.mid && { mid: point(e.mid) }),
        // A spline is one edge in Fusion and a run of beziers here, and its
        // middle can lie on the first of them: start and middle then fit that
        // one alone.
        ...(e.curve === "NurbsCurve3D" && e.mid && { spline: true }),
        ...(dir && {
          dir: new THREE.Vector3(...dir).transformDirection(toScene).toArray(),
        }),
        curve: e.curve,
        mm: (e.length ?? 0) * 10,
        beside: (e.faces ?? []).map((f) => facePick(f, toScene)),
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
  if (!after.length) return skip("the dump doesn't say which body it changes");
  const gone = after.find((n) => !bodies.has(n));
  if (gone) return skip(`its body ${gone} was not imported`);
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
    bodyName: after[0],
    // Several are one push/pull each (bevelSets.js#pickParts).
    ...(after.length > 1 && { bodyNames: after }),
    faces: faces.map((x) => facePick(x, toScene)),
    distanceMm: mm,
    offset: true,
  };
}

// Fusion's Delete Face, which removes faces and extends the faces round them
// over the gap.  A flat face is picked at its centroid, which lies inside it:
// Fusion's point on a face can be one of its vertices, and on a faceted body
// a vertex lies on the flat triangles beside it too.  The entity's own list
// can't be read once the feature is rolled back, so the dump's inputs are
// used.
export function deleteFacesStep(entry, bodies, toScene, report) {
  const name = entry.name;
  const skip = (why) => {
    report.push(`${name}: not imported yet, because ${why}`);
    return null;
  };
  const listed = entry.inputs?.deletedFaces;
  const cut = shortOf(listed, "faces");
  if (cut) return skip(cut);
  const faces = items(listed);
  if (
    !faces.length ||
    faces.some((x) => kind(x.type) !== "BRepFace" || !x.point || !x.normal)
  )
    return skip("the dump doesn't say where its faces are");
  const after = items(entry.entity?.bodies).map((b) => b.name);
  if (after.length !== 1)
    return skip(`it deletes faces of ${after.length} bodies at once`);
  const [bodyName] = after;
  if (!bodies.has(bodyName))
    return skip(`its body ${bodyName} was not imported`);
  return {
    kind: "deleteFaces",
    name,
    bodyName,
    faces: faces.map((x) =>
      facePick(
        x.surface === "Plane" && x.centroid ? { ...x, point: x.centroid } : x,
        toScene,
      ),
    ),
    flat: faces.map((x) => x.surface === "Plane"),
  };
}

// A Move of whole bodies, as the rigid motion it applies in the scene frame
// (a Matrix4's elements).  A free move is Fusion's own matrix; a rotation is
// built about its axis's line.  Every other kind (point to point, along X, Y
// and Z, an Align) is read off the feature's own transform, which on the
// sample dumps equals the matrix of all 181 moves that can be read both ways.
// Their definitions won't do: an Align has none, and Fusion gives a point-to-
// point move's two points as they are after it, on top of each other.  Moving
// faces is skipped.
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
  } else if (entry.entity.transform?.array)
    motion = new THREE.Matrix4().set(...entry.entity.transform.array);
  else return skip(`it is a ${k || "move"} PurpleCAD can't read`);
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

export function combineSteps(entry, bodies, report) {
  const f = { ...entry.entity, ...entry.inputs };
  const name = entry.name;
  const skip = (why) => {
    report.push(`${name}: not imported yet, because ${why}`);
    return [];
  };
  const cut = shortOf(f.toolBodies, "tool bodies");
  if (cut) return skip(cut);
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
  // Into a new component, Fusion leaves the target as it was and makes the
  // result a body of its own: the one of the step's bodies it wasn't given.
  let made = target;
  if (f.isNewComponent) {
    const own = items(entry.entity.bodies)
      .map((b) => b.name)
      .filter((b) => b !== target && !tools.includes(b));
    if (own.length !== 1)
      return skip(
        `it puts ${own.length || "no"} bodies in a new component, not one`,
      );
    [made] = own;
    bodies.add(made);
  }
  // The result in lumps: Fusion makes each a body of its own.  A body already
  // here isn't one of them, only met by the tools.
  const lumps = f.isNewComponent
    ? []
    : items(entry.entity.bodies)
        .map((b) => b.name)
        .filter((n) => n !== target && !tools.includes(n) && !bodies.has(n));
  for (const n of lumps) bodies.add(n);
  // Tools that aren't kept are gone in Fusion from here on.
  if (!f.isKeepToolBodies) for (const t of tools) bodies.delete(t);
  return [
    ...(made === target
      ? []
      : [{ kind: "copy", name, from: target, to: made }]),
    {
      kind: "combine",
      name,
      op,
      target: made,
      tools,
      keepTools: !!f.isKeepToolBodies,
      ...(lumps.length && { lumps }),
    },
  ];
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

// Bodies cut from one component and pasted into another: the same bodies,
// under the names Fusion gave them there.  `pairs` holds only those renamed;
// uniqueNames.js already carries a body that kept its name.  Several are
// paired in the order the dump lists them.
export function pasteStep(entry, bodies, patterns, report) {
  const name = entry.name;
  const skip = (why) => {
    report.push(`${name}: not imported yet, because ${why}`);
    return null;
  };
  const names = (list) => items(list).map((b) => b.name);
  const listed = names(entry.inputs?.sourceBody);
  const made = names(entry.entity.bodies);
  const from = listed.filter((n) => !made.includes(n));
  const to = made.filter((n) => !listed.includes(n));
  if (!listed.length) return skip("the dump doesn't say which bodies it moves");
  if (to.length && from.length !== to.length)
    return skip(
      `it moves ${from.length} bodies and leaves ${to.length}, and the dump doesn't say which is which`,
    );
  const gone = from.find((n) => !bodies.has(n));
  if (to.length && gone) return skip(`its body ${gone} was not imported`);
  const pairs = to.map((n, i) => [from[i], n]);
  const renamed = new Map(pairs);
  for (const [a, b] of pairs) {
    bodies.delete(a);
    bodies.add(b);
  }
  // A pattern's copies are one body here, by whatever names they go.
  for (const [k, copies] of patterns)
    patterns.set(
      k,
      copies.map((n) => renamed.get(n) ?? n),
    );
  return {
    kind: "paste",
    name,
    pairs,
    into: made.filter((n) => bodies.has(n)),
  };
}

// A Fusion Split by a plane as PurpleCAD's plane-cut Split: one body into
// the piece on each side.  The plane is a flat face's or a construction
// plane's, extended to cut the whole body.  Fusion keeps the body's name for
// one piece and names the other, and the dump doesn't say which is which.
// Wherever the dumps show both pieces where Fusion left them, the one that
// keeps the name lies on the side the face's normal points away from -- read
// off the finished bodies' boxes, not measured in Fusion.  Several bodies
// split at once are cut one after another, and the new names given out by size
// (separate.js#splitBody).
export function splitStep(entry, bodies, toScene, report) {
  const f = { ...entry.entity, ...entry.inputs };
  const name = entry.name;
  const skip = (why) => {
    report.push(`${name}: not imported yet, because ${why}`);
    return null;
  };
  const split = items(f.splitBodies).map((b) => b.name);
  const made = items(entry.entity.bodies).map((b) => b.name);
  if (!split.length) return skip("the dump doesn't say which body it splits");
  const gone = split.find((n) => !bodies.has(n));
  if (gone) return skip(`its body ${gone} was not imported`);
  const newNames = made.filter((n) => !split.includes(n));
  if (!newNames.length || split.some((n) => !made.includes(n)))
    return skip(`it makes ${made.length} bodies`);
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
  for (const n of newNames) bodies.add(n);
  return {
    kind: "split",
    name,
    bodyName: split[0],
    ...(split.length > 1 && { bodyNames: split }),
    newNames,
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
      // several (fusionImport/bevelSets.js#bevelParts).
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

// Fusion's Emboss as PurpleCAD's: the same profiles and texts, raised or sunk
// into the same faces by the same depth.  Fusion wraps the profiles onto the
// faces with distances along them kept, from where the profiles' middle
// projects onto them along the sketch's normal (measured on a dump whose
// slots run from a flat wall onto a cylinder), which is how PurpleCAD's
// conform projection lays them out from its anchor; the executor
// (bodyEdits.js#addEmboss) puts the anchor there.
export function embossStep(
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
  const skip = (why) => {
    report.push(`${name}: not imported yet, because ${why}`);
    return null;
  };
  // Probe version 16 writes them; before, the profiles were left out.
  if (!Array.isArray(entry.entity.profiles))
    return skip("the dump doesn't say which profiles it embosses");
  const all = entry.entity.profiles;
  const profiles = all.filter((p) => kind(p.type) === "Profile");
  const textItems = all.filter((p) => kind(p.type) === "SketchText");
  if (!all.length || profiles.length + textItems.length < all.length)
    return skip("it embosses something other than profiles and texts");
  const level = sketchLevels.get(profiles[0]?.sketch) ?? 0;
  if (
    profiles.some((p) => Math.abs((p.centroid?.[2] ?? 0) - level) > OFF_PLANE)
  )
    return skip("its profile lies off its sketch's plane");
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
  if (sketches.size !== 1)
    return skip("its profiles are not all from one sketch");
  const [sketch] = sketches;
  if (!sketchTransforms.has(sketch))
    return skip(`its sketch ${sketch} wasn't imported`);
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
    return skip(`it embosses ${after.length} bodies at once`);
  const [bodyName] = after;
  if (!bodies.has(bodyName))
    return skip(`its body ${bodyName} was not imported`);
  const depth = f.depth;
  if (typeof depth?.value !== "number" || depth.value === 0)
    return skip("the dump doesn't give its depth");
  const mm = Number((depth.value * 10).toPrecision(12));
  // The emboss tool's depth is a number, so a formula stops driving it.
  const formula = lengthFormula(depth.expression);
  if (formula == null || !Number.isFinite(Number(formula)))
    report.push(
      `${name}: its depth "${depth.expression}" is fixed at ${Number(Math.abs(mm).toPrecision(6))} mm`,
    );
  // Where Fusion's manipulator moved the profiles from there; read but not
  // yet carried over (see the executor).
  const moved = [
    "horizontalDistance",
    "verticalDistance",
    "rotationAngle",
  ].filter((k) => Math.abs(f[k]?.value ?? 0) > 1e-12);
  if (moved.length)
    return skip(
      `it moves its profiles along the faces (${moved.join(", ")}), which isn't carried over yet`,
    );
  return {
    kind: "emboss",
    name,
    bodyName,
    sketch,
    profiles: profiles.map((p) => ({
      centroid: p.centroid.slice(0, 2),
      area: p.area,
    })),
    texts: texts.map((t) => t.index),
    faces: faces.map((x) => facePick(x, toScene)),
    // Positive raises, negative sinks, in both programs.
    depthMm: mm,
  };
}
