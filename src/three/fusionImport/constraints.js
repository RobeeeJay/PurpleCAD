// Fusion sketch constraints and dimensions as PurpleCAD ones, where the
// PurpleCAD solver has a match.
//
// The sketch has already been placed at Fusion's solved values, so these do
// not position anything: they keep it that way when a variable changes.  A
// mapping that the solver cannot hold at those values is dropped whole, so a
// wrong one can never move geometry that matched Fusion.

import { constraintResidual, solveConstraints } from "../sketchSolver.js";
import { applyDerivedShapes } from "../sketchDerived.js";
import { variablesToMap } from "../../utils/formulas.js";
import {
  angleFormula,
  formulaEvaluates,
  lengthFormula,
} from "./expressions.js";

const kind = (type) =>
  String(type ?? "")
    .split("::")
    .pop();

// adsk.fusion.DimensionOrientations
const ALIGNED = 0;
export const HORIZONTAL = 1;
export const VERTICAL = 2;

// How far the solver may move anything at Fusion's own values: 0.1 um.
const HOLD_TOLERANCE = 1e-5;
// How far an angle dimension may be off the sketch, in radians, to say which
// of the two angles at a crossing Fusion measured.
const ANGLE_TOLERANCE = 1e-6;

// A dimension's value as a formula: the variable it owns, when another
// expression named it and the plan made one, else its expression, else its
// value (Fusion's internal cm or radians, times `scale`).  An expression
// naming a parameter that was left out would evaluate to nothing, and the
// dimension would hold 0 or nothing at all, so that one takes its value too.
function formulaOf(param, names, values, convert, scale) {
  if (names.has(param?.name)) return param.name;
  const f = convert(param?.expression);
  return f != null && formulaEvaluates(f, values)
    ? f
    : String(Number((param.value * scale).toPrecision(12)));
}

// Fusion's symmetry constraint pairs single points about a line; PurpleCAD's
// mirror makes a whole shape the reflection of another.  Two curves of one
// kind whose every end is paired with an end of the other, about the same
// line, are a mirror pair, and the later one becomes the copy.  Returns
// copy curve index -> { source, axis }, as indices into sketch.curves.
export function symmetricCurves(sketch) {
  const curveAt = new Map(sketch.curves.map((c, i) => [c.token, i]));
  const ends = new Map(); // point token -> [{ curve, end }]
  const endCount = sketch.curves.map((c, i) => {
    const k = kind(c.type);
    const pts = k.endsWith("Spline")
      ? [c.fitPoints?.[0], c.fitPoints?.at(-1)]
      : k === "SketchCircle"
        ? [c.center]
        : [c.start, c.end];
    pts.forEach((p, end) => {
      if (!p?.token) return;
      if (!ends.has(p.token)) ends.set(p.token, []);
      ends.get(p.token).push({ curve: i, end });
    });
    return pts.filter((p) => p?.token).length;
  });
  const linked = new Map(); // "source>copy@axis" -> paired ends of each
  const pairedEnds = (source, copy, axis) => {
    const key = `${source}>${copy}@${axis}`;
    if (!linked.has(key)) linked.set(key, { src: new Set(), cp: new Set() });
    return linked.get(key);
  };
  for (const c of sketch.constraints) {
    if (kind(c.type) !== "SymmetryConstraint") continue;
    const axis = curveAt.get(c.symmetryLine?.entityToken);
    if (axis == null) continue;
    // Fusion can also name the two curves themselves, which pairs every end.
    const one = curveAt.get(c.entityOne?.entityToken);
    const two = curveAt.get(c.entityTwo?.entityToken);
    if (one != null && two != null) {
      if (one === two || one === axis || two === axis) continue;
      const [source, copy] = one < two ? [one, two] : [two, one];
      const got = pairedEnds(source, copy, axis);
      for (let e = 0; e < endCount[source]; e++) got.src.add(e);
      for (let e = 0; e < endCount[copy]; e++) got.cp.add(e);
      continue;
    }
    for (const a of ends.get(c.entityOne?.entityToken) ?? [])
      for (const b of ends.get(c.entityTwo?.entityToken) ?? []) {
        if (a.curve === b.curve || a.curve === axis || b.curve === axis)
          continue;
        const [src, cp] = a.curve < b.curve ? [a, b] : [b, a];
        const got = pairedEnds(src.curve, cp.curve, axis);
        got.src.add(src.end);
        got.cp.add(cp.end);
      }
  }
  const pairs = new Map();
  for (const [key, got] of linked) {
    const [source, copy, axis] = key.split(/[>@]/).map(Number);
    if (
      kind(sketch.curves[source].type) === kind(sketch.curves[copy].type) &&
      endCount[source] > 0 &&
      got.src.size === endCount[source] &&
      got.cp.size === endCount[copy] &&
      !pairs.has(copy) &&
      !pairs.has(source) // a copy of a copy would need its source settled first
    )
      pairs.set(copy, { source, axis });
  }
  return pairs;
}

