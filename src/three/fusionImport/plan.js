// A Fusion probe dump (fusion-exports/PurpleCADProbe) as an ordered list of
// PurpleCAD build steps, plus a report of what could not be carried over.
//
// Pure: no store, no OCC.  The executor (execute.js) turns the steps into
// items.  Fusion works in cm, and a PurpleCAD scene unit is also 10 mm, so
// lengths cross unchanged.  Fusion can be set to Y up or Z up; `up` says
// which, defaulting to the preference a version 3 probe records.  A Y-up
// design's world IS the scene frame (Y up); a Z-up one is the user frame,
// internal (x, z, -y).

import * as THREE from "three";
import { lengthFormula } from "./expressions.js";
import { nurbsToCubics } from "./nurbs.js";
import { mapConstraints } from "./constraints.js";

// How far a spline's cubic chain may stray from the Fusion curve: 1 um.
export const SPLINE_TOLERANCE = 1e-4;

const kind = (type) =>
  String(type ?? "")
    .split("::")
    .pop();

const items = (v) => v?.items ?? (v && !v.error && v.type ? [v] : []);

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

// Fusion world to PurpleCAD scene.
function worldToScene(up) {
  return up === "Y"
    ? new THREE.Matrix4()
    : new THREE.Matrix4().set(1, 0, 0, 0, 0, 0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1);
}

// Sketch placement from Fusion's sketch-to-world matrix (row-major 4x4).
function placement(transform, toScene) {
  const m = toScene.clone().multiply(new THREE.Matrix4().set(...transform));
  const position = new THREE.Vector3();
  const quaternion = new THREE.Quaternion();
  m.decompose(position, quaternion, new THREE.Vector3());
  const e = new THREE.Euler().setFromQuaternion(quaternion, "XYZ");
  return {
    position: { x: position.x, y: position.y, z: position.z },
    rotation: { x: e.x, y: e.y, z: e.z },
  };
}

const xy = (p) => ({ x: p.xyz[0], y: p.xyz[1] });

// Fusion sketch curves as PurpleCAD shapes, in sketch-local scene units.
// Also records which shape (and which end of it) each Fusion curve and point
// became, for the constraints.
function sketchShapes(sketch, report) {
  const shapes = [];
  const index = { points: new Map(), curves: new Map() };
  const at = (pt, shapeIdx, key) => {
    if (!pt?.token) return;
    if (!index.points.has(pt.token)) index.points.set(pt.token, []);
    index.points.get(pt.token).push({ shapeIdx, key });
  };
  let deviation = 0;
  for (const c of sketch.curves) {
    const dashed = c.construction ? { dashed: true } : {};
    const n = shapes.length;
    switch (kind(c.type)) {
      case "SketchLine":
        index.curves.set(c.token, { shapeIdx: n, type: "line" });
        at(c.start, n, "start");
        at(c.end, n, "end");
        shapes.push({
          type: "line",
          x1: c.start.xyz[0],
          y1: c.start.xyz[1],
          x2: c.end.xyz[0],
          y2: c.end.xyz[1],
          ...dashed,
        });
        break;
      case "SketchCircle":
        index.curves.set(c.token, { shapeIdx: n, type: "circle" });
        at(c.center, n, "center");
        shapes.push({
          type: "circle",
          ...cxy(c.center),
          r: c.radius,
          ...dashed,
        });
        break;
      case "SketchArc": {
        // Fusion's sketch arcs run counter-clockwise about the sketch normal
        // from start to end (checked against every profile area in the
        // sample designs); a PurpleCAD arc sweeps from startAngle to
        // endAngle, so the end angle is taken past the start.
        const [cx, cy] = c.center.xyz;
        const startAngle = Math.atan2(c.start.xyz[1] - cy, c.start.xyz[0] - cx);
        let endAngle = Math.atan2(c.end.xyz[1] - cy, c.end.xyz[0] - cx);
        while (endAngle <= startAngle) endAngle += 2 * Math.PI;
        index.curves.set(c.token, { shapeIdx: n, type: "arc" });
        at(c.start, n, "start");
        at(c.end, n, "end");
        at(c.center, n, "center");
        shapes.push({
          type: "arc",
          cx,
          cy,
          r: c.radius,
          startAngle,
          endAngle,
          ...dashed,
        });
        break;
      }
      case "SketchFittedSpline":
      case "SketchControlPointSpline":
      case "SketchFixedSpline": {
        const { cubics, maxDeviation } = nurbsToCubics(
          c.nurbs,
          SPLINE_TOLERANCE,
        );
        deviation = Math.max(deviation, maxDeviation);
        // The chain's ends sit exactly on the spline's own end points, so it
        // meets the lines there without a gap.
        // A spline's own ends are its chain's; its inner fit points are
        // nowhere in PurpleCAD, so constraints on them are dropped.
        if (c.fitPoints) {
          cubics[0][0] = c.fitPoints[0].xyz;
          cubics.at(-1)[3] = c.fitPoints.at(-1).xyz;
          at(c.fitPoints[0], n, "p0");
          at(c.fitPoints.at(-1), n + cubics.length - 1, "p3");
        }
        for (const q of cubics)
          shapes.push({
            type: "bezier",
            p0: { x: q[0][0], y: q[0][1] },
            p1: { x: q[1][0], y: q[1][1] },
            p2: { x: q[2][0], y: q[2][1] },
            p3: { x: q[3][0], y: q[3][1] },
            ...dashed,
          });
        break;
      }
      default:
        report.push(`${sketch.name}: a ${kind(c.type)} was left out`);
    }
  }
  return { shapes, index, splineDeviationMm: deviation * 10 };
}

