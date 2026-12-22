// A Fusion probe dump (fusion-exports/PurpleCADProbe) as an ordered list of
// PurpleCAD build steps, plus a report of what could not be carried over.
//
// Pure: no store, no OCC.  The executor (execute.js) turns the steps into
// items.  Fusion works in cm, and a PurpleCAD scene unit is also 10 mm, so
// lengths cross unchanged.  Fusion can be set to Y up or Z up; `up` says
// which, defaulting to the preference a version 3 probe records.  A Y-up
// design's world IS the scene frame (Y up); a Z-up one is the user frame,
// internal (x, z, -y).

import { planTexts, textBoxLines } from "./texts.js";
import { patternStep, rectangularPatternSteps } from "./patterns.js";
import { builtFrames, componentFrames, planComponents } from "./components.js";
import { uniqueNames } from "./uniqueNames.js";
import {
  worldToScene,
  placement,
  canvasImage,
  placeCanvas,
} from "./placement.js";
import * as THREE from "three";
import { angleFormula, lengthFormula } from "./expressions.js";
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
import {
  OFF_PLANE,
  extrudeStep,
  kind,
  loftStep,
  revolveStep,
} from "./features.js";
import {
  bevelSteps,
  combineStep,
  copyStep,
  offsetFacesStep,
  moveStep,
  removeStep,
  splitStep,
  embossStep,
} from "./bodySteps.js";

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

function sketchStep(entry, toScene, variables, report, boxLines, curves) {
  const sk = entry.entity;
  const { shapes, index, splineDeviationMm, ...copies } = sketchShapes(
    sk,
    report,
  );
  curves?.set(sk.name, index.curves);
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

// The name a design's project takes: Fusion's own name for the document, as
// the probe records it, else the dump's file name without the probe's
// "-probe" suffix.
export function fusionDesignName(probe, fileName = "") {
  const fromFile = fileName.replace(/\.json$/i, "").replace(/-probe$/i, "");
  return (probe?.document || fromFile || "Fusion design").trim();
}

// The probe version this importer was written against: VERSION in
// tools/fusion-probe/PurpleCADProbe/PurpleCADProbe.py.
export const PROBE_VERSION = 16;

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
        writes: bodies([step.target, ...(step.keepTools ? [] : step.tools)]),
      };
    case "copy":
      return { reads: bodies([step.from]), writes: bodies([step.to]) };
    case "move":
      return { reads: bodies(step.bodyNames), writes: bodies(step.bodyNames) };
    case "split":
      return {
        reads: bodies([step.bodyName]),
        writes: bodies([step.bodyName, step.newName]),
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
  const takes = new Set(
    stepIO(step)
      .reads.filter((r) => r.startsWith("body:"))
      .map((r) => r.slice("body:".length)),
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

// A revolve's axis as a construction line in its profile's sketch, where the
// Revolve tool reads it (features.js#revolveStep says which way it runs).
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

export function planFromProbe(probe, { up } = {}) {
  const report = [];
  // Told, else the preference the probe recorded (version 3), else Z.
  up = up ?? probe?.upPreference ?? "Z";
  const toScene = worldToScene(up);
  if (probe?.format !== "purplecad-fusion-probe" || probe.version < 2)
    throw new Error("Not a PurpleCAD probe dump of version 2 or later.");
  const versionNote = probeVersionNote(probe.version);
  if (versionNote) report.push(versionNote);
  // Every step below knows a body, sketch or feature by its name.
  const unique = uniqueNames(probe);
  probe = unique.probe;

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
  for (const entry of probe.timeline ?? []) {
    // Probes before version 7 didn't write a group's features at all, and
    // nothing else in the dump says what they were.
    if (entry.isGroup && (probe.version ?? 0) < 7)
      report.push(
        `${entry.name}: the features in this timeline group aren't in the dump, which a probe before version 7 couldn't read`,
      );
    if (entry.isSuppressed || entry.isGroup) continue;
    const k = kind(entry.entityType);
    const before = new Set(bodies);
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
      );
      sketchTexts.set(step.name, step.texts);
      steps.push(Object.assign(step, tag));
    } else if (k === "ExtrudeFeature")
      planned = [
        extrudeStep(
          entry,
          bodies,
          sketchTransforms,
          sketchTexts,
          here,
          report,
          sketchLevels,
        ),
      ];
    else if (k === "LoftFeature") planned = [loftStep(entry, bodies, report)];
    else if (k === "RevolveFeature")
      planned = [
        revolveStep(entry, bodies, sketchTransforms, sketchLevels, report),
      ];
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
      planned = [combineStep(entry, bodies, report)];
    else if (k === "CopyPasteBody") planned = [copyStep(entry, bodies, report)];
    else if (k === "OffsetFacesFeature")
      planned = [offsetFacesStep(entry, bodies, here, report)];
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
      if (s.kind === "pattern") patterns.set(s.bodyName ?? s.name, s.copies);
      if (s.kind === "revolve") addAxisLine(s, steps, sketchCurves);
      steps.push(Object.assign(s, tag));
    }
  }
  // Last, so a canvas also reaches the sketches drawn after it; insertions
  // go from the back so earlier positions stay put.
  for (const c of canvases.reverse())
    placeCanvas(c, steps, sketchWorld, toScene, report);
  const finished = steps.map((s) => ({ ...s, ...stepIO(s) }));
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
  const components = planComponents(probe, toScene, bodies, builtIn, report);
  return {
    variables,
    steps: finished,
    components,
    report,
    bodyCentres,
    bodyVolumes,
    // Fusion's name for each name made unique, for the items to show.
    names: unique.names,
  };
}