// Fusion's fitted splines have a tangent handle at each fit point: a line
// with its middle on the point, which the dump never lists among the
// sketch's curves, so all it has of one is the token a constraint names it
// by, and its two ends as loose points either side of the fit point.
// PurpleCAD's splines are chains of beziers with no handles, so a constraint
// on one has nothing to hold.  Returns the handle lines' tokens, and each
// handle end's token -> the index of its spline in sketch.curves.
export function splineHandles(sketch) {
  const curves = new Set(sketch.curves.map((c) => c.token));
  const fits = sketch.curves.flatMap((c, curve) =>
    (c.fitPoints ?? []).map((p) => ({ curve, p })),
  );
  const fitTokens = new Set(fits.map((f) => f.p.token));
  const lines = new Set();
  for (const c of sketch.constraints)
    if (
      kind(c.type) === "MidPointConstraint" &&
      fitTokens.has(c.point?.entityToken) &&
      !curves.has(c.midPointCurve?.entityToken)
    )
      lines.add(c.midPointCurve.entityToken);
  const owned = new Set(
    sketch.curves
      .flatMap((c) => [c.start, c.end, c.center, ...(c.fitPoints ?? [])])
      .map((p) => p?.token),
  );
  const loose = (sketch.points ?? [])
    .slice(1)
    .filter((p) => !owned.has(p.token));
  const ends = new Map();
  for (const a of loose)
    for (const { curve, p } of fits) {
      const x = 2 * p.xyz[0] - a.xyz[0];
      const y = 2 * p.xyz[1] - a.xyz[1];
      if (
        loose.some(
          (b) =>
            b !== a && Math.hypot(b.xyz[0] - x, b.xyz[1] - y) <= HOLD_TOLERANCE,
        )
      )
        ends.set(a.token, curve);
    }
  return { lines, ends };
}

// Fusion's circular pattern constraint copies curves round a point, and
// PurpleCAD's circular pattern spreads `count` copies evenly round a whole
// turn.  So a Fusion pattern maps when its step goes into a turn a whole
// number of times: 3 over 360 degrees, or 3 over 180, which is steps of 90 --
// the copies 1 and 2 of a count of 4.  Returns copy curve index -> { source,
// index, count, center, token }; the planner checks each copy lies where the
// turn puts it.  Fusion lists the copies a whole set at a time, in the order
// of the curves they copy (both sample patterns do).
export function patternCopies(sketch) {
  const curveAt = new Map(sketch.curves.map((c, i) => [c.token, i]));
  const copies = new Map();
  for (const c of sketch.constraints) {
    if (kind(c.type) !== "CircularPatternConstraint") continue;
    const quantity = Math.round(c.quantity?.value);
    const total = c.totalAngle?.value;
    if (!(quantity >= 2) || !(total > 0) || c.isSymmetric) continue;
    if (c.isSuppressed?.some(Boolean)) continue;
    const step =
      total >= 2 * Math.PI - 1e-9
        ? (2 * Math.PI) / quantity
        : total / (quantity - 1);
    const count = Math.round((2 * Math.PI) / step);
    if (Math.abs(count * step - 2 * Math.PI) > 1e-9) continue;
    const at = (refs) => (refs ?? []).map((r) => curveAt.get(r.entityToken));
    const sources = at(c.entities);
    const created = at(c.createdEntities);
    if (
      created.length !== sources.length * (quantity - 1) ||
      [...sources, ...created].some((i) => i == null)
    )
      continue;
    created.forEach((copy, n) =>
      copies.set(copy, {
        source: sources[n % sources.length],
        index: Math.floor(n / sources.length) + 1,
        count,
        center: c.centerPoint?.entityToken,
        token: c.entityToken,
      }),
    );
  }
  return copies;
}

