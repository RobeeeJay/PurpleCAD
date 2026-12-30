// One fillet with several radii.  Where two rounds cross at a corner whose
// third edge stays sharp, Fusion makes each on the sharp body and takes both
// off (fusionImport/README.md).  Rounded one after the other instead, the
// second carries on round the first and the corner comes out another shape.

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

const volume = (id) => occ.shapeVolume(id, 1e-8);
const block = () => occ.makeBox(0, 0, 0, 4, 2, 3);
const pick = (a, b) => ({
  edges: [{ ax: a[0], ay: a[1], az: a[2], bx: b[0], by: b[1], bz: b[2] }],
  faces: [],
});
// Two of the block's edges at its corner (0, 2, 3), 4 and 3 long.
const ALONG_X = pick([0, 2, 3], [4, 2, 3]);
const ALONG_Z = pick([0, 2, 0], [0, 2, 3]);

// What a round of radius r takes in from the edge at a depth y below the face.
const bite = (r, y) =>
  y >= r ? 0 : r - Math.sqrt(Math.max(0, r * r - (r - y) ** 2));

// Both rounds, each along the whole of its edge, less what they share at the
// corner: at every depth, a rectangle as wide as one bite by the other.
const bothTake = (rx, rz) => {
  const section = (r) => (1 - Math.PI / 4) * r * r;
  let shared = 0;
  const n = 200000;
  const deep = Math.min(rx, rz);
  // Steps bunched towards the face, where a bite's slope is infinite.
  for (let k = 0; k < n; k++) {
    const t = (k + 0.5) / n;
    const y = deep * t * t;
    shared += bite(rx, y) * bite(rz, y) * ((2 * t * deep) / n);
  }
  return section(rx) * 4 + section(rz) * 3 - shared;
};

const fillet = (body, sets) => {
  const [first, ...more] = sets;
  return occ.filletShape(body, first.subGeo, first.amount, more);
};

describe("a fillet with several radii", () => {
  it.each([
    [0.3, 0.6],
    [0.8, 0.5],
    [0.4, 0.4],
  ])("crosses rounds of %s and %s as if each were alone", (rx, rz) => {
    const sets = [
      { subGeo: ALONG_X, amount: rx },
      { subGeo: ALONG_Z, amount: rz },
    ];
    for (const order of [sets, [...sets].reverse()]) {
      const got = fillet(block(), order);
      expect(got, "refused").toBeGreaterThan(0);
      expect(24 - volume(got), "taken off").toBeCloseTo(bothTake(rx, rz), 6);
      const joined = occ.booleanOp(
        [got, occ.makeBox(-1, 1, 2, 0.5, 3, 4)],
        "union",
      );
      const shared = occ.booleanOp(
        [fillet(block(), order), occ.makeBox(-1, 1, 2, 0.5, 3, 4)],
        "intersection",
      );
      expect(volume(joined), "joined to a box at the corner").toBeCloseTo(
        volume(got) + 1.5 * 2 * 2 - volume(shared),
        6,
      );
    }
  });

  // A step: its outside edge is cut and its inside corner filled, 0.4 and 0.3,
  // too far apart to touch.
  it("cuts one radius away and fills another in", () => {
    const step = occ.booleanOp(
      [occ.makeBox(0, 0, 0, 4, 1, 4), occ.makeBox(0, 0, 0, 4, 3, 1)],
      "union",
    );
    const before = volume(step);
    const got = fillet(step, [
      { subGeo: pick([0, 3, 1], [4, 3, 1]), amount: 0.4 },
      { subGeo: pick([0, 1, 1], [4, 1, 1]), amount: 0.3 },
    ]);
    expect(volume(got) - before).toBeCloseTo(
      (1 - Math.PI / 4) * 4 * (0.3 ** 2 - 0.4 ** 2),
      6,
    );
  });

  // A stair of three treads.  0.4 goes off two of its outside edges and into
  // one of its corners, 0.3 off the last edge and into the other corner.
  it("lets one radius both cut and fill", () => {
    const stair = occ.booleanOp(
      [
        occ.makeBox(0, 0, 0, 4, 2, 6),
        occ.makeBox(0, 0, 0, 4, 4, 4),
        occ.makeBox(0, 0, 0, 4, 6, 2),
      ],
      "union",
    );
    const before = volume(stair);
    const along = (...lines) => ({
      edges: lines.flatMap(([y, z]) => pick([0, y, z], [4, y, z]).edges),
      faces: [],
    });
    const got = fillet(stair, [
      { subGeo: along([2, 6], [4, 4], [2, 4]), amount: 0.4 },
      { subGeo: along([6, 2], [4, 2]), amount: 0.3 },
    ]);
    // One outside edge of 0.4 more than the corners fill.
    expect(volume(got) - before).toBeCloseTo(
      -(1 - Math.PI / 4) * 4 * 0.4 ** 2,
      6,
    );
  });

  it("builds nothing when one of the radii's edges isn't there", () => {
    const got = fillet(block(), [
      { subGeo: ALONG_X, amount: 0.3 },
      { subGeo: pick([1, 1, 1], [2, 1, 1]), amount: 0.2 },
    ]);
    expect(got).toBe(0);
  });
});
