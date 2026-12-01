import { describe, it, expect, afterEach } from "vitest";
import { dimLabelOffsets, makeDimSprite } from "../dimensions.js";

// makeDimSprite draws on a canvas; node has none, so record what is drawn.
function fakeCanvas(log) {
  const ctx = new Proxy(
    {},
    {
      get: (t, k) => (k in t ? t[k] : (...args) => log.push({ call: k, args })),
      set: (t, k, v) => {
        t[k] = v;
        if (k === "font") log.push(v);
        if (k === "strokeStyle" || k === "lineWidth") log.push({ set: k });
        return true;
      },
    },
  );
  return { getContext: () => ctx, width: 0, height: 0 };
}

describe("selection size labels", () => {
  const saved = globalThis.document;
  afterEach(() => {
    globalThis.document = saved;
  });

  // The labels read as lighter annotations beside the thick measured edge,
  // so the number itself is set at normal weight.
  it("are drawn at normal weight, not bold", () => {
    const fonts = [];
    globalThis.document = { createElement: () => fakeCanvas(fonts) };
    makeDimSprite("40mm", "#ff6ad5");
    const set = fonts.filter((f) => typeof f === "string");
    expect(set.length, "no font was set").toBeGreaterThan(0);
    for (const f of set) expect(f, `font "${f}"`).not.toMatch(/bold/);
  });

  // Asked for a third smaller than the 1.5 x 0.46 sprite they were drawn at.
  it("are drawn a third smaller than before", () => {
    globalThis.document = { createElement: () => fakeCanvas([]) };
    const { sprite } = makeDimSprite("40mm", "#ff6ad5");
    expect(sprite.scale.x, `width ${sprite.scale.x}`).toBeCloseTo(
      1.5 * 0.67,
      9,
    );
    expect(sprite.scale.y, `height ${sprite.scale.y}`).toBeCloseTo(
      0.46 * 0.67,
      9,
    );
  });

  // The gap past an edge's end is half a label wide; a smaller label sits
  // that much closer, or it floats away from its edge.
  it("sit closer to their edge by the same third", () => {
    const [x, y] = dimLabelOffsets(1, 1, 1, 1);
    expect(-x[0] - 1, "X label's gap past the edge").toBeCloseTo(
      0.55 * 0.67,
      9,
    );
    expect(y[1] - 1, "Y label's gap above the edge").toBeCloseTo(
      0.35 * 0.67,
      9,
    );
  });

  // No outline round the text: only the fill is drawn.
  it("are drawn as plain text with no outline", () => {
    const log = [];
    globalThis.document = { createElement: () => fakeCanvas(log) };
    makeDimSprite("40mm", "#ff6ad5");
    const calls = log.filter((e) => e.call).map((e) => e.call);
    expect(calls, "drawing calls").toContain("fillText");
    expect(
      log.filter((e) => e.call === "strokeText" || e.set),
      "outline drawing",
    ).toEqual([]);
  });
});
