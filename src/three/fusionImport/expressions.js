// Fusion parameter expressions as PurpleCAD formulas.
//
// Fusion writes a unit after each literal ("21.1 mm", "( Width + 2 mm ) / 2")
// and works in cm internally; PurpleCAD formulas are unitless millimetres over
// + - * / ( ) and variable names.  A literal is converted to mm where it
// stands, so a formula keeps its variables and its shape.

import { evaluateFormula } from "../../utils/formulas.js";

const MM_PER = { mm: 1, cm: 10, m: 1000, in: 25.4, ft: 304.8 };

// Not preceded by an identifier character: the 10 in a variable named M10 is
// part of its name (the medal has one).
const LITERAL =
  /(?<![A-Za-z0-9_.])(\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|\.\d+)(?:\s*(mm|cm|m|in|ft)(?![A-Za-z0-9_]))?/g;

// The literal in mm, written without float noise (25.4 * 3 is 76.2, not
// 76.19999999999999).
const mmText = (value, unit) =>
  String(Number((Number(value) * MM_PER[unit]).toPrecision(12)));

// A length expression as a mm formula, or null when it uses something the
// formula grammar has no word for (a function, an angle unit, a quoted inch).
export function lengthFormula(expression) {
  if (typeof expression !== "string") return null;
  let unitless = false;
  const out = expression.replace(LITERAL, (_, value, unit) => {
    if (!unit) {
      unitless = true;
      return value;
    }
    return mmText(value, unit);
  });
  // A bare number in a LENGTH expression is a scale factor ("2 * Tol"), fine
  // beside other terms; on its own it is a length in the document's unit,
  // which the probe does not record, so it is refused rather than guessed.
  if (unitless && /^\s*[\d.eE+-]+\s*$/.test(expression)) return null;
  if (/[^A-Za-z0-9_.\s+\-*/()]/.test(out)) return null;
  // A name before "(" is a function call; a number followed straight by a name
  // is a unit the table above does not know ("45 deg").
  if (/[A-Za-z_][A-Za-z0-9_]*\s*\(/.test(out)) return null;
  if (/\d\s+[A-Za-z_]/.test(out)) return null;
  return out.replace(/\s+/g, " ").trim();
}

// Whether a formula evaluates against these variables (a Map or object of
// name -> formula).  Used to refuse a converted formula that names something
// the import did not create.
export function formulaEvaluates(formula, variables) {
  return Number.isFinite(evaluateFormula(formula, variables));
}
