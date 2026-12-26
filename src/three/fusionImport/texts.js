// Fusion sketch text, brought across as PurpleCAD text laid along a
// construction line.  Fusion places a text as a box: a corner (`position`),
// an angle, and the box's size, which the probe has as its axis-aligned
// bounding box.  PurpleCAD lays the same characters, in the same installed
// font at the same size, on a dashed line along the box's baseline
// direction, placed so its letters' ink is centred in Fusion's box, which
// is the ink's bounds in every dump measured.  The import notes how the two
// compare.

import {
  TEXT_FONTS,
  averageCharWidth,
  enumerateSystemFonts,
  ensureFontLoaded,
  systemFontCut,
  glyphAdvance,
  textToLoops,
} from "../sketchText.js";
import { makePathTextShape, pathTextLoops } from "../textOnPath.js";
import { letterPose } from "./letterPose.js";
import { regionsWithShapes } from "../sceneObjects/closedLoops.js";
import { activePrecision } from "../resolution.js";

// PurpleCAD's text height isn't the font's em.  three.js's font converters
// (TTFLoader, and facetype.js for the bundled typefaces) scale glyphs by
// 100000 / (72 * unitsPerEm) against a resolution of 1000, so a text of
// height h draws an em of h / 0.72.  The height of a text whose definition
// Fusion won't give (the medal's, older texts) is the em: Impact at Fusion's
// 8 mm came out 1.389 times Fusion's box both ways (22.46 x 8.91 mm against
// 16.17 x 6.42) until scaled by this.  A text whose definition it gives
// (Fusion's newer box text) is another matter: see capHeight.
const EM_PER_HEIGHT = 0.72;

// The PurpleCAD height at which a font's capital A stands `height` tall.
// Fusion's newer texts are that size: on the 15 plain ones in the sample
// dumps whose letters PurpleCAD has, Fusion's box was the em-sized ink 1.397
// times over both ways in Arial and Arial Black and 1.366 in CutOutsFLF,
// which is one over each font's H (0.716 and 0.732 of the em).  The letter is
// the A, though, ink to ink: H and A are as tall in all of those, and in the
// two that tell them apart, fitted to Fusion's own outlines, Bodoni 72 is
// 0.7100 of the em (A 0.7100, H 0.6960) and Noteworthy Bold 0.8637 (A 0.8637,
// H 0.8825).  Null for a font with no A.
function capHeight(height, font) {
  const ys = textToLoops("A", 1, font).flatMap((l) => l.pts.map((p) => p.y));
  const tall = ys.length ? Math.max(...ys) - Math.min(...ys) : 0;
  return tall > 0 ? height / tall : null;
}

// Below this |cos^2 - sin^2| a turned box's size can't be told from its
// bounding box (at 45 degrees every box of the same perimeter fits it).
const BOX_SOLVABLE = 0.05;

// Fusion's texts in a sketch, in its order -- the order an extrude's text
// items are matched against.  Each is what placing it needs, or a reason it
// can't be placed; either way with its characters, corner and token, to be
// found by.  `boxLines` is textBoxLines' map; `paths` the sketch's shapes by
// the token of the Fusion curve each was made from.
export function planTexts(sk, boxLines = new Map(), paths = new Map()) {
  const lines = new Map(sk.curves.map((c) => [c.token, c]));
  return (sk.texts ?? []).map((t) => {
    const first = lines.get(boxLines.get(t.entityToken)?.[0]);
    const lineAngle =
      first &&
      Math.atan2(
        first.end.xyz[1] - first.start.xyz[1],
        first.end.xyz[0] - first.start.xyz[0],
      );
    return {
      ...planText(t, lineAngle, paths),
      token: t.entityToken,
      lineAngle,
      outline: t.outline,
    };
  });
}

