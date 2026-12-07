// A Fusion probe dump (fusion-exports/PurpleCADProbe) as an ordered list of
// PurpleCAD build steps, plus a report of what could not be carried over.
//
// Pure: no store, no OCC.  The executor (execute.js) turns the steps into
// items.  Fusion works in cm, and a PurpleCAD scene unit is also 10 mm, so
// lengths cross unchanged.  Fusion can be set to Y up or Z up; `up` says
// which, defaulting to the preference a version 3 probe records.  A Y-up
// design's world IS the scene frame (Y up); a Z-up one is the user frame,
// internal (x, z, -y).

import { fillTextBox, findText, planTexts } from "./texts.js";
import * as THREE from "three";
import { lengthFormula } from "./expressions.js";
import { nurbsPoint, nurbsToCubics } from "./nurbs.js";
import { mapConstraints, shapeEnd, symmetricCurves } from "./constraints.js";
import { mirrorShapeGeometry } from "../sketchMirror.js";

// How far a spline's cubic chain may stray from the Fusion curve: 1 um.
export const SPLINE_TOLERANCE = 1e-4;

const kind = (type) =>
  String(type ?? "")
    .split("::")
    .pop();

const items = (v) => v?.items ?? (v && !v.error && v.type ? [v] : []);

// A list the probe cut short: before version 5 it wrote at most 25 items of
// any list, and a medal's 33 letters came across as 25, silently.  Says which
// list, or null when it's whole.
const shortOf = (v, what) =>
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
// became, for the constraints.  A curve Fusion holds symmetric to another is
// built as that curve's reflection and listed in `mirrors`, so PurpleCAD's
// mirror constraint can keep it one.
function sketchShapes(sketch, report) {
  const shapes = [];
  const index = { points: new Map(), curves: new Map() };
  const at = (pt, shapeIdx, key) => {
    if (!pt?.token) return;
    if (!index.points.has(pt.token)) index.points.set(pt.token, []);
    index.points.get(pt.token).push({ shapeIdx, key });
  };
  const pairs = symmetricCurves(sketch);
  const ranges = [];
  const pending = [];
  const mirroredPoints = new Set();
  let deviation = 0;
  sketch.curves.forEach((c, i) => {
    const built = curveShapes(c, report, sketch.name);
    if (!built) return;
    const n = shapes.length;
    const pair = pairs.get(i);
    const copy = pair && reflectionOf(c, built, pair, sketch, shapes, ranges);
    const own = copy ?? built;
    deviation = Math.max(deviation, own.deviation);
    ranges[i] = { start: n, count: own.shapes.length };
    if (built.type)
      index.curves.set(c.token, { shapeIdx: n, type: built.type });
    if (copy) {
      // Fusion's own end points sit where the reflection put them, though not
      // necessarily as the same ends: a reflected line may run the other way.
      for (const { pt } of built.ends)
        at(pt, ...nearestEnd(own.shapes, n, pt.xyz));
      own.shapes.forEach((_, j) =>
        pending.push({
          shapeIdx: n + j,
          origIdx: ranges[pair.source].start + j,
          axis: pair.axis,
        }),
      );
      for (const pt of curvePoints(c)) mirroredPoints.add(pt.token);
    } else for (const e of built.ends) at(e.pt, n + e.offset, e.key);
    shapes.push(...own.shapes);
  });
  // The axis may come after the curves it mirrors.
  const mirrors = pending
    .filter((m) => ranges[m.axis])
    .map((m) => ({
      type: "mirror",
      shapeIdx: m.shapeIdx,
      origIdx: m.origIdx,
      lineIdx: ranges[m.axis].start,
    }));
  return {
    shapes,
    index,
    mirrors,
    mirroredPoints,
    splineDeviationMm: deviation * 10,
  };
}

