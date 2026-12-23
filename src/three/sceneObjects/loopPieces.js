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