// `index` is what the planner recorded while turning curves into shapes:
//   points: Fusion point token -> [{ shapeIdx, key }] (every shape end on it)
//   curves: Fusion curve token -> { shapeIdx, type }  (splines are absent)
// `mirrors` are the mirror constraints for curves built as reflections, and
// `mirrored` those curves and every Fusion point on them.
export function mapConstraints(
  sketch,
  shapes,
  index,
  variables,
  {
    mirrors = [],
    mirrored = new Set(),
    patterns = [],
    patterned = new Set(),
    polygons = new Map(),
    originAxes = new Map(),
  } = {},
) {
  const out = [];
  const dropped = new Map();
  // Left out because they hold spline tangent handles: reported apart, since
  // the spline still has exactly Fusion's shape.
  const onHandles = new Map();
  const handles = splineHandles(sketch);
  const pairs = symmetricCurves(sketch);
  const curveAt = new Map(sketch.curves.map((c, i) => [c.token, i]));
  // Two handle ends held symmetric, about the line one of their splines is
  // mirrored in to make the other: the mirror copies the spline's shape, and
  // its tangents with it, so the handles stay symmetric without the
  // constraint.  On the stand and the label cog all eight are this.
  const mirroredHandles = (c) => {
    const a = handles.ends.get(c.entityOne?.entityToken);
    const b = handles.ends.get(c.entityTwo?.entityToken);
    if (a == null || b == null) return false;
    const pair = pairs.get(Math.max(a, b));
    return (
      pair?.source === Math.min(a, b) &&
      pair.axis === curveAt.get(c.symmetryLine?.entityToken) &&
      mirrored.has(sketch.curves[Math.max(a, b)].token)
    );
  };
  const onHandle = (c) =>
    Object.values(c).some(
      (v) =>
        handles.lines.has(v?.entityToken) ||
        (kind(c.type) === "SymmetryConstraint" &&
          handles.ends.has(v?.entityToken)),
    );
  const names = new Set(variables.map((v) => v.name));
  const values = variablesToMap(variables);
  const length = (param) => formulaOf(param, names, values, lengthFormula, 10);
  const angle = (param) =>
    formulaOf(param, names, values, angleFormula, 180 / Math.PI);
  // Values of dimensions held without a Fusion parameter, for the report.
  const unnamed = [];
  const drop = (c) =>
    dropped.set(kind(c.type), (dropped.get(kind(c.type)) ?? 0) + 1);
  // A mirror copy is the reflection and nothing else: a constraint on it
  // would fight the mirror, and a coincident to it could pull the original
  // toward the copy's old place before the copy is re-reflected.
  const copies = new Set([...mirrors, ...patterns].map((m) => m.shapeIdx));
  const onCopy = (m) =>
    [
      m.shapeIdx,
      m.shapeAIdx,
      m.shapeBIdx,
      m.pointShapeIdx,
      m.targetShapeIdx,
      m.lineShapeIdx,
    ].some((i) => copies.has(i));
  const point = (ref) =>
    index.points.get(ref?.entityToken)?.find((e) => !copies.has(e.shapeIdx));
  const curve = (ref) => index.curves.get(ref?.entityToken);
  const line = (ref) => {
    const c = curve(ref);
    return c?.type === "line" ? c : null;
  };
  const round = (ref) => {
    const c = curve(ref);
    return c && (c.type === "circle" || c.type === "arc") ? c : null;
  };
  // Fusion lists a sketch's origin point first (it does in every sketch of
  // the sample designs).  A curve point held on it is held on PurpleCAD's
  // origin, which is the same place: shapes keep Fusion's sketch coordinates.
  const origin = sketch.points?.[0]?.token;
  const onOrigin = (p) => {
    const at = p && shapeEnd(shapes[p.shapeIdx], p.key);
    return at && Math.hypot(at.x, at.y) <= HOLD_TOLERANCE
      ? { type: "atOrigin", pointShapeIdx: p.shapeIdx, pointKey: p.key }
      : null;
  };
  // Fusion offsets, as PurpleCAD's: one offset constraint per child curve, in
  // one group sharing the dimension's formula.  Fusion lists the parents and
  // children in the same order (every offset in the sample designs does), and
  // each pair is checked against the geometry anyway, which also says which
  // side it went: Fusion's distance is one sign for the whole offset, but a
  // chain's lines run either way, so a pair's side is relative to its line.
  let offsetGroups = 0;
  const offsetsMapped = new Set();
  const offsetOf = (c) => {
    const dim = sketch.dimensions.find(
      (d) => d.offsetConstraint?.entityToken === c.entityToken,
    );
    const param = dim?.parameter ?? { value: c.distance };
    const parents = c.parentCurves ?? [];
    const children = c.childCurves ?? [];
    if (!parents.length || parents.length !== children.length) return null;
    if (!(Math.abs(param.value) > 0)) return null;
    const group = ++offsetGroups;
    const pairs = [];
    for (let k = 0; k < children.length; k++) {
      const o = curve(parents[k]);
      const n = curve(children[k]);
      if (!o || !n || o.type !== n.type) return null;
      const side = offsetSide(
        shapes[o.shapeIdx],
        shapes[n.shapeIdx],
        Math.abs(param.value),
      );
      if (!side) return null;
      pairs.push({
        type: "offset",
        shapeIdx: n.shapeIdx,
        origIdx: o.shapeIdx,
        distance: length(param),
        offsetGroup: group,
        ...(side !== Math.sign(param.value) && { sideSign: -1 }),
      });
    }
    return pairs;
  };

  // Lines that meet in Fusion share ONE sketch point and need no constraint
  // to stay joined; PurpleCAD's shapes each own their ends, so every shared
  // point becomes a chain of coincidents.
  for (const all of index.points.values()) {
    const ends = all.filter((e) => !copies.has(e.shapeIdx));
    for (let i = 1; i < ends.length; i++)
      out.push({
        type: "coincident",
        shapeAIdx: ends[0].shapeIdx,
        pointA: ends[0].key,
        shapeBIdx: ends[i].shapeIdx,
        pointB: ends[i].key,
      });
  }

  for (const c of sketch.constraints) {
    const k = kind(c.type);
    let mapped = null;
    // Held by the mirror or pattern the planner built for it.
    if (
      k === "SymmetryConstraint" &&
      (mirrored.has(c.entityOne?.entityToken) ||
        mirrored.has(c.entityTwo?.entityToken))
    )
      continue;
    if (k === "CircularPatternConstraint" && patterned.has(c.entityToken))
      continue;
    if (k === "SymmetryConstraint" && mirroredHandles(c)) continue;
    if (onHandle(c)) {
      onHandles.set(k, (onHandles.get(k) ?? 0) + 1);
      continue;
    }
    if (k === "HorizontalConstraint" || k === "VerticalConstraint") {
      const l = line(c.line);
      if (l)
        mapped = {
          type: k === "HorizontalConstraint" ? "horizontal" : "vertical",
          shapeIdx: l.shapeIdx,
        };
    } else if (
      k === "ParallelConstraint" ||
      k === "CollinearConstraint" ||
      k === "PerpendicularConstraint"
    ) {
      const a = line(c.lineOne);
      const b = line(c.lineTwo);
      if (a && b)
        mapped =
          k === "PerpendicularConstraint"
            ? {
                type: "lineAngle",
                shapeAIdx: a.shapeIdx,
                shapeBIdx: b.shapeIdx,
                angle: 90,
              }
            : {
                type: k === "ParallelConstraint" ? "parallel" : "colinear",
                shapeAIdx: a.shapeIdx,
                shapeBIdx: b.shapeIdx,
              };
    } else if (k === "TangentConstraint" || k === "EqualConstraint") {
      const a = curve(c.curveOne);
      const b = curve(c.curveTwo);
      if (a && b)
        mapped = {
          type: k === "TangentConstraint" ? "tangent" : "equal",
          shapeAIdx: a.shapeIdx,
          shapeBIdx: b.shapeIdx,
        };
    } else if (k === "ConcentricConstraint") {
      const a = round(c.entityOne);
      const b = round(c.entityTwo);
      if (a && b)
        mapped = {
          type: "coincident",
          shapeAIdx: a.shapeIdx,
          pointA: "center",
          shapeBIdx: b.shapeIdx,
          pointB: "center",
        };
    } else if (k === "MidPointConstraint") {
      const p = point(c.point);
      const target = curve(c.midPointCurve);
      if (p && target && (target.type === "line" || target.type === "arc"))
        mapped = {
          type: "midpoint",
          pointShapeIdx: p.shapeIdx,
          pointKey: p.key,
          targetShapeIdx: target.shapeIdx,
        };
    } else if (k === "CoincidentConstraint") {
      const p = point(c.point);
      const onPoint = point(c.entity);
      const onLine = line(c.entity);
      if (p && onPoint)
        mapped = {
          type: "coincident",
          shapeAIdx: p.shapeIdx,
          pointA: p.key,
          shapeBIdx: onPoint.shapeIdx,
          pointB: onPoint.key,
        };
      else if (origin && c.entity?.entityToken === origin) mapped = onOrigin(p);
      else if (origin && c.point?.entityToken === origin)
        mapped = onOrigin(onPoint);
      else if (p && (onLine || round(c.entity)))
        mapped = {
          type: "onLine",
          pointShapeIdx: p.shapeIdx,
          pointKey: p.key,
          lineShapeIdx: (onLine ?? round(c.entity)).shapeIdx,
        };
    } else if (k === "SymmetryConstraint") {
      // A point on the symmetry line is its own reflection, so a point held
      // symmetric to one of that line's own ends is on it: the glow worm
      // holder has a construction line drawn over another and held
      // symmetric to it about itself.
      const axis = sketch.curves.find(
        (x) => x.token === c.symmetryLine?.entityToken,
      );
      const ends = [axis?.start?.token, axis?.end?.token];
      const p = point(c.entityOne);
      const q = point(c.entityTwo);
      if (
        kind(axis?.type) === "SketchLine" &&
        p &&
        q &&
        (ends.includes(c.entityOne.entityToken) ||
          ends.includes(c.entityTwo.entityToken))
      )
        mapped = {
          type: "coincident",
          shapeAIdx: p.shapeIdx,
          pointA: p.key,
          shapeBIdx: q.shapeIdx,
          pointB: q.key,
        };
    } else if (k === "OffsetConstraint") mapped = offsetOf(c);
    else if (k === "PolygonConstraint" && polygons.has(c.entityToken)) {
      // Every corner on the planner's circle, and every side as long as the
      // next: regular, and free to grow, turn and move as Fusion's is.
      const circle = polygons.get(c.entityToken);
      const sides = c.lines.map((r) => line(r).shapeIdx);
      // A corner only a mirror copy has is no corner here.
      const corners = c.points.map(point);
      if (corners.every(Boolean))
        mapped = [
          ...corners.map((p) => ({
            type: "onLine",
            pointShapeIdx: p.shapeIdx,
            pointKey: p.key,
            lineShapeIdx: circle,
          })),
          ...sides.slice(1).map((s, k) => ({
            type: "equal",
            shapeAIdx: sides[k],
            shapeBIdx: s,
          })),
        ];
    }
    const all = [].concat(mapped ?? []);
    if (all.length && !all.some(onCopy)) {
      out.push(...all);
      if (k === "OffsetConstraint") offsetsMapped.add(c.entityToken);
    } else drop(c);
  }

  for (const d of sketch.dimensions) {
    const k = kind(d.type);
    let mapped = null;
    if (d.isDriving === false) continue;
    // Its value went into the offset constraints above.
    if (offsetsMapped.has(d.offsetConstraint?.entityToken)) continue;
    // Fusion can report a driving dimension with no parameter: the edging
    // stake's two wall thicknesses move their lines when edited in Fusion,
    // yet no parameter exists for them there either.  The dimension's own
    // value holds it instead, as a number.
    const param =
      d.parameter ?? (Number.isFinite(d.value) ? { value: d.value } : null);
    if (!param) {
      drop(d);
      continue;
    }
    if (originAxes.has(d.entityToken)) {
      // Measured along one axis from the origin: the distance from the
      // planner's line through the origin along the other axis.
      const helper = originAxes.get(d.entityToken);
      const p = point(
        d.entityOne?.entityToken === origin ? d.entityTwo : d.entityOne,
      );
      if (p)
        mapped = [
          { type: "atOrigin", pointShapeIdx: helper, pointKey: "start" },
          {
            type: d.orientation === VERTICAL ? "horizontal" : "vertical",
            shapeIdx: helper,
          },
          {
            type: "pointLineDistance",
            pointShapeIdx: p.shapeIdx,
            pointKey: p.key,
            lineShapeIdx: helper,
            distance: length(param),
          },
        ];
    } else if (k === "SketchLinearDimension") {
      const a = point(d.entityOne);
      const b = point(d.entityTwo);
      // Horizontal and vertical dimensions measure one axis; PurpleCAD's is
      // the straight distance, which is the same only when the other axis
      // doesn't differ.
      const pa = a && shapeEnd(shapes[a.shapeIdx], a.key);
      const pb = b && shapeEnd(shapes[b.shapeIdx], b.key);
      const along =
        d.orientation === ALIGNED ||
        (pa &&
          pb &&
          ((d.orientation === HORIZONTAL && Math.abs(pa.y - pb.y) < 1e-9) ||
            (d.orientation === VERTICAL && Math.abs(pa.x - pb.x) < 1e-9)));
      if (a && b && along)
        mapped = {
          type: "distance",
          shapeAIdx: a.shapeIdx,
          pointA: a.key,
          shapeBIdx: b.shapeIdx,
          pointB: b.key,
          distance: length(param),
        };
    } else if (
      k === "SketchDiameterDimension" ||
      k === "SketchRadialDimension"
    ) {
      const r = round(d.entity);
      if (r) {
        const f = length(param);
        mapped = {
          type: "distance",
          shapeAIdx: r.shapeIdx,
          pointA: "center",
          shapeBIdx: r.shapeIdx,
          pointB: "edge",
          distance: k === "SketchDiameterDimension" ? `(${f}) / 2` : f,
        };
      }
    } else if (k === "SketchOffsetDimension") {
      const l = line(d.line);
      const other = line(d.entityTwo);
      const p = other
        ? { shapeIdx: other.shapeIdx, key: "start" }
        : point(d.entityTwo);
      if (l && p)
        mapped = {
          type: "pointLineDistance",
          pointShapeIdx: p.shapeIdx,
          pointKey: p.key,
          lineShapeIdx: l.shapeIdx,
          distance: length(param),
        };
    } else if (k === "SketchConcentricCircleDimension") {
      // The gap between two concentric circles: PurpleCAD's offset of the
      // smaller by the gap, which holds them concentric as well.
      const one = round(d.circleOne);
      const two = round(d.circleTwo);
      if (one && two) {
        const [o, n] =
          shapes[one.shapeIdx].r <= shapes[two.shapeIdx].r
            ? [one, two]
            : [two, one];
        if (
          offsetSide(shapes[o.shapeIdx], shapes[n.shapeIdx], param.value) === 1
        )
          mapped = {
            type: "offset",
            shapeIdx: n.shapeIdx,
            origIdx: o.shapeIdx,
            distance: length(param),
            offsetGroup: ++offsetGroups,
          };
      }
    } else if (k === "SketchAngularDimension") {
      const a = line(d.lineOne);
      const b = line(d.lineTwo);
      // Fusion measures one of the two angles where the lines cross, and
      // PurpleCAD's `sense` picks which: the angle between the lines as they
      // run, or the one beside it.  The sense whose angle the sketch already
      // has is the one Fusion measured.  0 and 180 are parallel, which the
      // angle dimension refuses.
      const deg = (param.value * 180) / Math.PI;
      if (a && b && deg > 0 && deg < 180)
        mapped = [1, -1]
          .map((sense) => ({
            type: "angleDimension",
            shapeAIdx: a.shapeIdx,
            shapeBIdx: b.shapeIdx,
            sense,
            angle: angle(param),
          }))
          .find(
            (c) => constraintResidual(shapes, c, values) <= ANGLE_TOLERANCE,
          );
    }
    const all = [].concat(mapped ?? []);
    if (all.length && !all.some(onCopy)) {
      out.push(...all);
      if (!d.parameter)
        unnamed.push(
          all[0].type === "angleDimension"
            ? `${all[0].angle} degrees`
            : `${length(param)} mm`,
        );
    } else drop(d);
  }
  out.push(...mirrors, ...patterns);

  // Held at Fusion's values, or not kept at all.
  const res = solveConstraints(shapes, out, { variables: values });
  // The copies follow their originals after the solve, as in the store.
  const moved = res.ok
    ? largestMove(shapes, applyDerivedShapes(res.shapes, out))
    : Infinity;
  const held = res.ok && moved <= HOLD_TOLERANCE;
  return {
    constraints: held ? out : [],
    carried: held ? out.length : 0,
    dropped,
    onHandles,
    unnamed: held ? unnamed : [],
    rejected: held
      ? null
      : res.ok
        ? `they moved the sketch ${(moved * 10).toExponential(1)} mm`
        : "the solver couldn't satisfy them",
  };
}

