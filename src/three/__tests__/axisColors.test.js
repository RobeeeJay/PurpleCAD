import { describe, it, expect } from "vitest";
import {
  axisColorFor,
  navCubeFaceColor,
  sceneBackgroundFor,
} from "../theme.js";

// WCAG relative luminance of a 0xRRGGBB colour.
const luminance = (hex) => {
  const [r, g, b] = [16, 8, 0]
    .map((s) => ((hex >> s) & 255) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (hi + 0.05) / (lo + 0.05);
};
const hex = (n) => "#" + n.toString(16).padStart(6, "0");

describe("axis colours", () => {
  for (const theme of ["dark", "light"]) {
    // The widgets are thin lines and small labels over the bare viewport, so
    // each axis needs the 3:1 that non-text UI needs, in the theme it is drawn in.
    it(`every axis stands out from the ${theme} viewport background`, () => {
      const bg = sceneBackgroundFor(theme);
      for (const axis of ["x", "y", "z"]) {
        const c = axisColorFor(axis, theme);
        const ratio = contrast(c, bg);
        expect(
          ratio,
          `${axis} ${hex(c)} on ${hex(bg)} is ${ratio.toFixed(2)}:1`,
        ).toBeGreaterThanOrEqual(3);
      }
    });

    it(`the three axes are different colours in the ${theme} theme`, () => {
      const cs = ["x", "y", "z"].map((a) => axisColorFor(a, theme));
      expect(new Set(cs).size, cs.map(hex).join(" ")).toBe(3);
    });
  }

  // The dark set's light purples wash out on the light background, which is
  // why the colours are per theme rather than one constant.
  it("the light theme uses darker colours than the dark theme", () => {
    for (const axis of ["x", "y", "z"]) {
      const d = axisColorFor(axis, "dark");
      const l = axisColorFor(axis, "light");
      expect(
        luminance(l),
        `${axis}: light ${hex(l)} vs dark ${hex(d)}`,
      ).toBeLessThan(luminance(d));
    }
  });

  // Each cube face carries a white label ("Right", "Top"...), so its colour is
  // judged against white, not against the viewport.
  it("every navigation cube face keeps its white label readable", () => {
    for (const axis of ["x", "y", "z"]) {
      for (const shade of ["near", "far"]) {
        const c = parseInt(navCubeFaceColor(axis, shade).slice(1), 16);
        const ratio = contrast(c, 0xffffff);
        expect(
          ratio,
          `${axis} ${shade} ${hex(c)} under white is ${ratio.toFixed(2)}:1`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  // The cube shows which side is which by shade, and a hovered face must
  // visibly light up.
  it("a cube face's opposite is darker and its hover lighter", () => {
    for (const axis of ["x", "y", "z"]) {
      const lum = (shade) =>
        luminance(parseInt(navCubeFaceColor(axis, shade).slice(1), 16));
      expect(lum("far"), axis).toBeLessThan(lum("near"));
      expect(lum("nearHover"), axis).toBeGreaterThan(lum("near"));
      expect(lum("farHover"), axis).toBeGreaterThan(lum("far"));
    }
  });
});
