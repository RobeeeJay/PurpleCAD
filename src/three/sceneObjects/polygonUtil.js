// Pure polygon utilities used by closed-loop detection and downstream
// extrude/fill code: winding (signed area), point-in-polygon, centroid, and
// unsigned area.  No THREE imports.

// The point at parameter t on a sketch ellipse: `rx` lies along the
// direction `rotation` from +X (mirror, pattern and Rotate all turn it), so
// sampling it as rx along X and ry along Y draws the unturned ellipse.
export function ellipsePoint({ cx, cy, rx, ry, rotation = 0 }, t) {
  const ex = rx * Math.cos(t);
  const ey = ry * Math.sin(t);
  const cos = Math.cos(rotation);
  const sin = Math.sin(rotation);
  return { x: cx + ex * cos - ey * sin, y: cy + ex * sin + ey * cos };
}

// Signed shoelace area: positive when the polygon is CCW (in a +Y-up
// Cartesian frame), negative when CW.  Used to normalize hole windings before
// handing them to THREE.ExtrudeGeometry — Three.js builds side-wall quads by
// walking each path in vertex order, so if a hole is CCW (same orientation as
// the outer boundary) the inner walls come out facing the wrong way.
export function signedPolyAreaXY(poly) {
  let a = 0;
  for (let i = 0; i < poly.length; i++) {
    const p = poly[i];
    const q = poly[(i + 1) % poly.length];
    a += p.x * q.y - q.x * p.y;
  }
  return a / 2;
}

// Return `poly` with the requested winding (CCW when wantCcw=true, CW
// otherwise).  No-op when the polygon already matches.
export function withWinding(poly, wantCcw) {
  if (!poly || poly.length < 3) return poly;
  const isCcw = signedPolyAreaXY(poly) > 0;
  return isCcw === wantCcw ? poly : [...poly].reverse();
}

export function polyContainsPoint(poly, pt) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i].x,
      yi = poly[i].y,
      xj = poly[j].x,
      yj = poly[j].y;
    if (
      yi > pt.y !== yj > pt.y &&
      pt.x < ((xj - xi) * (pt.y - yi)) / (yj - yi) + xi
    )
      inside = !inside;
  }
  return inside;
}

export function polyCentroid(poly) {
  return {
    x: poly.reduce((s, p) => s + p.x, 0) / poly.length,
    y: poly.reduce((s, p) => s + p.y, 0) / poly.length,
  };
}

// Area (shoelace) centroid — the centroid of the FILLED region, which is
// invariant to vertex density (adding points along an edge doesn't move it).
// polyCentroid is the vertex MEAN, which shifts when a curve (arc / bezier) is
// re-tessellated at a different resolution; using that to position an extrude
// makes the solid drift on a preview/print toggle.  Falls back to the vertex
// mean for a degenerate (zero-area) loop.
export function polyAreaCentroid(poly) {
  let a2 = 0,
    cx = 0,
    cy = 0;
  for (let i = 0; i < poly.length; i++) {
    const p = poly[i],
      q = poly[(i + 1) % poly.length];
    const cross = p.x * q.y - q.x * p.y;
    a2 += cross;
    cx += (p.x + q.x) * cross;
    cy += (p.y + q.y) * cross;
  }
  if (Math.abs(a2) < 1e-12) return polyCentroid(poly);
  return { x: cx / (3 * a2), y: cy / (3 * a2) };
}

// Which point an extrude's stored profile should be matched against when its
// loop is re-derived from the live sketch.  `profileCentroid` is the point that
// was CLICKED when the extrude was made (deliberately, since a click is always
// inside its own region while a centroid need not be) and nothing moves it when
// the sketch is edited.  Once an edit has taken the shape out from under it,
// the anchor is a bare coordinate in the sketch — and a shape drawn there LATER
// swallows it, handing the extrude to that shape.  So an anchor that no longer
// lies inside its own stored polygon is stale: fall back to the polygon's own
// centroid, which moves with the shape, and tell the caller not to trust a
// containment test with it.
export function profileAnchor(profile) {
  const poly = profile?.polygon2D;
  const pc = profile?.profileCentroid;
  if (!Array.isArray(poly) || poly.length < 3) return { pc, inside: !!pc };
  if (pc && polyContainsPoint(poly, pc)) return { pc, inside: true };
  return { pc: polyCentroid(poly), inside: false };
}

export function polyArea(poly) {
  let a = 0;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++)
    a += (poly[j].x + poly[i].x) * (poly[j].y - poly[i].y);
  return Math.abs(a) / 2;
}

// The runs of a loop of `n` vertices once the loop is reversed: old edge k
// (v[k] -> v[k+1]) becomes edge n-2-k of the reversed loop.
export function reverseEdgeCurves(runs, n) {
  return (runs || []).map((run) => ({
    ...run,
    start: (((n - 1 - run.start - run.count) % n) + n) % n,
  }));
}

