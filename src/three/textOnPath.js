// Text laid along a sketch path: a line, arc, circle, ellipse or bezier, and
// on through the lines, arcs and beziers joined end to end with it
// (pathChain).  Each glyph is placed whole, standing on the path at its middle
// and turned to the path's direction there, so on a straight line the text
// reads exactly as the ordinary Text tool's would, only turned to the line.
// The text shape keeps its own text, height and font, plus
// `path: { offset, align, flip, spacing, below, mirror }`; a `textPath` constraint
// names the picked shape, so the glyphs follow the path whenever the sketch
// changes (applyTextPathConstraints, run with the mirror and pattern copies),
// joins included, and the constraint goes with that shape if it is deleted.

import {
  averageCharWidth,
  capTop,
  glyphAdvance,
  isFontAvailable,
  makeTextShape,
  measureText,
  textToLoops,
} from "./sketchText.js";
import { MM_PER_UNIT } from "./sceneObjects/dimensions.js";

// What text can be laid along.
export const TEXT_PATH_TYPES = ["line", "arc", "circle", "ellipse", "bezier"];

const TAU = Math.PI * 2;

// The ends a shape joins others by, its start first.
const PATH_ENDS = {
  line: ["start", "end"],
  arc: ["start", "end"],
  bezier: ["p0", "p3"],
};

// The path a text on `shapes[idx]` follows: that shape carried on through
// every line, arc and bezier joined end to end with it by coincident
// constraints, run the picked shape's way.  It stops where the path branches
// (three ends joined at one point) and is closed when it comes back round to
// the picked shape's start.  The picked shape alone when nothing joins it;
// otherwise `{ type: "chain", pieces: [{ shape, reversed }], closed }`, which
// pathFrame lays out as one path.
export function pathChain(shapes, constraints, idx) {
  const picked = shapes[idx];
  if (!picked || !PATH_ENDS[picked.type]) return picked;
  // Which ends are joined, through any number of coincidents.
  const id = (i, k) => `${i}:${k}`;
  const parent = new Map();
  const find = (a) => {
    let r = a;
    while (parent.has(r)) r = parent.get(r);
    if (r !== a) parent.set(a, r);
    return r;
  };
  const points = new Map();
  for (const c of constraints || []) {
    if (c.type !== "coincident") continue;
    const a = { i: c.shapeAIdx, k: c.pointA };
    const b = { i: c.shapeBIdx, k: c.pointB };
    points.set(id(a.i, a.k), a);
    points.set(id(b.i, b.k), b);
    const ra = find(id(a.i, a.k));
    const rb = find(id(b.i, b.k));
    if (ra !== rb) parent.set(ra, rb);
  }
  if (!points.size) return picked;
  const joined = new Map();
  for (const [key, m] of points) {
    const r = find(key);
    if (!joined.has(r)) joined.set(r, []);
    joined.get(r).push(m);
  }
  // The one path end joined to end `k` of shape `i`, or null where none is or
  // the path branches.
  const across = (i, k) => {
    const others = (joined.get(find(id(i, k))) ?? []).filter(
      (m) =>
        !(m.i === i && m.k === k) &&
        PATH_ENDS[shapes[m.i]?.type]?.includes(m.k),
    );
    return others.length === 1 ? others[0] : null;
  };
  const [startKey, endKey] = PATH_ENDS[picked.type];
  const pieces = [{ shape: picked, reversed: false }];
  const used = new Set([idx]);
  let closed = false;
  // On from the picked shape's end, each next shape entered by the end
  // joined to the last one's.
  for (let i = idx, k = endKey; ;) {
    const m = across(i, k);
    if (!m) break;
    if (m.i === idx && m.k === startKey) {
      closed = true;
      break;
    }
    if (used.has(m.i)) break;
    const [s0, s1] = PATH_ENDS[shapes[m.i].type];
    pieces.push({ shape: shapes[m.i], reversed: m.k === s1 });
    used.add(m.i);
    i = m.i;
    k = m.k === s1 ? s0 : s1;
  }
  // Back from its start, each shape before left by the end joined on.
  if (!closed)
    for (let i = idx, k = startKey; ;) {
      const m = across(i, k);
      if (!m || used.has(m.i)) break;
      const [s0, s1] = PATH_ENDS[shapes[m.i].type];
      pieces.unshift({ shape: shapes[m.i], reversed: m.k === s0 });
      used.add(m.i);
      i = m.i;
      k = m.k === s0 ? s1 : s0;
    }
  return pieces.length === 1 && !closed
    ? picked
    : { type: "chain", pieces, closed };
}

