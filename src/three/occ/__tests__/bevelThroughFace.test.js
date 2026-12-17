// A chamfer or fillet as wide as a face beside its edge takes that face
// whole.  Fusion chamfers the Glow Worm holder's 5 mm overhangs by 5 mm, wall
// to lip edge, so they print without support, and rounds its 4 mm base
// plate's top by 4 mm.  OCC's MakeChamfer and MakeFillet have to leave some of
// every face, refused both, and the import stopped there.  Per unit length a
// chamfer is a right triangle, d^2 / 2, and a fillet a square less a quarter
// disc, d^2 (1 - pi / 4).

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
const d = 0.5;
const length = 4;
const chamferPiece = (d * d * length) / 2;
const roundPiece = d * d * (1 - Math.PI / 4) * length;
const near = (got, want, what) =>
  expect(
    Math.abs(got - want) / want,
    `${what} ${got}, worked out ${want}`,
  ).toBeLessThan(1e-6);

// A plate d thick: a bevel of d on a top edge takes the whole side face.
const plate = () => occ.makeBox(0, 0, 0, length, 2, d);
const plateEdge = { ax: 0, ay: 0, az: d, bx: length, by: 0, bz: d };
// The holder's overhang: a wall with a lip d wide along its top.  A bevel of
// d in the corner under the lip runs from the wall to the lip's outer edge,
// and the lip's underside is gone.
const lipped = () =>
  occ.booleanOp(
    [
      occ.makeBox(0, 0, 0, length, 1, 3),
      occ.makeBox(0, 1, 2.5, length, 1 + d, 3),
    ],
    "union",
  );
const underLip = { ax: 0, ay: 1, az: 2.5, bx: length, by: 1, bz: 2.5 };
const pick = (edges) => ({ edges, faces: [] });

describe("a chamfer as wide as the face beside it", () => {
  it("cuts the wedge away at an outside edge", () => {
    const body = plate();
    const out = occ.chamferShape(body, pick([plateEdge]), d, null);
    near(volume(body) - volume(out), chamferPiece, "removed");
  });

  it("fuses the wedge on at an inside corner", () => {
    const body = lipped();
    const out = occ.chamferShape(body, pick([underLip]), d, null);
    near(volume(out) - volume(body), chamferPiece, "added");
  });

  // Wider than the face, there is no face edge for the chamfer to end on,
  // and it is still refused rather than built as some other shape.
  it("still refuses a chamfer wider than the face", () => {
    expect(() =>
      occ.chamferShape(plate(), pick([plateEdge]), d * 1.2, null),
    ).toThrow(/Chamfer failed/);
  });
});

describe("a fillet as wide as the face beside it", () => {
  it("rounds an outside edge down to the face's far edge", () => {
    const body = plate();
    const out = occ.filletShape(body, pick([plateEdge]), d);
    near(volume(body) - volume(out), roundPiece, "removed");
  });

  it("fills an inside corner out to the face's far edge", () => {
    const body = lipped();
    const out = occ.filletShape(body, pick([underLip]), d);
    near(volume(out) - volume(body), roundPiece, "added");
  });

  // The holder's base: every top edge of a square plate d thick, rounded by
  // d, the vertical corners left sharp.  The rounds meet mitred, so each
  // corner is cut by both, and what both take there is counted once:
  // integral over the depth s of (d - sqrt(d^2 - s^2))^2, d^3 (5/3 - pi/2).
  it("mitres the rounds where they meet at a sharp corner", () => {
    const body = occ.makeBox(0, 0, 0, length, length, d);
    const edges = [
      { ax: 0, ay: 0, az: d, bx: length, by: 0, bz: d },
      { ax: length, ay: 0, az: d, bx: length, by: length, bz: d },
      { ax: length, ay: length, az: d, bx: 0, by: length, bz: d },
      { ax: 0, ay: length, az: d, bx: 0, by: 0, bz: d },
    ];
    const out = occ.filletShape(body, pick(edges), d);
    const corner = d ** 3 * (5 / 3 - Math.PI / 2);
    near(volume(body) - volume(out), 4 * roundPiece - 4 * corner, "removed");
  });

  it("still refuses a fillet wider than the face", () => {
    expect(() => occ.filletShape(plate(), pick([plateEdge]), d * 1.2)).toThrow(
      /Fillet failed/,
    );
  });
});

// A chamfer at an angle whose distance is on a face that wide: the TV signal
// generator's surround chamfers its 1.5 mm underside by 1.5 mm at 30 degrees,
// leaving 1 - 1.5 tan 30 = 0.134 mm of the 1 mm wall above it -- the height
// of the faces Fusion's next fillet picks.  The edge's direction names the
// face the distance is on (filletPicks.test.js): on the plate, running -x
// puts it on the side, and under the lip it puts it on the lip's underside.
// The wedge's volume can't tell its legs apart; a slab eps thick along the
// face that has the short leg can, since there the wedge is that leg wide:
// it takes b (eps - eps^2 / 2a), b the slab face's leg and a the other.
describe("an angled chamfer whose distance is the whole face", () => {
  const angle = Math.PI / 6;
  const short = d * Math.tan(angle);
  const eps = 0.01;
  const wedge = (d * short * length) / 2;
  const inSlab = (b, a) => length * b * (eps - (eps * eps) / (2 * a));
  const meet = (shape, slab) =>
    volume(occ.booleanOp([shape, slab()], "intersection"));
  const runningBack = (edge) => ({ ...edge, dir: [-1, 0, 0] });

  it("cuts the wedge away at an outside edge, the short leg across the top", () => {
    const body = plate();
    const out = occ.chamferShape(
      body,
      pick([runningBack(plateEdge)]),
      d,
      angle,
    );
    near(volume(body) - volume(out), wedge, "removed");
    const top = () => occ.makeBox(-1, -1, d - eps, length + 1, 3, d + 1);
    near(
      meet(body, top) - meet(out, top),
      inSlab(short, d),
      "removed under the top",
    );
  });

  it("fuses the wedge on at an inside corner, the short leg down the wall", () => {
    const body = lipped();
    const out = occ.chamferShape(body, pick([runningBack(underLip)]), d, angle);
    near(volume(out) - volume(body), wedge, "added");
    const underside = () => occ.makeBox(-1, 0.5, 2.5 - eps, length + 1, 3, 2.5);
    near(
      meet(out, underside) - meet(body, underside),
      inSlab(d, short),
      "added under the lip",
    );
  });
});
