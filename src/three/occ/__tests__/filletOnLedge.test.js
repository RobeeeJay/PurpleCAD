// A round in the corner over a ledge narrower than it, where the ledge isn't
// one width: a shaft standing on a disc set off to its side, or a wall over a
// ledge that tapers.  The ball rolls against the wall and rests on the ledge's
// far edge, so it hangs lower where the ledge is narrow, as Fusion's does.
// OCC refuses all of these.  Each is held against the space left under a ball
// put in every place it can roll to, summed over the ledge.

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
const join = (...ids) => occ.booleanOp(ids, "union");

// How much stands under every ball: over each spot of the ledge, up to the
// lowest one.  `balls` are [x, z, height], `spots` [x, z, area].
const underBalls = (balls, spots, r) => {
  let sum = 0;
  for (const [x, z, area] of spots) {
    let top = Infinity;
    for (const [bx, bz, h] of balls) {
      const off = r * r - (x - bx) ** 2 - (z - bz) ** 2;
      if (off > 0) top = Math.min(top, h - Math.sqrt(off));
    }
    sum += area * Math.max(0, top);
  }
  return sum;
};

const roundsOff = (make, r, edges, filled, what) => {
  const before = volume(make());
  const got = occ.filletShape(make(), { edges, faces: [] }, r);
  expect(got, `${what} was refused`).toBeGreaterThan(0);
  const added = volume(got) - before;
  expect(
    Math.abs(added - filled) / filled,
    `${what} added ${added}, worked out ${filled}`,
  ).toBeLessThan(2e-3);
  // Sound enough to build on, not only the right size.
  const far = occ.booleanOp(
    [got, occ.makeBox(20, 20, 20, 21, 21, 21)],
    "union",
  );
  expect(volume(far), `${what}, joined to a box`).toBeCloseTo(
    before + added + 1,
    5,
  );
};

// A shaft of radius 1 on a disc of radius 0.6 set `A` from its axis, whose top
// at y = 1 shows as a crescent 0.2 wide at the middle and nothing at its tips.
const A = 0.6;
const LOBE = 0.6;
const TIP = Math.acos(1 / (2 * A));
const lobe = (turn = 0, high = 1) =>
  occ.transformShape(
    occ.makeCylinder(0, LOBE, high),
    A * Math.cos(turn),
    0,
    A * Math.sin(turn),
    0,
    0,
    0,
  );
const shaft = (high = 2) => occ.makeCylinder(0, 1, high);
// Named as Fusion's picks are, by the arc's start and its middle.
const crescent = (turn = 0) => ({
  ax: Math.cos(turn - TIP),
  ay: 1,
  az: Math.sin(turn - TIP),
  bx: Math.cos(turn),
  by: 1,
  bz: Math.sin(turn),
});
const crescentFill = (r) => {
  const balls = [];
  for (let k = -400; k <= 400; k++) {
    const t = (TIP * k) / 400;
    const [x, z] = [(1 + r) * Math.cos(t), (1 + r) * Math.sin(t)];
    const gap = Math.hypot(x - A, z) - LOBE;
    balls.push([x, z, Math.sqrt(r * r - gap * gap)]);
  }
  const spots = [];
  const n = 300;
  for (let i = 0; i < n; i++)
    for (let j = 0; j < 40; j++) {
      const t = TIP * ((2 * (i + 0.5)) / n - 1);
      const far =
        A * Math.cos(t) + Math.sqrt(LOBE ** 2 - (A * Math.sin(t)) ** 2);
      const d = 1 + ((far - 1) * (j + 0.5)) / 40;
      spots.push([
        d * Math.cos(t),
        d * Math.sin(t),
        ((d * (far - 1)) / 40) * ((2 * TIP) / n),
      ]);
    }
  return underBalls(balls, spots, r);
};

describe("a round over a ledge narrower than it", () => {
  it("follows a crescent ledge round a shaft, lower towards its tips", () => {
    const make = () => join(shaft(), lobe());
    roundsOff(make, 0.4, [crescent()], crescentFill(0.4), "crescent");
  });

  it("rounds several crescents picked together", () => {
    const turns = [0, 2, 4];
    const make = () => join(shaft(), ...turns.map((t) => lobe(t)));
    const filled = 3 * crescentFill(0.4);
    roundsOff(make, 0.4, turns.map(crescent), filled, "three crescents");
  });

  // A ledge 3 long, 0.3 wide at one end and 0.1 at the other.
  it("follows a ledge that tapers along a flat wall", () => {
    const r = 0.5;
    const make = () =>
      join(
        occ.makeBox(0, 0, -1, 3, 2, 0),
        // Drawn in x and -z, and stood up along y.
        occ.transformShape(
          occ.makeExtrude(
            new Float64Array([0, -0.3, 3, -0.1, 3, 0, 0, 0]),
            ...[[], 0, 0, 1],
          ),
          ...[0, 0, 0, -Math.PI / 2, 0, 0],
        ),
      );
    const slope = 0.2 / 3;
    const balls = [];
    for (let k = 0; k <= 600; k++) {
      const x = (3 * k) / 600;
      // The nearest place on the slanted edge, no further than its ends.
      const along = Math.min(
        3,
        Math.max(0, (x - slope * (r - 0.3)) / (1 + slope * slope)),
      );
      const gap = Math.hypot(x - along, r - 0.3 + slope * along);
      balls.push([x, r, Math.sqrt(r * r - gap * gap)]);
    }
    const spots = [];
    for (let i = 0; i < 300; i++)
      for (let j = 0; j < 40; j++) {
        const x = (3 * (i + 0.5)) / 300;
        const wide = 0.3 - slope * x;
        spots.push([x, (wide * (j + 0.5)) / 40, ((wide / 40) * 3) / 300]);
      }
    const pick = { ax: 0, ay: 1, az: 0, bx: 3, by: 1, bz: 0 };
    roundsOff(make, r, [pick], underBalls(balls, spots, r), "tapering ledge");
  });

  it("is refused where the wall stops short of the round", () => {
    const make = () => join(shaft(1.15), lobe());
    expect(() =>
      occ.filletShape(make(), { edges: [crescent()], faces: [] }, 0.4),
    ).toThrow("Fillet failed");
  });
});
