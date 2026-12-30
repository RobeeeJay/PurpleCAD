// Fusion's sketch splines are NURBS (degree 5 for a fitted spline); a
// PurpleCAD sketch has only cubic beziers.  A degree-5 curve has no exact
// cubic form, so each spline becomes a chain of cubics fitted span by span
// and split until it stays within a tolerance, which is reported.

// De Boor's algorithm over homogeneous points [wx, wy, wz, w]; returns the
// homogeneous point (not divided through).
function deBoor(p, pts, knots, t) {
  const n = pts.length - 1;
  const u = Math.min(Math.max(t, knots[p]), knots[n + 1]);
  let k = p;
  while (k < n && u >= knots[k + 1]) k++;
  const d = [];
  for (let j = 0; j <= p; j++) d.push([...pts[k - p + j]]);
  for (let r = 1; r <= p; r++)
    for (let j = p; j >= r; j--) {
      const i = k - p + j;
      const den = knots[i + p - r + 1] - knots[i];
      const a = den === 0 ? 0 : (u - knots[i]) / den;
      for (let m = 0; m < 4; m++) d[j][m] = (1 - a) * d[j - 1][m] + a * d[j][m];
    }
  return d[p];
}

const homogeneous = ({ controlPoints, weights }) =>
  controlPoints.map((c, i) => {
    const w = weights ? weights[i] : 1;
    return [c[0] * w, c[1] * w, (c[2] ?? 0) * w, w];
  });

// A closed spline as the clamped curve it is.  Fusion writes a periodic one
// with as many knots as control points: its start knot repeated `degree`
// times, its end knot once, and its first control point again at the end.
// Restoring the one knot missing at the start and the `degree` at the end
// gives a clamped curve, and read that way all 13 closed fitted splines in
// the sample designs pass through every fit point within 3e-13 mm.  A
// periodic curve in any other form gives null: nothing says how to read it.
export function clampedNurbs(curve) {
  if (!curve.periodic) return curve;
  const { degree: p, knots, controlPoints } = curve;
  const repeated = knots.slice(0, p).every((k) => k === knots[0]);
  if (
    knots.length !== controlPoints.length ||
    !repeated ||
    knots[p] === knots[0]
  )
    return null;
  return {
    ...curve,
    periodic: false,
    knots: [
      knots[0],
      ...knots.slice(0, -1),
      ...Array(p + 1).fill(knots.at(-1)),
    ],
  };
}

// Point on a clamped NURBS curve at parameter t.  Control points are
// [x, y, z]; weights may be null.
export function nurbsPoint(curve, t) {
  const [x, y, z, w] = deBoor(curve.degree, homogeneous(curve), curve.knots, t);
  return [x / w, y / w, z / w];
}

// Exact first derivative: the homogeneous curve's derivative is a degree p-1
// B-spline over the inner knots, and the quotient rule gives the rational
// one.  (A finite difference was tried first: its error split an exact
// cubic into two.)
function nurbsTangent(curve, t) {
  const { degree: p, knots } = curve;
  const pw = homogeneous(curve);
  const q = [];
  for (let i = 0; i + 1 < pw.length; i++) {
    const den = knots[i + p + 1] - knots[i + 1];
    q.push(
      pw[i].map((v, m) => (den === 0 ? 0 : (p * (pw[i + 1][m] - v)) / den)),
    );
  }
  const a = deBoor(p, pw, knots, t);
  const da = deBoor(p - 1, q, knots.slice(1, -1), t);
  const w = a[3];
  return [0, 1, 2].map((m) => (da[m] - (da[3] * a[m]) / w) / w);
}

const bezierPoint = (q, s) => {
  const m = 1 - s;
  const b = [m * m * m, 3 * m * m * s, 3 * m * s * s, s * s * s];
  return [0, 1, 2].map(
    (i) => b[0] * q[0][i] + b[1] * q[1][i] + b[2] * q[2][i] + b[3] * q[3][i],
  );
};

const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

const SAMPLES = 32;
const MAX_DEPTH = 12;
// A piece this many times shorter than the one beside it is joined to it.
const SHORT = 20;

const bezierVelocity = (q, s) => {
  const m = 1 - s;
  return [0, 1, 2].map(
    (i) =>
      3 *
      (m * m * (q[1][i] - q[0][i]) +
        2 * m * s * (q[2][i] - q[1][i]) +
        s * s * (q[3][i] - q[2][i])),
  );
};
const minus = (a, b) => a.map((v, i) => v - b[i]);
const bezierLength = (q) => {
  let length = 0;
  for (let k = 0; k < SAMPLES; k++)
    length += dist(
      bezierPoint(q, k / SAMPLES),
      bezierPoint(q, (k + 1) / SAMPLES),
    );
  return length;
};

// How far `p` is from a cubic.
function gapTo(q, p) {
  const d = (t) => dist(bezierPoint(q, t), p);
  let best = 0;
  for (let k = 1; k <= SAMPLES; k++)
    if (d(k / SAMPLES) < d(best)) best = k / SAMPLES;
  let lo = Math.max(0, best - 1 / SAMPLES);
  let hi = Math.min(1, best + 1 / SAMPLES);
  for (let k = 0; k < 40; k++) {
    const m1 = lo + (hi - lo) / 3;
    const m2 = hi - (hi - lo) / 3;
    if (d(m1) <= d(m2)) hi = m2;
    else lo = m1;
  }
  return d((lo + hi) / 2);
}

