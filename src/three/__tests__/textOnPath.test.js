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
import {
  applyTextPathConstraints,
  makePathTextShape,
  pathChain,
  pathFrame,
  pathTextLoops,
} from "../textOnPath.js";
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

// A path carries on through every line, arc and bezier joined end to end
// with the picked shape by coincident constraints, the picked shape's way.
describe("text on a chain of joined shapes", () => {
  const coin = (a, pa, b, pb) => ({
    type: "coincident",
    shapeAIdx: a,
    pointA: pa,
    shapeBIdx: b,
    pointB: pb,
  });
  const near = (p, x, y, what) => {
    expect(p.x, `${what} x`).toBeCloseTo(x, 9);
    expect(p.y, `${what} y`).toBeCloseTo(y, 9);
  };

  it("runs on round a corner into the line joined to the picked one's end", () => {
    const shapes = [line(0, 0, 10, 0), line(10, 0, 10, 10)];
    const f = pathFrame(pathChain(shapes, [coin(0, "end", 1, "start")], 0));
    expect(f.length).toBeCloseTo(20, 12);
    const p = f.at(15);
    near(p, 10, 5, "halfway up the second");
    expect([p.tx, p.ty]).toEqual([0, 1]);
  });

  it("runs a joined line drawn the other way backwards", () => {
    const shapes = [line(0, 0, 10, 0), line(10, 10, 10, 0)];
    const f = pathFrame(pathChain(shapes, [coin(0, "end", 1, "end")], 0));
    const p = f.at(15);
    near(p, 10, 5, "halfway up the second");
    expect(p.ty, "still running up").toBeCloseTo(1, 12);
  });

  it("starts from the far end of a shape joined before the picked one", () => {
    const shapes = [line(0, 0, 10, 0), line(10, 0, 10, 10)];
    const f = pathFrame(pathChain(shapes, [coin(0, "end", 1, "start")], 1));
    expect(f.length).toBeCloseTo(20, 12);
    near(f.at(0), 0, 0, "the start");
    near(f.at(20), 10, 10, "the end");
  });

  it("carries on through an arc and a bezier", () => {
    const arc = {
      type: "arc",
      cx: 10,
      cy: 5,
      r: 5,
      startAngle: -Math.PI / 2,
      endAngle: Math.PI / 2,
    };
    const bez = {
      type: "bezier",
      p0: { x: 10, y: 10 },
      p1: { x: 7, y: 10 },
      p2: { x: 3, y: 10 },
      p3: { x: 0, y: 10 },
    };
    const shapes = [line(0, 0, 10, 0), arc, bez];
    const f = pathFrame(
      pathChain(
        shapes,
        [coin(0, "end", 1, "start"), coin(1, "end", 2, "p0")],
        0,
      ),
    );
    expect(f.length).toBeCloseTo(10 + 5 * Math.PI + 10, 3);
    near(f.at(10 + 2.5 * Math.PI), 15, 5, "the arc's far point");
    const end = f.at(f.length);
    expect(end.x).toBeCloseTo(0, 3);
    expect(end.y).toBeCloseTo(10, 3);
  });

  it("closes round a loop of joined lines, so the text carries on past its start", () => {
    const shapes = [
      line(0, 0, 10, 0),
      line(10, 0, 10, 10),
      line(10, 10, 0, 10),
      line(0, 10, 0, 0),
    ];
    const cons = [
      coin(0, "end", 1, "start"),
      coin(1, "end", 2, "start"),
      coin(2, "end", 3, "start"),
      coin(3, "end", 0, "start"),
    ];
    const chain = pathChain(shapes, cons, 2);
    expect(chain.closed).toBe(true);
    expect(chain.pieces.map((p) => p.shape)).toEqual([
      shapes[2],
      shapes[3],
      shapes[0],
      shapes[1],
    ]);
    expect(pathFrame(chain).length).toBeCloseTo(40, 12);
  });

  it("stops where the path branches", () => {
    const shapes = [line(0, 0, 10, 0), line(10, 0, 20, 0), line(10, 0, 10, 10)];
    const chain = pathChain(
      shapes,
      [coin(0, "end", 1, "start"), coin(0, "end", 2, "start")],
      0,
    );
    expect(chain, "the picked line alone").toBe(shapes[0]);
  });

  it("lays the text across the whole chain", () => {
    const shapes = [line(0, 0, 10, 0), line(10, 0, 10, 10)];
    const path = pathChain(shapes, [coin(0, "end", 1, "start")], 0);
    const loops = pathTextLoops(
      { text: "IIII", height: 1, font: FONT, align: "fit" },
      path,
    );
    // The first letter on the level line, the last up the second, on its
    // left (x < 10).
    const first = loops[0].pts;
    const last = loops.at(-1).pts;
    expect(Math.max(...first.map((p) => p.y))).toBeLessThan(1.5);
    expect(Math.min(...last.map((p) => p.y))).toBeGreaterThan(8);
    expect(Math.max(...last.map((p) => p.x))).toBeLessThan(10 + 1e-6);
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

  it("turns mirrored letters over their path, and keeps them so when it moves", () => {
    const path = line(0, 0, 30, 0);
    const draft = { text: "FR", height: 3, font: FONT };
    const plain = pathTextLoops(draft, path).flatMap((l) => l.pts);
    const over = pathTextLoops({ ...draft, mirror: true }, path).flatMap(
      (l) => l.pts,
    );
    expect(over).toHaveLength(plain.length);
    over.forEach((p, i) => {
      expect(p.x).toBeCloseTo(plain[i].x, 9);
      expect(p.y).toBeCloseTo(-plain[i].y, 9);
    });
    const text = makePathTextShape({ ...draft, mirror: true }, path);
    const [, after] = applyTextPathConstraints(
      [line(0, 10, 30, 10), text],
      [{ type: "textPath", shapeIdx: 1, pathIdx: 0 }],
    );
    expect(after.y - text.y).toBeCloseTo(10, 9);
    expect(after.contours).toEqual(
      makePathTextShape({ ...draft, mirror: true }, line(0, 10, 30, 10))
        .contours,
    );
  });

  // A line drawn on from the path's end, or joined to it with the coincident
  // tool, carries the text on; taking the join away cuts it short again.
  it("runs on along a line joined to its path, and back when the join goes", () => {
    const store = makeStore();
    const join = {
      type: "coincident",
      shapeAIdx: 0,
      pointA: "end",
      shapeBIdx: 2,
      pointB: "start",
    };
    const text = () => store.getState().items[0].shapes[1];
    const middle = () => {
      const t = text();
      const xs = t.contours.flat().map((p) => p.x + t.x);
      return (Math.min(...xs) + Math.max(...xs)) / 2;
    };
    // Centred, so where the path ends shows.
    store.getState().updateSketchShape(1, 1, {
      ...text(),
      path: { ...text().path, align: "center" },
    });
    expect(middle(), "centred on the 30 line").toBeCloseTo(15, 0);
    // Drawn on from its end: centred on the corner of a 60-long path.
    store.getState().addSketchShapes(1, [line(30, 0, 30, 30)], [join]);
    expect(middle(), "at the corner").toBeGreaterThan(27);
    // Exactly the text laid along the two lines as one path.
    const sketch = store.getState().items[0];
    const laid = makePathTextShape(
      { text: "Hi", height: 3, font: FONT, ...text().path },
      pathChain(sketch.shapes, sketch.constraints, 0),
    );
    expect(laid.contours).toEqual(text().contours);
    expect(pathChain(sketch.shapes, sketch.constraints, 0).type).toBe("chain");
    const idx = () =>
      store
        .getState()
        .items[0].constraints.findIndex((c) => c.type === "coincident");
    store.getState().deleteSketchConstraint(1, idx());
    expect(middle(), "the join gone").toBeCloseTo(15, 0);
    store.getState().addSketchConstraints(1, [join]);
    expect(middle(), "joined again").toBeGreaterThan(27);
  });

  it("runs on along a line drawn on from its path's end", () => {
    const store = makeStore();
    const t = store.getState().items[0].shapes[1];
    store
      .getState()
      .updateSketchShape(1, 1, { ...t, path: { ...t.path, align: "end" } });
    // As the line tool adds a line started on the path's end.
    store.getState().addSketchShape(1, line(30, 0, 30, 30), [
      {
        type: "coincident",
        shapeAIdx: 0,
        pointA: "end",
        shapeBIdx: 2,
        pointB: "start",
      },
    ]);
    const sketch = store.getState().items[0];
    const laid = makePathTextShape(
      { text: "Hi", height: 3, font: FONT, ...sketch.shapes[1].path },
      pathChain(sketch.shapes, sketch.constraints, 0),
    );
    // End-justified, it now ends at the top of the new line.
    expect(sketch.shapes[1].y, "up the new line").toBeGreaterThan(20);
    expect(sketch.shapes[1].contours).toEqual(laid.contours);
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
