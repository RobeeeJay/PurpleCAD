// A Fusion sketch as a PurpleCAD sketch step: its curves as shapes, the
// constraints and dimensions the solver can keep, and the curves Fusion
// holds as mirror or pattern copies built as those copies.  Split out of
// plan.js.

import { planTexts } from "./texts.js";
import { placement } from "./placement.js";
import { clampedNurbs, nurbsPoint } from "./nurbs.js";
import { SPLINE_TOLERANCE, curveShapes, cxy } from "./sketchCurves.js";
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
import { OFF_PLANE, kind } from "./features.js";

// Fusion sketch curves as PurpleCAD shapes, in sketch-local scene units.
// Also records which shape (and which end of it) each Fusion curve and point
// became, for the constraints.  A curve Fusion holds symmetric to another is
// built as that curve's reflection and listed in `mirrors`, so PurpleCAD's
// mirror constraint can keep it one.
function sketchShapes(sketch, report) {
  const shapes = [];
  // `pieces`: every curve's run of shapes, splines included, for a sweep's
  // path to find its curves by.
  const index = { points: new Map(), curves: new Map(), pieces: new Map() };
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
  // extrude of those circles.  So they're left out, and said so -- unless
  // every curve lies at one height (sketchLevel), when nothing lands on
  // anything else and they're drawn on the plane.
  const level = sketchLevel(sketch);
  if (level)
    report.push(
      `${sketch.name}: its curves all lie ${Number((level * 10).toPrecision(6))} mm off the sketch's plane; they are drawn on it, and an extrude of its profiles starts that far out, as Fusion's does`,
    );
  const off = [];
  sketch.curves.forEach((c, i) => {
    const z = depthOff(c, level);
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
    if (c.token) index.pieces.set(c.token, ranges[i]);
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
      Math.abs(p.xyz[2] - level) > OFF_PLANE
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
    const off = chainDistance(clampedNurbs(c.nurbs), moved);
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

// The heights of a curve's points and spline poles above its sketch's plane.
function curveHeights(c) {
  return [
    ...curvePoints(c).map((p) => p.xyz[2] ?? 0),
    ...(c.nurbs?.controlPoints ?? []).map((q) => q[2] ?? 0),
  ];
}

// How far a curve strays from the height its sketch is drawn at.
function depthOff(c, level) {
  return Math.max(...curveHeights(c).map((z) => Math.abs(z - level)));
}

// The height every curve of a sketch lies at, when that isn't its plane:
// the medal's footballs are drawn 5 mm above theirs.  0 otherwise, and when
// the curves lie at several heights.  Fusion starts an extrude of such a
// sketch's profiles from the profiles, but one of its texts from the
// sketch's plane (the medal's lettering tops out where the offset from the
// plane puts it).
export function sketchLevel(sketch) {
  const z = sketch.curves.flatMap(curveHeights);
  if (!z.length) return 0;
  const lo = Math.min(...z);
  const hi = Math.max(...z);
  const mid = (lo + hi) / 2;
  return hi - lo <= OFF_PLANE && Math.abs(mid) > OFF_PLANE ? mid : 0;
}

// Every Fusion point that belongs to a curve.
function curvePoints(c) {
  return [c.start, c.end, c.center, ...(c.fitPoints ?? [])].filter(
    (p) => p?.token,
  );
}

export function sketchStep(
  entry,
  toScene,
  variables,
  report,
  boxLines,
  curves,
  pieces,
) {
  const sk = entry.entity;
  const { shapes, index, splineDeviationMm, ...copies } = sketchShapes(
    sk,
    report,
  );
  curves?.set(sk.name, index.curves);
  pieces?.set(sk.name, index.pieces);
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
    texts: planTexts(
      sk,
      boxLines,
      new Map(
        [...index.curves]
          .filter(([, c]) => c.type)
          .map(([token, c]) => [token, shapes[c.shapeIdx]]),
      ),
    ),
  };
}
