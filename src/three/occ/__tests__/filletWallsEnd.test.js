// A round along an edge whose wall or top ends near it -- where an earlier round
// begins, at a thin wall's far side -- with something in its way as well.  Each
// case is held against the plain body rounded, its holes cut and its posts
// joined on afterwards, as Fusion's comes out (fusionImport/README.md).
// MakeFillet called several of these done with half the round missing.

import { describe, it, expect, beforeAll } from "vitest";
import { readFileSync } from "fs";
import { createRequire } from "module";
import { ensureOcc } from "../init.js";

const occ = createRequire(import.meta.url)(
  process.env.OCC_ADDON ??
    "../../../../native/occ-addon/build/Release/occ_addon.node",
);
beforeAll(async () => {
  await ensureOcc();
}, 60000);

const volume = (id) => occ.shapeVolume(id, 1e-9);
const box = (...at) => occ.makeBox(...at);
const join = (...ids) => occ.booleanOp(ids, "union");
const cut = (...ids) => occ.booleanOp(ids, "difference");
const edge = ([ax, ay, az], [bx, by, bz]) => ({ ax, ay, az, bx, by, bz });
const round = (body, edges, r) =>
  occ.filletShape(body, { edges, faces: [] }, r);

// A block 3 long whose top runs back `flat` from its front edge to an earlier
// round of radius `far`.
const block = (far, flat, h) =>
  round(
    box(0, 0, 0, 3, far + flat, h),
    [edge([0, far + flat, h], [3, far + flat, h])],
    far,
  );
const front = (h) => [edge([0.3, 0, h], [2.7, 0, h])];
// Straight down through the top, `back` from the front edge.
const hole = (x, back, r) =>
  occ.transformShape(
    occ.makeCylinder(-3, r, 6),
    ...[x, back, 0],
    ...[Math.PI / 2, 0, 0],
  );
// Into the front, its middle at height z.
const sideHole = (x, z, r) =>
  occ.transformShape(
    occ.makeCylinder(-0.3, r, 0.6),
    ...[x, 0, z],
    ...[0, 0, 0],
  );

describe("a round beside an earlier one, past a hole", () => {
  it.each([
    ["in the top", 0.4, 0.0679, 0.82, 0.15, () => hole(1, 0.164, 0.075)],
    ["wider still", 0.42, 0.1266, 0.87, 0.2, () => hole(1.2, 0.209, 0.072)],
    [
      "in the front",
      0.16,
      0.0577,
      0.59,
      0.1,
      () => sideHole(2.16, 0.459, 0.016),
    ],
  ])("is whole, the hole %s", (_, far, flat, h, r, thing) => {
    const body = cut(block(far, flat, h), thing());
    const want = cut(round(block(far, flat, h), front(h), r), thing());
    const due = volume(body) - volume(want);
    const got = round(body, front(h), r);
    expect(got, "refused").toBeGreaterThan(0);
    const taken = volume(body) - volume(got);
    expect(
      Math.abs(taken / due - 1),
      `took ${taken}, built up is ${due}`,
    ).toBeLessThan(1e-4);
  });
});

// Standing partly on the strip the round takes, the whole post was left out of
// the result, which passed for a sound solid.  Refusing is allowed; losing the
// post without a word isn't.
it("never loses a post standing partly on the round", () => {
  const [far, flat, h, r] = [0.17, 0.0398, 0.87, 0.1];
  const body = join(
    block(far, flat, h),
    box(2.295, 0.059, h - 0.3, 2.385, far + flat - 0.01, h + 0.2),
  );
  let got = 0;
  try {
    got = round(body, front(h), r);
  } catch {
    return;
  }
  const inPost = occ.booleanOp(
    [got, box(2.295, 0.12, h + 0.1, 2.385, 0.19, h + 0.2)],
    "intersection",
  );
  expect(inPost ? volume(inPost) : 0, "what is left of the post").toBeCloseTo(
    0.09 * 0.07 * 0.1,
    7,
  );
});

// An earlier round had used up all but a thin strip of the wall this one runs on
// along.  Taking that strip was read as something that stood there being lost,
// and the round was refused.
it("takes the last strip of a wall it runs on along", () => {
  const { brep, edges, r } = JSON.parse(
    readFileSync(
      new URL(
        "../../../../test-files/fillet-along-worn-wall.json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  const body = occ.shapeFromBrep(brep);
  const before = volume(body);
  const got = round(body, edges, r);
  expect(got, "refused").toBeGreaterThan(0);
  expect(before - volume(got), "what the round took").toBeCloseTo(1.1337e-4, 7);
});
