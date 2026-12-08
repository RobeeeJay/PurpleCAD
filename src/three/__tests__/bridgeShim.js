// Sends occClient's ops to electron/occ-bridge.cjs, the OCC code the app runs,
// instead of occOps.js.  The two place some bodies differently, so a placement
// measured on occOps alone can be one the app never makes.  Import this FIRST:
// occClient picks its path when it loads.
import { createRequire } from "module";

const bridge = createRequire(import.meta.url)(
  "../../../electron/occ-bridge.cjs",
);

globalThis.window = {
  electronAPI: {
    invokeOcc: async (op, args) =>
      typeof bridge[op] === "function" ? bridge[op](args) : undefined,
  },
  matchMedia: () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }),
  addEventListener() {},
  removeEventListener() {},
};
