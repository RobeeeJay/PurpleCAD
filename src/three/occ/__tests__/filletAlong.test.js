// A fillet along an edge with a notch, a hole, a pocket or a post in its way.
// Fusion's round runs the whole line as if none of them were there and takes
// whatever of the body lies under it (fusionImport/README.md).  OCC's refused
// most of these, and beside a hole or a pocket it built a valid solid that was
// too heavy, without a word.  Each case is held against the plain round's
// strip, a square bar less a cylinder, cut out of the same body.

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

const volume = (id) => occ.shapeVolume(id, 1e-7);
const box = (...at) => occ.makeBox(...at);
const cut = (...ids) => occ.booleanOp(ids, "difference");
const near = (got, want, what) =>
  expect(
    Math.abs(got - want) / want,
    `${what} ${got}, worked out ${want}`,
  ).toBeLessThan(1e-6);

// The block fills z <= 0 and y >= 0; its edge runs along x at y = z = 0.
const L = 4;
const block = () => box(0, 0, -2, L, 2, 0);
const edge = (from, to) => ({ ax: from, ay: 0, az: 0, bx: to, by: 0, bz: 0 });
const round = (body, r, ...edges) =>
  occ.filletShape(body, { edges, faces: [] }, r);

// What a round of radius r takes off anything it runs over, from x0 to x1.
const strip = (r, x0 = -1, x1 = L + 1) =>
  cut(
    box(x0, 0, -r, x1, r, 0),
    occ.transformShape(
      occ.makeCylinder(0, r, x1 - x0),
      ...[x0, r, -r],
      ...[0, 0, -Math.PI / 2],
    ),
  );
const shared = (a, b) => volume(occ.booleanOp([a, b], "intersection"));
const standing = (r, x, y) =>
  occ.transformShape(occ.makeCylinder(-3, r, 6), x, y, 0, Math.PI / 2, 0, 0);

// The body is made afresh for the sum: a boolean widens its inputs' tolerances.
const matchesStrip = (make, r, edges, what) => {
  const body = make();
  const want = volume(make()) - shared(make(), strip(r));
  const got = round(body, r, ...edges);
  expect(got, `${what} was refused`).toBeGreaterThan(0);
  near(volume(got), want, what);
  // Sound enough to build on, not only the right size.
  const far = occ.booleanOp([got, box(20, 20, 20, 21, 21, 21)], "union");
  near(volume(far), want + 1, `${what}, joined to a box`);
};

describe("a round across a notch in the edge", () => {
  const notched = (depth) => () =>
    cut(block(), box(1.5, -1, -depth, 2.5, 3, 1));

  it("runs along the notch's floor when it is wider than the notch is deep", () => {
    matchesStrip(notched(0.2), 0.5, [edge(0, 1.5), edge(2.5, L)], "notch");
  });

  it("goes on to the edge beyond when only one side is picked", () => {
    matchesStrip(notched(0.2), 0.5, [edge(0, 1.5)], "one side of a notch");
  });

  // Not cut right across the top, so the round touches the face beyond it all
  // along and the one below only partly.
  const shallow = () => cut(block(), box(1.5, -1, -0.2, 2.5, 0.4, 1));

  it("runs across a notch that ends under the round", () => {
    matchesStrip(shallow, 0.5, [edge(0, 1.5), edge(2.5, L)], "short notch");
    matchesStrip(shallow, 0.5, [edge(0, 1.5)], "one side of a short notch");
  });

  it("stops at a notch deeper than the round", () => {
    const make = notched(0.8);
    const got = round(make(), 0.5, edge(0, 1.5));
    const want = volume(make()) - shared(make(), strip(0.5, -1, 1.5));
    near(volume(got), want, "one side of a deep notch");
  });

  it("goes on under a notch that runs out to the block's end", () => {
    const make = () => cut(block(), box(3, -1, -0.2, 5, 3, 1));
    matchesStrip(make, 0.5, [edge(0, 3)], "notch at the end");
  });

  it("goes on under it when the notch's own side slopes", () => {
    // Taken for the end of the wall, the slope stopped the round there.
    const wedge = occ.transformShape(
      box(0, -1, -2, 3, 4, 2),
      ...[3, 0, -0.2],
      ...[0, Math.PI / 6, 0],
    );
    const flat = occ.booleanOp(
      [wedge, box(-1, -2, -0.2, 6, 5, 3)],
      "intersection",
    );
    const make = () => cut(block(), flat, box(3.2, -1, -0.2, 5, 3, 1));
    const top = 3 + 0.2 * Math.tan(Math.PI / 6);
    matchesStrip(make, 0.5, [edge(0, top)], "notch with a sloping side");
  });
});

describe("a round past something beside the edge", () => {
  it("runs past a hole it cuts into", () => {
    const make = () => cut(block(), standing(0.3, 2, 0.6));
    matchesStrip(make, 0.5, [edge(0, L)], "hole");
  });

  it("runs past a pocket it cuts into", () => {
    const make = () => cut(block(), box(1.5, 0.3, -0.4, 2.5, 1, 1));
    matchesStrip(make, 0.5, [edge(0, L)], "pocket");
  });

  it("leaves a post standing on the face", () => {
    const post = () => box(1.5, 0.3, 0, 2.5, 1, 1);
    const make = () => occ.booleanOp([block(), post()], "union");
    // The post goes on down through what the round takes.
    const kept = shared(strip(0.5), box(1.5, 0.3, -1, 2.5, 1, 0));
    const want = volume(make()) - shared(block(), strip(0.5)) + kept;
    near(volume(round(make(), 0.5, edge(0, L))), want, "post");
  });
});

