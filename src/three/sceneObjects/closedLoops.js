// Closed-loop region detection: turns a set of sketch shapes into the nested
// boundary/hole polygons that extrude-profile selection and fill rendering use.
//   shapes → findClosedLoopsWithShapes → groupLoopsWithHoles
// Pure geometry primitives live in loopIntersect.js (crossings/sampling) and
// polygonUtil.js (winding/area/containment); both are re-exported here so the
// long-standing import surface of this module is unchanged.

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
  arcSegsN,
  arcSweepParam,
  lineEllipseContacts,
  pieceSweep,
} from "./loopIntersect.js";
import {
  groupLoopsWithHoles,
  signedPolyAreaXY,
  reverseEdgeCurves,
  ellipsePoint,
} from "./polygonUtil.js";
import { cogShapeLoops } from "../cogGeometry.js";
import { appendSamples, arrangementFaces } from "./arrangementFaces.js";
import { cachedLoops } from "./loopCache.js";
import { MM_PER_UNIT } from "./dimensions.js";

export {
  signedPolyAreaXY,
  groupLoopsWithHoles,
  withWinding,
  polyContainsPoint,
  polyCentroid,
  polyAreaCentroid,
  polyArea,
  profileAnchor,
  reverseEdgeCurves,
  windLoopForOcc,
  windLoop,
  packWorldCurveRuns,
} from "./polygonUtil.js";

// Enumerating every simple cycle is exact for a small sketch -- and existing
// documents' extrudes are matched against what it returns, so small sketches
// keep it -- but beyond this many cycles the sketch is an overlapping
// arrangement, and its regions are the faces below.
const MAX_ENUMERATED_CYCLES = 128;
const MAX_PIECES = 10000;
const MAX_CYCLE_EDGES = 2000;

export const findClosedLoopsWithShapes = (
  shapes,
  curveSegments = 32,
  precision = null,
) => cachedLoops(searchLoops, shapes, curveSegments, precision);

