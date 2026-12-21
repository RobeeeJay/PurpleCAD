// Text laid along a sketch path.  On a straight line it must read exactly as
// the ordinary Text tool's text, only turned to the line -- that is what lets
// an imported Fusion text, which is a turned text box, come in as text on a
// line.  On a curve each glyph stands on the path; and the text follows its
// path whenever the sketch changes.

import { describe, it, expect, vi } from "vitest";
import { create } from "zustand";

vi.mock("../../store.js", () => ({
  useStore: { getState: () => ({ variables: [] }) },
}));

import { createSketchSlice } from "../../store/sketchSlice.js";
import { makePathTextShape, pathFrame, pathTextLoops } from "../textOnPath.js";
import {
  averageCharWidth,
  capTop,
  glyphAdvance,
  textToLoops,
} from "../sketchText.js";
import { regionsWithShapes } from "../sceneObjects/closedLoops.js";

const FONT = "helvetiker";
const line = (x1, y1, x2, y2) => ({ type: "line", x1, y1, x2, y2 });
const allPoints = (loops) => loops.flatMap((l) => l.pts);
const worst = (a, b) =>
  Math.max(...a.map((p, i) => Math.hypot(p.x - b[i].x, p.y - b[i].y)));

describe("text on a path", () => {
  it("lays text on a level line exactly as the Text tool lays it", () => {
    const straight = allPoints(textToLoops("Mark ok", 2, FONT));
    const onLine = allPoints(
      pathTextLoops(
        { text: "Mark ok", height: 2, font: FONT },
        line(0, 0, 100, 0),
      ),
    );
    expect(onLine.length).toBe(straight.length);
    expect(worst(onLine, straight), "largest difference").toBeLessThan(1e-9);
  });

  it("turns the text with a line drawn the other way", () => {
    // From (10, 3) back to (0, 3): the text reads right to left, upside down,
    // which is the straight text turned half a turn about (10, 3).
    const straight = allPoints(textToLoops("Mark", 2, FONT)).map((p) => ({
      x: 10 - p.x,
      y: 3 - p.y,
    }));
    const onLine = allPoints(
      pathTextLoops({ text: "Mark", height: 2, font: FONT }, line(10, 3, 0, 3)),
    );
    expect(worst(onLine, straight), "largest difference").toBeLessThan(1e-9);
  });

  it("stands each glyph on a circle, inside it or flipped outside", () => {
    const circle = { type: "circle", cx: 0, cy: 0, r: 20 };
    // Each glyph's mean distance from the centre: a glyph's baseline is a
    // chord touching the circle at its middle, so its corners stand a little
    // proud of the circle whichever side the glyph is on.
    const means = (loops) =>
      loops.map(
        (l) =>
          l.pts.reduce((a, p) => a + Math.hypot(p.x, p.y), 0) / l.pts.length,
      );
    // Counter-clockwise, the glyphs' tops point at the centre.
    for (const m of means(
      pathTextLoops({ text: "ABC", height: 3, font: FONT }, circle),
    ))
      expect(m).toBeLessThan(20);
    for (const m of means(
      pathTextLoops({ text: "ABC", height: 3, font: FONT, flip: true }, circle),
    ))
      expect(m).toBeGreaterThan(20);
  });

  it("starts, centres or ends the text on the path, shifted by the offset", () => {
    const path = line(0, 0, 50, 0);
    const span = (o) => {
      const xs = allPoints(
        pathTextLoops({ text: "II", height: 4, font: FONT, ...o }, path),
      ).map((p) => p.x);
      return [Math.min(...xs), Math.max(...xs)];
    };
    // Laid out by the glyphs' advances, as the Text tool lays a line.
    const width = 2 * glyphAdvance("I", 4, FONT);
    const fromStart = (offset) => span({ align: "start", offset });
    const near = (a, b) => a.forEach((v, i) => expect(v).toBeCloseTo(b[i], 9));
    near(span({ align: "center" }), fromStart((50 - width) / 2));
    near(span({ align: "center", offset: 3 }), fromStart((50 - width) / 2 + 3));
    near(span({ align: "end", offset: 5 }), fromStart(50 - width - 5));
  });

  // Fit spreads the letters by one even extra gap so they fill the path, as
  // Fusion's Fit on Path does (measured on its medals' rim lettering).
  it("fits the text to a line, first letter at its start and last at its end", () => {
    const path = line(0, 0, 50, 0);
    const adv = glyphAdvance("I", 4, FONT);
    const xs = (o) =>
      pathTextLoops({ text: "III", height: 4, font: FONT, ...o }, path).map(
        (l) => l.pts.map((p) => p.x),
      );
    const fit = xs({ align: "fit" });
    const plain = xs({ align: "start" });
    // Each letter one advance plus (50 - 3 advances) / 2 after the last.
    const pitch = adv + (50 - 3 * adv) / 2;
    fit.forEach((g, k) =>
      expect(Math.min(...g), `letter ${k}`).toBeCloseTo(
        Math.min(...plain[0]) + k * pitch,
        9,
      ),
    );
    expect(Math.max(...fit[2]), "the last letter's right edge").toBeCloseTo(
      50 - (adv - Math.max(...plain[0])),
      9,
    );
  });

  it("fits the text round a circle, the gap after the last letter like the rest, carried on past the start", () => {
    const circle = { type: "circle", cx: 0, cy: 0, r: 10 };
    const angles = (offset) =>
      pathTextLoops(
        { text: "III", height: 2, font: FONT, align: "fit", offset },
        circle,
      ).map((l) => {
        const x = l.pts.reduce((a, p) => a + p.x, 0) / l.pts.length;
        const y = l.pts.reduce((a, p) => a + p.y, 0) / l.pts.length;
        return { deg: (Math.atan2(y, x) * 180) / Math.PI, r: Math.hypot(x, y) };
      });
    const turn = (a, b) => (((b - a) % 360) + 360) % 360;
    // Started most of the way round, the letters still stand on the circle
    // and a third of a turn apart.
    const g = angles(0.9 * 2 * Math.PI * 10);
    for (const { r } of g)
      expect(Math.abs(r - 10), "off the circle").toBeLessThan(2);
    expect(turn(g[0].deg, g[1].deg)).toBeCloseTo(120, 6);
    expect(turn(g[1].deg, g[2].deg)).toBeCloseTo(120, 6);
    expect(turn(g[2].deg, g[0].deg)).toBeCloseTo(120, 6);
  });

  // Fusion's Character Spacing is a percentage of the font's average letter
  // width, the same extra gap between every pair (a blind's suits at 40%).
  it("spaces the letters by a percentage of the font's average letter width", () => {
    const path = line(0, 0, 50, 0);
    const adv = glyphAdvance("I", 4, FONT);
    const gap = 0.4 * averageCharWidth(4, FONT);
    const lefts = (o) =>
      pathTextLoops({ text: "III", height: 4, font: FONT, ...o }, path).map(
        (l) => Math.min(...l.pts.map((p) => p.x)),
      );
    const plain = lefts({});
    lefts({ spacing: 40 }).forEach((x, k) =>
      expect(x, `letter ${k}`).toBeCloseTo(plain[0] + k * (adv + gap), 9),
    );
    // Centred, the spaced text is centred as a whole: two gaps wider.
    const centred = lefts({ spacing: 40, align: "center" });
    expect(centred[0]).toBeCloseTo(plain[0] + (50 - 3 * adv - 2 * gap) / 2, 9);
    // Fit makes its own gap.
    expect(lefts({ spacing: 40, align: "fit" })).toEqual(
      lefts({ align: "fit" }),
    );
  });

  it("hangs the letters below the path, a capital's top on it, reading the same way", () => {
    const path = line(0, 0, 50, 0);
    const above = allPoints(
      pathTextLoops({ text: "HA", height: 4, font: FONT }, path),
    );
    const below = allPoints(
      pathTextLoops({ text: "HA", height: 4, font: FONT, below: true }, path),
    );
    const top = capTop(4, FONT);
    expect(top, "an H stands most of the size tall").toBeGreaterThan(2);
    // The same letters, moved straight down by the height of a capital.
    expect(
      worst(
        below,
        above.map((p) => ({ x: p.x, y: p.y - top })),
      ),
      "largest difference",
    ).toBeLessThan(1e-9);
    expect(Math.max(...below.map((p) => p.y))).toBeCloseTo(0, 9);
  });

  it("measures an arc from its start angle, counter-clockwise", () => {
    const f = pathFrame({
      type: "arc",
      cx: 0,
      cy: 0,
      r: 2,
      startAngle: Math.PI / 2,
      endAngle: Math.PI,
    });
    expect(f.length).toBeCloseTo(Math.PI, 12);
    const end = f.at(Math.PI);
    expect([end.x, end.y].map((v) => +v.toFixed(9) + 0)).toEqual([-2, 0]);
  });

  it("gives every glyph a region to extrude", () => {
    const path = line(0, 0, 0, 40);
    const text = makePathTextShape({ text: "OK", height: 5, font: FONT }, path);
    const regions = regionsWithShapes([{ ...path, dashed: true }, text]);
    // O (with its hole) and K.
    const outer = regions.filter((r) => r.shapeIndices.includes(1));
    expect(outer.length, "regions of the text").toBeGreaterThanOrEqual(2);
    // Upright line: the glyphs stand to its left, at x < 0, apart from the
    // O's overshoot below its baseline (2.6% of the height in Helvetiker).
    for (const r of outer)
      expect(Math.max(...r.polygon.map((p) => p.x))).toBeLessThan(0.05 * 5);
  });
});

