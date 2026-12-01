import { describe, it, expect, afterEach } from "vitest";
import { makeDimSprite } from "../dimensions.js";

// makeDimSprite draws on a canvas; node has none, so record what is drawn.
function fakeCanvas(log) {
  const ctx = new Proxy(
    {},
    {
      get: (t, k) => (k in t ? t[k] : () => {}),
      set: (t, k, v) => {
        t[k] = v;
        if (k === "font") log.push(v);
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
    expect(fonts.length, "no font was set").toBeGreaterThan(0);
    for (const f of fonts) expect(f, `font "${f}"`).not.toMatch(/bold/);
  });
});
