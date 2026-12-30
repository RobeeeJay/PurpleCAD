// A round on an edge that ends where earlier rounds meet.  Fusion comes to
// what rounding them all together gives, the largest radius first
// (fusionImport/README.md); MakeFillet refuses, whatever the radius.

import { describe, it, expect, beforeAll } from "vitest";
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
const cut = (...ids) => occ.booleanOp(ids, "difference");
const join = (...ids) => occ.booleanOp(ids, "union");
const shared = (...ids) => occ.booleanOp(ids, "intersection");
const edge = ([ax, ay, az], [bx, by, bz]) => ({ ax, ay, az, bx, by, bz });
const round = (body, r, ...edges) =>
  occ.filletShape(body, { edges, faces: [] }, r);

// Sound enough to build on: joined to a box over its corner, both volumes add
// up less what they share.
const expectSound = (make, at, message) => {
  const over = () => box(...at);
  const joined = volume(occ.booleanOp([make(), over()], "union"));
  const both = volume(shared(make(), over()));
  expect(joined, message).toBeCloseTo(
    volume(make()) + volume(over()) - both,
    6,
  );
};

describe("a round that ends where earlier ones meet", () => {
  const plain = () => box(0, 0, 0, 2, 3, 4);
  // Three edges that meet at (2, 3, 4).
  const X = edge([0, 3, 4], [2, 3, 4]);
  const Y = edge([2, 0, 4], [2, 3, 4]);
  const Z = edge([2, 3, 0], [2, 3, 4]);
  // One of them once the others are rounded, by a point near its far end.
  const restOfX = edge([0, 3, 4], [1, 3, 4]);

  it.each([0.1, 0.4])("rounds a box's third edge by %s too", (r) => {
    const make = () => round(round(plain(), r, Y, Z), r, restOfX);
    const want = volume(round(plain(), r, X, Y, Z));
    expect(volume(make()), `all at once is ${want}`).toBeCloseTo(want, 7);
    expectSound(make, [1, 2, 3, 3, 4, 5], "joined to a box over the corner");
  });

  it("does so with the crease between the two picked as well", () => {
    const r = 0.4;
    const h = r * (1 - Math.SQRT1_2);
    const crease = edge([2 - r, 3, 4], [2 - h, 3 - h, 4 - h]);
    const got = round(round(plain(), r, Y, Z), r, restOfX, crease);
    const want = volume(round(plain(), r, X, Y, Z));
    expect(volume(got), `all at once is ${want}`).toBeCloseTo(want, 7);
  });

  it("does so at both ends of an edge", () => {
    const r = 0.3;
    const far = [edge([0, 0, 4], [0, 3, 4]), edge([0, 3, 0], [0, 3, 4])];
    const got = round(
      round(plain(), r, Y, Z, ...far),
      r,
      edge([0.5, 3, 4], [1.5, 3, 4]),
    );
    const want = volume(round(plain(), r, X, Y, Z, ...far));
    expect(volume(got), `all at once is ${want}`).toBeCloseTo(want, 7);
  });

  it("makes a wider round first, and the earlier ones run round it", () => {
    const got = round(round(plain(), 0.2, Y, Z), 0.5, restOfX);
    const want = volume(round(round(plain(), 0.5, X), 0.2, Y));
    expect(volume(got), `widest first is ${want}`).toBeCloseTo(want, 7);
  });

  it("fills in the corner of a pocket the same way", () => {
    const pocket = () => cut(plain(), box(0.5, 0.5, 2, 1.5, 2.5, 5));
    const r = 0.2;
    const up = edge([1.5, 2.5, 2], [1.5, 2.5, 4]);
    const along = edge([1.5, 0.5, 2], [1.5, 2.5, 2]);
    const over = edge([0.5, 2.5, 2], [1.5, 2.5, 2]);
    const got = round(
      round(pocket(), r, up, along),
      r,
      edge([0.5, 2.5, 2], [1, 2.5, 2]),
    );
    const want = volume(round(pocket(), r, up, along, over));
    expect(volume(got), `all at once is ${want}`).toBeCloseTo(want, 7);
  });

  // The walls aren't square to each other here, so one of the two earlier
  // rounds runs out on the wall further on than the other.
  it("does so where one of the walls is curved", () => {
    const side = () => shared(plain(), occ.makeCylinder(0, 2.5, 3));
    const r = 0.2;
    const up = edge([2, 0, 1.5], [2, 3, 1.5]);
    const along = edge([2, 3, 0], [2, 3, 1.5]);
    const rim = (from) =>
      edge([0, 3, 2.5], [2.5 * Math.sin(from), 3, 2.5 * Math.cos(from)]);
    const got = round(round(side(), r, up, along), r, rim(0.5));
    const want = volume(round(side(), r, up, along, rim(Math.asin(2 / 2.5))));
    expect(volume(got), `all at once is ${want}`).toBeCloseTo(want, 6);
  });

  // An L whose short leg an earlier round has taken the whole underside of.  The
  // edges either side of the L's inside corner are picked, one beside the flat
  // underside and the other beside that round, which run into each other
  // smoothly there.  MakeFillet refuses the two together.
  it("does so at an inside corner between a flat face and an earlier round", () => {
    const [R, r] = [0.5, 0.1];
    const long = () => box(-2, -1, 0, 2, 0, 3);
    const outer = edge([2, -1, 0], [2, 1, 0]);
    const besideFlat = edge([-2, 0, 0], [1.5, 0, 0]);
    const besideRound = edge([1.5, 0, 0], [1.5, 1, 0]);
    const make = () =>
      round(
        round(join(long(), box(1.5, 0, 0, 2, 1, 3)), R, outer),
        r,
        besideFlat,
        besideRound,
      );
    // Each arm of the L by itself, rounded right along.
    const want = () =>
      volume(
        join(
          round(round(long(), R, edge([2, -1, 0], [2, 0, 0])), r, besideFlat),
          round(
            round(box(1.5, -1, 0, 2, 1, 3), R, outer),
            r,
            edge([1.5, -1, 0], [1.5, 1, 0]),
          ),
        ),
      );
    expect(volume(make()), `arm by arm is ${want()}`).toBeCloseTo(want(), 7);
    expectSound(make, [1, -0.5, -1, 1.8, 0.5, 1], "joined over the corner");
  });
});