function searchLoops(shapes, curveSegments, precision) {
  const EPS = 1e-4;

  // ── Filter solid shapes ───────────────────────────────────────────────
  // Projected geometry participates in region detection (so an enclosed area
  // bounded by projected edges is extrudable).  It is deduped of coincident /
  // zero-length segments at projection time so it isn't a degenerate input.
  const solidEntries = [];
  shapes.forEach((s, i) => {
    // Bevel (fillet) arcs are real profile geometry — they bridge the two
    // trimmed legs, so a filleted corner only closes if the arc participates.
    // Construction (dashed) geometry is excluded; text is handled separately
    // below (its stored glyph contours are already closed loops).
    if (!s.dashed && s.type !== "text" && s.type !== "cog")
      solidEntries.push({ shape: s, origIdx: i });
  });

  // Text and cogs: each stored contour is already a closed loop positioned at
  // the shape's anchor.  Feed them in directly — NOT through the pairwise-
  // intersect + cycle DFS, which dense glyph or tooth geometry would choke — so
  // filled/extruded text and cogs work.  groupLoopsWithHoles nests the counters
  // (the hole in "o", a cog's centre hole).
  const textLoops = [];
  shapes.forEach((s, i) => {
    if (s.type === "cog") {
      // At the active resolution, like the circles and arcs around it -- the
      // cached outline is a fixed coarse one, and an extruded cog made from
      // it never got finer with the resolution.
      const tol = precision != null ? precision / MM_PER_UNIT : null;
      for (const { polygon, curves } of cogShapeLoops(s, tol))
        if (polygon.length >= 3)
          textLoops.push({ polygon, shapeIndices: [i], curves });
      return;
    }
    if (s.type !== "text" || !Array.isArray(s.contours)) return;
    s.contours.forEach((c, ci) => {
      // Drop a duplicated closing point (font glyph contours repeat the start
      // point) so the loop is a clean polygon — a zero-length closing segment
      // makes OCC's extrude wire-builder reject the profile.
      let pts = c;
      if (pts.length >= 2) {
        const a = pts[0],
          b = pts[pts.length - 1];
        if (Math.hypot(a.x - b.x, a.y - b.y) < 1e-6) pts = pts.slice(0, -1);
      }
      if (pts.length < 3) return;
      // Its glyph curves, when the shape caches them (text made or refreshed
      // since exact curves), placed at the anchor like the points.
      const at = (p) => ({ x: p.x + s.x, y: p.y + s.y });
      textLoops.push({
        polygon: pts.map(at),
        shapeIndices: [i],
        curves:
          pts === c
            ? (s.contourCurves?.[ci] || []).map((r) => ({
                ...r,
                p0: at(r.p0),
                p1: at(r.p1),
                p2: at(r.p2),
                p3: at(r.p3),
              }))
            : [],
      });
    });
  });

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

  // Past this many pieces, region finding gives up rather than hold up every
  // sketch edit; the geometry still draws.  It was 2500, for a node merge
  // that scanned every node (a dense wireframe froze the app), and a Fusion
  // sketch of lettering at 3088 pieces then had no regions at all.  With
  // the merge on a grid and the hole grouping filtered by boxes, measured
  // near the limit: random crossing lines 0.2 s at 8.5k pieces, a grid
  // 0.3 s at 7.3k, overlapping circles (the costliest per piece) 1.4 s at
  // 9.4k; the lettering 0.4 s.
  if (subEntries.length > MAX_PIECES) return textLoops;

  // ── Build adjacency graph from sub-shapes ────────────────────────────
  // Nodes are found through a grid of EPS cells, so the merge is linear: a
  // scan of every node for every end point took 2 s of a 28,800-piece grid's
  // 2.3.  The answer is the scan's -- the first node within EPS -- since every
  // node within EPS lies in the 3 x 3 cells round the point.
  const nodes = [];
  const cells = new Map();
  const cellKey = (i, j) => `${i},${j}`;
  const findNode = (x, y) => {
    const ci = Math.floor(x / EPS),
      cj = Math.floor(y / EPS);
    let best = -1;
    for (let di = -1; di <= 1; di++)
      for (let dj = -1; dj <= 1; dj++)
        for (const i of cells.get(cellKey(ci + di, cj + dj)) ?? [])
          if (
            (best < 0 || i < best) &&
            Math.hypot(nodes[i].x - x, nodes[i].y - y) < EPS
          )
            best = i;
    return best;
  };
  const getNode = (x, y) => {
    const found = findNode(x, y);
    if (found >= 0) return found;
    nodes.push({ x, y });
    const key = cellKey(Math.floor(x / EPS), Math.floor(y / EPS));
    if (!cells.has(key)) cells.set(key, []);
    cells.get(key).push(nodes.length - 1);
    return nodes.length - 1;
  };

  const shapeNodes = subEntries.map(({ shape }) => {
    if (shape.type === "line")
      return { a: getNode(shape.x1, shape.y1), b: getNode(shape.x2, shape.y2) };
    if (shape.type === "arc")
      return {
        a: getNode(
          shape.cx + Math.cos(shape.startAngle) * shape.r,
          shape.cy + Math.sin(shape.startAngle) * shape.r,
        ),
        b: getNode(
          shape.cx + Math.cos(shape.endAngle) * shape.r,
          shape.cy + Math.sin(shape.endAngle) * shape.r,
        ),
      };
    if (shape.type === "bezier")
      return {
        a: getNode(shape.p0.x, shape.p0.y),
        b: getNode(shape.p3.x, shape.p3.y),
      };
    if (shape.type === "ellipseArc") {
      const a = ellipsePoint(shape, shape.startAngle);
      const b = ellipsePoint(shape, shape.endAngle);
      return { a: getNode(a.x, a.y), b: getNode(b.x, b.y) };
    }
    return null;
  });

  // Two pieces of one kind between the same two nodes, through the same
  // middle, are one edge drawn twice.  Straight ones: a construction leg laid
  // along a rectangle's side, once the side is split where the next leg
  // starts on it.  Kept, they made a cycle of no area and could stand in for
  // the side, so the outline loop named the leg instead of the side and a
  // profile matched by its shapes stopped finding it.  Arcs and beziers: a
  // circle or spline drawn twice and divided by something, whose copies
  // doubled every cycle through them -- a fan's sketch of two rings drawn
  // twice passed the enumeration limit and came back as one region of ten.
  // The piece from the earlier shape -- the outline, drawn first -- is kept.
  const middle = (sh) => {
    if (sh.type === "line")
      return { x: (sh.x1 + sh.x2) / 2, y: (sh.y1 + sh.y2) / 2 };
    if (sh.type === "arc") {
      let end = sh.endAngle;
      while (end < sh.startAngle) end += 2 * Math.PI;
      const a = (sh.startAngle + end) / 2;
      return { x: sh.cx + sh.r * Math.cos(a), y: sh.cy + sh.r * Math.sin(a) };
    }
    if (sh.type === "ellipseArc")
      return ellipsePoint(sh, (sh.startAngle + sh.endAngle) / 2);
    return {
      x: (sh.p0.x + 3 * sh.p1.x + 3 * sh.p2.x + sh.p3.x) / 8,
      y: (sh.p0.y + 3 * sh.p1.y + 3 * sh.p2.y + sh.p3.y) / 8,
    };
  };
  const piecesAt = new Map();
  shapeNodes.forEach((sn, si) => {
    if (!sn || sn.a === sn.b) return;
    const sh = subEntries[si].shape;
    const key = `${Math.min(sn.a, sn.b)},${Math.max(sn.a, sn.b)}`;
    const m = middle(sh);
    const here = piecesAt.get(key) ?? [];
    const k = here.findIndex((p) => {
      const o = subEntries[p].shape;
      if (o.type !== sh.type) return false;
      const q = middle(o);
      return Math.hypot(q.x - m.x, q.y - m.y) < EPS;
    });
    if (k < 0) return piecesAt.set(key, [...here, si]);
    const prev = here[k];
    const drop = subEntries[si].origIdx < subEntries[prev].origIdx ? prev : si;
    shapeNodes[drop] = null;
    if (drop === prev) here[k] = si;
  });

  // A line split where another line merely ENDS on it is still one edge of a
  // loop that runs straight past the junction.  Sampled as two pieces it put a
  // vertex mid-side, and the extrude built that side as two faces: the project
  // box lid's plate, whose screw-hole legs end on its sides, then had its outer
  // faces split and push/pull could no longer offset them together.  Only
  // T-junctions merge -- a crossing split was always kept, and saved face
  // names (`side{k}`) count those vertices.
  const tNodes = new Set();
  for (const q of tPts) {
    const n = findNode(q.x, q.y);
    if (n >= 0 && !q.along) tNodes.add(n);
  }
  const startOf = (sh, fwd) =>
    fwd ? { x: sh.x1, y: sh.y1 } : { x: sh.x2, y: sh.y2 };
  const endOf = (sh, fwd) => startOf(sh, !fwd);
  // steps: a loop's edges in order, { si, fwd, from: node it leaves }.
  // Two lines overlapping along one line divide each other where each ends,
  // and a loop runs from a piece of one into a piece of the other: those
  // join too, or a short line drawn over a side would add two vertices to it
  // (and renumber the side's faces).  Only where nothing but such an end
  // divides: at a T-junction an outline passing from one line to another
  // along it always kept its vertex (two overlapping rectangles' union), and
  // saved face names count it -- as they count a crossing there.
  const alongNodes = new Set();
  const dividedOtherwise = new Set();
  for (const p of splitPts.flat()) {
    const n = findNode(p.x, p.y);
    if (n >= 0) (p.along ? alongNodes : dividedOtherwise).add(n);
  }
  for (const n of dividedOtherwise) alongNodes.delete(n);
  const alongOneLine = (a, b) => {
    const ax = a.x2 - a.x1,
      ay = a.y2 - a.y1,
      bx = b.x2 - b.x1,
      by = b.y2 - b.y1;
    return (
      Math.abs(ax * by - ay * bx) <
      1e-6 * Math.hypot(ax, ay) * Math.hypot(bx, by)
    );
  };
  const mergeThroughT = (steps) => {
    const n = steps.length;
    const joins = (k) => {
      const a = subEntries[steps[(k - 1 + n) % n].si];
      const b = subEntries[steps[k].si];
      if (a.line != null && a.line === b.line && tNodes.has(steps[k].from))
        return true;
      return (
        a.shape.type === "line" &&
        b.shape.type === "line" &&
        alongNodes.has(steps[k].from) &&
        alongOneLine(a.shape, b.shape)
      );
    };
    const first = steps.findIndex((_, k) => !joins(k));
    if (first < 0)
      return steps.map((st) => ({
        shape: subEntries[st.si].shape,
        fwd: st.fwd,
      }));
    const out = [];
    for (let m = 0; m < n; m++) {
      const k = (first + m) % n;
      const st = steps[k];
      const sh = subEntries[st.si].shape;
      if (m > 0 && joins(k)) {
        const last = out[out.length - 1];
        const e = endOf(sh, st.fwd);
        last.shape = { ...last.shape, x2: e.x, y2: e.y };
      } else if (
        sh.type === "line" &&
        (subEntries[st.si].line != null || joins((k + 1) % n))
      ) {
        const a = startOf(sh, st.fwd);
        const b = endOf(sh, st.fwd);
        out.push({
          shape: { type: "line", x1: a.x, y1: a.y, x2: b.x, y2: b.y },
          fwd: true,
        });
      } else out.push({ shape: sh, fwd: st.fwd });
    }
    return out;
  };

  const adj = {};
  shapeNodes.forEach((sn, si) => {
    if (!sn || sn.a === sn.b) return;
    (adj[sn.a] = adj[sn.a] || []).push({ si, otherNode: sn.b });
    (adj[sn.b] = adj[sn.b] || []).push({ si, otherNode: sn.a });
  });

  // ── Handle parallel edges (multiple edges between the same pair of
  // nodes).  When a circle intersects a line, both create edges between
  // the same two intersection nodes.  We need to:
  //   1. Explicitly generate 2-edge cycles for every pair of parallel
  //      edges (these represent sub-regions like a circular segment or a
  //      full circle).
  //   2. Remove non-canonical edges from adj so the DFS only traverses
  //      one edge per node-pair, preventing spurious "triangle-with-arc"
  //      cycles.
  const cycleKeys = new Set();
  const results = [];

  const nodePairToEdges = new Map();
  shapeNodes.forEach((sn, si) => {
    if (!sn || sn.a === sn.b) return;
    const key = `${Math.min(sn.a, sn.b)},${Math.max(sn.a, sn.b)}`;
    if (!nodePairToEdges.has(key)) nodePairToEdges.set(key, []);
    nodePairToEdges.get(key).push(si);
  });

  nodePairToEdges.forEach((edges) => {
    if (edges.length < 2) return;
    const sn0 = shapeNodes[edges[0]];
    const N1 = Math.min(sn0.a, sn0.b);
    const N2 = Math.max(sn0.a, sn0.b);
    for (let i = 0; i < edges.length; i++) {
      for (let j = i + 1; j < edges.length; j++) {
        const si1 = edges[i],
          si2 = edges[j];
        const cycleKey = `${Math.min(si1, si2)},${Math.max(si1, si2)}`;
        if (cycleKeys.has(cycleKey)) continue;
        cycleKeys.add(cycleKey);
        const sn1 = shapeNodes[si1],
          sn2 = shapeNodes[si2];
        const sh1 = subEntries[si1].shape,
          sh2 = subEntries[si2].shape;
        const ang1 = pieceSweep(sh1);
        const ang2 = pieceSweep(sh2);
        const poly = [];
        const curves = [];
        const idxSet = new Set();
        appendSamples(
          poly,
          curves,
          sh1,
          sn1.a === N1,
          arcSegsN(sh1, ang1, curveSegments, precision),
        );
        idxSet.add(subEntries[si1].origIdx);
        appendSamples(
          poly,
          curves,
          sh2,
          sn2.a === N2,
          arcSegsN(sh2, ang2, curveSegments, precision),
        );
        idxSet.add(subEntries[si2].origIdx);
        results.push({ polygon: poly, shapeIndices: [...idxSet], curves });
      }
    }
    // Keep all edges (including arc edges that have a parallel line
    // segment) in adj so the DFS can find the "shape minus circle"
    // sub-region — e.g. the part of a rectangle that excludes the area
    // of a circle crossing one of its sides.  The explicit 2-edge cycles
    // above already capture the small arc-vs-line sub-regions; the DFS
    // then adds the larger complement cycles.
  });

  // ── DFS cycle detection ─────────────────────────────────────────────
  // Enumerating every cycle is exponential in the graph's branching, so a dense
  // intersection graph (e.g. a projected body's wireframe with many crossing
  // edges) would otherwise freeze the app.  Bound the total exploration: when
  // the budget runs out, take the arrangement's faces, as for too many cycles
  // below.  It used to keep the cycles found so far, but depth first those are
  // few: a sketch of four nested rectangles crossed by four lines (54 nodes)
  // spent the whole budget on long paths from the first node and closed two
  // cycles, so 35 of its 37 regions were missing.
  const cycles = [];
  let dfsBudget = 150000;
  // Enumerating every cycle also returns every UNION of adjacent regions, so
  // the count explodes with overlap: six overlapping circles gave 6211 loops
  // (1.28M points), and grouping them into regions took 142 s on the main
  // thread -- the window froze while a copy was nudged over its original.
  // Past this many, stop and take the arrangement's faces instead.
  let overflow = results.length > MAX_ENUMERATED_CYCLES;
  // The depth limit counts BRANCH points, not edges.  It used to be 24 edges,
  // so an outline longer than 25 was never a region: a 30-sided polygon, or a
  // curve imported as a chain of beziers.  A point where only two edges meet
  // is a plain step along one boundary -- it offers no choice, so it adds
  // nothing to the search the limit exists to bound, and every cycle the old
  // rule found is found the same way.  MAX_CYCLE_EDGES only keeps the
  // per-step path copies affordable.
  // The path, the edges on it and the nodes it visits are shared and
  // backtracked, not copied at every step: copies made each step cost the
  // path's length, and a spline's chain of a few hundred beziers, once its
  // crossings were branch points, spent 150 ms of every region search there.
  const path = [];
  const onPath = new Set();
  const visited = new Set();
  const dfs = (start, cur, branches) => {
    if (branches > 24 || path.length > MAX_CYCLE_EDGES || overflow) return;
    if (--dfsBudget < 0) {
      overflow = true;
      return;
    }
    for (const { si, otherNode } of adj[cur] || []) {
      if (onPath.has(si)) continue;
      if (otherNode === start && path.length >= 2) {
        const key = [...path.map((e) => e.si), si].sort().join(",");
        if (!cycleKeys.has(key)) {
          cycleKeys.add(key);
          cycles.push([...path, { si, fromNode: cur, toNode: otherNode }]);
          if (results.length + cycles.length > MAX_ENUMERATED_CYCLES) {
            overflow = true;
            return;
          }
        }
        continue;
      }
      if (visited.has(otherNode)) continue;
      path.push({ si, fromNode: cur, toNode: otherNode });
      onPath.add(si);
      visited.add(otherNode);
      dfs(
        start,
        otherNode,
        branches + ((adj[otherNode] || []).length > 2 ? 1 : 0),
      );
      path.pop();
      onPath.delete(si);
      visited.delete(otherNode);
    }
  };
  // A component with no branch point is one plain loop with one cycle: walk
  // it from its first node only.  Starting from every node re-walked the
  // whole loop each time, n^2 steps against the shared budget, which a
  // loop of a few hundred edges would exhaust.  Components that branch are
  // searched from every node as before, so the order regions come out in is
  // unchanged.
  const plainLoopDone = new Set();
  const componentOf = new Map();
  const isPlainLoop = new Map();
  Object.keys(adj).forEach((n) => {
    const ni = parseInt(n);
    if (componentOf.has(ni)) return;
    const stack = [ni];
    let plain = true;
    componentOf.set(ni, ni);
    while (stack.length) {
      const cur = stack.pop();
      if ((adj[cur] || []).length !== 2) plain = false;
      for (const { otherNode } of adj[cur] || [])
        if (!componentOf.has(otherNode)) {
          componentOf.set(otherNode, ni);
          stack.push(otherNode);
        }
    }
    isPlainLoop.set(ni, plain);
  });
  Object.keys(adj).forEach((n) => {
    const ni = parseInt(n);
    if ((adj[ni] || []).length < 2) return;
    const comp = componentOf.get(ni);
    if (isPlainLoop.get(comp)) {
      if (plainLoopDone.has(comp)) return;
      plainLoopDone.add(comp);
    }
    visited.add(ni);
    dfs(ni, ni, 0);
    visited.delete(ni);
  });

  if (overflow) {
    // The faces replace BOTH the enumerated cycles and the parallel-edge pairs
    // above -- those pairs are faces too, and would come back twice.
    results.length = 0;
    cycles.length = 0;
    results.push(
      ...arrangementFaces(
        shapeNodes,
        subEntries,
        nodes,
        curveSegments,
        precision,
        mergeThroughT,
      ),
    );
  }

  cycles.forEach((path) => {
    const poly = [];
    const curves = [];
    const idxSet = new Set();
    const steps = path.map((edge) => ({
      si: edge.si,
      fwd: shapeNodes[edge.si].a === edge.fromNode,
      from: edge.fromNode,
    }));
    for (const { shape: sh, fwd } of mergeThroughT(steps)) {
      const arcAngle = pieceSweep(sh);
      appendSamples(
        poly,
        curves,
        sh,
        fwd,
        arcSegsN(sh, arcAngle, curveSegments, precision),
      );
    }
    for (const edge of path) idxSet.add(subEntries[edge.si].origIdx);
    results.push({ polygon: poly, shapeIndices: [...idxSet], curves });
  });

  // ── Direct loops for self-closing shapes that were NOT split ─────────
  // A circle or ellipse drawn twice is one loop, as Fusion counts it.  Both
  // used to come back, of equal area, so neither held the other and both
  // were holes of whatever surrounded them: a magnifier's ring lost its bore
  // twice and matched no profile.  The earlier shape is kept.
  const drawn = [];
  const drawnBefore = (shape) => {
    const same = (a, b) =>
      ["cx", "cy", "r", "rx", "ry"].every(
        (k) => Math.abs((a[k] ?? 0) - (b[k] ?? 0)) < EPS,
      ) &&
      Math.abs(
        Math.sin((a.rotation ?? 0) - (b.rotation ?? 0)) *
          ((a.rx ?? 0) - (a.ry ?? 0)),
      ) < EPS;
    if (drawn.some((d) => d.type === shape.type && same(d, shape))) return true;
    drawn.push(shape);
    return false;
  };
  solidEntries.forEach(({ shape, origIdx }) => {
    if (shape.type === "ellipse" && splitEllipseOrigIdxs.has(origIdx)) return;
    if (
      (shape.type === "circle" && !splitCircleOrigIdxs.has(origIdx)) ||
      shape.type === "ellipse"
    ) {
      if (drawnBefore(shape)) return;
    }
    if (shape.type === "circle" && !splitCircleOrigIdxs.has(origIdx)) {
      const segs =
        precision != null
          ? arcSegsN(shape, 2 * Math.PI, curveSegments, precision)
          : curveSegments;
      results.push({
        polygon: Array.from({ length: segs }, (_, i) => {
          const a = (i / segs) * Math.PI * 2;
          return {
            x: shape.cx + Math.cos(a) * shape.r,
            y: shape.cy + Math.sin(a) * shape.r,
          };
        }),
        shapeIndices: [origIdx],
        curves: [
          {
            start: 0,
            count: segs,
            type: "arc",
            cx: shape.cx,
            cy: shape.cy,
            r: shape.r,
          },
        ],
      });
    } else if (shape.type === "ellipse") {
      const segs =
        precision != null
          ? arcSegsN(
              { r: Math.max(shape.rx, shape.ry) },
              2 * Math.PI,
              curveSegments,
              precision,
            )
          : curveSegments;
      results.push({
        polygon: Array.from({ length: segs }, (_, i) =>
          ellipsePoint(shape, (i / segs) * Math.PI * 2),
        ),
        shapeIndices: [origIdx],
        curves: [
          {
            start: 0,
            count: segs,
            type: "ellipse",
            cx: shape.cx,
            cy: shape.cy,
            rx: shape.rx,
            ry: shape.ry,
            rotation: shape.rotation ?? 0,
          },
        ],
      });
    }
    // rects are always expanded to 4 lines; the DFS finds the rectangular
    // cycle.
  });

  return results.concat(textLoops);
}

