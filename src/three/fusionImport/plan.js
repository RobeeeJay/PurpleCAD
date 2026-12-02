// A Fusion probe dump (fusion-exports/PurpleCADProbe) as an ordered list of
// PurpleCAD build steps, plus a report of what could not be carried over.
//
// Pure: no store, no OCC.  The executor (execute.js) turns the steps into
// items.  Fusion works in cm, and a PurpleCAD scene unit is also 10 mm, so
// lengths cross unchanged.  Fusion can be set to Y up or Z up, and the probe
// cannot tell which: `up` says.  A Y-up design's world IS the scene frame (Y
// up); a Z-up one is the user frame, internal (x, z, -y).

import * as THREE from "three";
import { lengthFormula } from "./expressions.js";
import { nurbsToCubics } from "./nurbs.js";

// How far a spline's cubic chain may stray from the Fusion curve: 1 um.
export const SPLINE_TOLERANCE = 1e-4;

// adsk.fusion.FeatureOperations
const NEW_BODY = 3;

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
function sketchShapes(sketch, report) {
  const shapes = [];
  let deviation = 0;
  for (const c of sketch.curves) {
    const dashed = c.construction ? { dashed: true } : {};
    switch (kind(c.type)) {
      case "SketchLine":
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
        shapes.push({
          type: "circle",
          ...cxy(c.center),
          r: c.radius,
          ...dashed,
        });
        break;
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
        if (c.fitPoints) {
          cubics[0][0] = c.fitPoints[0].xyz;
          cubics.at(-1)[3] = c.fitPoints.at(-1).xyz;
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
  return { shapes, splineDeviationMm: deviation * 10 };
}

const cxy = (center) => {
  const { x, y } = xy(center);
  return { cx: x, cy: y };
};

function sketchStep(entry, toScene, report) {
  const sk = entry.entity;
  const { shapes, splineDeviationMm } = sketchShapes(sk, report);
  // Not carried yet: PurpleCAD's solver has no symmetry constraint and holds
  // beziers fixed, so the sketch arrives at Fusion's solved values only.
  if (sk.constraints.length || sk.dimensions.length)
    report.push(
      `${sk.name}: ${sk.constraints.length} constraints and ${sk.dimensions.length} dimensions not carried over; the sketch is at Fusion's solved values`,
    );
  return {
    kind: "sketch",
    name: sk.name,
    ...placement(sk.transform, toScene),
    shapes,
    splineDeviationMm,
  };
}

function extrudeStep(entry, bodies, report) {
  const f = { ...entry.entity, ...entry.inputs };
  const name = entry.name;
  if (f.operation !== NEW_BODY) {
    report.push(`${name}: only new-body extrudes are imported so far`);
    return null;
  }
  if (f.hasTwoExtents || f.symmetricExtent || f.isThinExtrude) {
    report.push(
      `${name}: two-sided, symmetric and thin extrudes are not imported yet`,
    );
    return null;
  }
  if (kind(f.extentOne?.type) !== "DistanceExtentDefinition") {
    report.push(`${name}: only a distance extent is imported so far`);
    return null;
  }
  if (Math.abs(f.taperAngleOne?.value ?? 0) > 1e-12) {
    report.push(`${name}: a tapered extrude is not imported yet`);
    return null;
  }
  const profiles = items(f.profile);
  if (profiles.length !== 1) {
    report.push(
      `${name}: extrudes of ${profiles.length} profiles are not imported yet`,
    );
    return null;
  }
  const distance = f.extentOne.distance;
  const depth = length(distance);
  if (depth.note) report.push(`${name}: ${depth.note}`);
  const body = items(entry.entity.bodies)[0]?.name;
  const step = {
    kind: "extrude",
    name,
    bodyName: body,
    sketch: profiles[0].sketch,
    profile: {
      centroid: profiles[0].centroid.slice(0, 2),
      area: profiles[0].area,
    },
    // A negative depth extrudes the other way in both programs.
    depth: depth.formula,
  };
  if (body) bodies.set(body, step);
  return step;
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

export function planFromProbe(probe, { up = "Z" } = {}) {
  const report = [];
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
  const bodies = new Map();
  for (const entry of probe.timeline ?? []) {
    if (entry.isSuppressed || entry.isGroup) continue;
    const k = kind(entry.entityType);
    if (k === "Sketch") steps.push(sketchStep(entry, toScene, report));
    else if (k === "ExtrudeFeature") {
      const s = extrudeStep(entry, bodies, report);
      if (s) steps.push(s);
    } else if (k === "FilletFeature")
      steps.push(...filletSteps(entry, bodies, toScene, report));
    else report.push(`${entry.name}: ${k || "this step"} is not imported yet`);
  }
  return { variables, steps, report };
}