// A curve run once its loop is stretched by (sx, sy) about c.  A circle
// stretched unevenly is an ellipse, and an ellipse stays one: its new axes
// are the eigenvectors of M M^T, M taking its unit circle to it.  A bezier
// stretches with its poles; an interp is built through its own vertices.
export function stretchCurveRun(run, c, sx, sy) {
  const at = (p) => ({ x: c.x + (p.x - c.x) * sx, y: c.y + (p.y - c.y) * sy });
  if (run.type === "bezier")
    return {
      ...run,
      p0: at(run.p0),
      p1: at(run.p1),
      p2: at(run.p2),
      p3: at(run.p3),
    };
  if (run.type !== "arc" && run.type !== "ellipse") return run;
  const m = at({ x: run.cx, y: run.cy });
  if (run.type === "arc" && Math.abs(sx - sy) < 1e-12)
    return { ...run, cx: m.x, cy: m.y, r: run.r * sx };
  const rx = run.type === "arc" ? run.r : run.rx;
  const ry = run.type === "arc" ? run.r : run.ry;
  const t = run.type === "arc" ? 0 : (run.rotation ?? 0);
  // M's columns: the two axes, stretched.
  const ux = sx * Math.cos(t) * rx;
  const uy = sy * Math.sin(t) * rx;
  const vx = -sx * Math.sin(t) * ry;
  const vy = sy * Math.cos(t) * ry;
  const a = ux * ux + vx * vx;
  const b = ux * uy + vx * vy;
  const d = uy * uy + vy * vy;
  const mid = (a + d) / 2;
  const half = Math.hypot((a - d) / 2, b);
  return {
    start: run.start,
    count: run.count,
    type: "ellipse",
    cx: m.x,
    cy: m.y,
    rx: Math.sqrt(mid + half),
    ry: Math.sqrt(Math.max(mid - half, 0)),
    rotation: 0.5 * Math.atan2(2 * b, a - d),
  };
}

// The addon's packing of a loop's curve runs (BuildCurveWire): 11 numbers a
// run -- start, count, kind, then the curve's own numbers.
const CURVE_RUN_WIDTH = 11;
// interp: a smooth curve with no closed form, built through the run's own
// vertices (a cog's involute flank).
const CURVE_KIND = { arc: 1, bezier: 2, ellipse: 3, interp: 4 };
export function packCurveRuns(runs) {
  const out = new Float64Array(runs.length * CURVE_RUN_WIDTH);
  runs.forEach((run, i) => {
    const params =
      run.type === "arc"
        ? [run.cx, run.cy, run.r]
        : run.type === "ellipse"
          ? [run.cx, run.cy, run.rx, run.ry, run.rotation ?? 0]
          : run.type === "bezier"
            ? [run.p0, run.p1, run.p2, run.p3].flatMap((p) => [p.x, p.y])
            : [];
    out.set(
      [run.start, run.count, CURVE_KIND[run.type], ...params],
      i * CURVE_RUN_WIDTH,
    );
  });
  return out;
}

// A loop wound as OCC wants it (outer CCW, holes CW), flattened for the
// addon, with its curve runs moved to match when it had to be reversed.
// `curves` null means "no exact curves": the addon builds the polygon.
export function windLoopForOcc(poly, runs, wantCcw) {
  const wound = windLoop(poly, runs, wantCcw);
  return {
    flat: new Float64Array(wound.pts.flatMap((p) => [p.x, p.y])),
    curves: wound.runs ? packCurveRuns(wound.runs) : null,
  };
}

// `poly` with the requested winding, and its curve runs moved to match.
export function windLoop(poly, runs, wantCcw) {
  const flip = signedPolyAreaXY(poly) > 0 !== wantCcw;
  return {
    pts: flip ? [...poly].reverse() : poly,
    runs: runs && flip ? reverseEdgeCurves(runs, poly.length) : runs,
  };
}

// The addon's packing of curves in WORLD space (BuildWorldCurveWire): 15
// numbers a run.  An arc and an interp need none -- each is built through its
// own vertices -- and a bezier's poles are mapped by `toWorld`.  An ellipse
// carries its centre, the world directions of its axes and its radii, since
// three points don't fix one.
const WORLD_RUN_WIDTH = 15;
export function packWorldCurveRuns(runs, toWorld) {
  const kept = runs || [];
  const w3 = (p) => {
    const w = toWorld(p);
    return [w.x, w.y, w.z];
  };
  const out = new Float64Array(kept.length * WORLD_RUN_WIDTH);
  kept.forEach((run, i) => {
    let poles = [];
    if (run.type === "bezier")
      poles = [run.p0, run.p1, run.p2, run.p3].flatMap(w3);
    else if (run.type === "ellipse") {
      // Its axes turned by its rotation: rx along (cos, sin), ry square to it.
      const cos = Math.cos(run.rotation ?? 0);
      const sin = Math.sin(run.rotation ?? 0);
      const c = w3({ x: run.cx, y: run.cy });
      const ax = w3({ x: run.cx + cos, y: run.cy + sin }).map(
        (v, k) => v - c[k],
      );
      const ay = w3({ x: run.cx - sin, y: run.cy + cos }).map(
        (v, k) => v - c[k],
      );
      poles = [...c, ...ax, ...ay, run.rx, run.ry];
    }
    out.set(
      [run.start, run.count, CURVE_KIND[run.type], ...poles],
      i * WORLD_RUN_WIDTH,
    );
  });
  return out;
}

