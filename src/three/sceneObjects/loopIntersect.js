// Intersection + shape-sampling primitives used by closed-loop detection:
// line/line, line/circle, circle/circle crossings, arc segment counts, and
// per-shape polyline sampling.  Pure JS / math.  Split out of closedLoops.js.

import { MM_PER_UNIT } from "./dimensions.js";
import { ellipsePoint } from "./polygonUtil.js";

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

// Where a line and an ellipse divide each other: a crossing divides both, and
// a line ending on the ellipse divides the ellipse.  Points on the ellipse are
// at its parameter `t` (ellipsePoint).  Solved on the unit circle the ellipse
// maps to in its own frame, which keeps the line's parameters.  Undivided, a
// Fusion lamp diffuser's ellipse crossing the edge of a plate made no region
// with it.
export function lineEllipseContacts(line, ell, eps) {
  const local = (x, y) => ellipseLocal(ell, x, y);
  const a = local(line.x1, line.y1);
  const b = local(line.x2, line.y2);
  const out = { line: [], ellipse: [] };
  const unit = { cx: 0, cy: 0, r: 1 };
  for (const pt of lineCircleIntersect(
    { x1: a.x, y1: a.y, x2: b.x, y2: b.y },
    unit,
  )) {
    const x = line.x1 + pt.t * (line.x2 - line.x1);
    const y = line.y1 + pt.t * (line.y2 - line.y1);
    out.line.push({ t: pt.t, x, y });
    out.ellipse.push({ t: pt.angle, x, y });
  }
  for (const [x, y] of [
    [line.x1, line.y1],
    [line.x2, line.y2],
  ]) {
    const q = local(x, y);
    const t = normalizeAngle(Math.atan2(q.y, q.x));
    const on = ellipsePoint(ell, t);
    if (Math.hypot(on.x - x, on.y - y) <= eps) out.ellipse.push({ t, x, y });
  }
  return out;
}

// A point in an ellipse's own frame, scaled so the ellipse is the unit
// circle: its angle there is the ellipse's parameter.
function ellipseLocal(ell, x, y) {
  const cos = Math.cos(ell.rotation ?? 0);
  const sin = Math.sin(ell.rotation ?? 0);
  const dx = x - ell.cx,
    dy = y - ell.cy;
  return {
    x: (dx * cos + dy * sin) / ell.rx,
    y: (-dx * sin + dy * cos) / ell.ry,
  };
}

// Where an ellipse and a circle, arc or another ellipse divide each other:
// where they cross, and where an arc ends on the ellipse.  Points on the
// ellipse are at its parameter `t`; on the other, at its parameter (an
// ellipse) or angle (a round), as `value`.  Found by stepping round the
// ellipse and halving each step across which it passes from one side of the
// other curve to the other: crossings a step apart would hide, and a step is
// 1/1024 of a turn, where a bookmark's two ellipses, overlapping in a lens
// 0.03 mm wide, cross 0.32 rad apart.  A touch without a crossing isn't
// found, as for two circles.
const ELLIPSE_STEPS = 1024;
export function ellipseCurveContacts(ell, other, eps) {
  const out = { ellipse: [], other: [] };
  const side =
    other.type === "ellipse"
      ? (x, y) => {
          const q = ellipseLocal(other, x, y);
          return Math.hypot(q.x, q.y) - 1;
        }
      : (x, y) => Math.hypot(x - other.cx, y - other.cy) - other.r;
  const valueOn = (x, y) => {
    if (other.type !== "ellipse") return angleOn(other, x, y, eps);
    const q = ellipseLocal(other, x, y);
    return normalizeAngle(Math.atan2(q.y, q.x));
  };
  const f = (t) => {
    const p = ellipsePoint(ell, t);
    return side(p.x, p.y);
  };
  const step = (2 * Math.PI) / ELLIPSE_STEPS;
  let t0 = 0;
  let f0 = f(0);
  for (let k = 1; k <= ELLIPSE_STEPS; k++) {
    const t1 = k * step;
    const f1 = f(t1);
    if (f0 === 0 || f0 < 0 !== f1 < 0) {
      let [a, b, fa] = [t0, t1, f0];
      for (let n = 0; n < 60 && fa !== 0; n++) {
        const m = (a + b) / 2;
        const fm = f(m);
        if (fa < 0 === fm < 0) [a, fa] = [m, fm];
        else b = m;
      }
      const t = normalizeAngle(fa === 0 ? a : (a + b) / 2);
      const { x, y } = ellipsePoint(ell, t);
      const value = valueOn(x, y);
      if (value != null) {
        out.ellipse.push({ t, x, y });
        out.other.push({ value, x, y });
      }
    }
    [t0, f0] = [t1, f1];
  }
  for (const q of arcEnds(other)) {
    const l = ellipseLocal(ell, q.x, q.y);
    const t = normalizeAngle(Math.atan2(l.y, l.x));
    const on = ellipsePoint(ell, t);
    if (Math.hypot(on.x - q.x, on.y - q.y) <= eps)
      out.ellipse.push({ t, x: q.x, y: q.y });
  }
  return out;
}