// Each box text's four box lines, by the text's token.  Fusion no longer
// gives a box text's corner or angle (both read "InternalValidationError" in
// every dump of version 12), but an extrude or emboss of the text lists the
// lines of its box, which are construction lines of the sketch.  Line 0 runs along
// the text: on all 25 such texts in the sample dumps, left-aligned text
// starts at its start, top-aligned text reaches the side to its left, and
// centred text is centred, though line 1 turns left of it in some boxes and
// right in others.
export function textBoxLines(probe) {
  const boxes = new Map();
  for (const { entity } of probe.timeline ?? [])
    for (const p of [
      ...(entity?.profile?.items ?? [entity?.profile]),
      ...(Array.isArray(entity?.profiles) ? entity.profiles : []),
    ])
      if (p?.entityToken && Array.isArray(p.definition?.rectangleLines))
        boxes.set(
          p.entityToken,
          p.definition.rectangleLines.map((l) => l.entityToken),
        );
  return boxes;
}

// The corners of the box round a text's letters.  A dump can give an empty one
// (a bookmark's "RIP" in Phosphate) or none; then it is taken from the ends of
// the curves the letters are drawn with (probe version 15).
function inkBounds(t) {
  const min = t.boundingBox?.minPoint?.array;
  const max = t.boundingBox?.maxPoint?.array;
  const boxed = min && max && max[0] > min[0] && max[1] > min[1];
  if (boxed || !t.outline?.length) return { min, max };
  const xs = t.outline.flatMap(([, x0, , x1]) => [x0, x1]);
  const ys = t.outline.flatMap(([, , y0, , y1]) => [y0, y1]);
  return {
    min: [Math.min(...xs), Math.min(...ys)],
    max: [Math.max(...xs), Math.max(...ys)],
  };
}

// One Fusion text.  A sketch's own list of texts comes without the box's
// corners (the probe writes them one level too shallow); an extrude of the
// text has them on its item, and fillTextBox takes them from there.  Where
// Fusion wouldn't give the angle, `lineAngle` is its box's line 0, and where
// it wouldn't give the corner, the corner is half the box back from the
// bounding box's middle, which is the box's middle whatever its angle.
export function planText(t, lineAngle, paths = new Map()) {
  let pos = t.position?.array;
  const at = { text: t.text, position: pos && [pos[0], pos[1]] };
  // Flipped both ways is half a turn; once turns it over, and only its
  // outline says which side it then reads from (letterPose.js).
  const halfTurn = t.isHorizontalFlip && t.isVerticalFlip;
  const flipped = !halfTurn && !!(t.isHorizontalFlip || t.isVerticalFlip);
  if (
    flipped &&
    (!t.outline?.length || /OnPath|AlongPath/.test(t.definition?.type ?? ""))
  )
    return { ...at, reason: "it is mirrored" };
  if (/OnPath|AlongPath/.test(t.definition?.type ?? ""))
    return pathText(t, at, paths);
  const angle = typeof t.angle === "number" ? t.angle : lineAngle;
  const { min, max } = inkBounds(t);
  if (!min || !max || !(pos || angle != null) || !t.fontName || !(t.height > 0))
    return { ...at, reason: "the dump has no box, font or height for it" };
  const W = max[0] - min[0];
  const H = max[1] - min[1];
  const c = Math.abs(Math.cos(angle ?? 0));
  const s = Math.abs(Math.sin(angle ?? 0));
  const det = c * c - s * s;
  if (Math.abs(det) < BOX_SOLVABLE)
    return { ...at, reason: "it is turned too near 45 degrees to size" };
  const w = (W * c - H * s) / det;
  const h = (H * c - W * s) / det;
  if (!pos) {
    const u = [Math.cos(angle), Math.sin(angle)];
    const v = [-u[1], u[0]];
    pos = [0, 1].map(
      (k) => (min[k] + max[k]) / 2 - (u[k] * w) / 2 - (v[k] * h) / 2,
    );
  }
  let turned = angle ?? 0;
  if (halfTurn) {
    // The same box, read from its far corner.
    const [cos, sin] = [Math.cos(turned), Math.sin(turned)];
    pos = [pos[0] + cos * w - sin * h, pos[1] + sin * w + cos * h];
    turned += Math.PI;
  }
  return {
    ...at,
    position: [pos[0], pos[1]],
    fontName: t.fontName,
    style: t.textStyle ?? 0,
    height: t.height,
    capHeight: /TextDefinition$/.test(t.definition?.type ?? ""),
    spacing: t.definition?.characterSpacing ?? 0,
    angle: turned,
    w,
    h,
    outline: t.outline,
    flipped,
  };
}

