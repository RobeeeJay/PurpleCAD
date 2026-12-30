// A wall's top rounded together with the inside corner at its foot.  Where the
// wall's side is flush with what it stands against, OCC refused it, rounded the
// upright beside it that nobody picked (a third too much), or made a patch of
// its own a twentieth of the radius out.  Fusion rounds the rim first and rolls
// the foot's ball on over that (fusionImport/README.md).  Every volume here is
// worked out by hand.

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
const join = (...boxes) =>
  occ.booleanOp(
    boxes.map((b) => occ.makeBox(...b)),
    "union",
  );
const edge = ([ax, ay, az], [bx, by, bz]) => ({ ax, ay, az, bx, by, bz });
const face = ([nx, ny, nz], [cx, cy, cz]) => ({
  edges: [],
  faces: [{ nx, ny, nz, cx, cy, cz }],
});

// Per unit of length, what a round takes off a square edge of radius 1, or
// fills an inside corner with.
const EDGE = 1 - Math.PI / 4;
// What two of them share where they cross at a sharp corner, and so what each
// pair is longer by where they run on round one.
const CROSSED = 5 / 3 - Math.PI / 2;
const simpson = (f, a, b, n = 400) => {
  let sum = f(a) + f(b);
  for (let i = 1; i < n; i++) sum += (i % 2 ? 4 : 2) * f(a + (i * (b - a)) / n);
  return (sum * (b - a)) / n / 3;
};
// The end of a foot, one radius long, where the wall's side is flush.  The ball
// goes round the rim's axis at twice the radius, and fills what is left between
// the rim's round and its own as far as the wall's side: from the axis, 1 / sin
// of how far round it has gone.
const ROLLED = (() => {
  const thick = (from) => 1 - Math.sqrt(Math.max(0, 1 - (2 - from) ** 2));
  const upTo = (out) =>
    simpson(
      (t) => {
        const at = 1 + t * t * (out - 1);
        return at * thick(at) * 2 * t * (out - 1);
      },
      0,
      1,
    );
  return (
    (Math.PI / 6) * upTo(2) +
    simpson((t) => upTo(Math.min(2, 1 / Math.sin(t))), Math.PI / 6, Math.PI / 2)
  );
})();

const taken = (body, picks, r, what) => {
  const before = volume(body);
  const got = occ.filletShape(body, picks, r);
  expect(got, `${what} was refused`).toBeGreaterThan(0);
  const after = volume(got);
  // Sound enough to build on, not only the right size.
  const far = occ.booleanOp(
    [got, occ.makeBox(20, 20, 20, 21, 21, 21)],
    "union",
  );
  expect(volume(far), `${what}, joined to a box`).toBeCloseTo(after + 1, 6);
  return before - after;
};
const expectTaken = (got, want, r, what) =>
  expect(
    Math.abs(got - want) / r ** 3,
    `${what}: ${got} taken, worked out ${want}`,
  ).toBeLessThan(1e-4);

// The wall runs from x = 0 to 3 and is 1 high, against a block 3 high.
const L = 3;
const wall = (thick) => [-0.5, 0, 0, L, thick, 1];
const FRONT = edge([0, 0, 1], [L, 0, 1]);
const back = (thick) => edge([0, thick, 1], [L, thick, 1]);
const foot = (thick) => edge([0, 0, 1], [0, thick, 1]);

describe("a wall flush with the block it comes off", () => {
  it.each([
    [0.2, 0.1],
    [0.2, 0.07],
    [0.5, 0.1],
  ])("%s thick, rounds both rims and its foot by %s", (thick, r) => {
    const body = join([-2, 0, 0, 0, thick, 3], wall(thick));
    const picks = { edges: [FRONT, back(thick), foot(thick)], faces: [] };
    const fill = (thick - 2 * r) * EDGE * r * r + 2 * ROLLED * r ** 3;
    expectTaken(
      taken(body, picks, r, "the wall"),
      2 * L * EDGE * r * r - fill,
      r,
      "the wall",
    );
  });

  it("rounds its end as well, picked by its top", () => {
    const r = 0.1;
    const body = join([-2, 0, 0, 0, 2 * r, 3], wall(2 * r));
    // The end's round reaches the rims' own in the middle of the wall.
    const end = 2 * r ** 3 - (4 / 3) * r ** 3;
    const rims = 2 * (L - r) * EDGE * r * r;
    expectTaken(
      taken(body, face([0, 0, 1], [1.5, r, 1]), r, "the top"),
      rims + end - 2 * ROLLED * r ** 3,
      r,
      "the top",
    );
  });

  // The block goes on behind the wall, so only the front is flush.  Above the
  // front rim's end is an upright nobody picked, which was rounded as well.
  it("leaves the upright above it sharp", () => {
    const r = 0.1;
    const body = () => join([-2, 0, 0, 0, 2, 3], wall(2 * r));
    const picks = { edges: [FRONT, back(2 * r), foot(2 * r)], faces: [] };
    const got = occ.filletShape(body(), picks, r);
    expect(got, "refused").toBeGreaterThan(0);
    const above = occ.booleanOp(
      [got, occ.makeBox(-1, 0, 1 + r, 1, 1, 3)],
      "intersection",
    );
    expect(volume(above), "the block above the round").toBeCloseTo(1.9, 8);
  });
});

