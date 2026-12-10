import { getShapePoint } from "./sceneObjects.js";
import {
  shapeMidpoint,
  shapeSetCentre,
  sharpLineExtra,
  isOnCurveTarget,
} from "./sketchGeometry.js";
import { resolveConstraintDistance, resolveValue } from "./geometryParams.js";

// True only if EVERY constraint holds in `shapes` (within tolerance).  Used to
// validate a proposed transformation: resolve the constraints, then check the
// result — if any constraint is broken the caller rejects the change rather
// than committing distorted geometry.
export function allConstraintsSatisfied(shapes, constraints, variables = null) {
  const POS_TOL = 1e-3; // scene units
  const ANG_TOL = 0.05 * (Math.PI / 180); // radians (~0.05°)
  for (const c of constraints || []) {
    if (c.type === "coincident") {
      const a = getShapePoint(shapes[c.shapeAIdx], c.pointA);
      const b = getShapePoint(shapes[c.shapeBIdx], c.pointB);
      if (!a || !b || Math.hypot(a.x - b.x, a.y - b.y) > POS_TOL) return false;
    } else if (c.type === "atOrigin") {
      const p = getShapePoint(shapes[c.pointShapeIdx], c.pointKey);
      if (!p || Math.hypot(p.x, p.y) > POS_TOL) return false;
    } else if (c.type === "distance") {
      const target = resolveConstraintDistance(c, variables);
      if (!(target > 0)) continue;
      const a = getShapePoint(shapes[c.shapeAIdx], c.pointA);
      const b = getShapePoint(shapes[c.shapeBIdx], c.pointB);
      if (!a || !b) return false;
      const meas = Math.hypot(a.x - b.x, a.y - b.y) + sharpLineExtra(shapes, c);
      if (Math.abs(meas - target) > POS_TOL) return false;
    } else if (c.type === "horizontal") {
      const s = shapes[c.shapeIdx];
      if (!s || s.type !== "line" || Math.abs(s.y1 - s.y2) > POS_TOL)
        return false;
    } else if (c.type === "vertical") {
      const s = shapes[c.shapeIdx];
      if (!s || s.type !== "line" || Math.abs(s.x1 - s.x2) > POS_TOL)
        return false;
    } else if (c.type === "onLine") {
      const line = shapes[c.lineShapeIdx];
      const p = getShapePoint(shapes[c.pointShapeIdx], c.pointKey);
      if (!isOnCurveTarget(line) || !p) return false;
      if (line.type !== "line") {
        const off = Math.hypot(p.x - line.cx, p.y - line.cy) - line.r;
        if (Math.abs(off) > POS_TOL) return false;
        continue;
      }
      const dx = line.x2 - line.x1,
        dy = line.y2 - line.y1;
      const len = Math.hypot(dx, dy);
      if (len < 1e-9) return false;
      // Perpendicular distance to the infinite line.
      const d = Math.abs((p.x - line.x1) * dy - (p.y - line.y1) * dx) / len;
      if (d > POS_TOL) return false;
    } else if (c.type === "pointLineDistance") {
      const target = resolveConstraintDistance(c, variables);
      if (!(target > 0)) continue;
      const line = shapes[c.lineShapeIdx];
      const p = getShapePoint(shapes[c.pointShapeIdx], c.pointKey ?? "point");
      if (!line || line.type !== "line" || !p) return false;
      const dx = line.x2 - line.x1,
        dy = line.y2 - line.y1;
      const len = Math.hypot(dx, dy);
      if (len < 1e-9) return false;
      const d = Math.abs((p.x - line.x1) * dy - (p.y - line.y1) * dx) / len;
      if (Math.abs(d - target) > POS_TOL) return false;
    } else if (c.type === "centre") {
      const a = shapeSetCentre(shapes, c.shapesA);
      const b = shapeSetCentre(shapes, c.shapesB);
      if (!a || !b) return false;
      const ox = resolveValue(c.offsetX, 0, variables);
      const oy = resolveValue(c.offsetY, 0, variables);
      if (Math.hypot(a.x - b.x - ox, a.y - b.y - oy) > POS_TOL) return false;
    } else if (c.type === "midpoint") {
      const p = getShapePoint(shapes[c.pointShapeIdx], c.pointKey ?? "point");
      const m = shapeMidpoint(shapes[c.targetShapeIdx]);
      if (!p || !m || Math.hypot(p.x - m.x, p.y - m.y) > POS_TOL) return false;
    } else if (c.type === "angle") {
      const target =
        typeof c.angle === "number" ? c.angle : parseFloat(c.angle);
      if (!Number.isFinite(target)) continue;
      const sA = shapes[c.shapeAIdx],
        sB = shapes[c.shapeBIdx];
      if (!sA || sA.type !== "line" || !sB || sB.type !== "line") return false;
      const P = getShapePoint(sA, c.pointA);
      const oA = getShapePoint(sA, c.pointA === "start" ? "end" : "start");
      const oB = getShapePoint(sB, c.pointB === "start" ? "end" : "start");
      if (!P || !oA || !oB) return false;
      const fa = Math.atan2(oA.y - P.y, oA.x - P.x);
      const fb = Math.atan2(oB.y - P.y, oB.x - P.x);
      let d = Math.abs(fb - fa);
      while (d > Math.PI) d = Math.abs(d - 2 * Math.PI);
      if (Math.abs(d - (target * Math.PI) / 180) > ANG_TOL) return false;
    }
  }
  return true;
}

// The axis a line is nearer: horizontal when it runs more across than up.
export function nearestAxis(line) {
  return Math.abs(line.x2 - line.x1) >= Math.abs(line.y2 - line.y1)
    ? "horizontal"
    : "vertical";
}

// Lines that are exactly level or upright when they are added to a sketch get
// the matching constraint, so they stay that way when what they join moves.
// Drawing already snaps a near-level line onto its axis; this covers every
// other way a line arrives -- pasted, placed from an SVG, or drawn between two
// existing points that happen to line up, which drawing can't move.  Projected
// lines are left alone: they follow their source body.  `startIdx` is the
// index of newShapes[0]; returns the constraints to add.
const AXIS_EXACT = 1e-9; // relative to the line's length
export function autoHVConstraints(newShapes, startIdx, newConstraints = []) {
  const has = new Set(
    newConstraints
      .filter((c) => c.type === "horizontal" || c.type === "vertical")
      .map((c) => c.shapeIdx),
  );
  const out = [];
  newShapes.forEach((sh, k) => {
    const idx = startIdx + k;
    if (sh?.type !== "line" || sh.projection || has.has(idx)) return;
    const dx = sh.x2 - sh.x1,
      dy = sh.y2 - sh.y1;
    const len = Math.hypot(dx, dy);
    if (!(len > 0)) return;
    if (Math.abs(dy) <= AXIS_EXACT * len)
      out.push({ type: "horizontal", shapeIdx: idx });
    else if (Math.abs(dx) <= AXIS_EXACT * len)
      out.push({ type: "vertical", shapeIdx: idx });
  });
  return out;
}

// Pure geometry helpers live in sketchGeometry.js.  Re-export the ones other
// modules import from here so their import paths stay unchanged.
export {
  norm2,
  projectOntoLine,
  shapeMidpoint,
  computeChamfer,
  chamferConstraints,
  buildBevelArc,
} from "./sketchGeometry.js";

// The propagating solver lives in sketchEnforce.js; re-exported so the
// modules and tests that import it from here keep their paths.
export { enforceConstraints, applyHVEnforcement } from "./sketchEnforce.js";
