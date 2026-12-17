// Intersection + shape-sampling primitives used by closed-loop detection:
// line/line, line/circle, circle/circle crossings, arc segment counts, and
// per-shape polyline sampling.  Pure JS / math.  Split out of closedLoops.js.

import { MM_PER_UNIT } from "./dimensions.js";

// ── Intersection helpers ────────────────────────────────────────────────

export function normalizeAngle(a) {
  a %= 2 * Math.PI;
  return a < 0 ? a + 2 * Math.PI : a;
}

// Where an angle falls along an arc's sweep: 0 at its start, 1 at its end,
// or null off the arc.  `eps` (radians) lets a point a hair past either end
// count as on it.  A PurpleCAD arc sweeps from startAngle to endAngle in
// either direction.
export function arcSweepParam(arc, angle, eps) {
  const d = arc.endAngle - arc.startAngle;
  const span = Math.abs(d);
  if (span < 1e-12) return null;
  let off = normalizeAngle(
    d > 0 ? angle - arc.startAngle : arc.startAngle - angle,
  );
  if (off > 2 * Math.PI - eps) off -= 2 * Math.PI; // just before the start
  const u = off / span;
  return u >= -eps / span && u <= 1 + eps / span ? u : null;
}

// The angle of a point on a circle or arc, or null when an arc doesn't
// reach it.
function angleOn(s, x, y, eps) {
  const angle = normalizeAngle(Math.atan2(y - s.cy, x - s.cx));
  if (s.type === "circle") return angle;
  return arcSweepParam(s, angle, eps / Math.max(s.r, 0.01)) == null
    ? null
    : angle;
}

const onCurve = (s, x, y, eps) =>
  Math.abs(Math.hypot(x - s.cx, y - s.cy) - s.r) <= eps &&
  angleOn(s, x, y, eps) != null;

const arcEnds = (s) =>
  s.type !== "arc"
    ? []
    : [s.startAngle, s.endAngle].map((a) => ({
        x: s.cx + Math.cos(a) * s.r,
        y: s.cy + Math.sin(a) * s.r,
      }));

// Where a line and a circle or arc divide each other: crossings divide both,
// a line ending on the round divides the round, and an arc ending partway
// along the line divides the line as a T (`tees`, like lineEndsOnLine).
// Without the ends, a hook whose legs stand on a rim, or an arch on a base
// line, had no region.  Angles on an arc include its own ends; the split
// drops those.
export function lineRoundContacts(line, round, eps) {
  const out = { line: [], round: [], tees: [] };
  for (const pt of lineCircleIntersect(line, round)) {
    const angle = angleOn(round, pt.x, pt.y, eps);
    if (angle == null) continue;
    out.line.push(pt);
    out.round.push({ angle, x: pt.x, y: pt.y });
  }
  for (const [x, y] of [
    [line.x1, line.y1],
    [line.x2, line.y2],
  ])
    if (onCurve(round, x, y, eps))
      out.round.push({ angle: angleOn(round, x, y, eps), x, y });
  const dx = line.x2 - line.x1,
    dy = line.y2 - line.y1;
  const len = Math.hypot(dx, dy);
  if (len < 1e-12) return out;
  for (const q of arcEnds(round)) {
    const t = ((q.x - line.x1) * dx + (q.y - line.y1) * dy) / (len * len);
    if (t * len <= eps || (1 - t) * len <= eps) continue;
    if (Math.abs((q.x - line.x1) * dy - (q.y - line.y1) * dx) / len > eps)
      continue;
    const p = { t, x: line.x1 + t * dx, y: line.y1 + t * dy };
    out.line.push(p);
    out.tees.push(p);
  }
  return out;
}

// Where circle or arc `a` divides circle or arc `b`: where they cross, and
// where `a` ends on `b`.  Called both ways round for a pair.
export function roundOnRound(a, b, eps) {
  const out = [];
  for (const pt of circleCircleIntersect(a, b)) {
    if (angleOn(a, pt.x, pt.y, eps) == null) continue;
    const angle = angleOn(b, pt.x, pt.y, eps);
    if (angle != null) out.push({ angle, x: pt.x, y: pt.y });
  }
  for (const q of arcEnds(a))
    if (onCurve(b, q.x, q.y, eps))
      out.push({ angle: angleOn(b, q.x, q.y, eps), x: q.x, y: q.y });
  return out;
}

