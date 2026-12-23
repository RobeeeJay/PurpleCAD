// The recipe for an emboss wrapped EXACTLY onto a wall (the addon's
// makeWrappedRelief): the wall's cross-section as the lines and arcs it is
// made of, and the profile's loops, exact curves and all, laid out in wall
// coordinates -- s along the cross-section, w up the wall's axis.  Wrapped
// as a mesh instead, the relief's faces are sewn triangles, and a later step
// that picks one of them (a push/pull of the pocket a relief leaves, a
// fillet round its top) has nothing to pick.

import { windLoopForOcc } from "./sceneObjects/polygonUtil.js";

// How far a sample may stray from the line or circle it is fitted to (local
// units: 0.1 um).  OCC's mesh puts every vertex on its face's exact surface,
// so the samples of a cylinder lie on its circle to rounding.
const FIT_TOL = 1e-5;
// 1 - cos of the largest normal jump a smooth join between two stretches may
// have; anything sharper the wall must have marked as a crease.
const SMOOTH = 1e-6;

function circleThrough(a, b, c) {
  const bx = b.u - a.u,
    by = b.v - a.v,
    cx = c.u - a.u,
    cy = c.v - a.v;
  const d = 2 * (bx * cy - by * cx);
  if (Math.abs(d) < 1e-14) return null;
  const b2 = bx * bx + by * by,
    c2 = cx * cx + cy * cy;
  const ux = (cy * b2 - by * c2) / d,
    uy = (bx * c2 - cx * b2) / d;
  return { cu: a.u + ux, cv: a.v + uy, r: Math.hypot(ux, uy) };
}

// The cross-section of a developable wall (extractDevelopableProfile's
// curve, normals and creases) as lines and arcs, each from arc length s0 to
// s1 -- or null when its samples don't lie on a few of them (a spline wall,
// a faceted one).  An open wall's first and last stretches run on past its
// ends, as the relief may; a closed one's s goes round once in `period`.
export function wallPieces(dev, tol = FIT_TOL) {
  const { curve, norms } = dev;
  if (!curve || curve.length < 2) return null;
  // A crease is one point twice, with the normal of each side.
  const pts = [],
    nIn = [],
    nOut = [],
    crease = [];
  curve.forEach((p, i) => {
    const k = pts.length - 1;
    if (k >= 0 && Math.hypot(p.u - pts[k].u, p.v - pts[k].v) < 1e-12) {
      nOut[k] = norms[i];
      crease[k] = true;
      return;
    }
    pts.push(p);
    nIn.push(norms[i]);
    nOut.push(norms[i]);
    crease.push(false);
  });
  let n = pts.length;
  const total = pts
    .slice(1)
    .reduce((a, p, i) => a + Math.hypot(p.u - pts[i].u, p.v - pts[i].v), 0);
  const gap = Math.hypot(pts[0].u - pts[n - 1].u, pts[0].v - pts[n - 1].v);
  const closed = gap < 1e-12 || gap < (total / Math.max(1, n - 1)) * 3;
  if (closed && gap < 1e-12) {
    // The repeated first point brings the normal the curve arrives with.
    const a = nIn[n - 1],
      b = nOut[0];
    nIn[0] = a;
    crease[0] = crease[0] || a.u * b.u + a.v * b.v < Math.cos(Math.PI / 180);
    pts.pop();
    nIn.pop();
    nOut.pop();
    crease.pop();
    n--;
  }
  if (n < 2) return null;
  const fit = (start) => fitPieces(pts, nIn, nOut, crease, start, closed, tol);
  // A closed wall's samples start anywhere, often mid-arc.  Fitted from a
  // crease, every stretch ends at one; without a crease, start again at the
  // end of the first stretch, so that arc isn't cut in two.
  const first = closed ? crease.indexOf(true) : -1;
  let got = fit(Math.max(first, 0));
  if (got && closed && first < 0 && got.length > 1) got = fit(got[0].end);
  if (!got) return null;
  let s = 0;
  const pieces = got.map((g) => {
    const p = { ...g, s0: s, s1: s + g.len };
    s += g.len;
    return p;
  });
  if (closed && pieces.length === 1 && pieces[0].kind !== 1) return null;
  if (closed && pieces.length === 1) pieces[0].ends = 3;
  else if (!closed) {
    pieces[0].ends |= 1;
    pieces[pieces.length - 1].ends |= 2;
  }
  return { pieces, period: closed ? s : 0 };
}