const cxy = (center) => {
  const { x, y } = xy(center);
  return { cx: x, cy: y };
};

function sketchStep(entry, toScene, variables, report) {
  const sk = entry.entity;
  const { shapes, index, splineDeviationMm } = sketchShapes(sk, report);
  const total = sk.constraints.length + sk.dimensions.length;
  const m = mapConstraints(sk, shapes, index, variables);
  if (m.rejected)
    report.push(
      `${sk.name}: its constraints were left out, because ${m.rejected}; the sketch is at Fusion's solved values`,
    );
  else if (m.dropped.size)
    report.push(
      `${sk.name}: ${total - [...m.dropped.values()].reduce((a, b) => a + b, 0)} of ${total} constraints and dimensions carried over; left out: ${[...m.dropped].map(([k, n]) => `${k.replace(/^Sketch|Constraint$/g, "")} x${n}`).join(", ")}`,
    );
  return {
    kind: "sketch",
    name: sk.name,
    ...placement(sk.transform, toScene),
    shapes,
    constraints: m.constraints,
    splineDeviationMm,
  };
}

// adsk.fusion.FeatureOperations
const OPERATIONS = { 0: "join", 1: "cut", 3: "new" };

// Where an extrude starts, as a distance along its sketch's normal (scene
// units), or null with a reason.  A start from a face is supported when the
// face is flat and parallel to the sketch: then it is PurpleCAD's startOffset.
function startOffset(f, sketchTransform) {
  const start = f.startExtent;
  const k = kind(start?.type);
  if (!start || k === "ProfilePlaneStartDefinition") return { value: 0 };
  const offset = start.offset?.value ?? 0;
  if (k === "OffsetStartDefinition") return { value: offset };
  if (
    k === "FromEntityStartDefinition" &&
    kind(start.entity?.type) === "BRepFace"
  ) {
    const face = start.entity;
    const t = sketchTransform;
    const normal = [t[2], t[6], t[10]];
    const origin = [t[3], t[7], t[11]];
    const dot = (u, v) => u[0] * v[0] + u[1] * v[1] + u[2] * v[2];
    if (
      face.surface !== "Plane" ||
      Math.abs(Math.abs(dot(face.normal, normal)) - 1) > 1e-9
    )
      return {
        reason: "it starts from a face that isn't parallel to its sketch",
      };
    const along = dot(
      face.point.map((v, i) => v - origin[i]),
      normal,
    );
    return { value: along + offset };
  }
  return { reason: `it starts from a ${k}` };
}

function extrudeStep(entry, bodies, sketchTransforms, report) {
  const f = { ...entry.entity, ...entry.inputs };
  const name = entry.name;
  const op = OPERATIONS[f.operation];
  const skip = (why) => {
    report.push(`${name}: not imported yet, because ${why}`);
    return null;
  };
  if (!op) return skip("only new-body, join and cut extrudes are imported");
  if (f.hasTwoExtents || f.symmetricExtent || f.isThinExtrude)
    return skip("it is two-sided, symmetric or thin");
  if (kind(f.extentOne?.type) !== "DistanceExtentDefinition")
    return skip(`it extends to a ${kind(f.extentOne?.type)}, not a distance`);
  if (Math.abs(f.taperAngleOne?.value ?? 0) > 1e-12)
    return skip("it is tapered");
  const profiles = items(f.profile);
  const sketches = new Set(profiles.map((p) => p.sketch));
  if (!profiles.length || sketches.size !== 1)
    return skip("its profiles are not all from one sketch");
  const sketch = profiles[0].sketch;
  const start = startOffset(f, sketchTransforms.get(sketch));
  if (start.reason) return skip(start.reason);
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
  if (
    op === "new" &&
    bodyNames.length !== 1 &&
    bodyNames.length !== profiles.length
  )
    return skip(
      `it makes ${bodyNames.length} bodies from ${profiles.length} profiles`,
    );
  const depth = length(f.extentOne.distance);
  if (depth.note) report.push(`${name}: ${depth.note}`);
  for (const b of bodyNames) bodies.add(b);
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
    // A negative depth extrudes the other way in both programs.
    depth: depth.formula,
    startOffset: start.value,
  };
}

