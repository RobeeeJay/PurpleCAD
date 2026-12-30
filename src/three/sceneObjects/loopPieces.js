// Dividing a sketch's shapes where they meet: the pieces the region finder
// (closedLoops.js#searchLoops) builds its node graph from.  Split out of
// closedLoops.js.

import {
  normalizeAngle,
  uniqueSortedNums,
  lineCrossIntersect,
  lineEndsOnLine,
  lineRoundContacts,
  roundOnRound,
  bezierEndsOn,
  bezierLineContacts,
  bezierRoundContacts,
  bezierBezierContacts,
  bezierPieces,
  arcSweepParam,
  lineEllipseContacts,
  ellipseCurveContacts,
  bezierEllipseContacts,
} from "./loopIntersect.js";
import { ellipsePoint } from "./polygonUtil.js";

// The pieces `solidEntries` ({ shape, origIdx }) divide each other into, the
// points each shape was divided at (`splitPts`, per shape after rects become
// lines), where a line ends on another without crossing it (`tPts`), and the
// circles and ellipses that were divided, whose whole loops then aren't
// regions of their own.
export function dividePieces(solidEntries, EPS) {
  // ── Expand rects to 4 line segments so they participate in intersection
  // expandedEntries: { shape (line/arc/bezier/circle/ellipse), origIdx }
  const expandedEntries = [];
  solidEntries.forEach(({ shape, origIdx }) => {
    if (shape.type === "rect") {
      const { x1, y1, x2, y2 } = shape;
      expandedEntries.push({
        shape: { type: "line", x1, y1, x2, y2: y1 },
        origIdx,
      });
      expandedEntries.push({
        shape: { type: "line", x1: x2, y1, x2, y2 },
        origIdx,
      });
      expandedEntries.push({
        shape: { type: "line", x1: x2, y1: y2, x2: x1, y2 },
        origIdx,
      });
      expandedEntries.push({
        shape: { type: "line", x1, y1: y2, x2: x1, y2: y1 },
        origIdx,
      });
    } else {
      expandedEntries.push({ shape, origIdx });
    }
  });

  // ── Compute pairwise intersection points ─────────────────────────────
  // splitPts[i] = list of split parameters/angles on expandedEntries[i]
  const splitPts = expandedEntries.map(() => []);
  // Where a line ends on another without crossing it (see mergeThroughT).
  const tPts = [];

  // Circles and arcs divide where a curve crosses them or ends on them, and
  // an arc ending partway along a line divides the line (loopIntersect.js).
  const isRound = (s) => s.type === "circle" || s.type === "arc";
  const lineMeetsRound = (li, ri) => {
    const c = lineRoundContacts(
      expandedEntries[li].shape,
      expandedEntries[ri].shape,
      EPS,
    );
    for (const p of c.line) splitPts[li].push({ value: p.t, x: p.x, y: p.y });
    for (const p of c.round)
      splitPts[ri].push({ value: p.angle, x: p.x, y: p.y, isAngle: true });
    tPts.push(...c.tees);
  };
  const bezierMeets = (bi, ti) => {
    const bezier = expandedEntries[bi].shape;
    const target = expandedEntries[ti].shape;
    for (const p of bezierEndsOn(bezier, target, EPS)) {
      if (target.type === "line") {
        splitPts[ti].push({ value: p.t, x: p.x, y: p.y });
        tPts.push(p);
      } else
        splitPts[ti].push({ value: p.angle, x: p.x, y: p.y, isAngle: true });
    }
    const c =
      target.type === "line"
        ? bezierLineContacts(bezier, target, EPS)
        : bezierRoundContacts(bezier, target, EPS);
    for (const p of c.bezier) splitPts[bi].push({ value: p.t, x: p.x, y: p.y });
    for (const p of c.line ?? [])
      splitPts[ti].push({ value: p.t, x: p.x, y: p.y });
    for (const p of c.round ?? [])
      splitPts[ti].push({ value: p.angle, x: p.x, y: p.y, isAngle: true });
  };
  const lineMeetsEllipse = (li, ei) => {
    const c = lineEllipseContacts(
      expandedEntries[li].shape,
      expandedEntries[ei].shape,
      EPS,
    );
    for (const p of c.line) splitPts[li].push({ value: p.t, x: p.x, y: p.y });
    for (const p of c.ellipse)
      splitPts[ei].push({ value: p.t, x: p.x, y: p.y, isAngle: true });
  };
  const ellipseMeets = (ei, oi) => {
    const other = expandedEntries[oi].shape;
    const c = ellipseCurveContacts(expandedEntries[ei].shape, other, EPS);
    for (const p of c.ellipse)
      splitPts[ei].push({ value: p.t, x: p.x, y: p.y, isAngle: true });
    for (const p of c.other)
      splitPts[oi].push({ value: p.value, x: p.x, y: p.y, isAngle: true });
  };
  const bezierMeetsEllipse = (bi, ei) => {
    const c = bezierEllipseContacts(
      expandedEntries[bi].shape,
      expandedEntries[ei].shape,
      EPS,
    );
    for (const p of c.bezier) splitPts[bi].push({ value: p.t, x: p.x, y: p.y });
    for (const p of c.ellipse)
      splitPts[ei].push({ value: p.t, x: p.x, y: p.y, isAngle: true });
  };
  const dividesAtEnds = (s) => s.type === "line" || isRound(s);
  const roundMeetsRound = (ai, bi) => {
    for (const p of roundOnRound(
      expandedEntries[ai].shape,
      expandedEntries[bi].shape,
      EPS,
    ))
      splitPts[bi].push({ value: p.angle, x: p.x, y: p.y, isAngle: true });
  };

  for (let i = 0; i < expandedEntries.length; i++) {
    for (let j = i + 1; j < expandedEntries.length; j++) {
      if (expandedEntries[i].origIdx === expandedEntries[j].origIdx) continue; // same source shape
      const si = expandedEntries[i].shape,
        sj = expandedEntries[j].shape;

      if (si.type === "line" && sj.type === "line") {
        const pt = lineCrossIntersect(si, sj);
        if (pt) {
          splitPts[i].push({ value: pt.ti, x: pt.x, y: pt.y });
          splitPts[j].push({ value: pt.tj, x: pt.x, y: pt.y });
        } else {
          for (const q of lineEndsOnLine(si, sj, EPS)) {
            splitPts[i].push({ value: q.t, x: q.x, y: q.y, along: q.along });
            tPts.push(q);
          }
          for (const q of lineEndsOnLine(sj, si, EPS)) {
            splitPts[j].push({ value: q.t, x: q.x, y: q.y, along: q.along });
            tPts.push(q);
          }
        }
      } else if (si.type === "line" && sj.type === "ellipse") {
        lineMeetsEllipse(i, j);
      } else if (si.type === "ellipse" && sj.type === "line") {
        lineMeetsEllipse(j, i);
      } else if (
        si.type === "ellipse" &&
        (sj.type === "ellipse" || isRound(sj))
      ) {
        ellipseMeets(i, j);
      } else if (isRound(si) && sj.type === "ellipse") {
        ellipseMeets(j, i);
      } else if (si.type === "bezier" && sj.type === "ellipse") {
        bezierMeetsEllipse(i, j);
      } else if (si.type === "ellipse" && sj.type === "bezier") {
        bezierMeetsEllipse(j, i);
      } else if (si.type === "line" && isRound(sj)) {
        lineMeetsRound(i, j);
      } else if (isRound(si) && sj.type === "line") {
        lineMeetsRound(j, i);
      } else if (isRound(si) && isRound(sj)) {
        roundMeetsRound(i, j);
        roundMeetsRound(j, i);
      } else if (si.type === "bezier" && dividesAtEnds(sj)) {
        bezierMeets(i, j);
      } else if (dividesAtEnds(si) && sj.type === "bezier") {
        bezierMeets(j, i);
      } else if (si.type === "bezier" && sj.type === "bezier") {
        const c = bezierBezierContacts(si, sj, EPS);
        for (const p of c.a) splitPts[i].push({ value: p.t, x: p.x, y: p.y });
        for (const p of c.b) splitPts[j].push({ value: p.t, x: p.x, y: p.y });
      }
    }
  }

  // ── Split shapes at intersection points ──────────────────────────────
  const subEntries = []; // { shape (line or arc), origIdx }
  const splitCircleOrigIdxs = new Set(); // circles that were split → skip direct-loop path
  const splitEllipseOrigIdxs = new Set();

  for (let i = 0; i < expandedEntries.length; i++) {
    const { shape, origIdx } = expandedEntries[i];
    const pts = splitPts[i];

    if (pts.length === 0) {
      subEntries.push({ shape, origIdx });
      continue;
    }

    if (shape.type === "line") {
      // By distance, as the curve it crosses is divided: in parameter, a
      // crossing 6 um from a long line's end was taken for the end, and the
      // line stopped short of the node the curve was divided at.
      const len = Math.hypot(shape.x2 - shape.x1, shape.y2 - shape.y1);
      const ts = uniqueSortedNums(
        pts.map((p) => p.value),
        EPS / len,
      ).filter((t) => t * len > EPS && (1 - t) * len > EPS);
      if (ts.length === 0) {
        subEntries.push({ shape, origIdx });
        continue;
      }
      const bounds = [0, ...ts, 1];
      for (let k = 0; k < bounds.length - 1; k++) {
        const t1 = bounds[k],
          t2 = bounds[k + 1];
        subEntries.push({
          shape: {
            type: "line",
            x1: shape.x1 + t1 * (shape.x2 - shape.x1),
            y1: shape.y1 + t1 * (shape.y2 - shape.y1),
            x2: shape.x1 + t2 * (shape.x2 - shape.x1),
            y2: shape.y1 + t2 * (shape.y2 - shape.y1),
          },
          origIdx,
          line: i,
        });
      }
    } else if (shape.type === "circle") {
      const angEps = EPS / Math.max(shape.r, 0.01);
      const rawAngles = uniqueSortedNums(
        pts.map((p) => normalizeAngle(p.value)),
        angEps,
      );
      if (rawAngles.length < 2) {
        subEntries.push({ shape, origIdx });
        continue;
      }
      splitCircleOrigIdxs.add(origIdx);
      for (let k = 0; k < rawAngles.length; k++) {
        const startAngle = rawAngles[k];
        let endAngle = rawAngles[(k + 1) % rawAngles.length];
        if (endAngle <= startAngle) endAngle += 2 * Math.PI;
        subEntries.push({
          shape: {
            type: "arc",
            cx: shape.cx,
            cy: shape.cy,
            r: shape.r,
            startAngle,
            endAngle,
          },
          origIdx,
        });
      }
    } else if (shape.type === "ellipse") {
      // Divided at its parameter, as a circle is at its angle: a parameter
      // step moves a point at most the larger radius times as far.
      const tEps = EPS / Math.max(shape.rx, shape.ry, 0.01);
      const ts = uniqueSortedNums(
        pts.map((p) => normalizeAngle(p.value)),
        tEps,
      );
      if (ts.length < 2) {
        subEntries.push({ shape, origIdx });
        continue;
      }
      splitEllipseOrigIdxs.add(origIdx);
      for (let k = 0; k < ts.length; k++) {
        let endAngle = ts[(k + 1) % ts.length];
        if (endAngle <= ts[k]) endAngle += 2 * Math.PI;
        subEntries.push({
          shape: {
            type: "ellipseArc",
            cx: shape.cx,
            cy: shape.cy,
            rx: shape.rx,
            ry: shape.ry,
            rotation: shape.rotation ?? 0,
            startAngle: ts[k],
            endAngle,
          },
          origIdx,
        });
      }
    } else if (shape.type === "arc") {
      const span = Math.abs(shape.endAngle - shape.startAngle);
      const angEps = EPS / Math.max(shape.r, 0.01);
      const us = uniqueSortedNums(
        pts
          .map((p) => arcSweepParam(shape, normalizeAngle(p.value), angEps))
          .filter((u) => u != null),
        angEps / span,
      ).filter((u) => u * span > angEps && (1 - u) * span > angEps);
      if (us.length === 0) {
        subEntries.push({ shape, origIdx });
        continue;
      }
      const d = shape.endAngle - shape.startAngle;
      const bounds = [0, ...us, 1];
      for (let k = 0; k < bounds.length - 1; k++)
        subEntries.push({
          shape: {
            ...shape,
            startAngle: shape.startAngle + bounds[k] * d,
            endAngle: shape.startAngle + bounds[k + 1] * d,
          },
          origIdx,
        });
    } else if (shape.type === "bezier") {
      const cuts = pts.map((p) => ({ t: p.value }));
      for (const piece of bezierPieces(shape, cuts, EPS))
        subEntries.push({ shape: piece, origIdx });
    } else {
      subEntries.push({ shape, origIdx });
    }
  }

  return {
    subEntries,
    splitPts,
    tPts,
    splitCircleOrigIdxs,
    splitEllipseOrigIdxs,
  };
}