// One Fusion curve as shapes, with the Fusion points at its ends.
function curveShapes(c, report, sketchName) {
  const dashed = c.construction ? { dashed: true } : {};
  switch (kind(c.type)) {
    case "SketchLine":
      return {
        type: "line",
        deviation: 0,
        shapes: [
          {
            type: "line",
            x1: c.start.xyz[0],
            y1: c.start.xyz[1],
            x2: c.end.xyz[0],
            y2: c.end.xyz[1],
            ...dashed,
          },
        ],
        ends: [
          { pt: c.start, offset: 0, key: "start" },
          { pt: c.end, offset: 0, key: "end" },
        ],
      };
    case "SketchCircle":
      return {
        type: "circle",
        deviation: 0,
        shapes: [{ type: "circle", ...cxy(c.center), r: c.radius, ...dashed }],
        ends: [{ pt: c.center, offset: 0, key: "center" }],
      };
    case "SketchArc": {
      // Fusion's sketch arcs run counter-clockwise about the sketch normal
      // from start to end (checked against every profile area in the
      // sample designs); a PurpleCAD arc sweeps from startAngle to
      // endAngle, so the end angle is taken past the start.
      const [cx, cy] = c.center.xyz;
      const startAngle = Math.atan2(c.start.xyz[1] - cy, c.start.xyz[0] - cx);
      let endAngle = Math.atan2(c.end.xyz[1] - cy, c.end.xyz[0] - cx);
      while (endAngle <= startAngle) endAngle += 2 * Math.PI;
      return {
        type: "arc",
        deviation: 0,
        shapes: [
          { type: "arc", cx, cy, r: c.radius, startAngle, endAngle, ...dashed },
        ],
        ends: [
          { pt: c.start, offset: 0, key: "start" },
          { pt: c.end, offset: 0, key: "end" },
          { pt: c.center, offset: 0, key: "center" },
        ],
      };
    }
    case "SketchFittedSpline":
    case "SketchControlPointSpline":
    case "SketchFixedSpline": {
      const { cubics, maxDeviation } = nurbsToCubics(c.nurbs, SPLINE_TOLERANCE);
      // The chain's ends sit exactly on the spline's own end points, so it
      // meets the lines there without a gap.
      // A spline's own ends are its chain's; its inner fit points are
      // nowhere in PurpleCAD, so constraints on them are dropped.
      const ends = [];
      if (c.fitPoints) {
        cubics[0][0] = c.fitPoints[0].xyz;
        cubics.at(-1)[3] = c.fitPoints.at(-1).xyz;
        ends.push(
          { pt: c.fitPoints[0], offset: 0, key: "p0" },
          { pt: c.fitPoints.at(-1), offset: cubics.length - 1, key: "p3" },
        );
      }
      return {
        type: null, // splines are absent from index.curves
        deviation: maxDeviation,
        shapes: cubics.map((q) => ({
          type: "bezier",
          p0: { x: q[0][0], y: q[0][1] },
          p1: { x: q[1][0], y: q[1][1] },
          p2: { x: q[2][0], y: q[2][1] },
          p3: { x: q[3][0], y: q[3][1] },
          ...dashed,
        })),
        ends,
      };
    }
    default:
      report.push(`${sketchName}: a ${kind(c.type)} was left out`);
      return null;
  }
}

// How far a straight or round reflection may sit from Fusion's own curve:
// 0.1 um, far above Fusion's solver noise and far below anything visible.
const EXACT_TOLERANCE = 1e-5;

// The source curve's shapes reflected about the axis, when they lie on this
// curve: then the copy is the reflection, exactly as PurpleCAD will keep it.
// Otherwise null, and the curve is built from its own values.
function reflectionOf(c, built, pair, sketch, shapes, ranges) {
  const axis = sketch.curves[pair.axis];
  const source = ranges[pair.source];
  if (!source || kind(axis?.type) !== "SketchLine") return null;
  const line = {
    type: "line",
    x1: axis.start.xyz[0],
    y1: axis.start.xyz[1],
    x2: axis.end.xyz[0],
    y2: axis.end.xyz[1],
  };
  const dashed = c.construction ? { dashed: true } : {};
  const reflected = shapes
    .slice(source.start, source.start + source.count)
    .map((s) => {
      const { dashed: _, ...plain } = mirrorShapeGeometry(s, line);
      return { ...plain, ...dashed };
    });
  if (built.type === null) {
    const off = chainDistance(c.nurbs, reflected);
    return off <= 2 * SPLINE_TOLERANCE
      ? { type: null, deviation: off, shapes: reflected }
      : null;
  }
  return sameCurve(built.shapes[0], reflected[0])
    ? { type: built.type, deviation: 0, shapes: reflected }
    : null;
}

