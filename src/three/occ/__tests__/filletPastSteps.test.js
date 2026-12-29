// Rounds round a face whose wall steps back by less than the radius, all of
// its edges picked.  Coming to the step from the wall set back, Fusion runs
// the other wall's round straight on over it; coming the other way, every edge
// gets its own (fusionImport/README.md).  OCC always did the second: a valid
// solid, twice as much taken off here, without a word.

import { describe, it, expect, beforeAll } from "vitest";
import { createRequire } from "module";
import { ensureOcc } from "../init.js";

const occ = createRequire(import.meta.url)(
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

const H = 0.2;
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

// The unstepped block rounded along y = 0, and the step cut out of it.
const runOn = (r) =>
  volume(shared(round(plain(), r, [edge([0, 0], [4, 0])]), setBackLeft()));

describe("rounds where a wall steps back by less than the radius", () => {
  it.each([0.3, 0.5])("runs radius %s on past the step", (r) => {
    const got = round(setBackLeft(), r, LEFT);
    expect(got, "refused").toBeGreaterThan(0);
    const want = runOn(r);
    expect(volume(got), `worked out ${want}`).toBeCloseTo(want, 7);
    // Sound enough to build on, not only the right size.
    const over = () => box(1, -1, -1, 3, 1, 1);
    const joined = occ.booleanOp([got, over()], "union");
    const both = shared(round(setBackLeft(), r, LEFT), over());
    expect(volume(joined), "joined to a box over the step").toBeCloseTo(
      want + 8 - volume(both),
      6,
    );
  });

  it("gives every edge its own round, coming to the step the other way", () => {
    const r = 0.5;
    const taken =
      volume(setBackRight()) - volume(round(setBackRight(), r, RIGHT));
    const strip = (1 - Math.PI / 4) * r * r;
    expect(taken, "more than two whole rounds").toBeGreaterThan(4 * strip);
  });

  it("gives every edge its own round past a step deeper than the radius", () => {
    const r = 0.15;
    const taken = volume(setBackLeft()) - volume(round(setBackLeft(), r, LEFT));
    const strip = (1 - Math.PI / 4) * r * r;
    expect(taken, "more than two whole rounds").toBeGreaterThan(4 * strip);
  });

  // The wall that runs on is a bore lying along the edge, so what is under it
  // widens with depth.
  it("runs on past a step where the wall is a bore", () => {
    const [R, r] = [1, 0.15];
    const bored = (length) =>
      cut(box(-3, -2, -2, 3, 2, 0), occ.makeCylinder(-3, R, length));
    const wide = () => box(-R - 0.06, 0, -3, R + 0.06, 3, 1);
    const stepped = () => cut(bored(6), wide());
    const side = [
      edge([R + 0.06, 0], [R + 0.06, 2]),
      edge([R, 0], [R + 0.06, 0]),
      edge([R, -2], [R, 0]),
    ];
    const got = round(stepped(), r, side);
    const want = volume(
      shared(round(bored(6), r, [edge([R, -2], [R, 2])]), stepped()),
    );
    expect(got, "refused").toBeGreaterThan(0);
    expect(volume(got), `worked out ${want}`).toBeCloseTo(want, 6);
  });
});
