import { describe, expect, it } from "vitest";
import opentype from "opentype.js";
import { FontLoader } from "three/examples/jsm/loaders/FontLoader.js";
import { TTFLoader } from "../vendor/TTFLoader.js";
import {
  enumerateSystemFonts,
  systemFontCut,
  ensureFontLoaded,
  setLocalFontSource,
  textToLoops,
} from "../sketchText.js";
import { placeTexts, planText } from "../fusionImport/texts.js";

// A system font reaches the sketch Text tool only through the vendored
// TTFLoader and opentype.js (sketchText.js#ensureFontLoaded), whose failure is
// a silent `false`.  Nothing else parses a real font file, so an opentype.js or
// three upgrade that broke it would pass every other test.

// One glyph, "A", drawn as a 600 x 700 square in a 1000-unit em.
function squareFont() {
  const path = new opentype.Path();
  path.moveTo(100, 0);
  path.lineTo(700, 0);
  path.lineTo(700, 700);
  path.lineTo(100, 700);
  path.close();
  const notdef = new opentype.Glyph({
    name: ".notdef",
    unicode: 0,
    advanceWidth: 500,
    path: new opentype.Path(),
  });
  const a = new opentype.Glyph({
    name: "A",
    unicode: 65,
    advanceWidth: 800,
    path,
  });
  return new opentype.Font({
    familyName: "Square",
    styleName: "Regular",
    unitsPerEm: 1000,
    ascender: 800,
    descender: -200,
    glyphs: [notdef, a],
  }).toArrayBuffer();
}

// The same font with its character map rewritten in format 6, in place of the
// one opentype.js wrote (which is longer).
function withFormat6Cmap(buffer) {
  const v = new DataView(buffer.slice(0));
  for (let i = 0; i < v.getUint16(4); i++) {
    if (v.getUint32(12 + 16 * i) !== 0x636d6170) continue;
    const cmap = v.getUint32(12 + 16 * i + 8);
    const map = cmap + v.getUint32(cmap + 8);
    // Format, length, language, first character, count, then "A"'s glyph.
    [6, 12, 0, 65, 1, 1].forEach((n, k) => v.setUint16(map + 2 * k, n));
  }
  return v.buffer;
}

