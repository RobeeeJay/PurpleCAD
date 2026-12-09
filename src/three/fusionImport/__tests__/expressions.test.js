import { describe, it, expect } from "vitest";
import { angleFormula, lengthFormula } from "../expressions.js";

describe("lengthFormula", () => {
  it("drops mm and keeps the variables and brackets", () => {
    expect(lengthFormula("( ItemWidth + Slop + ( 2 * Tolerance ) ) / 2")).toBe(
      "( ItemWidth + Slop + ( 2 * Tolerance ) ) / 2",
    );
    expect(lengthFormula("21.1 mm")).toBe("21.1");
    expect(lengthFormula("Height - 2 mm")).toBe("Height - 2");
  });

  // Fusion stores parameters in whatever unit was typed; PurpleCAD formulas
  // are all mm, so a literal has to be converted where it stands.
  it("converts other length units to mm", () => {
    expect(lengthFormula("1.5 cm")).toBe("15");
    expect(lengthFormula("3 in + Gap")).toBe("76.2 + Gap");
  });

  it("leaves digits inside a variable name alone", () => {
    expect(lengthFormula("M10Plus - M10")).toBe("M10Plus - M10");
  });

  it("refuses what the formula grammar cannot say", () => {
    expect(lengthFormula("sqrt(Width)")).toBeNull();
    expect(lengthFormula("45 deg")).toBeNull();
    // A lone unitless number is a length in an unrecorded document unit.
    expect(lengthFormula("12")).toBeNull();
  });
});

// PurpleCAD's angle dimension takes degrees, as Fusion's angles are written.
describe("angleFormula", () => {
  it("drops deg, converts rad, and keeps the variables", () => {
    expect(angleFormula("135 deg")).toBe("135");
    expect(angleFormula("d30")).toBe("d30");
    expect(angleFormula("( Turn - 15 deg ) / 2")).toBe("( Turn - 15 ) / 2");
    expect(angleFormula("0.5 rad")).toBe("28.6478897565");
  });

  it("refuses a length, and a lone number in no unit", () => {
    expect(angleFormula("2 mm")).toBeNull();
    expect(angleFormula("45")).toBeNull();
  });
});