// The stretches of the samples from `start` round (closed) or along
// (open), each as long as a line or circle fits them.
function fitPieces(pts, nIn, nOut, crease, start, closed, tol) {
  const n = pts.length;
  const m = closed ? n + 1 : n;
  const P = (k) => pts[(start + k) % n];
  const N = (k, side) => (side ? nOut : nIn)[(start + k) % n];
  const isCrease = (k) => crease[(start + k) % n];
  const lineFits = (i, j) => {
    const a = P(i),
      b = P(j);
    const du = b.u - a.u,
      dv = b.v - a.v;
    const L = Math.hypot(du, dv);
    if (L < 1e-12) return false;
    let last = 0;
    for (let k = i + 1; k < j; k++) {
      const q = P(k);
      const along = ((q.u - a.u) * du + (q.v - a.v) * dv) / L;
      const off = ((q.u - a.u) * dv - (q.v - a.v) * du) / L;
      if (Math.abs(off) > tol || along < last) return false;
      last = along;
    }
    return true;
  };
  const arcFits = (i, j) => {
    const c = circleThrough(P(i), P((i + j) >> 1), P(j));
    if (!c || c.r > 1e4) return null;
    let turn = 0,
      sign = 0;
    for (let k = i; k <= j; k++) {
      const q = P(k);
      if (Math.abs(Math.hypot(q.u - c.cu, q.v - c.cv) - c.r) > tol) return null;
      if (k === i) continue;
      const p = P(k - 1);
      const x = (p.u - c.cu) * (q.v - c.cv) - (p.v - c.cv) * (q.u - c.cu);
      const y = (p.u - c.cu) * (q.u - c.cu) + (p.v - c.cv) * (q.v - c.cv);
      const step = Math.atan2(x, y);
      if (!sign) sign = Math.sign(step);
      if (Math.sign(step) !== sign || Math.abs(step) > Math.PI / 2) return null;
      turn += Math.abs(step);
    }
    return { ...c, sigma: sign, turn };
  };
  const out = [];
  for (let i = 0; i < m - 1;) {
    let jl = i + 1;
    while (jl + 1 < m && !isCrease(jl) && lineFits(i, jl + 1)) jl++;
    let ja = -1,
      arc = null;
    for (let j = i + 2; j < m && !isCrease(j - 1); j++) {
      const c = arcFits(i, j);
      if (!c) break;
      ja = j;
      arc = c;
    }
    // Each stretch's normal, from the wall's own at its samples.
    const normalsOf = (a, b) => {
      const ns = [N(a, true)];
      for (let k = a + 1; k < b; k++) ns.push(N(k, false));
      ns.push(N(b, false));
      return ns;
    };
    if (ja > jl) {
      const a = P(i);
      const ns = normalsOf(i, ja);
      let kappa = 0;
      for (let k = i; k <= ja; k++) {
        const q = P(k),
          nk = ns[k - i];
        const d = Math.sign(
          (q.u - arc.cu) * (nk.u ?? 0) + (q.v - arc.cv) * (nk.v ?? 0),
        );
        if (!kappa) kappa = d;
        if (d !== kappa) return null;
      }
      out.push({
        kind: 1,
        end: (start + ja) % pts.length,
        len: arc.r * arc.turn,
        ends: 0,
        q: [
          arc.cu,
          arc.cv,
          arc.r,
          Math.atan2(a.v - arc.cv, a.u - arc.cu),
          arc.sigma,
          kappa,
        ],
      });
      i = ja;
    } else {
      const a = P(i),
        b = P(jl);
      const L = Math.hypot(b.u - a.u, b.v - a.v);
      const tu = (b.u - a.u) / L,
        tv = (b.v - a.v) / L;
      let su = 0,
        sv = 0;
      for (const nk of normalsOf(i, jl)) {
        su += nk.u;
        sv += nk.v;
      }
      const sl = Math.hypot(su, sv) || 1;
      const dot = (-tv * su + tu * sv) / sl;
      if (Math.abs(dot) < 0.99) return null;
      const side = Math.sign(dot);
      out.push({
        kind: 2,
        end: (start + jl) % pts.length,
        len: L,
        ends: 0,
        q: [a.u, a.v, tu, tv, -tv * side, tu * side],
      });
      i = jl;
    }
  }
  // Two stretches meet smoothly, or at a crease the wall marked.
  const endNormal = (p, atEnd) => {
    if (p.kind === 2) return { u: p.q[4], v: p.q[5] };
    const phi = p.q[3] + (atEnd ? p.q[4] * (p.len / p.q[2]) : 0);
    return { u: Math.cos(phi) * p.q[5], v: Math.sin(phi) * p.q[5] };
  };
  for (let k = 0; k < out.length; k++) {
    if (!closed && k === out.length - 1) break;
    const a = out[k],
      b = out[(k + 1) % out.length];
    const na = endNormal(a, true),
      nb = endNormal(b, false);
    if (1 - (na.u * nb.u + na.v * nb.v) > SMOOTH && !crease[a.end]) return null;
  }
  return out;
}