// Where a bezier's ends (`p0`, `p3`) land partway along a line or a circle or
// arc, which then divides there: a line at `t` (a T, as in lineEndsOnLine), a
// round at `angle`.  A Fusion spline imports as beziers whose ends sit on a
// circle's rim (the label cog's lobes), and undivided the circle closed no
// loop with them.  The bezier itself is never divided.
export function bezierEndsOn(bezier, target, eps) {
  const out = [];
  const ends = [bezier.p0, bezier.p3];
  if (target.type !== "line") {
    for (const { x, y } of ends)
      if (onCurve(target, x, y, eps))
        out.push({ angle: angleOn(target, x, y, eps), x, y });
    return out;
  }
  const dx = target.x2 - target.x1,
    dy = target.y2 - target.y1;
  const len = Math.hypot(dx, dy);
  if (len < 1e-12) return out;
  for (const { x, y } of ends) {
    const t = ((x - target.x1) * dx + (y - target.y1) * dy) / (len * len);
    if (t * len <= eps || (1 - t) * len <= eps) continue;
    if (Math.abs((x - target.x1) * dy - (y - target.y1) * dx) / len > eps)
      continue;
    out.push({ t, x: target.x1 + t * dx, y: target.y1 + t * dy });
  }
  return out;
}

export function uniqueSortedNums(arr, eps) {
  const s = [...arr].sort((a, b) => a - b);
  return s.filter((v, i) => i === 0 || v - s[i - 1] > eps);
}

// Intersection points of a line segment with a circle.
// Returns [{t, x, y, angle}] — t∈(0,1) strict interior of the segment.
export function lineCircleIntersect(line, circle) {
  const { x1, y1, x2, y2 } = line;
  const { cx, cy, r } = circle;
  const dx = x2 - x1,
    dy = y2 - y1;
  const a = dx * dx + dy * dy;
  if (a < 1e-12) return [];
  const fx = x1 - cx,
    fy = y1 - cy;
  const b = 2 * (fx * dx + fy * dy);
  const c = fx * fx + fy * fy - r * r;
  const disc = b * b - 4 * a * c;
  if (disc < 0) return [];
  const sq = Math.sqrt(Math.max(0, disc));
  const EPS = 1e-6;
  return [(-b - sq) / (2 * a), (-b + sq) / (2 * a)]
    .filter((t) => t > EPS && t < 1 - EPS)
    .map((t) => {
      const x = x1 + t * dx,
        y = y1 + t * dy;
      return { t, x, y, angle: normalizeAngle(Math.atan2(y - cy, x - cx)) };
    });
}

// Intersection points of two circles.
// Returns [{x, y, angle1, angle2}] — angles on each circle.
export function circleCircleIntersect(c1, c2) {
  const dx = c2.cx - c1.cx,
    dy = c2.cy - c1.cy;
  const d = Math.hypot(dx, dy);
  if (d < 1e-10 || d > c1.r + c2.r + 1e-9 || d < Math.abs(c1.r - c2.r) - 1e-9)
    return [];
  const a = (d * d + c1.r * c1.r - c2.r * c2.r) / (2 * d);
  // The distance test above admits circles that only touch, and for those
  // h2 can round to a hair below zero -- with one circle first and not the
  // other, so only one of the pair was divided where they touch.
  const h = Math.sqrt(Math.max(0, c1.r * c1.r - a * a));
  const px = c1.cx + (a * dx) / d,
    py = c1.cy + (a * dy) / d;
  const pts = [];
  for (const sign of [1, -1]) {
    const x = px + (sign * h * dy) / d,
      y = py - (sign * h * dx) / d;
    pts.push({
      x,
      y,
      angle1: normalizeAngle(Math.atan2(y - c1.cy, x - c1.cx)),
      angle2: normalizeAngle(Math.atan2(y - c2.cy, x - c2.cx)),
    });
  }
  // De-duplicate tangent intersections.
  if (Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y) < 1e-6)
    return [pts[0]];
  return pts;
}

// Intersection of two line segments at a point strictly interior to both.
export function lineCrossIntersect(li, lj) {
  const dx1 = li.x2 - li.x1,
    dy1 = li.y2 - li.y1;
  const dx2 = lj.x2 - lj.x1,
    dy2 = lj.y2 - lj.y1;
  const denom = dx1 * dy2 - dy1 * dx2;
  if (Math.abs(denom) < 1e-12) return null;
  const gdx = lj.x1 - li.x1,
    gdy = lj.y1 - li.y1;
  const ti = (gdx * dy2 - gdy * dx2) / denom;
  const tj = (gdx * dy1 - gdy * dx1) / denom;
  const EPS = 1e-6;
  if (ti < EPS || ti > 1 - EPS || tj < EPS || tj > 1 - EPS) return null;
  return { ti, tj, x: li.x1 + ti * dx1, y: li.y1 + ti * dy1 };
}