export function findClosedLoops(shapes, curveSegments = 32, precision = null) {
  return findClosedLoopsWithShapes(shapes, curveSegments, precision).map(
    (l) => l.polygon,
  );
}

// Every region of a sketch — roots and nested alike — each tagged with the
// sketch shapes its boundary came from.  A text / cog / SVG profile records
// WHICH shape it was extruded from (`textShapeIdx`), and that survives the
// shape being moved or resized, which neither the stored outline nor the
// stored click anchor does; the rebuild matches on it so a shape drawn where
// the old one used to be can't capture the extrude.
export function regionsWithShapes(
  shapes,
  curveSegments = 32,
  precision = null,
) {
  const loops = findClosedLoopsWithShapes(shapes, curveSegments, precision);
  const byPolygon = new Map(loops.map((l) => [l.polygon, l.shapeIndices]));
  const curvesBy = new Map(loops.map((l) => [l.polygon, l.curves]));
  const all = [];
  const collect = (e) => {
    all.push({
      ...e,
      shapeIndices: byPolygon.get(e.polygon) || [],
      loopShapes: loopShapesOf(e.polygon, e.holes, byPolygon),
      curves: loopCurvesOf(e.polygon, e.holes, curvesBy),
    });
    e.entries.forEach(collect);
  };
  groupLoopsWithHoles(loops.map((l) => l.polygon)).forEach(collect);
  return all;
}