describe("text on a path in a sketch", () => {
  const makeStore = () => {
    const path = line(0, 0, 30, 0);
    const text = makePathTextShape({ text: "Hi", height: 3, font: FONT }, path);
    return create((set) => ({
      items: [
        {
          id: 1,
          type: "sketch",
          shapes: [path, text],
          constraints: [
            { type: "text", shapeIdx: 1 },
            { type: "textPath", shapeIdx: 1, pathIdx: 0 },
          ],
        },
      ],
      history: [],
      activeHistoryId: null,
      undoStack: [],
      redoStack: [],
      ...createSketchSlice(set),
    }));
  };

  it("follows its path when the path moves", () => {
    const store = makeStore();
    const before = store.getState().items[0].shapes[1];
    store.getState().updateSketchShape(1, 0, line(0, 10, 30, 10));
    const after = store.getState().items[0].shapes[1];
    expect(after.y - before.y, "text moved up with its line").toBeCloseTo(
      10,
      9,
    );
    expect(after.x).toBeCloseTo(before.x, 9);
  });

  it("keeps its spacing and side when its path moves", () => {
    const path = line(0, 0, 30, 0);
    const text = makePathTextShape(
      { text: "Hi", height: 3, font: FONT, spacing: 25, below: true },
      path,
    );
    expect(text.path).toEqual({
      offset: 0,
      align: "start",
      flip: false,
      spacing: 25,
      below: true,
    });
    const store = create((set) => ({
      items: [
        {
          id: 1,
          type: "sketch",
          shapes: [path, text],
          constraints: [
            { type: "text", shapeIdx: 1 },
            { type: "textPath", shapeIdx: 1, pathIdx: 0 },
          ],
        },
      ],
      history: [],
      activeHistoryId: null,
      undoStack: [],
      redoStack: [],
      ...createSketchSlice(set),
    }));
    store.getState().updateSketchShape(1, 0, line(0, 10, 30, 10));
    const moved = store.getState().items[0].shapes[1];
    expect(moved.path).toEqual(text.path);
    const laid = makePathTextShape(
      { text: "Hi", height: 3, font: FONT, spacing: 25, below: true },
      line(0, 10, 30, 10),
    );
    expect(moved.contours).toEqual(laid.contours);
  });

  it("keeps its outline, and loses the link, when its path is deleted", () => {
    const store = makeStore();
    const before = store.getState().items[0].shapes[1];
    store.getState().deleteSketchShapes(1, [0]);
    const sketch = store.getState().items[0];
    expect(sketch.shapes).toHaveLength(1);
    expect(sketch.shapes[0].contours).toEqual(before.contours);
    expect(sketch.constraints.map((c) => c.type)).toEqual(["text"]);
    expect(sketch.constraints[0].shapeIdx).toBe(0);
  });
});