// Where a point at distance `s` along the path sits, and which way the path
// runs there: { x, y, tx, ty } with (tx, ty) a unit vector.  Beyond either end
// the path is carried on straight along its end direction.
export function pathFrame(shape) {
  if (!shape) return null;
  if (shape.type === "chain") {
    // A piece of no length (two joined points) is passed over.
    const frames = shape.pieces
      .map(({ shape: piece, reversed }) => {
        const f = pathFrame(piece);
        if (!f || !reversed) return f;
        return {
          length: f.length,
          at: (t) => {
            const p = f.at(f.length - t);
            return { ...p, tx: -p.tx, ty: -p.ty };
          },
        };
      })
      .filter(Boolean);
    if (!frames.length) return null;
    const starts = [];
    let length = 0;
    for (const f of frames) {
      starts.push(length);
      length += f.length;
    }
    return {
      length,
      closed: shape.closed,
      at: (s) => {
        let k = 0;
        while (k < frames.length - 1 && s > starts[k] + frames[k].length) k++;
        return frames[k].at(s - starts[k]);
      },
    };
  }
  if (shape.type === "line") {
    const dx = shape.x2 - shape.x1;
    const dy = shape.y2 - shape.y1;
    const length = Math.hypot(dx, dy);
    if (!(length > 0)) return null;
    const tx = dx / length;
    const ty = dy / length;
    return {
      length,
      at: (s) => ({ x: shape.x1 + tx * s, y: shape.y1 + ty * s, tx, ty }),
    };
  }
  if (shape.type === "arc" || shape.type === "circle") {
    const { cx, cy, r } = shape;
    if (!(r > 0)) return null;
    const a0 = shape.type === "arc" ? shape.startAngle : 0;
    let sweep =
      shape.type === "arc"
        ? (((shape.endAngle - shape.startAngle) % TAU) + TAU) % TAU
        : TAU;
    if (sweep === 0) sweep = TAU;
    const length = r * sweep;
    return {
      length,
      closed: shape.type === "circle",
      at: (s) => {
        const clamped = Math.min(Math.max(s, 0), length);
        const a = a0 + clamped / r;
        const tx = -Math.sin(a);
        const ty = Math.cos(a);
        const extra = s - clamped;
        return {
          x: cx + r * Math.cos(a) + tx * extra,
          y: cy + r * Math.sin(a) + ty * extra,
          tx,
          ty,
        };
      },
    };
  }
  const samples = samplePath(shape);
  const frame = samples && polylineFrame(samples);
  return frame && { ...frame, closed: shape.type === "ellipse" };
}

const CURVE_SAMPLES = 256;

function samplePath(shape) {
  if (shape.type === "bezier") {
    const { p0, p1, p2, p3 } = shape;
    const out = [];
    for (let i = 0; i <= CURVE_SAMPLES; i++) {
      const t = i / CURVE_SAMPLES;
      const mt = 1 - t;
      const a = mt * mt * mt,
        b = 3 * mt * mt * t,
        c = 3 * mt * t * t,
        d = t * t * t;
      out.push({
        x: a * p0.x + b * p1.x + c * p2.x + d * p3.x,
        y: a * p0.y + b * p1.y + c * p2.y + d * p3.y,
      });
    }
    return out;
  }
  if (shape.type === "ellipse") {
    const cos = Math.cos(shape.rotation ?? 0);
    const sin = Math.sin(shape.rotation ?? 0);
    const out = [];
    for (let i = 0; i <= CURVE_SAMPLES; i++) {
      const t = (i / CURVE_SAMPLES) * TAU;
      const ex = shape.rx * Math.cos(t);
      const ey = shape.ry * Math.sin(t);
      out.push({
        x: shape.cx + ex * cos - ey * sin,
        y: shape.cy + ex * sin + ey * cos,
      });
    }
    return out;
  }
  return null;
}