// A text Fusion lays along a sketch curve.  Probe version 14 names the curve
// (`pathDefinition`); an older dump doesn't.
function pathText(t, at, paths) {
  const d = t.pathDefinition;
  if (!d?.path)
    return { ...at, reason: "the dump doesn't say which curve it follows" };
  const shape = paths.get(d.path.entityToken);
  if (!shape)
    return {
      ...at,
      reason: `PurpleCAD can't lay text along its ${kindOf(d.path.type)}`,
    };
  if (!t.fontName || !(t.height > 0))
    return { ...at, reason: "the dump has no font or height for it" };
  const fit = /FitOnPath/.test(d.type);
  return {
    ...at,
    fontName: t.fontName,
    style: t.textStyle ?? 0,
    height: t.height,
    capHeight: true,
    path: {
      shape,
      align: fit
        ? "fit"
        : (["start", "center", "end"][d.horizontalAlignment] ?? "start"),
      // Above an arc or line is on its left, as PurpleCAD lays text; above a
      // circle is outside it, read clockwise from its leftmost point, where
      // PurpleCAD's would stand inside, read anticlockwise from its right.
      flip: shape.type === "circle",
      offset: shape.type === "circle" ? Math.PI * shape.r : 0,
      // Below is taken to hang the same letters from the other side, reading
      // the same way; no sample dump has a text below its curve to check.
      below: d.isAbovePath === false,
      // Fit on Path has none.
      spacing: d.characterSpacing ?? 0,
    },
  };
}

const kindOf = (type) =>
  String(type ?? "curve")
    .split("::")
    .pop()
    .replace(/^Sketch/, "")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase();

// An extrude's text item read in full, in place of the sketch's planned text
// when that one lacked its box.
export function fillTextBox(texts, index, item) {
  const planned = texts[index];
  if (!planned.reason) return;
  const outline = item.outline ?? planned.outline;
  const full = planText({ ...item, outline }, planned.lineAngle);
  if (!full.reason) texts[index] = { ...full, token: planned.token };
}

// Which planned text an extrude's SketchText item is: the one with its
// token, else the same characters at the same place, in any sketch.
// { sketch, index } or null.
export function findText(item, sketchTexts) {
  for (const [sketch, texts] of sketchTexts) {
    const index = texts.findIndex(
      (t) => item.entityToken && t.token === item.entityToken,
    );
    if (index !== -1) return { sketch, index };
  }
  const pos = item.position?.array;
  if (!pos) return null;
  for (const [sketch, texts] of sketchTexts) {
    const index = texts.findIndex(
      (t) =>
        t.text === item.text &&
        t.position &&
        Math.hypot(t.position[0] - pos[0], t.position[1] - pos[1]) < 1e-9,
    );
    if (index !== -1) return { sketch, index };
  }
  return null;
}

// Fusion's text style flags (adsk.fusion.TextStyles).
const BOLD = 1;
const ITALIC = 2;

// The PurpleCAD font for a Fusion font name: a bundled one of that name, else
// the installed family, loaded, in the cut Fusion sets it in.  Null when
// neither exists.  A family without that cut gives its regular one.
async function fontFor(name, style) {
  const bundled = TEXT_FONTS.find(
    (f) => f.label.toLowerCase() === name.toLowerCase(),
  );
  if (bundled) return bundled.id;
  const installed = (await enumerateSystemFonts()).find(
    (f) => f.label.toLowerCase() === name.toLowerCase(),
  );
  if (!installed) return null;
  const cut =
    style & (BOLD | ITALIC)
      ? systemFontCut(installed.id, !!(style & BOLD), !!(style & ITALIC))
      : null;
  if (cut && (await ensureFontLoaded(cut))) return cut;
  return (await ensureFontLoaded(installed.id)) ? installed.id : null;
}