// The arc length along the pieces of the point nearest (fu, fv).
export function pieceAnchor({ pieces, period }, fu, fv) {
  let best = { d: Infinity, s: 0 };
  for (const p of pieces) {
    const L = p.s1 - p.s0;
    const before = (p.ends & 1) !== 0,
      after = (p.ends & 2) !== 0;
    if (p.kind === 2) {
      const [pu, pv, tu, tv] = p.q;
      let t = (fu - pu) * tu + (fv - pv) * tv;
      if (!before) t = Math.max(0, t);
      if (!after) t = Math.min(L, t);
      const d = Math.hypot(fu - pu - t * tu, fv - pv - t * tv);
      if (d < best.d) best = { d, s: p.s0 + t };
      continue;
    }
    const [cu, cv, r, phi0, sigma] = p.q;
    const turn = 2 * Math.PI;
    let a = (sigma * (Math.atan2(fv - cv, fu - cu) - phi0)) % turn;
    if (a < 0) a += turn;
    // Round the arc forwards from its start, or back past it.
    for (let tc of p.ends === 3 ? [a * r] : [a * r, (a - turn) * r]) {
      if (p.ends !== 3) {
        if (!before) tc = Math.max(0, tc);
        if (!after) tc = Math.min(L, tc);
      }
      const phi = phi0 + (sigma * tc) / r;
      const d = Math.hypot(
        fu - cu - r * Math.cos(phi),
        fv - cv - r * Math.sin(phi),
      );
      if (d < best.d) best = { d, s: p.s0 + tc };
    }
  }
  return period > 0 ? ((best.s % period) + period) % period : best.s;
}

// A cylinder face set as a wall of one arc all the way round, in a frame
// whose angle 0 points at the picked face: e1 there, e2 round from it.
export function cylinderWall(cyl, face) {
  const A = [cyl.ax, cyl.ay, cyl.az];
  const al = Math.hypot(...A);
  const a = A.map((x) => x / al);
  const C = [cyl.cx || 0, cyl.cy || 0, cyl.cz || 0];
  const P = [face.cx - C[0], face.cy - C[1], face.cz - C[2]];
  const along = P[0] * a[0] + P[1] * a[1] + P[2] * a[2];
  const perp = P.map((x, i) => x - a[i] * along);
  const pl = Math.hypot(...perp);
  if (pl < 1e-9) return null;
  const e1 = perp.map((x) => x / pl);
  const e2 = [
    a[1] * e1[2] - a[2] * e1[1],
    a[2] * e1[0] - a[0] * e1[2],
    a[0] * e1[1] - a[1] * e1[0],
  ];
  const R = cyl.radius > 1e-3 ? cyl.radius : pl;
  const dot = (u, v) => u[0] * v[0] + u[1] * v[1] + u[2] * v[2];
  return {
    frame: [...e1, ...e2, ...a],
    wall: {
      pieces: [
        {
          kind: 1,
          s0: 0,
          s1: 2 * Math.PI * R,
          ends: 3,
          q: [dot(C, e1), dot(C, e2), R, 0, 1, 1],
        },
      ],
      period: 2 * Math.PI * R,
    },
    sAnchor: 0,
    wAnchor: dot([face.cx, face.cy, face.cz], a),
  };
}

