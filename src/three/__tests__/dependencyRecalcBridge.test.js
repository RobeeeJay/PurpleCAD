// The dependency guard again, through electron/occ-bridge.cjs, the OCC code
// the app runs: dependencyRecalc.test.js on its own measures occOps, and the
// two have placed bodies differently before (recalcPathsAgree.test.js).
import "./bridgeShim.js";
import "./dependencyRecalc.test.js";
