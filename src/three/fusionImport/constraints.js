// Fusion sketch constraints and dimensions as PurpleCAD ones, where the
// PurpleCAD solver has a match.
//
// The sketch has already been placed at Fusion's solved values, so these do
// not position anything: they keep it that way when a variable changes.  A
// mapping that the solver cannot hold at those values is dropped whole, so a
// wrong one can never move geometry that matched Fusion.

import { solveConstraints } from "../sketchSolver.js";
import { variablesToMap } from "../../utils/formulas.js";
import { lengthFormula } from "./expressions.js";

const kind = (type) =>
  String(type ?? "")
    .split("::")
    .pop();

// adsk.fusion.DimensionOrientations
const ALIGNED = 0;
const HORIZONTAL = 1;
const VERTICAL = 2;

// How far the solver may move anything at Fusion's own values: 0.1 um.
const HOLD_TOLERANCE = 1e-5;

const formulaOf = (param) =>
  lengthFormula(param?.expression) ??
  String(Number((param.value * 10).toPrecision(12)));

// `index` is what the planner recorded while turning curves into shapes:
//   points: Fusion point token -> [{ shapeIdx, key }] (every shape end on it)
//   curves: Fusion curve token -> { shapeIdx, type }  (splines are absent)
export function mapConstraints(sketch, shapes, index, variables) {
  const out = [];
  const dropped = new Map();
  const drop = (c) =>
    dropped.set(kind(c.type), (dropped.get(kind(c.type)) ?? 0) + 1);
  const point = (ref) => index.points.get(ref?.entityToken)?.[0];
  const curve = (ref) => index.curves.get(ref?.entityToken);
  const line = (ref) => {
    const c = curve(ref);
    return c?.type === "line" ? c : null;
  };
  const round = (ref) => {
    const c = curve(ref);
    return c && (c.type === "circle" || c.type === "arc") ? c : null;
  };

  // Lines that meet in Fusion share ONE sketch point and need no constraint
  // to stay joined; PurpleCAD's shapes each own their ends, so every shared
  // point becomes a chain of coincidents.
  for (const ends of index.points.values())
    for (let i = 1; i < ends.length; i++)
      out.push({
        type: "coincident",
        shapeAIdx: ends[0].shapeIdx,
        pointA: ends[0].key,
        shapeBIdx: ends[i].shapeIdx,
        pointB: ends[i].key,
      });

  for (const c of sketch.constraints) {
    const k = kind(c.type);
    let mapped = null;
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
      else if (p && onLine)
        mapped = {
          type: "onLine",
          pointShapeIdx: p.shapeIdx,
          pointKey: p.key,
          lineShapeIdx: onLine.shapeIdx,
        };
    }
    if (mapped) out.push(mapped);
    else drop(c);
  }

  for (const d of sketch.dimensions) {
    const k = kind(d.type);
    let mapped = null;
    if (d.isDriving === false) continue;
    if (k === "SketchLinearDimension") {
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
          distance: formulaOf(d.parameter),
        };
    } else if (
      k === "SketchDiameterDimension" ||
      k === "SketchRadialDimension"
    ) {
      const r = round(d.entity);
      if (r) {
        const f = formulaOf(d.parameter);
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
          distance: formulaOf(d.parameter),
        };
    }
    if (mapped) out.push(mapped);
    else drop(d);
  }

  // Held at Fusion's values, or not kept at all.
  const res = solveConstraints(shapes, out, {
    variables: variablesToMap(variables),
  });
  const moved = res.ok ? largestMove(shapes, res.shapes) : Infinity;
  const held = res.ok && moved <= HOLD_TOLERANCE;
  return {
    constraints: held ? out : [],
    carried: held ? out.length : 0,
    dropped,
    rejected: held
      ? null
      : res.ok
        ? `they moved the sketch ${(moved * 10).toExponential(1)} mm`
        : "the solver couldn't satisfy them",
  };
}

function shapeEnd(s, key) {
  if (!s) return null;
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
  before.forEach((s, i) => {
    for (const key of Object.keys(s)) {
      const a = s[key];
      const b = after[i]?.[key];
      if (typeof a === "number" && typeof b === "number")
        worst = Math.max(worst, Math.abs(a - b));
    }
  });
  return worst;
}