// Do two single shapes trace the same curve, whichever way each runs?
function sameCurve(a, b) {
  const near = (p, q) => Math.hypot(p.x - q.x, p.y - q.y) <= EXACT_TOLERANCE;
  if (a.type !== b.type) return false;
  if (a.type === "circle")
    return (
      near(shapeEnd(a, "center"), shapeEnd(b, "center")) &&
      Math.abs(a.r - b.r) <= EXACT_TOLERANCE
    );
  const [a0, a1] = [shapeEnd(a, "start"), shapeEnd(a, "end")];
  const [b0, b1] = [shapeEnd(b, "start"), shapeEnd(b, "end")];
  const ends = (near(a0, b0) && near(a1, b1)) || (near(a0, b1) && near(a1, b0));
  if (a.type === "line") return ends;
  // An arc: same circle and same ends, and the same side of the chord.
  const mid = (s) =>
    shapeEnd({ ...s, startAngle: (s.startAngle + s.endAngle) / 2 }, "start");
  return (
    ends &&
    near(shapeEnd(a, "center"), shapeEnd(b, "center")) &&
    near(mid(a), mid(b))
  );
}

// The furthest a NURBS curve strays from a chain of cubic beziers.
function chainDistance(nurbs, chain) {
  const lo = nurbs.knots[nurbs.degree];
  const hi = nurbs.knots[nurbs.controlPoints.length];
  const bez = (q, t) => {
    const u = 1 - t;
    const a = u * u * u,
      b = 3 * u * u * t,
      c = 3 * u * t * t,
      d = t * t * t;
    return {
      x: a * q.p0.x + b * q.p1.x + c * q.p2.x + d * q.p3.x,
      y: a * q.p0.y + b * q.p1.y + c * q.p2.y + d * q.p3.y,
    };
  };
  // Dense enough that the polyline's chords sit well inside the tolerance,
  // then the nearest sample refined along its cubic.
  const STEPS = 256;
  const samples = chain.flatMap((q, k) =>
    Array.from({ length: STEPS + 1 }, (_, i) => ({ k, t: i / STEPS })),
  );
  let worst = 0;
  for (let i = 0; i <= 400; i++) {
    const [x, y] = nurbsPoint(nurbs, lo + ((hi - lo) * i) / 400);
    let best = null;
    for (const s of samples) {
      const p = bez(chain[s.k], s.t);
      const d = Math.hypot(p.x - x, p.y - y);
      if (!best || d < best.d) best = { ...s, d };
    }
    // Golden-section search on the cubic around the nearest sample.
    let a = Math.max(0, best.t - 1 / STEPS),
      b = Math.min(1, best.t + 1 / STEPS);
    const dist = (t) => {
      const p = bez(chain[best.k], t);
      return Math.hypot(p.x - x, p.y - y);
    };
    for (let it = 0; it < 40; it++) {
      const m1 = b - (b - a) * 0.618,
        m2 = a + (b - a) * 0.618;
      if (dist(m1) < dist(m2)) b = m2;
      else a = m1;
    }
    worst = Math.max(worst, Math.min(best.d, dist((a + b) / 2)));
  }
  return worst;
}

// The end of `own` nearest a point, as [shapeIdx, key].
function nearestEnd(own, base, xyz) {
  let best = null;
  own.forEach((s, j) => {
    const keys =
      s.type === "line"
        ? ["start", "end"]
        : s.type === "arc"
          ? ["start", "end", "center"]
          : s.type === "bezier"
            ? ["p0", "p3"]
            : ["center"];
    for (const key of keys) {
      const p = shapeEnd(s, key);
      const d = Math.hypot(p.x - xyz[0], p.y - xyz[1]);
      if (!best || d < best.d) best = { d, at: [base + j, key] };
    }
  });
  return best.at;
}

// Every Fusion point that belongs to a curve.
function curvePoints(c) {
  return [c.start, c.end, c.center, ...(c.fitPoints ?? [])].filter(
    (p) => p?.token,
  );
}

const cxy = (center) => {
  const { x, y } = xy(center);
  return { cx: x, cy: y };
};

