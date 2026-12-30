// A round along an edge with a rib or a post standing in its way, a little
// lower than the edge.  Fusion runs the round straight on as if it weren't
// there and leaves it standing, carried down into the round, as rounded itself
// where its own edges are picked (fusionImport/README.md).  MakeFillet refuses
// nearly all of these.  Each case is held against the plain body rounded, with
// the rib joined on afterwards.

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
const join = (...ids) => occ.booleanOp(ids, "union");
const cut = (...ids) => occ.booleanOp(ids, "difference");
const edge = ([ax, ay, az], [bx, by, bz]) => ({ ax, ay, az, bx, by, bz });
// An outline in x and y, from z0 up to z1.
const prism = (outline, z0, z1) =>
  occ.transformShape(
    occ.makeExtrude(new Float64Array(outline.flat()), [], 0, 0, z1 - z0),
    ...[0, 0, z0],
    ...[0, 0, 0],
  );
const R = 0.1;
const round = (body, edges, r = R) =>
  occ.filletShape(body, { edges, faces: [] }, r);

// How much of either isn't in the other.  Two solids of one volume can still
// be different.
const apart = (make, want) => {
  const [a, b] = [make(), want()];
  const left = [cut(a, b), cut(want(), make())];
  return left.reduce((sum, id) => sum + (id ? volume(id) : 0), 0);
};
const matches = (body, edges, want, what) => {
  const make = () => round(body(), edges);
  const got = make();
  expect(got, `${what} was refused`).toBeGreaterThan(0);
  expect(volume(got), `${what}, built up is ${volume(want())}`).toBeCloseTo(
    volume(want()),
    7,
  );
  expect(apart(make, want), `${what}, what differs`).toBeLessThan(1e-7);
  // Sound enough to build on, not only the right size.
  const far = join(got, box(20, 20, 20, 21, 21, 21));
  expect(volume(far), `${what}, joined to a box`).toBeCloseTo(
    volume(want()) + 1,
    6,
  );
};

describe("a rib under the edge of a block", () => {
  const block = () => box(0, 0, 0, 4, 2, 1);
  const TOP = edge([0, 0, 1], [4, 0, 1]);
  // It comes out of the wall at y = 0; `y` is how far it goes in.
  const rib = (y, high = 0.97) => box(1.8, -0.3, 0, 2.2, y, high);
  const front = edge([1.8, -0.3, 0.97], [2.2, -0.3, 0.97]);
  const sides = (y) =>
    [1.8, 2.2].map((x) => edge([x, -0.3, 0.97], [x, y, 0.97]));

  it("is left standing", () => {
    matches(
      () => join(block(), rib(0)),
      [TOP],
      () => join(round(block(), [TOP]), rib(0.5)),
      "a rib",
    );
  });

  // Rounded with them the rib's own edges end in the block's round, which
  // cuts them off; made first they run on into it.
  it.each([
    ["its two side edges", (y) => sides(y)],
    ["all three edges of its top", (y) => [front, ...sides(y)]],
  ])("is left standing as rounded, %s picked too", (what, own) => {
    matches(
      () => join(block(), rib(0)),
      [TOP, ...own(0)],
      () => join(round(block(), [TOP]), round(rib(0.5), own(0.5))),
      what,
    );
  });

  // Carried straight down it would come out of the round in the wrong place.
  it("is carried on the way it leans", () => {
    const lean = (y) =>
      prism(
        [
          [1.56, -0.6],
          [1.96, -0.6],
          [2.2 + 0.4 * y, y],
          [1.8 + 0.4 * y, y],
        ],
        0,
        0.97,
      );
    matches(
      () => join(block(), lean(0.05)),
      [TOP],
      () => join(round(block(), [TOP]), lean(0.5)),
      "a leaning rib",
    );
  });

  it.each([0.97, 0.93])(
    "%s high is left standing under a top that slopes",
    (high) => {
      // The top drops away from the edge by 20 degrees.
      const slope = (id) =>
        cut(
          id,
          occ.rotateShapeAxis(
            box(-9, 0, 1, 9, 9, 9),
            ...[0, 0, 1],
            ...[1, 0, 0],
            (-20 * Math.PI) / 180,
          ),
          occ.rotateShapeAxis(
            box(-9, -9, 1, 9, 0, 9),
            ...[0, 0, 1],
            ...[1, 0, 0],
            (-20 * Math.PI) / 180,
          ),
        );
      matches(
        () => join(slope(block()), rib(0.01, high)),
        [TOP],
        () => join(round(slope(block()), [TOP]), slope(rib(0.5, high))),
        `a rib ${high} high`,
      );
    },
  );
});