describe("a font file through the vendored TTFLoader", () => {
  it("turns a glyph's outline into the shape three draws", () => {
    const font = new FontLoader().parse(new TTFLoader().parse(squareFont()));
    // three's TTF conversion works in points: every coordinate is scaled by
    // 100000 / (unitsPerEm * 72), so the drawn square comes back that much
    // bigger at size 1000 (the font's resolution).
    const k = 100000 / (1000 * 72);
    const shapes = font.generateShapes("A", 1000);
    expect(shapes.length).toBe(1);
    const pts = shapes[0].getPoints();
    const xs = pts.map((p) => p.x);
    const ys = pts.map((p) => p.y);
    const box = [
      Math.min(...xs),
      Math.min(...ys),
      Math.max(...xs),
      Math.max(...ys),
    ];
    const want = [100, 0, 700, 700].map((v) => Math.round(v * k));
    expect(box, JSON.stringify(pts)).toEqual(want);
  });

  // Node has no browser font list, so the Fusion survey hands sketchText the
  // OS's font files itself, in the shape queryLocalFonts gives them: without
  // that, every text in a dump read as a font that isn't installed.
  it("lists and draws a font handed over by a local font source", async () => {
    expect(await enumerateSystemFonts(), "no source in node").toEqual([]);
    setLocalFontSource(async () => [
      {
        family: "Square",
        style: "Regular",
        blob: async () => new Blob([squareFont()]),
      },
    ]);
    try {
      expect(await enumerateSystemFonts()).toEqual([
        { id: "sys:Square", label: "Square" },
      ]);
      expect(await ensureFontLoaded("sys:Square")).toBe(true);
      const loops = textToLoops("A", 1, "sys:Square");
      expect(loops.length, "the square's outline").toBe(1);
    } finally {
      setLocalFontSource(null);
    }
  });

  // Silom and Noteworthy, which come with macOS, map their characters in a
  // format opentype.js refuses the whole font for.
  it("loads a font whose character map is in format 6", async () => {
    const buffer = withFormat6Cmap(squareFont());
    expect(() => opentype.parse(buffer), "as it comes").toThrow(/cmap/);
    setLocalFontSource(async () => [
      {
        family: "Square",
        style: "Regular",
        blob: async () => new Blob([buffer]),
      },
      {
        family: "Six",
        style: "Regular",
        blob: async () => new Blob([buffer]),
      },
    ]);
    try {
      await enumerateSystemFonts();
      expect(await ensureFontLoaded("sys:Six")).toBe(true);
      const xs = textToLoops("A", 0.72, "sys:Six").flatMap((l) =>
        l.pts.map((p) => p.x),
      );
      expect(Math.max(...xs) - Math.min(...xs), "the A's width").toBeCloseTo(
        0.6,
        3,
      );
    } finally {
      setLocalFontSource(null);
    }
  });

  // Bodoni 72 lists Book, Book Italic and Bold, and came out italic.
  it("sets a family in its upright book cut, not its italic one", async () => {
    const blob = (font) => async () => new Blob([font]);
    setLocalFontSource(async () => [
      { family: "Bookish", style: "Book", blob: blob(squareFont()) },
      {
        family: "Bookish",
        style: "Book Italic",
        blob: blob(new Uint8Array(4)),
      },
    ]);
    try {
      await enumerateSystemFonts();
      expect(await ensureFontLoaded("sys:Bookish"), "the Book file").toBe(true);
    } finally {
      setLocalFontSource(null);
    }
  });

  // Fusion sets a text in its font's bold or italic cut; built in the regular
  // one its letters held two thirds of Fusion's volume.
  it("finds a family's bold and italic cuts, and not its other weights", async () => {
    const cut = (family, style) => ({
      family,
      style,
      blob: async () => new Blob([squareFont()]),
    });
    setLocalFontSource(async () => [
      cut("Square", "Regular"),
      cut("Square", "Bold"),
      cut("Square", "Bold Oblique"),
      cut("Square", "Condensed Bold"),
      cut("Round", "Medium"),
      cut("Round", "Semibold"),
    ]);
    try {
      // The dialog's list stays one row a family.
      expect((await enumerateSystemFonts()).map((f) => f.label)).toEqual([
        "Round",
        "Square",
      ]);
      expect(systemFontCut("sys:Square", true, false)).toBe("sys:Square Bold");
      expect(systemFontCut("sys:Square", true, true)).toBe(
        "sys:Square Bold Italic",
      );
      expect(systemFontCut("sys:Square", false, true)).toBe(null);
      expect(systemFontCut("sys:Round", true, false)).toBe(null);
      expect(await ensureFontLoaded("sys:Square Bold")).toBe(true);
      expect(textToLoops("A", 1, "sys:Square Bold").length).toBe(1);
      // And a Fusion text of each style is set in its cut.  Round has no bold.
      const setIn = async (fontName, textStyle) => {
        const text = planText({
          text: "A",
          fontName,
          textStyle,
          height: 1,
          angle: 0,
          position: { array: [0, 0, 0] },
          boundingBox: {
            minPoint: { array: [0, 0, 0] },
            maxPoint: { array: [1, 1, 0] },
          },
        });
        const { shapes, textShapes } = await placeTexts(
          { name: "Sketch1", shapes: [], texts: [text] },
          [],
        );
        return shapes[textShapes[0]].font;
      };
      expect(await setIn("Square", 0)).toBe("sys:Square");
      expect(await setIn("Square", 1)).toBe("sys:Square Bold");
      expect(await setIn("Square", 3)).toBe("sys:Square Bold Italic");
      expect(await setIn("Round", 1)).toBe("sys:Round");
    } finally {
      setLocalFontSource(null);
    }
  });
});