// Where a bezier's ends (`p0`, `p3`) land partway along a line or a circle or
// arc, which then divides there: a line at `t` (a T, as in lineEndsOnLine), a
// round at `angle`.  A Fusion spline imports as beziers whose ends sit on a
// circle's rim (the label cog's lobes), and undivided the circle closed no
// loop with them.  Where a bezier is divided: bezierLineContacts and below.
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

// ── Beziers ───────────────────────────────────────────────────────────────
// A bezier is divided where a line, circle, arc or another bezier crosses it
// and where one of those ENDS partway along it, as lines and arcs are.  It
// wasn't, and a Fusion spline crossing a line made no region with it: the
// loop ran the whole bezier and crossed itself (a router cover's outline came
// out as the difference of the two regions either side of the crossing).

export function bezierAt(b, t) {
  const mt = 1 - t;
  const [k0, k1, k2, k3] = [
    mt * mt * mt,
    3 * mt * mt * t,
    3 * mt * t * t,
    t * t * t,
  ];
  return {
    x: k0 * b.p0.x + k1 * b.p1.x + k2 * b.p2.x + k3 * b.p3.x,
    y: k0 * b.p0.y + k1 * b.p1.y + k2 * b.p2.y + k3 * b.p3.y,
  };
}

function bezierTangent(b, t) {
  const mt = 1 - t;
  const [k0, k1, k2] = [3 * mt * mt, 6 * mt * t, 3 * t * t];
  return {
    x: k0 * (b.p1.x - b.p0.x) + k1 * (b.p2.x - b.p1.x) + k2 * (b.p3.x - b.p2.x),
    y: k0 * (b.p1.y - b.p0.y) + k1 * (b.p2.y - b.p1.y) + k2 * (b.p3.y - b.p2.y),
  };
}

const lerp = (p, q, t) => ({
  x: p.x + (q.x - p.x) * t,
  y: p.y + (q.y - p.y) * t,
});

// de Casteljau: the two cubics either side of `t`.
function splitBezier(b, t) {
  const a = lerp(b.p0, b.p1, t),
    m = lerp(b.p1, b.p2, t),
    c = lerp(b.p2, b.p3, t);
  const d = lerp(a, m, t),
    e = lerp(m, c, t);
  const f = lerp(d, e, t);
  return [
    { type: "bezier", p0: b.p0, p1: a, p2: d, p3: f },
    { type: "bezier", p0: f, p1: e, p2: c, p3: b.p3 },
  ];
}