// Whether `pt` lies within `eps` of an edge of closed polygon `poly`.  An
// edge whose box, widened by eps, misses the point is skipped unmeasured:
// measuring every edge for every point was half the time of grouping a
// sketch of lettering (a 163-hole region against each of its counters).
function nearOutline(poly, pt, eps) {
  const n = poly.length;
  for (let k = 0; k < n; k++) {
    const a = poly[k],
      b = poly[(k + 1) % n];
    if (
      (pt.x < a.x - eps && pt.x < b.x - eps) ||
      (pt.x > a.x + eps && pt.x > b.x + eps) ||
      (pt.y < a.y - eps && pt.y < b.y - eps) ||
      (pt.y > a.y + eps && pt.y > b.y + eps)
    )
      continue;
    const dx = b.x - a.x,
      dy = b.y - a.y;
    const len2 = dx * dx + dy * dy;
    const t =
      len2 > 0
        ? Math.max(
            0,
            Math.min(1, ((pt.x - a.x) * dx + (pt.y - a.y) * dy) / len2),
          )
        : 0;
    if (Math.hypot(pt.x - a.x - t * dx, pt.y - a.y - t * dy) < eps) return true;
  }
  return false;
}

// A point inside closed polygon `poly`: the middle of the widest span a
// horizontal line cuts through it, tried at a few heights so that one through
// a vertex doesn't decide alone.  Null for a polygon with no inside.
export function interiorPoint(poly) {
  const box = polyBox(poly);
  let best = null;
  for (const f of [0.5, 0.31, 0.69, 0.17, 0.83]) {
    const y = box.y0 + (box.y1 - box.y0) * f;
    const xs = [];
    for (let k = 0; k < poly.length; k++) {
      const a = poly[k],
        b = poly[(k + 1) % poly.length];
      if (a.y > y !== b.y > y)
        xs.push(a.x + ((y - a.y) * (b.x - a.x)) / (b.y - a.y));
    }
    xs.sort((u, v) => u - v);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const w = xs[k + 1] - xs[k];
      if (w > 0 && (!best || w > best.w))
        best = { w, x: (xs[k] + xs[k + 1]) / 2, y };
    }
  }
  return best && { x: best.x, y: best.y };
}

function polyBox(poly) {
  let x0 = Infinity,
    y0 = Infinity,
    x1 = -Infinity,
    y1 = -Infinity;
  for (const p of poly) {
    if (p.x < x0) x0 = p.x;
    if (p.x > x1) x1 = p.x;
    if (p.y < y0) y0 = p.y;
    if (p.y > y1) y1 = p.y;
  }
  return { x0, y0, x1, y1 };
}