// Which side curve `n` is offset from curve `o`, by `d` (positive): +1 or -1
// in the sense PurpleCAD's offset constraint measures it (a larger radius; the
// right of a line, as it runs), or 0 when `n` isn't `o` offset by `d`.
function offsetSide(o, n, d) {
  const near = (a, b) => Math.abs(a - b) <= HOLD_TOLERANCE;
  if (o.type === "circle" || o.type === "arc") {
    if (!near(o.cx, n.cx) || !near(o.cy, n.cy)) return 0;
    if (!near(Math.abs(n.r - o.r), d)) return 0;
    // An arc's offset keeps its angles, which the constraint holds too.
    if (
      o.type === "arc" &&
      (Math.abs(n.startAngle - o.startAngle) > 1e-9 ||
        Math.abs(n.endAngle - o.endAngle) > 1e-9)
    )
      return 0;
    return Math.sign(n.r - o.r);
  }
  if (o.type !== "line") return 0;
  const odx = o.x2 - o.x1;
  const ody = o.y2 - o.y1;
  const ol = Math.hypot(odx, ody);
  const ndx = n.x2 - n.x1;
  const ndy = n.y2 - n.y1;
  const nl = Math.hypot(ndx, ndy);
  if (ol < 1e-12 || nl < 1e-12) return 0;
  if (Math.abs((ndx * ody - ndy * odx) / (nl * ol)) > 1e-9) return 0;
  const s = ((n.x1 - o.x1) * ody - (n.y1 - o.y1) * odx) / ol;
  return near(Math.abs(s), d) ? Math.sign(s) : 0;
}

export function shapeEnd(s, key) {
  if (!s) return null;
  if (s.type === "point") return { x: s.x, y: s.y };
  if (s.type === "line")
    return key === "start" ? { x: s.x1, y: s.y1 } : { x: s.x2, y: s.y2 };
  if (s.type === "bezier") return key === "p0" ? s.p0 : s.p3;
  if (s.type === "arc" && key !== "center") {
    const a = key === "start" ? s.startAngle : s.endAngle;
    return { x: s.cx + Math.cos(a) * s.r, y: s.cy + Math.sin(a) * s.r };
  }
  return { x: s.cx, y: s.cy };
}

function largestMove(before, after) {
  let worst = 0;
  const compare = (a, b) => {
    if (typeof a === "number" && typeof b === "number")
      worst = Math.max(worst, Math.abs(a - b));
    // A bezier's points, which the solver moves too.
    else if (a?.x !== undefined && b?.x !== undefined) {
      compare(a.x, b.x);
      compare(a.y, b.y);
    }
  };
  before.forEach((s, i) => {
    for (const key of Object.keys(s)) compare(s[key], after[i]?.[key]);
  });
  return worst;
}