// The control points' box: the curve lies inside it.
function bezierBox(b) {
  const xs = [b.p0.x, b.p1.x, b.p2.x, b.p3.x];
  const ys = [b.p0.y, b.p1.y, b.p2.y, b.p3.y];
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

const boxesMeet = (a, b, eps) =>
  a[0] <= b[2] + eps &&
  b[0] <= a[2] + eps &&
  a[1] <= b[3] + eps &&
  b[1] <= a[3] + eps;

// The parameters where f(B(t)) changes sign, bisected to the last bit.  A
// cubic crosses a line at most 3 times and a circle 6, so 64 samples miss a
// crossing only where two lie within 1/64 of each other -- a near-touch.
function rootsAlong(b, f, n = 64) {
  const out = [];
  let t0 = 0;
  let f0 = f(bezierAt(b, 0));
  for (let i = 1; i <= n; i++) {
    const t1 = i / n;
    const f1 = f(bezierAt(b, t1));
    if (f1 === 0) out.push(t1);
    else if (f0 * f1 < 0) {
      let [lo, hi, flo] = [t0, t1, f0];
      for (let k = 0; k < 60 && hi - lo > 1e-15; k++) {
        const mid = (lo + hi) / 2;
        const fm = f(bezierAt(b, mid));
        if (fm * flo <= 0) hi = mid;
        else [lo, flo] = [mid, fm];
      }
      out.push((lo + hi) / 2);
    }
    [t0, f0] = [t1, f1];
  }
  return out;
}

// The parameter of the point on `b` nearest `p`, and how far it is.
function nearestOnBezier(b, p) {
  const d2 = (t) => {
    const q = bezierAt(b, t);
    return (q.x - p.x) ** 2 + (q.y - p.y) ** 2;
  };
  const n = 64;
  let best = 0;
  for (let i = 1; i <= n; i++) if (d2(i / n) < d2(best / n)) best = i;
  let lo = Math.max(0, (best - 1) / n),
    hi = Math.min(1, (best + 1) / n);
  for (let k = 0; k < 80; k++) {
    const m1 = lo + (hi - lo) / 3,
      m2 = hi - (hi - lo) / 3;
    if (d2(m1) <= d2(m2)) hi = m2;
    else lo = m1;
  }
  const t = (lo + hi) / 2;
  return { t, d: Math.sqrt(d2(t)) };
}

// Where another curve's ends lie partway along a bezier.  An end outside
// its control box can't be on it, and one on its own end divides nothing --
// the next bezier along a spline's chain starts there.
const endsOnBezier = (b, ends, eps) => {
  const [x0, y0, x1, y1] = bezierBox(b);
  const at = (q, p) => Math.hypot(q.x - p.x, q.y - p.y) <= eps;
  return ends.flatMap((q) => {
    if (q.x < x0 - eps || q.x > x1 + eps || q.y < y0 - eps || q.y > y1 + eps)
      return [];
    if (at(q, b.p0) || at(q, b.p3)) return [];
    const n = nearestOnBezier(b, q);
    return n.d <= eps ? [{ t: n.t, x: q.x, y: q.y }] : [];
  });
};

// Where a bezier and a line divide each other: crossings divide both, and a
// line ending partway along the bezier divides the bezier.  (The bezier's own
// ends on the line are bezierEndsOn's.)
export function bezierLineContacts(b, line, eps) {
  const out = { bezier: [], line: [] };
  const dx = line.x2 - line.x1,
    dy = line.y2 - line.y1;
  const len = Math.hypot(dx, dy);
  if (len < 1e-12) return out;
  const box = [
    Math.min(line.x1, line.x2),
    Math.min(line.y1, line.y2),
    Math.max(line.x1, line.x2),
    Math.max(line.y1, line.y2),
  ];
  if (!boxesMeet(bezierBox(b), box, eps)) return out;
  const side = (p) => ((p.x - line.x1) * dy - (p.y - line.y1) * dx) / len;
  for (const t of rootsAlong(b, side)) {
    const p = bezierAt(b, t);
    const u = ((p.x - line.x1) * dx + (p.y - line.y1) * dy) / (len * len);
    if (u * len < -eps || (1 - u) * len < -eps) continue;
    out.bezier.push({ t, x: p.x, y: p.y });
    out.line.push({ t: u, x: p.x, y: p.y });
  }
  out.bezier.push(
    ...endsOnBezier(
      b,
      [
        { x: line.x1, y: line.y1 },
        { x: line.x2, y: line.y2 },
      ],
      eps,
    ),
  );
  return out;
}

// The same for a circle or arc: crossings divide both, an arc ending partway
// along the bezier divides the bezier.
export function bezierRoundContacts(b, round, eps) {
  const out = { bezier: [], round: [] };
  const r = round.r + eps;
  const box = [round.cx - r, round.cy - r, round.cx + r, round.cy + r];
  if (!boxesMeet(bezierBox(b), box, 0)) return out;
  const dist = (p) => Math.hypot(p.x - round.cx, p.y - round.cy) - round.r;
  for (const t of rootsAlong(b, dist)) {
    const p = bezierAt(b, t);
    const angle = angleOn(round, p.x, p.y, eps);
    if (angle == null) continue;
    out.bezier.push({ t, x: p.x, y: p.y });
    out.round.push({ angle, x: p.x, y: p.y });
  }
  out.bezier.push(...endsOnBezier(b, arcEnds(round), eps));
  return out;
}

// The same for an ellipse, which has no ends of its own: crossings divide
// both, and a bezier ending on the ellipse divides it.  A Fusion bookmark's
// snowman wears a hat of splines over an elliptical head.
export function bezierEllipseContacts(b, ell, eps) {
  const out = { bezier: [], ellipse: [] };
  const r = Math.max(ell.rx, ell.ry) + eps;
  const box = [ell.cx - r, ell.cy - r, ell.cx + r, ell.cy + r];
  if (!boxesMeet(bezierBox(b), box, 0)) return out;
  const paramOf = (p) => {
    const q = ellipseLocal(ell, p.x, p.y);
    return {
      t: normalizeAngle(Math.atan2(q.y, q.x)),
      off: Math.hypot(q.x, q.y) - 1,
    };
  };
  for (const t of rootsAlong(b, (p) => paramOf(p).off)) {
    const p = bezierAt(b, t);
    out.bezier.push({ t, x: p.x, y: p.y });
    out.ellipse.push({ t: paramOf(p).t, x: p.x, y: p.y });
  }
  for (const p of [b.p0, b.p3]) {
    const { t } = paramOf(p);
    const on = ellipsePoint(ell, t);
    if (Math.hypot(on.x - p.x, on.y - p.y) <= eps)
      out.ellipse.push({ t, x: p.x, y: p.y });
  }
  return out;
}

// Where the chords of two flat pieces cross, as parameters along each, ends
// included: a crossing at a piece's end is found from both sides, and the
// duplicates are one point once cut (bezierPieces).
function chordsCross(qa, qb) {
  const dx1 = qa.p3.x - qa.p0.x,
    dy1 = qa.p3.y - qa.p0.y;
  const dx2 = qb.p3.x - qb.p0.x,
    dy2 = qb.p3.y - qb.p0.y;
  const denom = dx1 * dy2 - dy1 * dx2;
  if (Math.abs(denom) <= 1e-12 * Math.hypot(dx1, dy1) * Math.hypot(dx2, dy2))
    return null;
  const gx = qb.p0.x - qa.p0.x,
    gy = qb.p0.y - qa.p0.y;
  const u = (gx * dy2 - gy * dx2) / denom;
  const v = (gx * dy1 - gy * dx1) / denom;
  const slack = 1e-9;
  if (u < -slack || u > 1 + slack || v < -slack || v > 1 + slack) return null;
  return [Math.min(1, Math.max(0, u)), Math.min(1, Math.max(0, v))];
}

// Whether two beziers run along each other: three of nine points spread
// along one lie on the other.  A tangent touch puts one there, not three.
function alongEachOther(a, b, eps) {
  const on = (p, q) => {
    let k = 0;
    for (let i = 0; i <= 8; i++)
      if (nearestOnBezier(q, bezierAt(p, i / 8)).d <= eps) k++;
    return k;
  };
  return on(a, b) >= 3 || on(b, a) >= 3;
}

// Whether `a` stays within `eps` of `b` between two of its parameters.  Two
// curves crossing at a slight angle are that near for a good way either side,
// and one ending there as well then met the other twice: a lamp shade's blades
// cross at 8.6 degrees 1.1 um from where one of them is joined, and both had a
// 1.1 um edge that no fillet would run along.
const runTogether = (a, t0, t1, b, eps) =>
  [0.25, 0.5, 0.75].every(
    (f) => nearestOnBezier(b, bezierAt(a, t0 + f * (t1 - t0))).d <= eps,
  );

// Where two beziers divide each other: crossings, found by halving the
// curves where their control boxes overlap until both pieces are flat, then
// refined by Newton on the whole curves; and where one ends partway along the
// other.  `a` and `b` are lists of parameters on each.
export function bezierBezierContacts(a, b, eps) {
  const out = { a: [], b: [] };
  if (!boxesMeet(bezierBox(a), bezierBox(b), eps)) return out;
  const flat = (q) => {
    const cx = q.p3.x - q.p0.x,
      cy = q.p3.y - q.p0.y;
    const cl = Math.hypot(cx, cy);
    const off = (p) =>
      cl < 1e-15
        ? Math.hypot(p.x - q.p0.x, p.y - q.p0.y)
        : Math.abs((p.x - q.p0.x) * cy - (p.y - q.p0.y) * cx) / cl;
    return Math.max(off(q.p1), off(q.p2)) < eps * 1e-2;
  };
  const found = [];
  // Overlapping curves (one drawn over another) overlap everywhere; the
  // budget stops the halving rather than let it run away.
  let budget = 4000;
  const stack = [[a, 0, 1, b, 0, 1, 0]];
  while (stack.length && budget-- > 0) {
    const [qa, a0, a1, qb, b0, b1, depth] = stack.pop();
    if (!boxesMeet(bezierBox(qa), bezierBox(qb), eps * 1e-2)) continue;
    if ((flat(qa) && flat(qb)) || depth > 48) {
      const hit = chordsCross(qa, qb);
      if (hit) found.push([a0 + hit[0] * (a1 - a0), b0 + hit[1] * (b1 - b0)]);
      continue;
    }
    const splitA = !flat(qa) && (flat(qb) || a1 - a0 >= b1 - b0);
    if (splitA) {
      const [l, r] = splitBezier(qa, 0.5);
      const m = (a0 + a1) / 2;
      stack.push(
        [l, a0, m, qb, b0, b1, depth + 1],
        [r, m, a1, qb, b0, b1, depth + 1],
      );
    } else {
      const [l, r] = splitBezier(qb, 0.5);
      const m = (b0 + b1) / 2;
      stack.push(
        [qa, a0, a1, l, b0, m, depth + 1],
        [qa, a0, a1, r, m, b1, depth + 1],
      );
    }
  }
  // Two curves drawn along each other -- a spline drawn twice -- meet
  // everywhere, and the halving took every piece's end for a crossing: each
  // copy of a doubled bezier came out as 288 pieces, and a sketch with 19 of
  // them went past the region finder's segment limit and had no regions at
  // all.  Along each other they divide only where one ends on the other.
  if ((found.length > 2 || budget < 0) && alongEachOther(a, b, eps))
    found.length = 0;
  const onA = endsOnBezier(a, [b.p0, b.p3], eps);
  const onB = endsOnBezier(b, [a.p0, a.p3], eps);
  for (let [ta, tb] of found) {
    for (let k = 0; k < 8; k++) {
      const pa = bezierAt(a, ta),
        pb = bezierAt(b, tb);
      const da = bezierTangent(a, ta),
        db = bezierTangent(b, tb);
      const det = -da.x * db.y + da.y * db.x;
      if (Math.abs(det) < 1e-18) break;
      const fx = pa.x - pb.x,
        fy = pa.y - pb.y;
      ta = Math.min(1, Math.max(0, ta - (-db.y * fx + db.x * fy) / det));
      tb = Math.min(1, Math.max(0, tb - (-da.y * fx + da.x * fy) / det));
    }
    if (
      onA.some((e) => runTogether(a, ta, e.t, b, eps)) ||
      onB.some((e) => runTogether(b, tb, e.t, a, eps))
    )
      continue;
    const p = bezierAt(a, ta);
    out.a.push({ t: ta, x: p.x, y: p.y });
    out.b.push({ t: tb, x: p.x, y: p.y });
  }
  out.a.push(...onA);
  out.b.push(...onB);
  return out;
}

// A bezier cut at the given points ({t, x, y}), as exact cubics.  Points
// within `eps` of its ends or of each other are one point, as nodes are.
export function bezierPieces(b, pts, eps) {
  const kept = [];
  for (const p of [...pts].sort((u, v) => u.t - v.t)) {
    const at = bezierAt(b, p.t);
    const near = (q) => Math.hypot(at.x - q.x, at.y - q.y) <= eps;
    if (near(b.p0) || near(b.p3)) continue;
    if (kept.length && near(bezierAt(b, kept[kept.length - 1]))) continue;
    if (p.t <= 0 || p.t >= 1) continue;
    kept.push(p.t);
  }
  const pieces = [];
  let rest = b;
  let from = 0;
  for (const t of kept) {
    const [left, right] = splitBezier(rest, (t - from) / (1 - from));
    pieces.push(left);
    rest = right;
    from = t;
  }
  pieces.push(rest);
  return pieces;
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
  // A line that only touches the circle can round to a hair clear of it --
  // a chamfer tool's circle sits 1.2e-14 off the line it is tangent to --
  // and then neither was divided where they touch, and Fusion's two
  // profiles either side of the touch were one sliver here.  As for two
  // circles, a touch within 1e-9 is a touch, once, at the foot of the
  // perpendicular.
  if (disc < 0) {
    const t = -b / (2 * a);
    if (Math.hypot(x1 + t * dx - cx, y1 + t * dy - cy) - r > 1e-9) return [];
  }
  const sq = Math.sqrt(Math.max(0, disc));
  const EPS = 1e-6;
  return (sq > 0 ? [(-b - sq) / (2 * a), (-b + sq) / (2 * a)] : [-b / (2 * a)])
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
// split here; `other` already ends at the point.  A line overlapping another
// along the same line divides it too: an LCR meter's 1 mm strip had one side
// drawn as two lines overlapping by 2.4 mm, neither divided where the other
// ended, so its side dangled and the strip was no region.  The piece the two
// then share is one edge drawn twice, which the node graph drops.  `tol`
// matches the node merge, so the split point joins the touching endpoint.
// Returns [{ t, x, y, along }] parameters on `line`; `along` marks an end of
// a line lying along this one.
export function lineEndsOnLine(line, other, tol) {
  const dx = line.x2 - line.x1,
    dy = line.y2 - line.y1;
  const len2 = dx * dx + dy * dy;
  if (len2 < 1e-24) return [];
  const odx = other.x2 - other.x1,
    ody = other.y2 - other.y1;
  const olen = Math.hypot(odx, ody);
  if (olen < 1e-12) return [];
  const len = Math.sqrt(len2);
  const along =
    Math.abs(dx * ody - dy * odx) / (len * olen) < 1e-6 || undefined;
  const out = [];
  for (const [px, py] of [
    [other.x1, other.y1],
    [other.x2, other.y2],
  ]) {
    const t = ((px - line.x1) * dx + (py - line.y1) * dy) / len2;
    if (t * len <= tol || (1 - t) * len <= tol) continue;
    const perp = Math.abs((px - line.x1) * dy - (py - line.y1) * dx) / len;
    if (perp > tol) continue;
    out.push({ t, x: line.x1 + t * dx, y: line.y1 + t * dy, along });
  }
  return out;
}

// Computes the number of polygon samples for a sub-arc edge.  In print
// mode (precision != null), uses the sagitta formula so the chord
// deviation from the true curve is ≤ precision mm.  In preview mode
// returns curveSegments / 2, matching the pre-adaptive behaviour and
// keeping polygon shapes stable for profile re-matching.
// How far a piece turns, for its segment count: an arc's or elliptic arc's
// sweep, and a half turn for anything else.
export const pieceSweep = (sh) =>
  sh.type === "arc" || sh.type === "ellipseArc"
    ? Math.abs(sh.endAngle - sh.startAngle)
    : Math.PI;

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
    const r =
      shape.type === "ellipseArc" ? Math.max(shape.rx, shape.ry) : shape.r;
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
    case "ellipseArc": {
      const from = startIsA ? shape.startAngle : shape.endAngle;
      const to = startIsA ? shape.endAngle : shape.startAngle;
      return Array.from({ length: N }, (_, i) =>
        ellipsePoint(shape, from + (i / N) * (to - from)),
      );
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