// How far `p` is off a line or conic, to first order, and the unit direction
// that distance grows in.
function offCurve(sh, p) {
  if (sh.type === "line") {
    const dx = sh.x2 - sh.x1,
      dy = sh.y2 - sh.y1;
    const len = Math.hypot(dx, dy);
    const d = ((p.x - sh.x1) * dy - (p.y - sh.y1) * dx) / len;
    return { d, nx: dy / len, ny: -dx / len };
  }
  const dx = p.x - sh.cx,
    dy = p.y - sh.cy;
  if (sh.type === "arc") {
    const len = Math.hypot(dx, dy);
    return { d: len - sh.r, nx: dx / len, ny: dy / len };
  }
  const cos = Math.cos(sh.rotation),
    sin = Math.sin(sh.rotation);
  const u = (dx * cos + dy * sin) / sh.rx ** 2,
    v = (dy * cos - dx * sin) / sh.ry ** 2;
  const len = Math.hypot(u, v);
  const f = (u * sh.rx) ** 2 + (v * sh.ry) ** 2 - 1;
  return {
    d: f / (2 * len),
    nx: (u * cos - v * sin) / len,
    ny: (u * sin + v * cos) / len,
  };
}

// The point near `p` where two curves cross, or null when they only touch
// there or cross further than `reach` away.
function crossingNear(a, b, p, reach) {
  let q = p;
  for (let k = 0; k < 8; k++) {
    const f = offCurve(a, q),
      g = offCurve(b, q);
    const det = f.nx * g.ny - f.ny * g.nx;
    if (Math.abs(det) < 0.01) return null;
    q = {
      x: q.x + (g.d * f.ny - f.d * g.ny) / det,
      y: q.y + (f.d * g.nx - g.d * f.nx) / det,
    };
  }
  return Math.hypot(q.x - p.x, q.y - p.y) <= reach ? q : null;
}