function sketchStep(entry, toScene, variables, report) {
  const sk = entry.entity;
  const { shapes, index, mirrors, mirroredPoints, splineDeviationMm } =
    sketchShapes(sk, report);
  const total = sk.constraints.length + sk.dimensions.length;
  const m = mapConstraints(sk, shapes, index, variables, {
    mirrors,
    mirroredPoints,
  });
  if (m.rejected)
    report.push(
      `${sk.name}: its constraints were left out, because ${m.rejected}; the sketch is at Fusion's solved values`,
    );
  else if (m.dropped.size)
    report.push(
      `${sk.name}: ${total - [...m.dropped.values()].reduce((a, b) => a + b, 0)} of ${total} constraints and dimensions carried over; left out: ${[...m.dropped].map(([k, n]) => `${k.replace(/^Sketch|Constraint$/g, "")} x${n}`).join(", ")}`,
    );
  if (m.unnamed.length)
    report.push(
      `${sk.name}: ${m.unnamed.length === 1 ? "a dimension has" : `${m.unnamed.length} dimensions have`} no parameter in Fusion, so ${m.unnamed.length === 1 ? "it is" : "they are"} held at ${m.unnamed.map((v) => `${v} mm`).join(", ")} as a number, with no variable to change`,
    );
  return {
    kind: "sketch",
    name: sk.name,
    ...placement(sk.transform, toScene),
    shapes,
    constraints: m.constraints,
    splineDeviationMm,
    texts: planTexts(sk),
  };
}

// Browsers decode these; Fusion also takes TIFF, which they don't.
const IMAGE_DATA = /^data:image\/(jpeg|png|gif|webp|bmp);base64,/;

// A canvas as a picture spanning a parallelogram in Fusion's world: its
// centre and its two edge vectors.  Fusion's Matrix2D maps the image's unit
// square, bottom-left corner at (0, 0), onto the plane's (u, v) coordinates.
// Bottom-left was checked rather than assumed: the chess set's traced
// profiles sit on the pieces in the photo that way, and float above them
// with the top-left corner instead.
function canvasImage(entry, report) {
  const e = entry.entity;
  const name = e?.name ?? entry.name;
  if (!e?.imageData) {
    report.push(
      `${name}: the picture isn't in this dump; version 4 of the probe includes it`,
    );
    return null;
  }
  if (!IMAGE_DATA.test(e.imageData)) {
    report.push(`${name}: the picture isn't a PNG or JPEG; left out`);
    return null;
  }
  const v3 = (a) => new THREE.Vector3(...a.array);
  const [a, b, tx, c, d, ty] = e.transform.array;
  const o = v3(e.plane.origin);
  const u = v3(e.plane.uDirection);
  const v = v3(e.plane.vDirection);
  const along = u.clone().multiplyScalar(a).addScaledVector(v, c);
  const up = u.clone().multiplyScalar(b).addScaledVector(v, d);
  const centre = o
    .addScaledVector(u, tx)
    .addScaledVector(v, ty)
    .addScaledVector(along, 0.5)
    .addScaledVector(up, 0.5);
  return {
    name,
    centre,
    along,
    up,
    dataUrl: e.imageData,
    opacity: Math.min(Math.max((e.opacity ?? 50) / 100, 0), 1),
  };
}