describe("inside corners that run on into each other", () => {
  // A post on a plate's corner, flush with two of its sides.  Its two feet meet
  // at the post's own corner and run on round it; made to stop there they left
  // a nick.
  it("carries a post's foot on round its corner", () => {
    const r = 0.1;
    const body = join([0, 0, 0, 2, 2, 1], [0, 0, 0.5, 0.8, 0.8, 2]);
    const rims = (2 + 2 + 1.2 + 1.2) * EDGE * r * r - 3 * CROSSED * r ** 3;
    const feet =
      (2 * 0.8 - 2 * r) * EDGE * r * r + (CROSSED + 2 * ROLLED) * r ** 3;
    expectTaken(
      taken(body, face([0, 0, 1], [1.5, 1.5, 1]), r, "the plate"),
      rims - feet,
      r,
      "the plate",
    );
  });

  it("rounds a floor walled in on two sides", () => {
    const r = 0.1;
    const body = join(
      [0, 0, 0, 2, 2, 1],
      [0, 0, 0, 0.5, 2, 2],
      [0, 0, 0, 2, 0.5, 2],
    );
    const rims = 2 * 1.5 * EDGE * r * r - CROSSED * r ** 3;
    const feet =
      (2 * 1.5 - 2 * r) * EDGE * r * r + (2 * ROLLED - CROSSED) * r ** 3;
    expectTaken(
      taken(body, face([0, 0, 1], [1.5, 1.5, 1]), r, "the floor"),
      rims - feet,
      r,
      "the floor",
    );
  });
});

// The picked face's edge turns from an inside corner into an outside one part
// way along the same line, where the floor under it stops.
describe("an edge that starts as an inside corner", () => {
  const r = 0.07;
  const inLine = () =>
    join([0, 0, 0.2, 1.6, 0.2, 0.4], [0.4, 0, 0.4, 1, 1.6, 1.4]);
  const picked = face([1, 0, 0], [1, 1.13, 0.73]);

  it("ends both rounds square where it turns", () => {
    const rims = (1 + 1.6 + 1 + 1.4) * EDGE * r * r - 3 * CROSSED * r ** 3;
    const fill = (0.2 - r) * EDGE * r * r + ROLLED * r ** 3;
    expectTaken(
      taken(inLine(), picked, r, "the face"),
      rims - fill,
      r,
      "the face",
    );
  });

  // MakeFillet marks a real arc as a point with no curve here.  That passes
  // BRepCheck and the exact volume, and is drawn and exported with a flat
  // across the round's end.
  it("is drawn as big as it is", () => {
    const body = join([0.6, 2.2, 1.6, 1, 3, 2.2], [0.4, 1, 1, 3, 2.2, 2]);
    const got = occ.filletShape(body, face([0, 0, 1], [1.47, 1.4, 2]), r);
    expect(got, "refused").toBeGreaterThan(0);
    const { positions: p, indices } = occ.tessellate(got, 0.0005, 0.05);
    let drawn = 0;
    for (let i = 0; i < indices.length; i += 3) {
      const [a, b, c] = [0, 1, 2].map((k) => indices[i + k] * 3);
      drawn +=
        (p[a] * (p[b + 1] * p[c + 2] - p[b + 2] * p[c + 1]) -
          p[a + 1] * (p[b] * p[c + 2] - p[b + 2] * p[c]) +
          p[a + 2] * (p[b] * p[c + 1] - p[b + 1] * p[c])) /
        6;
    }
    const exact = volume(got);
    expect(
      Math.abs(drawn - exact) / r ** 3,
      `drawn ${drawn}, is ${exact}`,
    ).toBeLessThan(0.1);
  });
});

// Two boxes that touch along an edge only, which four faces then share.
// MakeFillet throws at such a corner.  None of the picked edges is the one they
// touch along, so there is still a way to round them.
describe("a face with a corner where another box only touches it", () => {
  it("is rounded all round", () => {
    const r = 0.07;
    const body = join(
      [1.4, 0, 1.6, 2, 1.4, 3],
      [0.4, 0.6, 1.6, 1.6, 2, 2.2],
      [0.4, 0.2, 0.2, 1.4, 1, 1.6],
    );
    expectTaken(
      taken(body, face([0, -1, 0], [0.73, 0.2, 1.13]), r, "the face"),
      2 * (1 + 1.4) * EDGE * r * r - 4 * CROSSED * r ** 3,
      r,
      "the face",
    );
  });
});