const pieceEnds = (sh) => {
  if (sh.type === "line")
    return [
      { x: sh.x1, y: sh.y1 },
      { x: sh.x2, y: sh.y2 },
    ];
  if (sh.type === "bezier") return [sh.p0, sh.p3];
  const at =
    sh.type === "arc"
      ? (a) => ({
          x: sh.cx + sh.r * Math.cos(a),
          y: sh.cy + sh.r * Math.sin(a),
        })
      : (a) => ellipsePoint(sh, a);
  return [at(sh.startAngle), at(sh.endAngle)];
};

// A piece with one of its ends at `p`: a bezier's handle goes with its end, so
// it leaves in the direction it did, and an arc keeps its circle.
function endedAt(sh, atStart, p) {
  if (sh.type === "line")
    return atStart ? { ...sh, x1: p.x, y1: p.y } : { ...sh, x2: p.x, y2: p.y };
  if (sh.type === "bezier") {
    const [end, handle] = atStart ? ["p0", "p1"] : ["p3", "p2"];
    const dx = p.x - sh[end].x,
      dy = p.y - sh[end].y;
    return {
      ...sh,
      [end]: { x: p.x, y: p.y },
      [handle]: { x: sh[handle].x + dx, y: sh[handle].y + dy },
    };
  }
  const key = atStart ? "startAngle" : "endAngle";
  const dx = p.x - sh.cx,
    dy = p.y - sh.cy;
  let to = Math.atan2(dy, dx);
  if (sh.type === "ellipseArc") {
    const cos = Math.cos(sh.rotation),
      sin = Math.sin(sh.rotation);
    to = Math.atan2(
      (dy * cos - dx * sin) / sh.ry,
      (dx * cos + dy * sin) / sh.rx,
    );
  }
  const turn = normalizeAngle(to - sh[key] + Math.PI) - Math.PI;
  return { ...sh, [key]: sh[key] + turn };
}

