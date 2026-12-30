// Rounds round a face whose wall steps back by less than the radius, all of
// its edges picked.  Every edge gets its own, unless the corner of the step is
// rounded smaller in the same fillet: then, coming to the step from the wall
// set back, Fusion runs the other wall's round straight on over it, and coming
// the other way it doesn't (fusionImport/README.md).  An earlier version ran on
// past sharp steps as well, which Fusion does at none of the 15 measured.

import { describe, it, expect, beforeAll } from "vitest";
import { createRequire } from "module";
import { ensureOcc } from "../init.js";

const occ = createRequire(import.meta.url)(
  process.env.OCC_ADDON ||
    "../../../../native/occ-addon/build/Release/occ_addon.node",
);
beforeAll(async () => {
  await ensureOcc();
}, 60000);

const volume = (id) => occ.shapeVolume(id, 1e-7);
const box = (...at) => occ.makeBox(...at);
const cut = (...ids) => occ.booleanOp(ids, "difference");
const shared = (...ids) => occ.booleanOp(ids, "intersection");
const edge = ([ax, ay], [bx, by]) => ({ ax, ay, az: 0, bx, by, bz: 0 });
const round = (body, r, edges) =>
  occ.filletShape(body, { edges, faces: [] }, r);
// One fillet of two radii: r along the edges, `small` down the step's corner.
const roundBoth = (body, r, edges, small, corner) =>
  occ.filletShape(body, { edges, faces: [] }, r, [
    { subGeo: { edges: [corner], faces: [] }, amount: small },
  ]);

const H = 0.2;
const SMALL = 0.1;
const CORNER = { ax: 2, ay: 0, az: 0, bx: 2, by: 0, bz: -2 };
const plain = () => box(0, 0, -2, 4, 2, 0);
// The wall at y = 0 is set back by H on one side of x = 2.
const setBackLeft = () => cut(plain(), box(-1, -1, -3, 2, H, 1));
const setBackRight = () => cut(plain(), box(2, -1, -3, 5, H, 1));
const LEFT = [edge([0, H], [2, H]), edge([2, 0], [2, H]), edge([2, 0], [4, 0])];
const RIGHT = [
  edge([0, 0], [2, 0]),
  edge([2, 0], [2, H]),
  edge([2, H], [4, H]),
];
// What three rounds of their own take: they lengthen at the step's inside
// corner by what they lose at the outside one.
const threeRounds = (r) => (1 - Math.PI / 4) * r * r * (4 + H);

describe("rounds where a wall steps back by less than the radius", () => {
  it.each([
    ["from the wall set back", setBackLeft, LEFT],
    ["from the other wall", setBackRight, RIGHT],
  ])("gives every edge its own past a sharp step, coming %s", (_, body, on) => {
    const r = 0.5;
    const taken = volume(body()) - volume(round(body(), r, on));
    expect(taken, `three rounds are ${threeRounds(r)}`).toBeCloseTo(
      threeRounds(r),
      6,
    );
  });

  it.each([0.3, 0.5])(
    "runs radius %s on past a step whose corner is rounded smaller",
    (r) => {
      const both = () => roundBoth(setBackLeft(), r, LEFT, SMALL, CORNER);
      const got = both();
      expect(got, "refused").toBeGreaterThan(0);
      // The unstepped block rounded along y = 0, less the step and the corner.
      const want = volume(
        shared(
          round(plain(), r, [edge([0, 0], [4, 0])]),
          round(setBackLeft(), SMALL, [CORNER]),
        ),
      );
      expect(volume(got), `worked out ${want}`).toBeCloseTo(want, 6);
      // Sound enough to build on, not only the right size.
      const over = () => box(1, -1, -1, 3, 1, 1);
      const joined = occ.booleanOp([got, over()], "union");
      expect(volume(joined), "joined to a box over the step").toBeCloseTo(
        want + 8 - volume(shared(both(), over())),
        5,
      );
    },
  );

  it.each([
    ["coming to it from the other wall", 0.5, setBackRight, RIGHT],
    ["where the step is deeper than the radius", 0.15, setBackLeft, LEFT],
  ])("doesn't run on %s", (_, r, body, on) => {
    const got = roundBoth(body(), r, on, SMALL, CORNER);
    const want = volume(
      shared(round(body(), r, on), round(body(), SMALL, [CORNER])),
    );
    expect(volume(got), `worked out ${want}`).toBeCloseTo(want, 6);
    expect(volume(body()) - want, "less than three rounds").toBeGreaterThan(
      threeRounds(r),
    );
  });

  // The wall that runs on is a bore lying along the edge, so what is under it
  // widens with depth.
  it("runs on past a step where the wall is a bore", () => {
    const [R, r, small] = [1, 0.15, 0.04];
    const bored = (length) =>
      cut(box(-3, -2, -2, 3, 2, 0), occ.makeCylinder(-3, R, length));
    const wide = () => box(-R - 0.06, 0, -3, R + 0.06, 3, 1);
    const stepped = () => cut(bored(6), wide());
    const side = [
      edge([R + 0.06, 0], [R + 0.06, 2]),
      edge([R, 0], [R + 0.06, 0]),
      edge([R, -2], [R, 0]),
    ];
    const arch = { ax: R, ay: 0, az: 0, bx: 0, by: 0, bz: -R };
    const got = roundBoth(stepped(), r, side, small, arch);
    const want = volume(
      shared(
        round(bored(6), r, [edge([R, -2], [R, 2])]),
        round(stepped(), small, [arch]),
      ),
    );
    expect(got, "refused").toBeGreaterThan(0);
    expect(volume(got), `worked out ${want}`).toBeCloseTo(want, 5);
  });
});