// A region's identity in its sketch: the shapes its outer loop runs along and
// those of each hole, as sorted indices.  Unlike its outline, area or a click
// point, this survives the shapes being moved or resized -- concentric rings
// share a centre, and once grown a ring's old area can be nearer its
// neighbour's than its own.  `shapesOf` maps a loop polygon to its indices.
export function loopShapesOf(polygon, holes, shapesOf) {
  const norm = (ids) => [...new Set(ids || [])].sort((a, b) => a - b);
  return {
    outer: norm(shapesOf.get(polygon)),
    holes: (holes || [])
      .filter((h) => h.length >= 3)
      .map((h) => norm(shapesOf.get(h)))
      .sort((a, b) => String(a).localeCompare(String(b))),
  };
}

// A region's exact curves, as a profile stores them (`curves2D`): the outer
// loop's runs and each hole's, holes in the order and filtering the profile's
// own `holes` uses.  `curvesOf` maps a loop polygon to its runs.
export function loopCurvesOf(polygon, holes, curvesOf) {
  return {
    outer: curvesOf.get(polygon) || [],
    holes: (holes || [])
      .filter((h) => h.length >= 3)
      .map((h) => curvesOf.get(h) || []),
  };
}

export const loopShapesKey = (ls) =>
  ls
    ? `${ls.outer.join(",")}|${ls.holes.map((h) => h.join(",")).join(";")}`
    : "";

// Narrow a sketch's regions to the profile's own: the ones bounded by the
// shapes it was picked from (loopShapes), or else built from its text / cog
// shape (textShapeIdx).  Returns the full set when nothing matches (a shape
// was deleted and the indices renumbered), so matching degrades to geometry
// rather than failing.
export function regionsForProfile(regions, profile) {
  const key = loopShapesKey(profile?.loopShapes);
  if (key && profile.loopShapes.outer.length) {
    const same = regions.filter((g) => loopShapesKey(g.loopShapes) === key);
    if (same.length > 0) return same;
  }
  const idx = profile?.textShapeIdx;
  if (idx == null) return regions;
  const own = regions.filter((g) => g.shapeIndices.includes(idx));
  return own.length > 0 ? own : regions;
}