// The pieces with one end at each node.  A node takes in ends up to EPS apart,
// and a region's corner used to be the end of whichever piece it went on
// along, so the piece before it stopped up to that far short.  OCC won't run a
// curve to a corner that isn't on it, and the addon then built the whole curve
// as its samples, in flat facets: 253 curves of 18 of the 201 Fusion designs,
// walls that no fillet would run along.  A straight line passing through stays
// straight and an arc on its circle; the ends of lines and beziers come to
// them.  Two arcs that only touch are left as they are.
//
// For drawing the outlines, not for finding them: which way round a node its
// curves leave is read off the pieces as they were.  Moved, a spline leaving
// a line at a hair's angle changed sides, and three sketches lost their main
// outline.
export function settledPieces(subEntries, shapeNodes, nodes, EPS) {
  const settled = subEntries.map((e) => e.shape);
  const at = nodes.map(() => []);
  shapeNodes.forEach((sn, si) => {
    if (!sn || sn.a === sn.b) return;
    const [a, b] = pieceEnds(settled[si]);
    at[sn.a].push({ si, atStart: true, p: a });
    at[sn.b].push({ si, atStart: false, p: b });
  });
  for (const ends of at) {
    const apart = (e) => Math.hypot(e.p.x - ends[0].p.x, e.p.y - ends[0].p.y);
    if (ends.every((e) => apart(e) < 1e-9)) continue;
    const lineOf = (e) => subEntries[e.si].line;
    const through = ends.filter(
      (e, k) =>
        lineOf(e) != null && ends.findIndex((o) => lineOf(o) === lineOf(e)) < k,
    );
    const conics = ends.filter((e) => /arc$/i.test(settled[e.si].type));
    const fixed = [...through, ...conics];
    let p = (fixed[0] ?? ends[0]).p;
    for (const other of fixed.slice(1)) {
      const [a, b] = [fixed[0], other].map((e) => subEntries[e.si].shape);
      const both = crossingNear(a, b, p, 2 * EPS);
      if (!both) continue;
      p = both;
      break;
    }
    for (const e of ends) settled[e.si] = endedAt(settled[e.si], e.atStart, p);
  }
  return settled;
}
