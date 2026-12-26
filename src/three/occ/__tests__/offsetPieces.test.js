// Offset Faces where OCC's own offset gives up or loses the face: the offset
// is put together from the pieces the faces' surfaces cut the body into
// (occ_offset_cells.cc).  Amounts are worked out by hand.

import { describe, it, expect, beforeAll } from "vitest";
import { createRequire } from "module";
import { ensureOcc } from "../init.js";

const occ = createRequire(import.meta.url)(
  "../../../../native/occ-addon/build/Release/occ_addon.node",
);
beforeAll(async () => {
  await ensureOcc();
}, 60000);

const volume = (id) => occ.shapeVolume(id, 1e-9);
const boolean = (op, ...ids) => occ.booleanOp(ids, op);
const face = ([nx, ny, nz], [cx, cy, cz]) => ({
  nx,
  ny,
  nz,
  cx,
  cy,
  cz,
  onFace: true,
});
const offset = (id, faces, d) => occ.pushPullFaces(id, { faces }, d, true);
const moved = (id, faces, d) => {
  const before = volume(id);
  const result = offset(id, faces, d);
  // A result can measure right and still be refused by the next boolean.
  const joined = boolean("union", result, occ.makeBox(9, 9, 9, 10, 10, 10));
  expect(volume(joined)).toBeCloseTo(volume(result) + 1, 8);
  return volume(result) - before;
};
const near = (got, want) =>
  expect(
    Math.abs(got - want) / Math.abs(want),
    `moved ${got}, worked out ${want}`,
  ).toBeLessThan(1e-6);

// A half-round groove 1 long and 0.1 deep in the top of a block, and its wall
// and two ends.
const groove = () =>
  boolean(
    "difference",
    occ.makeBox(-1, -1, -1, 1, 1, 0),
    occ.makeCylinder(-0.5, 0.1, 1),
  );
const WALL = face([0, 0, 1], [0, 0, -0.1]);
const ENDS = [
  face([0, -1, 0], [0, 0.5, -0.05]),
  face([0, 1, 0], [0, -0.5, -0.05]),
];

// A rod with a flat cut into the middle of it, 0.8 from its axis.
const HALF = Math.sqrt(1 - 0.8 ** 2);
const notched = () =>
  boolean(
    "difference",
    occ.makeCylinder(-1, 1, 2),
    occ.makeBox(-2, -0.5, 0.8, 2, 0.5, 2),
  );
const FLAT = [face([0, 0, 1], [0, 0, 0.8])];
const foot = {
  faces: [],
  edges: [-0.5, 0.5].map((y) => ({
    ax: -HALF,
    ay: y,
    az: 0.8,
    bx: HALF,
    by: y,
    bz: 0.8,
  })),
};