// A curve run carried through the affine map m ([a, b, c, d, e, f]: x' = a x
// + b y + e, y' = c x + d y + f).  A circle stays one under a similarity and
// becomes an ellipse otherwise; an ellipse's new axes are the eigenvectors
// of M M^T, M taking its unit circle to it.  A bezier maps with its poles;
// an interp is built through its own (mapped) vertices.
export function affineCurveRun(run, m) {
  const [a, b, c, d, e, f] = m;
  const at = (p) => ({ x: a * p.x + b * p.y + e, y: c * p.x + d * p.y + f });
  if (run.type === "bezier")
    return {
      ...run,
      p0: at(run.p0),
      p1: at(run.p1),
      p2: at(run.p2),
      p3: at(run.p3),
    };
  if (run.type !== "arc" && run.type !== "ellipse") return run;
  const ctr = at({ x: run.cx, y: run.cy });
  const sx = Math.hypot(a, c),
    sy = Math.hypot(b, d);
  const similar =
    Math.abs(sx - sy) < 1e-12 * Math.max(sx, 1) &&
    Math.abs(a * b + c * d) < 1e-12 * Math.max(sx * sy, 1);
  if (run.type === "arc" && similar)
    return { ...run, cx: ctr.x, cy: ctr.y, r: run.r * sx };
  const rx = run.type === "arc" ? run.r : run.rx;
  const ry = run.type === "arc" ? run.r : run.ry;
  const t = run.type === "arc" ? 0 : (run.rotation ?? 0);
  const ux = (a * Math.cos(t) + b * Math.sin(t)) * rx;
  const uy = (c * Math.cos(t) + d * Math.sin(t)) * rx;
  const vx = (-a * Math.sin(t) + b * Math.cos(t)) * ry;
  const vy = (-c * Math.sin(t) + d * Math.cos(t)) * ry;
  const p = ux * ux + vx * vx;
  const q = ux * uy + vx * vy;
  const r = uy * uy + vy * vy;
  const mid = (p + r) / 2;
  const half = Math.hypot((p - r) / 2, q);
  return {
    start: run.start,
    count: run.count,
    type: "ellipse",
    cx: ctr.x,
    cy: ctr.y,
    rx: Math.sqrt(mid + half),
    ry: Math.sqrt(Math.max(mid - half, 0)),
    rotation: 0.5 * Math.atan2(2 * q, p - r),
  };
}

// The recipe: the centred loops (commonFrameLoops, with their runs) turned
// by the emboss angle, put at the anchor and offset, between offsets lo and
// hi along the wall's normal.
export function wrappedRecipe(loops, frame, wall, sAnchor, wAnchor, place) {
  const { ca, sa, offsetH, offsetV, lo, hi } = place;
  const m = [ca, -sa, sa, ca, sAnchor + offsetH, wAnchor + offsetV];
  const mapLoop = (poly, runs, ccw) => {
    const pts = poly.map((p) => ({
      x: ca * p.x - sa * p.y + m[4],
      y: sa * p.x + ca * p.y + m[5],
    }));
    const w = windLoopForOcc(
      pts,
      runs ? runs.map((r) => affineCurveRun(r, m)) : null,
      ccw,
    );
    return { flat: [...w.flat], curves: w.curves ? [...w.curves] : null };
  };
  const profiles = loops.map((lp) => {
    const o = mapLoop(lp.outer, lp.outerRuns, true);
    const hs = lp.holes.map((h, k) => mapLoop(h, lp.holeRuns?.[k], false));
    return {
      outer: o.flat,
      outerCurves: o.curves,
      holes: hs.map((h) => h.flat),
      holeCurves: hs.map((h) => h.curves),
    };
  });
  return {
    frame: [...frame],
    pieces: wall.pieces.flatMap((p) => [
      p.kind,
      p.s0,
      p.s1,
      ...p.q,
      p.ends ?? 0,
    ]),
    profiles,
    lo,
    hi,
    period: wall.period,
  };
}