// A fillet edge set: each Fusion edge as two points ON it (the ends of a
// straight edge, or an end and the middle of a curved one), and each face as
// a point on it with its normal.  World frame, scene units.
function selection(edgeSet, toScene) {
  const point = (p) => new THREE.Vector3(...p).applyMatrix4(toScene).toArray();
  const dir = (d) =>
    new THREE.Vector3(...d).transformDirection(toScene).toArray();
  const edges = [];
  const faces = [];
  for (const e of items(edgeSet.edges)) {
    if (kind(e.type) === "BRepEdge") {
      const straight = e.curve === "Line3D";
      edges.push({ a: point(e.start), b: point(straight ? e.end : e.mid) });
    } else if (kind(e.type) === "BRepFace")
      faces.push({ point: point(e.point), normal: dir(e.normal) });
  }
  return { edges, faces };
}

function filletSteps(entry, bodies, toScene, report) {
  const sets = items(entry.inputs?.edgeSets);
  const bodyName = items(entry.entity.bodies)[0]?.name;
  if (!bodies.has(bodyName)) {
    report.push(`${entry.name}: its body "${bodyName}" was not imported`);
    return [];
  }
  const steps = [];
  sets.forEach((set, i) => {
    if (kind(set.type) !== "ConstantRadiusFilletEdgeSet") {
      report.push(`${entry.name}: a ${kind(set.type)} is not imported yet`);
      return;
    }
    const sel = selection(set, toScene);
    if (!sel.edges.length && !sel.faces.length) {
      report.push(`${entry.name}: edge set ${i + 1} gave no edges`);
      return;
    }
    // One PurpleCAD fillet has one radius, so each Fusion edge set is a step.
    steps.push({
      kind: "fillet",
      name: sets.length > 1 ? `${entry.name} (${i + 1})` : entry.name,
      bodyName,
      radius: set.radius.value,
      ...sel,
    });
  });
  return steps;
}

export function planFromProbe(probe, { up } = {}) {
  const report = [];
  // Told, else the preference the probe recorded (version 3), else Z.
  up = up ?? probe?.upPreference ?? "Z";
  const toScene = worldToScene(up);
  if (probe?.format !== "purplecad-fusion-probe" || probe.version < 2)
    throw new Error("Not a PurpleCAD probe dump of version 2 or later.");

  const variables = [];
  for (const p of probe.userParameters) {
    const formula = lengthFormula(p.expression);
    if (formula == null)
      report.push(
        `Parameter ${p.name} (${p.expression}) is not a length formula; left out`,
      );
    else variables.push({ name: p.name, formula });
  }

  const steps = [];
  const bodies = new Set();
  const sketchTransforms = new Map();
  for (const entry of probe.timeline ?? []) {
    if (entry.isSuppressed || entry.isGroup) continue;
    const k = kind(entry.entityType);
    if (k === "Sketch") {
      sketchTransforms.set(entry.entity.name, entry.entity.transform);
      steps.push(sketchStep(entry, toScene, variables, report));
    } else if (k === "ExtrudeFeature") {
      const s = extrudeStep(entry, bodies, sketchTransforms, report);
      if (s) steps.push(s);
    } else if (k === "FilletFeature")
      steps.push(...filletSteps(entry, bodies, toScene, report));
    else report.push(`${entry.name}: ${k || "this step"} is not imported yet`);
  }
  // Where Fusion's finished bodies sit, to tell apart the bodies one extrude
  // makes from several separate profiles.
  const bodyCentres = Object.fromEntries(
    (probe.bodies ?? [])
      .filter((b) => b.min && b.max)
      .map((b) => [
        b.name,
        new THREE.Vector3(...b.min.map((v, i) => (v + b.max[i]) / 2))
          .applyMatrix4(toScene)
          .toArray(),
      ]),
  );
  return { variables, steps, report, bodyCentres };
}