function polylineFrame(pts) {
  const cum = [0];
  for (let i = 1; i < pts.length; i++)
    cum.push(
      cum[i - 1] + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y),
    );
  const length = cum[cum.length - 1];
  if (!(length > 0)) return null;
  return {
    length,
    at: (s) => {
      let i = 1;
      while (i < cum.length - 1 && cum[i] < s) i++;
      const seg = cum[i] - cum[i - 1] || 1e-12;
      const t = (s - cum[i - 1]) / seg;
      const a = pts[i - 1];
      const b = pts[i];
      const tx = (b.x - a.x) / seg;
      const ty = (b.y - a.y) / seg;
      return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, tx, ty };
    },
  };
}

// Glyph loops (points and exact curve runs) for `text` laid along `pathShape`,
// in sketch coordinates.  `offset` moves the text along the path from where
// `align` puts it: "start" begins it `offset` from the path's start, "center"
// centres it on the path's middle, "end" ends it `offset` before the path's
// end, "fit" begins it `offset` from the start and spreads the letters by one
// even extra gap after each (before each but the first on an open path) so
// they fill the path -- as Fusion's Fit on Path does, measured on two of its
// medals' rims against Fusion's own lettering.  `spacing` puts that much more
// between letters, as a percentage of the font's average character width
// (Fusion's measure, from a blind's suits at 40%); fit ignores it.  `below`
// hangs the letters under the path, the top of a capital at it, reading the
// same way.  `flip` runs the text the other way along the path, on its other
// side.  `mirror` turns every letter over the path, so the text is a mirror
// image: how text on the far side of a Fusion sketch lies in it.
// Null when the path can't carry text; [] when the font has no outlines yet.
export function pathTextLoops(
  {
    text,
    height,
    font,
    offset = 0,
    align = "start",
    flip = false,
    spacing = 0,
    below = false,
    mirror = false,
  },
  pathShape,
  tolerance = 0,
) {
  const frame = pathFrame(pathShape);
  if (!frame) return null;
  const chars = [...String(text).replace(/\n/g, " ")];
  const advances = chars.map((ch) => glyphAdvance(ch, height, font));
  const width = advances.reduce((a, b) => a + b, 0);
  const gaps = frame.closed ? chars.length : chars.length - 1;
  const gap =
    align === "fit"
      ? gaps > 0
        ? (frame.length - width) / gaps
        : 0
      : (spacing / 100) * averageCharWidth(height, font);
  const span = width + Math.max(chars.length - 1, 0) * gap;
  const start =
    align === "center"
      ? (frame.length - span) / 2 + offset
      : align === "end"
        ? frame.length - span - offset
        : offset;
  const lift = below ? -capTop(height, font) : 0;
  const at = flip
    ? (s) => {
        const f = frame.at(frame.length - s);
        return { ...f, tx: -f.tx, ty: -f.ty };
      }
    : frame.at;
  const out = [];
  let pen = start;
  chars.forEach((ch, i) => {
    const half = advances[i] / 2;
    // Round a closed path the text carries on past its start, not off it.
    const s = pen + half;
    const { x, y, tx, ty } = at(
      frame.closed ? ((s % frame.length) + frame.length) % frame.length : s,
    );
    // The glyph's baseline middle goes onto the path, turned to its direction.
    const place = (p) => {
      const u = p.x - half;
      const v = mirror ? -p.y - lift : p.y + lift;
      return { x: x + u * tx - v * ty, y: y + u * ty + v * tx };
    };
    for (const loop of textToLoops(ch, height, font, tolerance))
      out.push({
        pts: loop.pts.map(place),
        runs: loop.runs.map((r) => ({
          ...r,
          p0: place(r.p0),
          p1: place(r.p1),
          p2: place(r.p2),
          p3: place(r.p3),
        })),
      });
    pen += advances[i] + gap;
  });
  return out;
}

