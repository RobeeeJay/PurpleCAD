// Fusion parameter expressions as PurpleCAD formulas.
//
// Fusion writes a unit after each literal ("21.1 mm", "( Width + 2 mm ) / 2")
// and works in cm internally; PurpleCAD formulas are unitless millimetres over
// + - * / ( ) and variable names.  A literal is converted to mm where it
// stands, so a formula keeps its variables and its shape.

import { evaluateFormula } from "../../utils/formulas.js";

const MM_PER = { mm: 1, cm: 10, m: 1000, in: 25.4, ft: 304.8 };
const DEG_PER = { deg: 1, rad: 180 / Math.PI };

// A literal and its unit.  Not preceded by an identifier character: the 10 in
// a variable named M10 is part of its name (the medal has one).
const literal = (per) =>
  new RegExp(
    `(?<![A-Za-z0-9_.])(\\d+(?:\\.\\d+)?(?:[eE][+-]?\\d+)?|\\.\\d+)(?:\\s*(${Object.keys(per).join("|")})(?![A-Za-z0-9_]))?`,
    "g",
  );
const LENGTH = literal(MM_PER);
const ANGLE = literal(DEG_PER);

// The literal in the formula's unit, written without float noise (25.4 * 3 is
// 76.2, not 76.19999999999999).
const unitText = (value, factor) =>
  String(Number((Number(value) * factor).toPrecision(12)));

function convert(expression, pattern, per) {
  if (typeof expression !== "string") return null;
  let unitless = false;
  const out = expression.replace(pattern, (_, value, unit) => {
    if (!unit) {
      unitless = true;
      return value;
    }
    return unitText(value, per[unit]);
  });
  // A bare number beside other terms is a factor ("2 * Tol"); on its own it
  // is a value in the document's unit, which the probe does not record, so it
  // is refused rather than guessed.
  if (unitless && /^\s*[\d.eE+-]+\s*$/.test(expression)) return null;
  if (/[^A-Za-z0-9_.\s+\-*/()]/.test(out)) return null;
  // A name before "(" is a function call; a number followed straight by a name
  // is a unit the table does not know ("45 deg" as a length).
  if (/[A-Za-z_][A-Za-z0-9_]*\s*\(/.test(out)) return null;
  if (/\d\s+[A-Za-z_]/.test(out)) return null;
  return out.replace(/\s+/g, " ").trim();
}

// A length expression as a mm formula, or null when it uses something the
// formula grammar has no word for (a function, an angle unit, a quoted inch).
export const lengthFormula = (expression) =>
  convert(expression, LENGTH, MM_PER);

// An angle expression as a formula in degrees, which is what PurpleCAD's
// angle dimension takes, or null as for a length.
export const angleFormula = (expression) => convert(expression, ANGLE, DEG_PER);

// Whether a formula evaluates against these variables (a Map or object of
// name -> formula).  Used to refuse a converted formula that names something
// the import did not create.
export function formulaEvaluates(formula, variables) {
  return Number.isFinite(evaluateFormula(formula, variables));
}