// The canvas becomes the underlay of every sketch on its plane, since an
// underlay shows only while its own sketch is selected, and that's the
// sketch traced over it.  With none, it gets an empty sketch of its own.
function placeCanvas(canvas, steps, sketchTransforms, toScene, report) {
  const underlay = (offset, x, y) => {
    const ax = canvas.along.dot(x),
      ay = canvas.along.dot(y);
    return {
      name: canvas.name,
      dataUrl: canvas.dataUrl,
      imageAspect: canvas.up.length() / canvas.along.length(),
      widthMm: canvas.along.length() * 10,
      offsetX: offset.dot(x),
      offsetY: offset.dot(y),
      rotationDeg: (Math.atan2(ay, ax) * 180) / Math.PI,
      opacity: canvas.opacity,
    };
  };
  const normal = canvas.along.clone().cross(canvas.up).normalize();
  const on = [];
  for (const step of steps) {
    if (step.kind !== "sketch" || step.underlay) continue;
    const m = sketchTransforms.get(step.name);
    if (!m) continue;
    const x = new THREE.Vector3(m[0], m[4], m[8]);
    const y = new THREE.Vector3(m[1], m[5], m[9]);
    const n = new THREE.Vector3(m[2], m[6], m[10]);
    const offset = canvas.centre
      .clone()
      .sub(new THREE.Vector3(m[3], m[7], m[11]));
    if (Math.abs(n.dot(normal)) < 1 - 1e-9 || Math.abs(offset.dot(n)) > 1e-6)
      continue;
    // An underlay can turn and scale but not flip or shear: seen from this
    // sketch's side the picture must still read the right way round.
    const ux = canvas.up.dot(x),
      uy = canvas.up.dot(y);
    const ax = canvas.along.dot(x),
      ay = canvas.along.dot(y);
    if (ax * uy - ay * ux <= 0 || Math.abs(ax * ux + ay * uy) > 1e-6) {
      report.push(
        `${canvas.name}: left off ${step.name}, which sees the picture mirrored`,
      );
      continue;
    }
    step.underlay = underlay(offset, x, y);
    on.push(step.name);
  }
  if (on.length) {
    report.push(`${canvas.name}: the underlay of ${on.join(", ")}`);
    return;
  }
  // Its own sketch, framed on the picture: centred, x along its bottom edge.
  const x = canvas.along.clone().normalize();
  const y = canvas.up.clone().addScaledVector(x, -canvas.up.dot(x)).normalize();
  const n = x.clone().cross(y);
  const o = canvas.centre;
  const frame = [
    x.x,
    y.x,
    n.x,
    o.x,
    x.y,
    y.y,
    n.y,
    o.y,
    x.z,
    y.z,
    n.z,
    o.z,
    0,
    0,
    0,
    1,
  ];
  steps.splice(canvas.at, 0, {
    kind: "sketch",
    name: canvas.name,
    ...placement(frame, toScene),
    shapes: [],
    constraints: [],
    splineDeviationMm: 0,
    underlay: underlay(new THREE.Vector3(), x, y),
  });
  report.push(
    `${canvas.name}: no sketch is on its plane, so it is the underlay of an empty sketch of the same name`,
  );
}

// The name a design's project takes: Fusion's own name for the document, as
// the probe records it, else the dump's file name without the probe's
// "-probe" suffix.
export function fusionDesignName(probe, fileName = "") {
  const fromFile = fileName.replace(/\.json$/i, "").replace(/-probe$/i, "");
  return (probe?.document || fromFile || "Fusion design").trim();
}

// adsk.fusion.FeatureOperations
const OPERATIONS = { 0: "join", 1: "cut", 3: "new" };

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

function extrudeStep(entry, bodies, sketchTransforms, sketchTexts, report) {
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
  if (Math.abs(f.taperAngleOne?.value ?? 0) > 1e-12)
    return skip("it is tapered");
  const cut =
    shortOf(f.profile, "profiles") ?? shortOf(entry.entity.bodies, "bodies");
  if (cut) return skip(cut);
  const all = items(f.profile);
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
  const start = startOffset(f, sketchTransforms.get(sketch));
  if (start.reason) return skip(start.reason);
  const depth = extrudeDepth(f, sketchTransforms.get(sketch), start.value);
  if (depth.reason) return skip(depth.reason);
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
  if (
    op === "new" &&
    bodyNames.length !== 1 &&
    bodyNames.length !== profiles.length
  )
    return skip(
      `it makes ${bodyNames.length} bodies from ${profiles.length} profiles`,
    );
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
    // Indices into the sketch step's `texts`: each extruded whole.
    texts: texts.map((t) => t.index),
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
      // a and b pick the edge (a curve by its start and middle).  The ends,
      // middle and curve say which edges run on into each other (edgeChains),
      // and `mm` how long it is, for the alert.
      edges.push({
        a: point(e.start),
        b: point(straight ? e.end : e.mid),
        ends: [point(e.start), point(e.end)],
        ...(e.mid && { mid: point(e.mid) }),
        curve: e.curve,
        mm: (e.length ?? 0) * 10,
      });
    } else if (kind(e.type) === "BRepFace")
      faces.push({ point: point(e.point), normal: dir(e.normal) });
  }
  return { edges, faces };
}

