// Text laid along a sketch path: a line, arc, circle, ellipse or bezier.  Each
// glyph is placed whole, standing on the path at its middle and turned to the
// path's direction there, so on a straight line the text reads exactly as the
// ordinary Text tool's would, only turned to the line.  The text shape keeps
// its own text, height and font, plus
// `path: { offset, align, flip, spacing, below }`; a `textPath` constraint
// names the path, so the glyphs follow it whenever the sketch changes
// (applyTextPathConstraints, run with the mirror and pattern copies) and the
// constraint goes with the path if the path is deleted.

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

// Where a point at distance `s` along the path sits, and which way the path
// runs there: { x, y, tx, ty } with (tx, ty) a unit vector.  Beyond either end
// the path is carried on straight along its end direction.
export function pathFrame(shape) {
  if (!shape) return null;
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
// side.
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
      const v = p.y + lift;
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
  },
  pathShape,
  tolerance = 0,
) {
  const loops = pathTextLoops(
    { text, height, font, offset, align, flip, spacing, below },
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
    path: { offset, align, flip, spacing, below },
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
    const path = out[c.pathIdx];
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
// draft has one (`pathIdx` into `shapes`), else plain text at its anchor.  The
// preview and Confirm both build through this, so they can't disagree.
export function draftTextShape(draft, shapes, tolerance = 0) {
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
      },
      shapes[draft.pathIdx],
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
