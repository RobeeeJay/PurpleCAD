// A Fusion probe dump (fusion-exports/PurpleCADProbe) as an ordered list of
// PurpleCAD build steps, plus a report of what could not be carried over.
//
// Pure: no store, no OCC.  The executor (execute.js) turns the steps into
// items.  Fusion works in cm, and a PurpleCAD scene unit is also 10 mm, so
// lengths cross unchanged.  Fusion can be set to Y up or Z up; `up` says
// which, defaulting to the preference a version 3 probe records.  A Y-up
// design's world IS the scene frame (Y up); a Z-up one is the user frame,
// internal (x, z, -y).

import { planTexts } from "./texts.js";
import * as THREE from "three";
import { angleFormula, lengthFormula } from "./expressions.js";
import { nurbsPoint, nurbsToCubics } from "./nurbs.js";
import {
  HORIZONTAL,
  VERTICAL,
  mapConstraints,
  patternCopies,
  shapeEnd,
  symmetricCurves,
} from "./constraints.js";
import { rotateShapeGeometry } from "../sketchCircularPattern.js";
import { mirrorShapeGeometry } from "../sketchMirror.js";
import {
  OFF_PLANE,
  bevelSteps,
  combineStep,
  copyStep,
  patternStep,
  extrudeStep,
  kind,
  loftStep,
  moveStep,
} from "./features.js";