describe("several things in the way of one round", () => {
  // A plate with rounded uprights: one pick is the whole of its top's rim.
  const uprights = [
    [0, 0],
    [4, 0],
    [4, 2],
    [0, 2],
  ].map(([x, y]) => edge([x, y, 0], [x, y, 1]));
  const plate = () => round(box(0, 0, 0, 4, 2, 1), uprights, 0.5);
  const RIM = [edge([0.5, 0, 1], [3.5, 0, 1])];
  const front = (y) => box(1.8, -0.3, 0, 2.2, y, 0.97);
  const back = (y) => box(1.8, y, 0, 2.2, 2.3, 0.97);

  it("leaves a rib standing on one side of a rim", () => {
    matches(
      () => join(plate(), front(0.1)),
      RIM,
      () => join(round(plate(), RIM), front(0.5)),
      "one rib",
    );
  });

  it("leaves a rib standing on either side of it", () => {
    matches(
      () => join(plate(), front(0.1), back(1.9)),
      RIM,
      () => join(round(plate(), RIM), front(0.5), back(1.5)),
      "two ribs",
    );
  });
});

describe("a rib beside a corner of the rim", () => {
  const top = ([ax, ay], [bx, by], z = 1) => edge([ax, ay, z], [bx, by, z]);

  // The rib stands so near the corner that a piece of the rim cut out round
  // either of them holds a part of the other.
  it.each([1.4, 1.7, 1.8])("is left standing %s along", (x) => {
    const outline = [
      ...[
        [0, 0],
        [1, 0],
        [1, 0.4],
        [2, 0.4],
      ],
      ...[
        [2, 0.45],
        [6, 0.45],
        [6, 3],
        [0, 3],
      ],
    ];
    const wall = () => prism(outline, 0, 1);
    const rib = (y) => box(x, 0.1, 0, x + 0.15, y, 0.95);
    const edges = [top([1, 0], [1, 0.4]), top([1, 0.4], [2, 0.4])];
    matches(
      () => join(wall(), rib(0.5)),
      edges,
      () => join(round(wall(), edges), rib(0.8)),
      `a rib at ${x}`,
    );
  });

  const STEP = [
    [0, 0],
    [2, 0],
    [2, 0.3],
    [4, 0.3],
    [4, 3],
    [0, 3],
  ];
  it("is left standing past an outside and an inside corner", () => {
    const wall = () => prism(STEP, 0, 1);
    const rib = (y) => box(2.2, -0.1, 0, 2.7, y, 0.92);
    const edges = [0, 1, 2].map((k) => top(STEP[k], STEP[k + 1]));
    matches(
      () => join(wall(), rib(0.35)),
      edges,
      () => join(round(wall(), edges), rib(0.8)),
      "a rib past two corners",
    );
  });

  // Rounding the step's own edge first leaves the rim smooth with the upright
  // under it, which nobody picked, and that was rounded as well.
  it("leaves the step's upright sharp", () => {
    const outline = STEP.map(([x, y]) => [x, y === 0.3 ? 0.28 : y]);
    const wall = () => prism(outline, 0, 0.8);
    const rib = () => box(2.18, -0.36, 0, 2.72, 1.2, 0.72);
    const notch = () => box(2.52, -1, 0.55, 2.79, 0.14, 2);
    const edges = [0, 1, 2].map((k) => top(outline[k], outline[k + 1], 0.8));
    matches(
      () => cut(join(wall(), rib()), notch()),
      edges,
      () => cut(join(round(wall(), edges), rib()), notch()),
      "a notched rib",
    );
  });
});