// Two cubics that run smoothly on into each other as one with the same ends
// and end directions; null when they turn a corner between them, or the one
// strays from either by more than `tolerance`.
function joined(a, b, tolerance) {
  const [u, v] = [minus(a[3], a[2]), minus(b[1], b[0])];
  const [lu, lv] = [Math.hypot(...u), Math.hypot(...v)];
  if (
    !lu ||
    !lv ||
    dist(
      u.map((x) => x / lu),
      v.map((x) => x / lv),
    ) > 1e-3
  )
    return null;
  // The longer one, from its far end to the joint, run on past the joint by
  // the parameter it takes to cover the other's length at the speed it has
  // there.
  const first = bezierLength(a) > bezierLength(b);
  const main = first ? a : [...b].reverse();
  const end = 1 + bezierLength(first ? b : a) / (3 * dist(main[2], main[3]));
  const speed = Math.hypot(...bezierVelocity(main, end));
  const toward = (from, to, length) => {
    const d = minus(to, from);
    const l = Math.hypot(...d);
    return from.map((x, k) => x + (d[k] * length) / l);
  };
  const near = dist(main[0], main[1]) * end;
  const far = (speed * end) / 3;
  const q = [
    a[0],
    toward(a[0], a[1], first ? near : far),
    toward(b[3], b[2], first ? far : near),
    b[3],
  ];
  let gap = 0;
  for (const old of [a, b])
    for (let k = 0; k <= SAMPLES; k++)
      gap = Math.max(gap, gapTo(q, bezierPoint(old, k / SAMPLES)));
  return gap <= tolerance ? { q, gap } : null;
}

// The curve as cubic beziers [[p0, p1, p2, p3], ...] (points [x, y, z]),
// within `tolerance` (curve units) at SAMPLES points per cubic, and the
// largest deviation measured.  Distances are taken at matching parameters,
// which can only over-state the true gap between the two curves.
export function nurbsToCubics(curve, tolerance) {
  const { degree: p, knots, controlPoints } = curve;
  const lo = knots[p];
  const hi = knots[controlPoints.length];
  // A cubic may span simple knots -- a degree-p curve is smooth across them --
  // but not a knot repeated p times, where the curve can turn a corner.
  // Fitting every knot span separately was tried first: the stand's two
  // splines became 32 cubics, and an outline that long is more edges than the
  // sketch loop finder follows (closedLoops.js stops at 25).
  const count = new Map();
  for (const k of knots) count.set(k, (count.get(k) ?? 0) + 1);
  const breaks = [...count.keys()].filter(
    (k) => k === lo || k === hi || (k > lo && k < hi && count.get(k) >= p),
  );
  const cubics = [];
  const off = [];
  const fit = (a, b, depth) => {
    const p0 = nurbsPoint(curve, a);
    const p3 = nurbsPoint(curve, b);
    const ta = nurbsTangent(curve, a);
    // Approach b from inside [a, b]: at a corner knot the curve's tangent
    // on the far side is a different one.
    const tb = nurbsTangent(curve, b - (b - a) * 1e-9);
    // Tangent lengths fixed at a third of the span.  Choosing them by least
    // squares instead (Schneider's method) was measured on the four sample
    // designs at 1 um: 14 -> 14 cubics per spline on the stand, 29 -> 24 on
    // the chess set, 26 -> 26 on the coaster.  Not worth the extra code.
    const scale = (b - a) / 3;
    const q = [
      p0,
      p0.map((v, i) => v + ta[i] * scale),
      p3.map((v, i) => v - tb[i] * scale),
      p3,
    ];
    let worst = 0;
    for (let s = 1; s < SAMPLES; s++) {
      const f = s / SAMPLES;
      worst = Math.max(
        worst,
        dist(bezierPoint(q, f), nurbsPoint(curve, a + (b - a) * f)),
      );
    }
    if (worst > tolerance && depth < MAX_DEPTH) {
      const m = (a + b) / 2;
      fit(a, m, depth + 1);
      fit(m, b, depth + 1);
      return;
    }
    cubics.push(q);
    off.push(worst);
  };
  for (let i = 0; i + 1 < breaks.length; i++) fit(breaks[i], breaks[i + 1], 0);
  // Some of Fusion's splines have a knot a hair from the next: a scanner's
  // reflector had edges 1 to 13 um long here, and no fillet would run along
  // them.  A piece that short goes into the one beside it.
  for (let i = 0; i < cubics.length; i++) {
    const length = bezierLength(cubics[i]);
    for (const k of [i - 1, i]) {
      const other = cubics[k === i ? i + 1 : k];
      if (!other || length > bezierLength(other) / SHORT) continue;
      const spare = tolerance - Math.max(off[k], off[k + 1]);
      const one = joined(cubics[k], cubics[k + 1], spare);
      if (!one) continue;
      cubics.splice(k, 2, one.q);
      off.splice(k, 2, one.gap + Math.max(off[k], off[k + 1]));
      i = k - 1;
      break;
    }
  }
  const maxDeviation = Math.max(0, ...off);
  // Neighbouring cubics share their joint exactly, so the sketch's loop finder
  // sees one connected chain rather than near-misses.
  for (let i = 1; i < cubics.length; i++) cubics[i][0] = cubics[i - 1][3];
  return { cubics, maxDeviation };
}
