// Every sketch shape that is worked out from others rather than solved:
// mirror copies, circular and rectangular pattern copies, and text laid on a
// path.  Run after anything moves a sketch's shapes, in this order -- a
// pattern can copy a mirrored shape, and text can follow either.
import { applyMirrorConstraints } from "./sketchMirror.js";
import { applyCircularPatternConstraints } from "./sketchCircularPattern.js";
import { applyRectangularPatternConstraints } from "./sketchRectangularPattern.js";
import { applyTextPathConstraints } from "./textOnPath.js";

export const applyDerivedShapes = (shapes, constraints) =>
  applyTextPathConstraints(
    applyRectangularPatternConstraints(
      applyCircularPatternConstraints(
        applyMirrorConstraints(shapes, constraints),
        constraints,
      ),
      constraints,
    ),
    constraints,
  );