// Add a sketch step's texts to its shapes before the sketch is made: for each,
// a dashed line and text laid on it, linked by the text and textPath
// constraints.  Returns the shapes, the constraints, each planned text's shape
// index (null where it was left out, with a note saying why), and the shapes
// of those drawn on the sketch's far side.
export async function placeTexts(step, notes) {
  const shapes = [...step.shapes];
  const constraints = [...(step.constraints ?? [])];
  const textShapes = [];
  const farSide = [];
  for (const t of step.texts ?? []) {
    const left = (why) => {
      notes.push(`${step.name}: text "${t.text}" left out, because ${why}`);
      textShapes.push(null);
    };
    if (t.reason) {
      left(t.reason);
      continue;
    }
    const font = await fontFor(t.fontName, t.style);
    if (!font) {
      left(`the font ${t.fontName} isn't installed here`);
      continue;
    }
    const height =
      (t.capHeight && capHeight(t.height, font)) || t.height * EM_PER_HEIGHT;
    // Ink extents of the straight text, baseline at y = 0, pen from x = 0,
    // letters spaced as Fusion spaces them.
    const spacing = t.path ? 0 : t.spacing;
    const level = { type: "line", x1: 0, y1: 0, x2: 1, y2: 0 };
    const loops = pathTextLoops(
      { text: t.text, height, font, spacing },
      level,
    ).map((l) => l.pts);
    if (!loops.length) {
      left(`${t.fontName} has no outlines for it`);
      continue;
    }
    if (t.path) {
      const path = { ...t.path.shape, dashed: true };
      const text = makePathTextShape(
        {
          text: t.text,
          height,
          font,
          align: t.path.align,
          flip: t.path.flip,
          offset: t.path.offset,
          below: t.path.below,
          spacing: t.path.spacing,
        },
        path,
        0,
      );
      const pathIdx = shapes.length;
      shapes.push(path, text);
      constraints.push(
        { type: "text", shapeIdx: pathIdx + 1 },
        { type: "textPath", shapeIdx: pathIdx + 1, pathIdx },
      );
      textShapes.push(pathIdx + 1);
      notes.push(
        `${step.name}: text "${t.text}" in ${t.fontName}, laid ${t.path.below ? "below" : "along"} its ${path.type}${t.path.align === "fit" ? " and spread to fill it" : ""}`,
      );
      continue;
    }
    const { ink, at, mirror } = letterPose(t, loops);
    const chars = [...t.text];
    const length =
      chars.reduce((a, ch) => a + glyphAdvance(ch, height, font), 0) +
      ((chars.length - 1) * spacing * averageCharWidth(height, font)) / 100;
    const a = at({ x: 0, y: 0 });
    const b = at({ x: length, y: 0 });
    const line = {
      type: "line",
      x1: a.x,
      y1: a.y,
      x2: b.x,
      y2: b.y,
      dashed: true,
    };
    const text = makePathTextShape(
      { text: t.text, height, font, spacing, mirror },
      line,
      0,
    );
    const lineIdx = shapes.length;
    shapes.push(line, text);
    constraints.push(
      { type: "text", shapeIdx: lineIdx + 1 },
      { type: "textPath", shapeIdx: lineIdx + 1, pathIdx: lineIdx },
    );
    textShapes.push(lineIdx + 1);
    if (mirror !== t.flipped) farSide.push(lineIdx + 1);
    const mm = (n) => (n * 10).toFixed(2);
    notes.push(
      `${step.name}: text "${t.text}" in ${t.fontName}, centred in Fusion's ${mm(t.w)} x ${mm(t.h)} mm box; its letters are ${mm(ink.x1 - ink.x0)} x ${mm(ink.y1 - ink.y0)} mm${mirror ? ", mirrored" : ""}`,
    );
  }
  return { shapes, constraints, textShapes, farSide };
}

// The regions a text's glyphs make, as the document samples them: each
// letter with its counters as holes.  A counter is also a region of its own,
// and isn't one of the text's solid parts; what stands inside a counter is
// again, like the C in a copyright sign.
export function textRegions(sketch, shapeIdx) {
  const mine = regionsWithShapes(sketch.shapes, 32, activePrecision()).filter(
    (r) =>
      r.polygon.length >= 3 &&
      r.loopShapes.outer.length === 1 &&
      r.loopShapes.outer[0] === shapeIdx,
  );
  const key = (p) => JSON.stringify(p);
  const counters = new Set();
  // Listed outermost first, so what a region stands in is settled before it.
  return mine.filter((r) => {
    if (counters.has(key(r.polygon))) return false;
    for (const h of r.holes) counters.add(key(h));
    return true;
  });
}