describe("Offset Faces put together from pieces", () => {
  for (const [what, d] of [
    ["widens", -0.02],
    ["narrows", 0.02],
  ])
    it(`${what} a half-round groove, which OCC's offset fills in`, () => {
      const half = (r, length) => (Math.PI / 2) * r * r * length;
      near(
        moved(groove(), [WALL, ...ENDS], d),
        half(0.1, 1) - half(0.1 - d, 1 - 2 * d),
      );
    });

  it("raises the flat of a notch in a rod, which spreads along the wall it meets", () => {
    const beyond = (h) => Math.acos(h) - h * Math.sqrt(1 - h * h);
    near(moved(notched(), FLAT, 0.05), beyond(0.8) - beyond(0.85));
  });

  // Stretched, a box's flat faces are freeform ones to OCC, which end where
  // they are drawn: the groove's ends have to be run on to meet its wall.
  it("widens a groove between freeform ends", () => {
    const ends = occ.scaleShapeXYZ(
      occ.makeBox(-1, -0.25, -1, 1, 0.25, 1),
      1,
      2,
      1.5,
    );
    const between = boolean(
      "difference",
      occ.makeBox(-1, -1, -1, 1, 1, 0),
      boolean("intersection", occ.makeCylinder(-1, 0.1, 2), ends),
    );
    const half = (r) => (Math.PI / 2) * r * r;
    const got = moved(between, [WALL], -0.02);
    expect(got / (half(0.1) - half(0.12)), `moved ${got}`).toBeCloseTo(1, 5);
  });

  // The ball curves both ways, and the narrower groove's rims lie past where
  // its faces ended.  The answer is the same ball with the smaller groove cut.
  it("narrows a groove in the top of a stretched ball", () => {
    const top = 1.4;
    const ball = (r, length) =>
      boolean(
        "difference",
        occ.scaleShapeXYZ(occ.makeSphere(2), 1.3, 1, 0.7),
        occ.transformShape(occ.makeCylinder(-length / 2, r, length), 0, 0, top),
      );
    const wide = ball(0.14, 1);
    const narrowed = offset(
      wide,
      [
        face([0, 0, 1], [0, 0, top - 0.14]),
        face([0, -1, 0], [0, 0.5, top - 0.1]),
        face([0, 1, 0], [0, -0.5, top - 0.1]),
      ],
      0.02,
    );
    const want = ball(0.12, 0.96);
    const apart = ["difference", "difference"].map((op, k) =>
      volume(
        boolean(op, ...(k ? [want, narrowed] : [narrowed, want])) ||
          occ.makeBox(0, 0, 0, 1e-4, 1e-4, 1e-4),
      ),
    );
    for (const v of apart)
      expect(v, `differs by ${apart} cm3`).toBeLessThan(1e-6);
  }, 60000);

  it("widens a groove that clips the corner of a slot beside it", () => {
    const slot = occ.makeBox(0.14, -0.005, -0.5, 0.3, 0.005, 0.5);
    const half = (r, length) => (Math.PI / 2) * r * r * length;
    const already =
      (0.01 / 2) *
      (0.15 ** 2 * Math.acos(0.14 / 0.15) -
        0.14 * Math.sqrt(0.15 ** 2 - 0.14 ** 2));
    near(
      moved(boolean("difference", groove(), slot), [WALL, ...ENDS], -0.05),
      half(0.1, 1) - half(0.15, 1.1) + already,
    );
  });
});

// Each of these has an answer the pieces could give, and it wouldn't be
// Fusion's, or would leave something behind.
describe("Offset Faces refuses what the pieces can't be sure of", () => {
  const refused = (id, faces, d) =>
    expect(() => offset(id, faces, d)).toThrow(/could not be offset together/);

  it("a face beside a slope that may be its chamfer", () => {
    refused(occ.chamferShape(notched(), foot, 0.1), FLAT, -0.05);
    refused(occ.chamferShape(notched(), foot, 0.1), FLAT, 0.05);
  });

  it("a face beside a fillet, which Fusion rolls along with it", () => {
    refused(occ.filletShape(notched(), foot, 0.1), FLAT, 0.05);
  });

  it("a wall that ends in a countersink", () => {
    const mouth = occ.makeCone(0.5, 0.1, 0.2, 0.1);
    refused(
      boolean("difference", groove(), mouth),
      [WALL, face([0, 1, 0], [0, -0.5, -0.05])],
      -0.05,
    );
  });

  it("a wall that breaks into a slot it doesn't touch", () => {
    const slot = occ.makeBox(0.11, -0.5, -0.5, 0.3, 0.5, 0.5);
    refused(boolean("difference", groove(), slot), [WALL, ...ENDS], -0.05);
  });

  it("a floor that ends up across what a wall beside it sweeps", () => {
    const slot = occ.makeBox(-0.5, -0.2, -0.05, 0.5, 0.2, 0.5);
    const sides = [-1, 1].flatMap((s) => [
      face([0, 0, 1], [0, 0.35 * s, -0.1]),
      face([0, 0, 1], [0.3 * s, 0, -0.05]),
      face([-s, 0, 0], [0.5 * s, 0, -0.025]),
      face([0, -s, 0], [0.3, 0.2 * s, -0.025]),
      face([0, -s, 0], [-0.3, 0.2 * s, -0.025]),
    ]);
    refused(
      boolean("difference", groove(), slot),
      [WALL, ...ENDS, ...sides],
      -0.05,
    );
  });
});