// How far a spline's cubic chain may stray from the Fusion curve: 1 um.
export const SPLINE_TOLERANCE = 1e-4;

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
  const patterned = patternCopies(sketch);
  const ranges = [];
  const pending = [];
  const turns = [];
  const mirrored = new Set();
  let deviation = 0;
  // A PurpleCAD sketch is flat; a Fusion sketch can hold curves off its
  // plane (the fridge clip's Plugs lies wholly in a plane square to its own,
  // and Plug base has layers 1.5 and 8 mm below its circles).  Flattened,
  // they landed on the curves beside them, and no region matched the
  // extrude of those circles.  So they're left out, and said so.
  const off = [];
  sketch.curves.forEach((c, i) => {
    const z = depthOff(c);
    if (z > OFF_PLANE) {
      off.push(z);
      return;
    }
    const built = curveShapes(c, report, sketch.name);
    if (!built) return;
    const n = shapes.length;
    const pair = pairs.get(i);
    const copy = pair && reflectionOf(c, built, pair, sketch, shapes, ranges);
    const pattern = !copy && patterned.get(i);
    const turned =
      pattern && rotationOf(c, built, pattern, sketch, shapes, ranges);
    const own = copy ?? turned ?? built;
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
      mirrored.add(c.token);
      for (const pt of curvePoints(c)) mirrored.add(pt.token);
    } else if (turned) {
      for (const { pt } of built.ends)
        at(pt, ...nearestEnd(own.shapes, n, pt.xyz));
      own.shapes.forEach((_, j) =>
        turns.push({
          ...pattern,
          curve: i,
          shapeIdx: n + j,
          origIdx: ranges[pattern.source].start + j,
          index: turned.index,
        }),
      );
    } else for (const e of built.ends) at(e.pt, n + e.offset, e.key);
    shapes.push(...own.shapes);
  });
  if (off.length)
    report.push(
      `${sketch.name}: ${off.length === 1 ? "a curve lies" : `${off.length} curves lie`} off the sketch's plane, as far as ${Number((Math.max(...off) * 10).toPrecision(3))} mm, and a PurpleCAD sketch is flat, so ${off.length === 1 ? "it was" : "they were"} left out`,
    );
  // Fusion's polygon constraint keeps its lines a regular polygon about a
  // centre point.  PurpleCAD has no such constraint, but a construction
  // circle with every corner held on it and the sides held equal keeps the
  // same shape, so each polygon gets one, and the circle's centre stands for
  // Fusion's centre point.  Without it a new size moved only the side the
  // dimension named.
  const polygons = new Map(); // constraint token -> circle shape index
  for (const c of sketch.constraints) {
    if (kind(c.type) !== "PolygonConstraint") continue;
    const sides = (c.lines ?? []).map((r) => index.curves.get(r.entityToken));
    const centre = sketch.points?.find(
      (p) => p.token === c.centerPoint?.entityToken,
    );
    const corner = shapes[sides[0]?.shapeIdx];
    if (
      sides.length < 3 ||
      sides.some((l) => l?.type !== "line") ||
      !(c.points ?? []).every((p) => index.points.has(p.entityToken)) ||
      !centre
    )
      continue;
    polygons.set(c.entityToken, shapes.length);
    at(centre, shapes.length, "center");
    shapes.push({
      type: "circle",
      ...cxy(centre),
      r: Math.hypot(corner.x1 - centre.xyz[0], corner.y1 - centre.xyz[1]),
      dashed: true,
    });
  }
  // Fusion points no curve owns, where constraints or dimensions hold them: a
  // line's midpoint other curves meet at, a corner where construction lines
  // meet.  A point held only by symmetry, or by a polygon that couldn't be
  // built, isn't brought in -- in the sample designs those are spline handle
  // ends, which PurpleCAD doesn't have.  A polygon's centre is its circle's.
  // Appended, so curve shapes keep their indices.
  const owned = new Set(sketch.curves.flatMap(curvePoints).map((p) => p.token));
  const held = new Set();
  for (const c of [...sketch.constraints, ...sketch.dimensions]) {
    const k = kind(c.type);
    if (k === "SymmetryConstraint" || k === "PolygonConstraint") continue;
    for (const v of Object.values(c))
      if (v?.entityToken) held.add(v.entityToken);
  }
  for (const p of (sketch.points ?? []).slice(1)) {
    if (
      owned.has(p.token) ||
      index.points.has(p.token) ||
      !held.has(p.token) ||
      Math.abs(p.xyz[2]) > OFF_PLANE
    )
      continue;
    at(p, shapes.length, "p");
    shapes.push({ type: "point", x: p.xyz[0], y: p.xyz[1] });
  }
  // A horizontal or vertical dimension to the sketch origin measures along
  // one axis, and PurpleCAD's origin is no shape a dimension can name.  So it
  // gets a dashed line from the origin along the other axis, as long as the
  // dimension, and becomes the distance from that line: the edging stake's
  // hole sits 30 mm below the origin, 0.19 mm to one side of it.
  const originAxes = new Map(); // dimension token -> line shape index
  const origin = sketch.points?.[0]?.token;
  for (const d of sketch.dimensions) {
    const ends = [d.entityOne?.entityToken, d.entityTwo?.entityToken];
    const len = d.parameter?.value ?? d.value;
    if (
      kind(d.type) !== "SketchLinearDimension" ||
      (d.orientation !== HORIZONTAL && d.orientation !== VERTICAL) ||
      !origin ||
      !ends.includes(origin) ||
      !ends.some((t) => t !== origin && index.points.has(t)) ||
      !(len > 0)
    )
      continue;
    originAxes.set(d.entityToken, shapes.length);
    shapes.push({
      type: "line",
      x1: 0,
      y1: 0,
      x2: d.orientation === VERTICAL ? len : 0,
      y2: d.orientation === VERTICAL ? 0 : len,
      dashed: true,
    });
  }
  // The axis may come after the curves it mirrors.
  const mirrors = pending
    .filter((m) => ranges[m.axis])
    .map((m) => ({
      type: "mirror",
      shapeIdx: m.shapeIdx,
      origIdx: m.origIdx,
      lineIdx: ranges[m.axis].start,
    }));
  // A pattern is kept only whole: every copy turned, about a centre that is a
  // point here.  Otherwise its copies are plain curves where Fusion put them.
  const copied = new Set([
    ...mirrors.map((m) => m.shapeIdx),
    ...turns.map((t) => t.shapeIdx),
  ]);
  const patterns = [];
  const kept = new Set();
  for (const token of new Set(turns.map((t) => t.token))) {
    const mine = turns.filter((t) => t.token === token);
    const curves = [...patterned.values()].filter((p) => p.token === token);
    const centre = index.points
      .get(curves[0].center)
      ?.find((e) => !copied.has(e.shapeIdx));
    if (!centre || new Set(mine.map((t) => t.curve)).size !== curves.length)
      continue;
    kept.add(token);
    for (const t of mine)
      patterns.push({
        type: "circularPattern",
        shapeIdx: t.shapeIdx,
        origIdx: t.origIdx,
        centerShapeIdx: centre.shapeIdx,
        centerPointKey: centre.key,
        count: t.count,
        index: t.index,
      });
  }
  return {
    shapes,
    index,
    mirrors,
    mirrored,
    patterns,
    patterned: kept,
    polygons,
    originAxes,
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
  if (kind(axis?.type) !== "SketchLine") return null;
  const line = {
    type: "line",
    x1: axis.start.xyz[0],
    y1: axis.start.xyz[1],
    x2: axis.end.xyz[0],
    y2: axis.end.xyz[1],
  };
  return copyOf(c, built, ranges[pair.source], shapes, (s) =>
    mirrorShapeGeometry(s, line),
  );
}