// Where `other` ENDS on `line`, strictly between line's own ends: a T-junction.
// lineCrossIntersect wants both lines crossed through their interiors, so a
// line drawn from one side of a rectangle to the other, ending on both, split
// neither side -- and the regions either side of it never closed (a 0.2-wide
// strip down a cabinet panel couldn't be picked to extrude).  Only `line` is
// split here; `other` already ends at the point.  Parallel lines are left
// alone: a collinear overlap would split into doubled edges.  `tol` matches
// the node merge, so the split point joins the touching endpoint.
// Returns [{ t, x, y }] parameters on `line`.
export function lineEndsOnLine(line, other, tol) {
  const dx = line.x2 - line.x1,
    dy = line.y2 - line.y1;
  const len2 = dx * dx + dy * dy;
  if (len2 < 1e-24) return [];
  const odx = other.x2 - other.x1,
    ody = other.y2 - other.y1;
  const olen = Math.hypot(odx, ody);
  if (olen < 1e-12) return [];
  const sin = Math.abs(dx * ody - dy * odx) / (Math.sqrt(len2) * olen);
  if (sin < 1e-6) return [];
  const len = Math.sqrt(len2);
  const out = [];
  for (const [px, py] of [
    [other.x1, other.y1],
    [other.x2, other.y2],
  ]) {
    const t = ((px - line.x1) * dx + (py - line.y1) * dy) / len2;
    if (t * len <= tol || (1 - t) * len <= tol) continue;
    const perp = Math.abs((px - line.x1) * dy - (py - line.y1) * dx) / len;
    if (perp > tol) continue;
    out.push({ t, x: line.x1 + t * dx, y: line.y1 + t * dy });
  }
  return out;
}

// Computes the number of polygon samples for a sub-arc edge.  In print
// mode (precision != null), uses the sagitta formula so the chord
// deviation from the true curve is ≤ precision mm.  In preview mode
// returns curveSegments / 2, matching the pre-adaptive behaviour and
// keeping polygon shapes stable for profile re-matching.
export function arcSegsN(shape, arcAngle, curveSegments, precision) {
  if (precision != null) {
    const sUnits = precision / MM_PER_UNIT;
    // A cubic bezier has no radius; drive its segment count off the control
    // points' deviation from the chord.  Flattening into N equal-t pieces leaves
    // a chord error ≈ dev / N², so N ≈ √(dev / tol) keeps it within precision —
    // otherwise a bezier ignores the resolution toggle entirely.
    if (shape.type === "bezier" && shape.p0 && shape.p3) {
      const cx = shape.p3.x - shape.p0.x,
        cy = shape.p3.y - shape.p0.y;
      const cl = Math.hypot(cx, cy) || 1e-6;
      const dist = (p) =>
        Math.abs((p.x - shape.p0.x) * cy - (p.y - shape.p0.y) * cx) / cl;
      const dev = Math.max(dist(shape.p1), dist(shape.p2));
      return Math.max(
        8,
        Math.min(512, Math.ceil(Math.sqrt(dev / Math.max(sUnits, 1e-9)))),
      );
    }
    const r = shape.r;
    if (r > 0) {
      const halfTheta = Math.acos(Math.max(-1, Math.min(1, 1 - sUnits / r)));
      // Cap well below the old 65536: region detection only needs the loop
      // topology, and a huge segment count makes its O(n²) intersection pass
      // pathological for a large-radius / fine-precision arc.
      return Math.max(8, Math.min(1024, Math.ceil(arcAngle / (2 * halfTheta))));
    }
  }
  return Math.round(curveSegments / 2);
}

export function sampleShapeForPoly(shape, startIsA, N = 16) {
  switch (shape.type) {
    case "line":
      return startIsA
        ? [{ x: shape.x1, y: shape.y1 }]
        : [{ x: shape.x2, y: shape.y2 }];
    case "arc": {
      const { cx, cy, r, startAngle, endAngle } = shape;
      const from = startIsA ? startAngle : endAngle;
      const to = startIsA ? endAngle : startAngle;
      return Array.from({ length: N }, (_, i) => {
        const a = from + (i / N) * (to - from);
        return { x: cx + Math.cos(a) * r, y: cy + Math.sin(a) * r };
      });
    }
    case "bezier": {
      const [q0, q1, q2, q3] = startIsA
        ? [shape.p0, shape.p1, shape.p2, shape.p3]
        : [shape.p3, shape.p2, shape.p1, shape.p0];
      return Array.from({ length: N }, (_, i) => {
        const t = i / N,
          mt = 1 - t;
        return {
          x:
            mt * mt * mt * q0.x +
            3 * mt * mt * t * q1.x +
            3 * mt * t * t * q2.x +
            t * t * t * q3.x,
          y:
            mt * mt * mt * q0.y +
            3 * mt * mt * t * q1.y +
            3 * mt * t * t * q2.y +
            t * t * t * q3.y,
        };
      });
    }
    default:
      return [];
  }
}

// Returns [{ polygon, shapeIndices }] — shapeIndices are original indices
// into `shapes`.
//
// Handles intersecting shapes: when two shapes (e.g. a circle and a
// rectangle) cross each other's boundaries, their intersection points
// are computed, each shape is split at those points, and the DFS finds
// all minimal face regions of the resulting planar graph — including
// the overlap region, the circle-outside-rect region, etc.