// A text shape laid along `pathShape`.  Its contours are kept relative to its
// anchor (x, y), the first loop point, like ordinary text, so everything that
// reads text outlines -- region finding, drawing, exploding -- reads these the
// same way.  Null when the path can't carry text.
export function makePathTextShape(
  {
    text,
    height,
    font,
    offset = 0,
    align = "start",
    flip = false,
    spacing = 0,
    below = false,
    mirror = false,
  },
  pathShape,
  tolerance = 0,
) {
  const loops = pathTextLoops(
    { text, height, font, offset, align, flip, spacing, below, mirror },
    pathShape,
    tolerance,
  );
  if (!loops) return null;
  const anchor = loops[0]?.pts[0] ?? pathFrame(pathShape).at(0);
  const rel = (p) => ({ x: p.x - anchor.x, y: p.y - anchor.y });
  const { w, h } = measureText(text, height, font);
  return {
    type: "text",
    text,
    height,
    font,
    x: anchor.x,
    y: anchor.y,
    w,
    h,
    contours: loops.map((l) => l.pts.map(rel)),
    contourCurves: loops.map((l) =>
      l.runs.map((r) => ({
        ...r,
        p0: rel(r.p0),
        p1: rel(r.p1),
        p2: rel(r.p2),
        p3: rel(r.p3),
      })),
    ),
    contourTol: tolerance,
    path: {
      offset,
      align,
      flip,
      spacing,
      below,
      ...(mirror && { mirror }),
    },
  };
}

// Re-lay every text that follows a path, from the path as it is now.  A text
// whose font isn't loaded keeps its stored outline until it is (rebuilding it
// would quietly swap in the default font).  Same array back when nothing moved.
export function applyTextPathConstraints(shapes, constraints) {
  let out = shapes;
  for (const c of constraints) {
    if (c.type !== "textPath") continue;
    const t = out[c.shapeIdx];
    const path = pathChain(out, constraints, c.pathIdx);
    if (t?.type !== "text" || !t.path || !path || !isFontAvailable(t.font))
      continue;
    const next = makePathTextShape(
      { text: t.text, height: t.height, font: t.font, ...t.path },
      path,
      t.contourTol ?? 0,
    );
    if (!next || sameOutline(t, next)) continue;
    if (out === shapes) out = shapes.slice();
    out[c.shapeIdx] = next;
  }
  return out;
}

function sameOutline(a, b) {
  return (
    Math.abs(a.x - b.x) < 1e-12 &&
    Math.abs(a.y - b.y) < 1e-12 &&
    JSON.stringify(a.contours) === JSON.stringify(b.contours)
  );
}

// The text shape a Text dialog draft describes: laid on its path when the
// draft has one (`pathIdx` into `shapes`, carried on through what
// `constraints` join to it), else plain text at its anchor.  The
// preview and Confirm both build through this, so they can't disagree.
export function draftTextShape(draft, shapes, tolerance = 0, constraints = []) {
  const height = (draft.heightMm || 0) / MM_PER_UNIT;
  if (draft.pathIdx != null)
    return makePathTextShape(
      {
        text: draft.text,
        height,
        font: draft.font,
        offset: (draft.offsetMm || 0) / MM_PER_UNIT,
        align: draft.align || "start",
        flip: !!draft.flip,
        spacing: draft.spacing || 0,
        below: !!draft.below,
        mirror: !!draft.mirror,
      },
      pathChain(shapes, constraints, draft.pathIdx),
      tolerance,
    );
  return makeTextShape({
    text: draft.text,
    height,
    font: draft.font,
    x: draft.x,
    y: draft.y,
    tolerance,
  });
}
