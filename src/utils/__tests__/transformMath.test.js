import { describe, it, expect } from "vitest";
import {
  displayValue,
  lengthToScale,
  scaleToLength,
} from "../transformMath.js";

const S = (x, y, z) => ({ x, y, z });

describe("transformMath", () => {
  const local = S(20, 10, 5); // unscaled geometry size (mm) per axis

  it("reads the shown length as localSize * scale", () => {
    expect(scaleToLength(S(2, 1, 1), local, "x")).toBe(40);
    expect(scaleToLength(S(1, 3, 1), local, "y")).toBe(30);
    expect(scaleToLength(S(1, 1, 1), null, "x")).toBe(null);
  });

  it("unlocked: stretches only the edited axis", () => {
    // x is 20mm at scale 1; set to 60mm → scale.x = 3, y/z unchanged.
    const next = lengthToScale(S(1, 1, 1), local, "x", 60, false);
    expect(next).toEqual(S(3, 1, 1));
  });

  it("locked: scales all axes by the same factor", () => {
    // x is 40mm at scale 2; set to 60mm → factor 1.5 applied to every axis.
    const next = lengthToScale(S(2, 2, 2), local, "x", 60, true);
    expect(next).toEqual(S(3, 3, 3));
  });

  it("round-trips: editing to a length yields that length back", () => {
    const start = S(1.5, 0.5, 2);
    const next = lengthToScale(start, local, "y", 25, false);
    expect(scaleToLength(next, local, "y")).toBeCloseTo(25, 9);
    // other axes untouched
    expect(next.x).toBe(start.x);
    expect(next.z).toBe(start.z);
  });

  it("rejects non-positive length or missing local size", () => {
    expect(lengthToScale(S(1, 1, 1), local, "x", 0, false)).toBe(null);
    expect(lengthToScale(S(1, 1, 1), local, "x", -5, true)).toBe(null);
    expect(lengthToScale(S(1, 1, 1), null, "x", 10, false)).toBe(null);
  });
});

describe("displayValue", () => {
  // The panel's lengths come off float32 mesh vertices: a 108 mm body reads
  // as 108.00000190734863, which is what the panel used to show.
  it("shows a length read from float32 vertices as the round number it is", () => {
    const f32 = new Float32Array([5.4, -5.4]);
    const mm = (f32[0] - f32[1]) * 10;
    expect(mm, "the raw reading carries float32 noise").not.toBe(108);
    expect(displayValue(mm, 4), `raw ${mm}`).toBe(108);
  });

  it("keeps the digits a user can actually type", () => {
    expect(displayValue(12.3456, 4)).toBe(12.3456);
    expect(displayValue(0.1 + 0.2, 4)).toBe(0.3);
    expect(displayValue(-45.00000000001, 3)).toBe(-45);
  });

  it("passes a missing value through for the input to show as empty", () => {
    expect(Number.isNaN(displayValue(NaN, 4))).toBe(true);
  });
});