// The same for a circular pattern's copy: the source turned about the centre
// to where this curve is.  PurpleCAD only turns anticlockwise, so a copy
// Fusion made the other way round is the count's complement.
function rotationOf(c, built, pattern, sketch, shapes, ranges) {
  const at = [
    ...sketch.curves.flatMap(curvePoints),
    ...(sketch.points ?? []),
  ].find((p) => p.token === pattern.center)?.xyz;
  if (!at) return null;
  const center = { x: at[0], y: at[1] };
  for (const index of [pattern.index, pattern.count - pattern.index]) {
    const angle = (index * 2 * Math.PI) / pattern.count;
    const turned = copyOf(c, built, ranges[pattern.source], shapes, (s) =>
      rotateShapeGeometry(s, center, angle),
    );
    if (turned) return { ...turned, index };
  }
  return null;
}

// The source's shapes moved by `move`, when they lie on curve `c`.
function copyOf(c, built, source, shapes, move) {
  if (!source) return null;
  const dashed = c.construction ? { dashed: true } : {};
  const moved = shapes
    .slice(source.start, source.start + source.count)
    .map((s) => {
      const { dashed: _, ...plain } = move(s);
      return { ...plain, ...dashed };
    });
  if (built.type === null) {
    const off = chainDistance(c.nurbs, moved);
    return off <= 2 * SPLINE_TOLERANCE
      ? { type: null, deviation: off, shapes: moved }
      : null;
  }
  return sameCurve(built.shapes[0], moved[0])
    ? { type: built.type, deviation: 0, shapes: moved }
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

// How far a curve strays from its sketch's plane: its points' and its
// spline poles' largest |z|.
function depthOff(c) {
  return Math.max(
    ...curvePoints(c).map((p) => Math.abs(p.xyz[2] ?? 0)),
    ...(c.nurbs?.controlPoints ?? []).map((q) => Math.abs(q[2] ?? 0)),
  );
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
  const { shapes, index, splineDeviationMm, ...copies } = sketchShapes(
    sk,
    report,
  );
  const total = sk.constraints.length + sk.dimensions.length;
  const m = mapConstraints(sk, shapes, index, variables, copies);
  if (m.rejected)
    report.push(
      `${sk.name}: its constraints were left out, because ${m.rejected}; the sketch is at Fusion's solved values`,
    );
  else if (m.dropped.size || m.onHandles.size) {
    const out = [...m.dropped.values(), ...m.onHandles.values()].reduce(
      (a, b) => a + b,
      0,
    );
    const list = (counts) =>
      [...counts]
        .map(([k, n]) => `${k.replace(/^Sketch|Constraint$/g, "")} x${n}`)
        .join(", ");
    report.push(
      `${sk.name}: ${total - out} of ${total} constraints and dimensions carried over` +
        (m.dropped.size ? `; left out: ${list(m.dropped)}` : "") +
        (m.onHandles.size
          ? `; on spline tangent handles, which PurpleCAD's splines don't have (each spline keeps Fusion's shape): ${list(m.onHandles)}`
          : ""),
    );
  }
  if (m.unnamed.length)
    report.push(
      `${sk.name}: ${m.unnamed.length === 1 ? "a dimension has" : `${m.unnamed.length} dimensions have`} no parameter in Fusion, so ${m.unnamed.length === 1 ? "it is" : "they are"} held at ${m.unnamed.join(", ")} as a number, with no variable to change`,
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

// The probe version this importer was written against: VERSION in
// tools/fusion-probe/PurpleCADProbe/PurpleCADProbe.py.
export const PROBE_VERSION = 6;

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

// Why a planned step can't take a pattern's copies, or null.  The copies are
// one body here, so a step must take all of them or none: turning one copy
// would turn them all.
function splitPattern(step, patterns) {
  const takes = new Set(
    [
      ...(step.op !== "new" ? (step.targets ?? []) : []),
      step.target,
      ...(step.tools ?? []),
      step.from,
      ...(step.kind === "move" ? step.bodyNames : []),
      step.bodyName,
      step.source,
    ].filter(Boolean),
  );
  for (const [name, copies] of patterns) {
    const n = copies.filter((c) => takes.has(c)).length;
    if (n > 0 && n < copies.length)
      return `it changes only some of ${name}'s copies`;
  }
  return null;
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
      return `it ${step.op === "difference" ? "cuts" : "intersects"} ${name}'s copies with each other`;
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

export function planFromProbe(probe, { up } = {}) {
  const report = [];
  // Told, else the preference the probe recorded (version 3), else Z.
  up = up ?? probe?.upPreference ?? "Z";
  const toScene = worldToScene(up);
  if (probe?.format !== "purplecad-fusion-probe" || probe.version < 2)
    throw new Error("Not a PurpleCAD probe dump of version 2 or later.");
  const versionNote = probeVersionNote(probe.version);
  if (versionNote) report.push(versionNote);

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
  // Each sketch's texts as planned, for the extrudes of text to find.
  const sketchTexts = new Map();
  const canvases = [];
  // Each imported pattern's copies, which are one body here.
  const patterns = new Map();
  for (const entry of probe.timeline ?? []) {
    if (entry.isSuppressed || entry.isGroup) continue;
    const k = kind(entry.entityType);
    const before = new Set(bodies);
    let planned = [];
    if (k === "Sketch") {
      sketchTransforms.set(entry.entity.name, entry.entity.transform);
      const step = sketchStep(entry, toScene, variables, report);
      sketchTexts.set(step.name, step.texts);
      steps.push(step);
    } else if (k === "ExtrudeFeature")
      planned = [
        extrudeStep(entry, bodies, sketchTransforms, sketchTexts, report),
      ];
    else if (k === "LoftFeature") planned = [loftStep(entry, bodies, report)];
    else if (k === "FilletFeature")
      planned = bevelSteps(entry, bodies, toScene, report);
    else if (k === "ChamferFeature")
      planned = bevelSteps(entry, bodies, toScene, report, true);
    else if (k === "CombineFeature")
      planned = [combineStep(entry, bodies, report)];
    else if (k === "CopyPasteBody") planned = [copyStep(entry, bodies, report)];
    else if (k === "MoveFeature")
      planned = [moveStep(entry, bodies, toScene, report)];
    else if (k === "CircularPatternFeature")
      planned = [patternStep(entry, bodies, toScene, report)];
    else if (k === "Canvas") {
      const c = canvasImage(entry, report);
      if (c) canvases.push({ ...c, at: steps.length });
    } else
      report.push(`${entry.name}: ${k || "this step"} is not imported yet`);
    planned = planned.filter(Boolean);
    const why = planned
      .flatMap((s) => [
        splitPattern(s, patterns),
        patternWithItself(s, patterns),
      ])
      .find(Boolean);
    if (why) {
      report.push(
        `${entry.name}: not imported yet, because ${why}, which PurpleCAD makes as one body`,
      );
      bodies.clear();
      for (const b of before) bodies.add(b);
      continue;
    }
    for (const s of planned) {
      if (s.kind === "pattern") patterns.set(s.name, s.copies);
      steps.push(s);
    }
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