// A Move of whole bodies, as the rigid motion it applies in the scene frame
// (a Matrix4's elements).  A free move is Fusion's own matrix; a rotation is
// built about its axis's line.  Anything else -- moving faces, a point-to-
// point move -- is skipped with its kind.
function moveStep(entry, bodies, toScene, report) {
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

function combineStep(entry, bodies, report) {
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
function copyStep(entry, bodies, report) {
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

// A Fusion fillet's or chamfer's edge sets, one step each: a PurpleCAD
// bevel has one size.  A fillet set needs a constant radius; a chamfer set an
// equal distance (two distances, or a distance and an angle, are skipped).
function bevelSteps(entry, bodies, toScene, report, chamfer = false) {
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
    ? "EqualDistanceChamferEdgeSet"
    : "ConstantRadiusFilletEdgeSet";
  const steps = [];
  sets.forEach((set, i) => {
    if (kind(set.type) !== want) {
      report.push(`${entry.name}: a ${kind(set.type)} is not imported yet`);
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
    steps.push({
      kind: chamfer ? "chamfer" : "fillet",
      name: sets.length > 1 ? `${entry.name} (${i + 1})` : entry.name,
      bodyName,
      size: chamfer ? set.distance.value : set.radius.value,
      ...sel,
    });
  });
  return steps;
}

// The probe version this importer was written against: VERSION in
// tools/fusion-probe/PurpleCADProbe/PurpleCADProbe.py.
export const PROBE_VERSION = 5;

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

export function planFromProbe(probe, { up } = {}) {
  const report = [];
  // Told, else the preference the probe recorded (version 3), else Z.
  up = up ?? probe?.upPreference ?? "Z";
  const toScene = worldToScene(up);
  if (probe?.format !== "purplecad-fusion-probe" || probe.version < 2)
    throw new Error("Not a PurpleCAD probe dump of version 2 or later.");
  const versionNote = probeVersionNote(probe.version);
  if (versionNote) report.push(versionNote);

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
  // Each sketch's texts as planned, for the extrudes of text to find.
  const sketchTexts = new Map();
  const canvases = [];
  for (const entry of probe.timeline ?? []) {
    if (entry.isSuppressed || entry.isGroup) continue;
    const k = kind(entry.entityType);
    if (k === "Sketch") {
      sketchTransforms.set(entry.entity.name, entry.entity.transform);
      const step = sketchStep(entry, toScene, variables, report);
      sketchTexts.set(step.name, step.texts);
      steps.push(step);
    } else if (k === "ExtrudeFeature") {
      const s = extrudeStep(
        entry,
        bodies,
        sketchTransforms,
        sketchTexts,
        report,
      );
      if (s) steps.push(s);
    } else if (k === "FilletFeature")
      steps.push(...bevelSteps(entry, bodies, toScene, report));
    else if (k === "ChamferFeature")
      steps.push(...bevelSteps(entry, bodies, toScene, report, true));
    else if (k === "CombineFeature") {
      const s = combineStep(entry, bodies, report);
      if (s) steps.push(s);
    } else if (k === "CopyPasteBody") {
      const s = copyStep(entry, bodies, report);
      if (s) steps.push(s);
    } else if (k === "MoveFeature") {
      const s = moveStep(entry, bodies, toScene, report);
      if (s) steps.push(s);
    } else if (k === "Canvas") {
      const c = canvasImage(entry, report);
      if (c) canvases.push({ ...c, at: steps.length });
    } else
      report.push(`${entry.name}: ${k || "this step"} is not imported yet`);
  }
  // Last, so a canvas also reaches the sketches drawn after it; insertions
  // go from the back so earlier positions stay put.
  for (const c of canvases.reverse())
    placeCanvas(c, steps, sketchTransforms, toScene, report);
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
  // And how big they are: a body nothing changes after its extrude keeps
  // the prism's volume, which tells it apart where the centres can't.
  const bodyVolumes = Object.fromEntries(
    (probe.bodies ?? [])
      .filter((b) => b.volume > 0)
      .map((b) => [b.name, b.volume]),
  );
  return { variables, steps, report, bodyCentres, bodyVolumes };
}