// Returns [{ polygon, holes, entries }, ...] where:
//   polygon  – boundary polygon of this region
//   holes    – direct child polygons carved out of this region (for
//              THREE.Shape.holes)
//   entries  – recursive { polygon, holes, entries } for each child, so
//              nested sub-regions (e.g. a circle inside a triangle
//              inside a rectangle) get their own fills at progressively
//              higher renderOrder.
//
// Each loop's "direct parent" is the smallest-area loop that contains
// a point inside it (its centroid where that is), which prevents the symmetric false-containment bug that
// arises when the outer loop's centroid happens to sit inside a smaller
// inner loop (e.g. a circle centred inside a rectangle — both centroids
// are at the same point).
export function groupLoopsWithHoles(loops) {
  if (loops.length === 0) return [];
  const areas = loops.map(polyArea);
  const centroids = loops.map(polyCentroid);
  const boxes = loops.map(polyBox);
  // The point a parent has to hold.  A loop's vertex centroid can lie outside
  // the loop itself: a house outline with a door notch has it in the doorway,
  // and when the house sits in a larger one with a narrower door, that point
  // is in the larger one's doorway too.  The larger house was then refused as
  // its parent and the plate around both took it as a hole of its own -- a
  // keyring that Fusion imports as a plate with one house-shaped hole lost
  // the inner house's area twice.
  const inside = loops.map((l, i) =>
    polyContainsPoint(l, centroids[i])
      ? centroids[i]
      : (interiorPoint(l) ?? centroids[i]),
  );

  // A loop is only a valid parent when the child is FULLY contained —
  // i.e. every polygon point of the child is inside (or exactly on the
  // boundary of) the parent.  This prevents a circle that crosses a
  // rectangle boundary from being treated as a hole of that rectangle,
  // which would cause THREE.ShapeGeometry to generate spurious triangles
  // outside the expected area and produce a tangent-line artifact during
  // hover.
  //
  // Because polyContainsPoint uses strict ray-casting (boundary →
  // false), a point on the parent's outline counts as inside.  It used to
  // be nudged 1e-4 of the way toward the parent's vertex centroid instead,
  // which for a concave parent can point OUTSIDE: a PCB outline's corner,
  // with the centroid above the edge beside it, rejected the strip inside
  // it, which then took the outline around both as its parent -- two
  // overlapping holes in that region.  The nudge stays for what it
  // accepted before.
  const isFullyContained = (childIdx, parentIdx) => {
    const parent = loops[parentIdx];
    const pc = centroids[parentIdx];
    const EPS = 1e-4;
    return loops[childIdx].every((pt) => {
      if (polyContainsPoint(parent, pt)) return true;
      if (nearOutline(parent, pt, EPS)) return true;
      const nudged = {
        x: pt.x + (pc.x - pt.x) * EPS,
        y: pt.y + (pc.y - pt.y) * EPS,
      };
      return polyContainsPoint(parent, nudged);
    });
  };

  // A child's box lies inside its parent's, widened by what the test above
  // lets through: EPS at the outline, and the nudge, which moves a point at
  // most 1e-4 of its distance to the parent's centroid (inside the box, so
  // at most about 1e-4 of the box's diagonal).  Boxes rule out most pairs of
  // a sketch with thousands of loops before any point is tested.
  const boxInside = (c, p) => {
    const m = 1e-4 + 2e-4 * Math.hypot(p.x1 - p.x0, p.y1 - p.y0);
    return (
      c.x0 >= p.x0 - m &&
      c.y0 >= p.y0 - m &&
      c.x1 <= p.x1 + m &&
      c.y1 <= p.y1 + m
    );
  };

  // For each loop: find the direct parent = smallest-area loop that
  // contains its centroid.
  const parents = loops.map((_, idx) => {
    let best = -1,
      bestArea = Infinity;
    for (let j = 0; j < loops.length; j++) {
      if (j === idx) continue;
      if (
        areas[j] > areas[idx] &&
        areas[j] < bestArea &&
        boxInside(boxes[idx], boxes[j]) &&
        polyContainsPoint(loops[j], inside[idx]) &&
        isFullyContained(idx, j)
      ) {
        best = j;
        bestArea = areas[j];
      }
    }
    return best;
  });

  const childIdxs = loops.map(() => /** @type {number[]} */ ([]));
  parents.forEach((p, i) => {
    if (p !== -1) childIdxs[p].push(i);
  });

  // A child that touches its parent's outline is a neighbour inside it, not a
  // hole in it: the parts either side of a line across a rectangle (two
  // triangles under a diagonal, or a panel and a strip) tile the rectangle,
  // and subtracting them left a region of no area whose holes shared its own
  // edges.  OCC built that into a broken prism, and fusing it with the parts
  // lost the strip from the extrude.  Holes are only children strictly inside
  // -- or touching the outline at ONE place and sharing no edge with it: a
  // disc sitting on an arc leaves the rest in one piece, pinched where they
  // touch, and that is the region Fusion offers.  Two places would cut the
  // rest in two, which are regions of their own.  The touching ones stay
  // nested entries, regions of their own.
  const touchesOutline = (childIdx, parentIdx) => {
    const parent = loops[parentIdx];
    const child = loops[childIdx];
    const on = child.map((pt) => nearOutline(parent, pt, 1e-4));
    const n = child.length;
    let places = 0;
    for (let k = 0; k < n; k++) {
      if (!on[k]) continue;
      const next = (k + 1) % n;
      if (on[next]) {
        const mid = {
          x: (child[k].x + child[next].x) / 2,
          y: (child[k].y + child[next].y) / 2,
        };
        if (nearOutline(parent, mid, 1e-7)) return true;
      }
      if (!on[(k - 1 + n) % n]) places++;
    }
    return places > 1 || (places === 0 && on.some(Boolean));
  };
  const buildEntry = (idx) => ({
    polygon: loops[idx],
    holes: childIdxs[idx]
      .filter((j) => !touchesOutline(j, idx))
      .map((j) => loops[j]),
    entries: childIdxs[idx].map((j) => buildEntry(j)),
  });

  return loops
    .map((_, i) => (parents[i] === -1 ? buildEntry(i) : null))
    .filter(Boolean);
}