describe("where the round comes to an end", () => {
  const hole = () => standing(0.3, 2, 0.6);

  it("runs on over an end that slopes away", () => {
    // The block's far end leans back from the edge at 45 degrees.
    const make = () =>
      cut(
        occ.booleanOp([block(), box(L, 0, -2, L + 2, 2, 0)], "union"),
        occ.transformShape(
          box(0, -5, -3, 5, 5, 1),
          ...[L, 0, 0],
          ...[0, 0, -Math.PI / 4],
        ),
        hole(),
      );
    matchesStrip(make, 0.5, [edge(0, L)], "sloping end");
  });

  const fine = (id) => occ.shapeVolume(id, 1e-9);
  // The block's far end leaning back, all but `tools`.  Cut in two goes, its
  // upper `high` first, the end is two faces in one plane.
  const leaning = (degrees, high, ...tools) => {
    const beyond = (z0, z1) =>
      occ.transformShape(
        box(0, -9, z0, 9, 9, z1),
        ...[L, 0, 0],
        ...[0, 0, (-degrees * Math.PI) / 180],
      );
    const long = occ.booleanOp([block(), box(L, 0, -2, L + 4, 2, 0)], "union");
    const upper = cut(long, beyond(-high, 1), ...tools);
    return high < 2 ? cut(upper, beyond(-3, -high)) : upper;
  };
  const takesStrip = (make, r, edges, what) => {
    const got = round(make(), r, ...edges);
    expect(got, `${what} was refused`).toBeGreaterThan(0);
    const strips = strip(r, -1, L + 4);
    near(
      fine(make()) - fine(got),
      fine(occ.booleanOp([make(), strips], "intersection")),
      what,
    );
  };

  // The top is lower for the last stretch, by less than the round, so the round
  // runs on under it to the end, and a sliver of it past that.
  it("runs on under a step to an end that slopes", () => {
    const step = () => box(L - 1, -1, -0.2, L + 5, 3, 1);
    takesStrip(
      () => leaning(30, 2, step()),
      0.3,
      [edge(0, L - 1)],
      "step before a slope",
    );
  });

  // Both rims of a bar whose far end slopes in two pieces, its near rim running
  // up to a notch.  Where neither MakeFillet nor the straight way took them,
  // the round was made on a clean block, which ends square where the pick does:
  // the edge past the notch stayed sharp, and nothing said so.
  it.each([
    ["a notch", (bar) => cut(bar, box(2, 1.9, -1, 2.5, 3, 1)), 2, 0],
    // A post with all of its foot on what the round takes goes with it.
    [
      "a small post",
      (bar) => occ.booleanOp([bar, box(2, 1.8, -0.5, 2.6, 1.95, 0.6)], "union"),
      L - 1,
      0.6 * 0.15 * 0.6,
    ],
  ])("runs past a notch with %s on the other rim", (what, change, to, gone) => {
    const r = 0.3;
    const make = () => change(leaning(30, 0.2, box(1, -1, -0.2, 1.5, 0.5, 1)));
    const other = { ax: 0, ay: 2, az: 0, bx: to, by: 2, bz: 0 };
    const got = round(make(), r, edge(0, 1), other);
    expect(got, `${what} was refused`).toBeGreaterThan(0);
    const front = strip(r, -1, L + 4);
    const back = occ.transformShape(
      strip(r, -1, L + 4),
      ...[L + 3, 2, 0],
      ...[0, 0, Math.PI],
    );
    const under = occ.booleanOp([front, back], "union");
    near(
      fine(make()) - fine(got),
      fine(occ.booleanOp([make(), under], "intersection")) + gone,
      what,
    );
  });

  it("leaves an edge with nothing in its way to the plain fillet", () => {
    matchesStrip(block, 0.5, [edge(0, L)], "plain edge");
  });

  it("leaves an edge that carries on round a corner to go all the way round", () => {
    // The corners curve away inside the round, which reads as something in its
    // way.  Built along the picked edge alone, the round stopped at both ends
    // of it and left the rest of the rim sharp, a third of what it should be.
    const upright = (x, y) => ({ ax: x, ay: y, az: -2, bx: x, by: y, bz: 0 });
    const body = () =>
      round(
        block(),
        0.2,
        upright(0, 0),
        upright(L, 0),
        upright(L, 2),
        upright(0, 2),
      );
    const r = 0.3;
    const rim = 2 * (L + 2) - 8 * 0.2;
    const straights = r * r * (1 - Math.PI / 4) * rim;
    const took = volume(body()) - volume(round(body(), r, edge(0.2, L - 0.2)));
    expect(
      took,
      `took ${took}, the four sides alone ${straights}`,
    ).toBeGreaterThan(straights);
    expect(took).toBeLessThan(straights * 1.2);
  });

  it("mitres two rounds that meet at a corner past a hole", () => {
    const make = () => cut(block(), hole());
    const side = { ax: 0, ay: 0, az: 0, bx: 0, by: 2, bz: 0 };
    const got = round(make(), 0.5, edge(0, L), side);
    const across = occ.transformShape(
      occ.mirrorShape(strip(0.5), 0, 0, 0, 1, 0, 0),
      ...[0, 0, 0],
      ...[0, 0, -Math.PI / 2],
    );
    const both = occ.booleanOp([strip(0.5), across], "union");
    near(volume(got), volume(make()) - shared(make(), both), "corner");
  });
});
