// A round between a cylinder and a flat face narrower than it: the lips of a
// hinge clip, 1.13 mm thick, whose edges Fusion rounds by 1.7.  The ball rolls
// on the cylinder and rests on the flat face's far edge.  OCC refuses it.

import { describe, it, expect, beforeAll } from "vitest";
import { createRequire } from "module";
import { ensureOcc } from "../init.js";

const occ = createRequire(import.meta.url)(
  "../../../../native/occ-addon/build/Release/occ_addon.node",
);
beforeAll(async () => {
  await ensureOcc();
}, 60000);

const volume = (id) => occ.shapeVolume(id, 1e-8);
const INNER = 1;
const OUTER = 1.4;
const TALL = 2;

// Three quarters of a ring, open where x and z are both positive.
const clip = () =>
  occ.booleanOp(
    [
      occ.booleanOp(
        [
          occ.makeCylinder(0, OUTER, TALL),
          occ.makeCylinder(0, INNER, TALL * 2),
        ],
        "difference",
      ),
      occ.makeBox(0, -5, 0, 5, 5, 5),
    ],
    "difference",
  );

// What a ball of radius r, its middle `reach` from the axis and its surface
// through the lip's far edge, leaves of the lip: at each distance from the
// axis, the turn between the flat end and the ball.
const lipLoses = (r, reach, far) => {
  const turn = (d) =>
    Math.acos(Math.min(1, (d * d + reach * reach - r * r) / (2 * d * reach)));
  const n = 200000;
  let sum = 0;
  for (let k = 0; k < n; k++) {
    // Bunched towards the wall, where the ball meets it along the surface.
    const t = (k + 0.5) / n;
    const wall = far === OUTER ? INNER : OUTER;
    const d = wall + (far - wall) * t * t;
    sum += (turn(far) - turn(d)) * d * 2 * t * (Math.abs(far - wall) / n);
  }
  return sum * TALL;
};

const lips = (radius) =>
  [
    [1, 0],
    [0, 1],
  ].map(([x, z]) => ({
    ax: x * radius,
    ay: 0,
    az: z * radius,
    bx: x * radius,
    by: TALL,
    bz: z * radius,
  }));

describe("a round against a cylinder, on a flat face narrower than it", () => {
  it.each([
    ["inside", INNER, INNER + 0.6, OUTER],
    ["outside", OUTER, OUTER - 0.6, INNER],
  ])("rounds a clip's %s lips onto their far edges", (_, at, reach, far) => {
    const before = volume(clip());
    const each = lipLoses(0.6, reach, far);
    for (const edges of [...lips(at).map((e) => [e]), lips(at)]) {
      const got = occ.filletShape(clip(), { edges, faces: [] }, 0.6);
      expect(got, "refused").toBeGreaterThan(0);
      expect(before - volume(got), `${edges.length} lips`).toBeCloseTo(
        each * edges.length,
        5,
      );
    }
  });
});
