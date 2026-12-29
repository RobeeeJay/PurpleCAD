// A fillet whose way is crossed by a hole, a pocket or a groove.  MakeFillet
// stops at a face it wasn't given and refuses the lot; Fusion rounds the edge
// as if the hollow weren't there, and the hollow is still in the body
// afterwards.  So the answer here is known exactly: the same block rounded
// without its hollow, then the hollow cut out of it.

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

const volume = (id, within = 1e-9) => (id ? occ.shapeVolume(id, within) : 0);
const edge = (a, b) => ({
  ax: a[0],
  ay: a[1],
  az: a[2],
  bx: b[0],
  by: b[1],
  bz: b[2],
});
const cut = (a, b) => occ.booleanOp([a, b], "difference");
const join = (...ids) => occ.booleanOp(ids, "union");
const fillet = (id, edges, r) => occ.filletShape(id, { edges, faces: [] }, r);
const hole = (x, y, r) =>
  occ.transformShape(occ.makeCylinder(-3, r, 6), x, y, 0, Math.PI / 2, 0, 0);

const corners = [
  [0, 0],
  [2, 0],
  [2, 2],
  [0, 2],
];
// The top rim and the four upright edges of a 2 x 2 x 1 block.
const rimAndUprights = corners.flatMap(([x, y], i) => {
  const [u, v] = corners[(i + 1) % 4];
  return [edge([x, y, 1], [u, v, 1]), edge([x, y, 0], [x, y, 1])];
});
const block = () => occ.makeBox(0, 0, 0, 2, 2, 1);

// Both ways round: equal volumes can hide a round in the wrong place.
const expectSame = (got, want, size) => {
  const extra = volume(cut(got, want));
  const missing = volume(cut(want, got));
  expect(
    Math.max(extra, missing),
    `${extra} too much and ${missing} missing, of a round of ${size}`,
  ).toBeLessThan(1e-6 * size);
};

const hollows = {
  "a pocket through the block": () => occ.makeBox(0.7, 0.05, -1, 1.2, 0.5, 2),
  "a blind pocket": () => occ.makeBox(0.7, 0.05, 0.5, 1.2, 0.5, 2),
  "a hole and a pocket": () =>
    join(hole(1, 0.18, 0.12), occ.makeBox(1.9, 0.6, -1, 1.95, 1, 3)),
  "a groove across the side": () => occ.makeBox(0.6, -1, 0.85, 0.8, 3, 0.95),
  // More faces than the block has itself.
  "a cross-shaped pocket": () =>
    join(
      occ.makeBox(0.7, 0.05, 0.4, 1.3, 1.6, 2),
      occ.makeBox(0.4, 0.6, 0.4, 1.6, 1.1, 2),
    ),
};

describe("a fillet with a hollow in its way", () => {
  for (const [name, make] of Object.entries(hollows))
    it(`runs on past ${name}`, () => {
      const r = 0.1;
      const body = cut(block(), make());
      const rounded = fillet(block(), rimAndUprights, r);
      const want = cut(rounded, make());
      const got = fillet(body, rimAndUprights, r);
      expectSame(got, want, volume(body) - volume(want));
    });

  // The wall is thinner than the round: there is nothing at its top for the
  // round to end on, and a lens case rounded as if there were came out 7% bigger
  // than Fusion's.
  it("is refused where most of what it would end on is hollow", () => {
    const body = cut(block(), occ.makeBox(0.08, 0.08, 0.4, 1.92, 1.92, 2));
    expect(() => fillet(body, rimAndUprights, 0.1)).toThrow();
  });
});

// What two rounds of r take past the inside corner where they meet: both run
// on until they cross, so it is the shallower of the two, less the space under
// the block's own rounded end of R, which starts at that corner.  Counted in
// small squares.
const cornerNub = (r, R) => {
  const steps = 400;
  const centre = R - Math.sqrt((R - r) ** 2 - r * r);
  const reach = (r * R) / (R - r);
  const arc = (d) => Math.sqrt(Math.max(0, r * r - (r - d) ** 2));
  let sum = 0;
  for (let i = 0; i < steps; i++) {
    const s = ((i + 0.5) * reach) / steps;
    const under = R - Math.sqrt(R * R - s * s);
    for (let j = 0; j < steps; j++) {
      const t = ((j + 0.5) * r) / steps;
      sum += Math.max(0, Math.min(centre - arc(s), r - arc(t)) - under);
    }
  }
  return (sum * reach * r) / steps ** 2;
};

describe("a fillet round a slot that OCC only makes an edge at a time", () => {
  // The slot's side walls come down exactly where the block's own rounded
  // ends begin.
  it("mitres the rounds where they meet at the slot's inside corners", () => {
    const r = 0.05;
    const ends = [edge([0, 0, 0], [0, 1, 0]), edge([2, 0, 0], [2, 1, 0])];
    const body = cut(
      fillet(occ.makeBox(0, 0, 0, 2, 1, 4), ends, 0.2),
      occ.makeBox(0.2, 0.3, -1, 1.8, 2, 5),
    );
    const mouth = [
      edge([0.2, 0.3, 0], [0.2, 1, 0]),
      edge([0.2, 0.3, 0], [1.8, 0.3, 0]),
      edge([1.8, 0.3, 0], [1.8, 1, 0]),
    ];
    const left = (id) => volume(id, 1e-7);
    const whole = left(body);
    const alone = mouth.map((e) => whole - left(fillet(body, [e], r)));
    const corner = cornerNub(r, 0.2);
    const want = alone.reduce((a, b) => a + b, 0) + 2 * corner;
    const got = whole - left(fillet(body, mouth, r));
    expect(
      Math.abs(got - want) / want,
      `removed ${got}, worked out ${want}`,
    ).toBeLessThan(1e-5);
    // OCC takes six seconds to refuse the three together.
  }, 60000);
});

// Round a curved rim MakeFillet doesn't refuse: it handed back a sound solid
// with the round up to half its size, and said nothing.
describe("a round along a curved rim with something in its way", () => {
  const disc = () => occ.makeCylinder(0, 1, 0.5);
  const at = (id, x) => occ.transformShape(id, x, 0, 0, 0, 0, 0);
  const rim = [edge([1, 0.5, 0], [-1, 0.5, 0])];
  const check = (name, r, change) => {
    const body = change(disc());
    const got = volume(fillet(body, rim, r)) - volume(body);
    const want = volume(change(fillet(disc(), rim, r))) - volume(body);
    expect(got, `${name}, radius ${r}`).toBeCloseTo(want, 6);
  };

  it("is whole beside a hole, a pocket or a cross hole", () => {
    const hollows = {
      "hole through": () => at(occ.makeCylinder(-1, 0.1, 3), 0.85),
      "two holes": () =>
        join(
          at(occ.makeCylinder(-1, 0.1, 3), 0.85),
          at(occ.makeCylinder(-1, 0.1, 3), -0.85),
        ),
      pocket: () => at(occ.makeCylinder(0.3, 0.1, 3), 0.8),
      // Its floor lies above the round, which cuts away part of it.
      "pocket shallower than the round": () =>
        at(occ.makeCylinder(0.45, 0.1, 3), 0.8),
      "cross hole": () => hole(0.4, 0.36, 0.1),
    };
    for (const r of [0.2, 0.3])
      for (const [name, tool] of Object.entries(hollows))
        check(name, r, (body) => cut(body, tool()));
  });

  // As Fusion does along a straight edge; not measured there on a curved one.
  // A step all the way round is another matter: the face left is too narrow for
  // the round, which rests on its far edge (bevelThroughFace.test.js, the band).
  it("leaves a post on the face standing", () => {
    const post = () => at(occ.makeCylinder(0.2, 0.1, 0.8), 0.8);
    for (const r of [0.2, 0.3]) check("post", r, (body) => join(body, post()));
  });
});

// MakeChamfer doesn't refuse these either.  On a straight edge it took up to a
// third too much beside something standing on the face.
describe("a chamfer with something in its way", () => {
  const at = (id, x, z = 0) => occ.transformShape(id, x, 0, z, 0, 0, 0);
  const bodies = {
    disc: {
      make: () => occ.makeCylinder(0, 1, 0.5),
      pick: { ...edge([1, 0.5, 0], [-1, 0.5, 0]), dir: [0, 0, 1] },
    },
    box: {
      make: () => occ.makeBox(-1, 0, -1, 1, 0.5, 1),
      pick: { ...edge([1, 0.5, -1], [1, 0.5, 1]), dir: [0, 0, 1] },
    },
  };
  const check = (name, bevel, change) => {
    for (const [on, { make, pick }] of Object.entries(bodies)) {
      const made = (id) => bevel(id, { edges: [pick], faces: [] });
      const body = change(make());
      const got = volume(made(body)) - volume(body);
      const want = volume(change(made(make()))) - volume(body);
      expect(got, `${name} on a ${on}`).toBeCloseTo(want, 5);
    }
  };
  const equal = (d) => (id, picks) => occ.chamferShape(id, picks, d);
  const pocket = (floor, x, z) => at(occ.makeCylinder(floor, 0.1, 3), x, z);

  it("is whole beside a pocket or a cross hole", () => {
    check("pocket", equal(0.3), (b) => cut(b, pocket(0.3, 0.82)));
    check("shallow pocket", equal(0.2), (b) => cut(b, pocket(0.45, 0.87)));
    check("cross hole", equal(0.2), (b) => cut(b, hole(0.5, 0.39, 0.08)));
  });

  it("leaves a post or a wall on the face standing", () => {
    const wall = () => at(occ.makeBox(-0.05, 0.2, -0.1, 0.05, 1, 0.1), 0.87);
    check("post", equal(0.3), (b) => join(b, pocket(0.2, 0.82)));
    check("wall", equal(0.2), (b) => join(b, wall()));
  });

  it("keeps its angle or its two distances past a shallow pocket", () => {
    const change = (b) => cut(b, pocket(0.45, 0.85));
    const angled = (id, picks) =>
      occ.chamferShape(id, picks, 0.15, Math.PI / 3);
    const two = (id, picks) =>
      occ.chamferShape(id, picks, 0.1, null, false, 0.25);
    check("at 60 degrees", angled, change);
    check("by 0.1 and 0.25", two, change);
  });

  // Past 5% of a bevel falling in the hollows it was built on a block instead,
  // which leaves a lip under each pocket's floor.
  it("takes the floor of every pocket in a row, as a round does", () => {
    const row = (b) =>
      [...Array(6)].reduce((id, _, k) => {
        const turn = (2 * Math.PI * k) / 6;
        return cut(
          id,
          pocket(0.45, 0.87 * Math.cos(turn), 0.87 * Math.sin(turn)),
        );
      }, b);
    for (const [name, bevel] of [
      [
        "chamfer",
        (id) => equal(0.2)(id, { edges: [bodies.disc.pick], faces: [] }),
      ],
      ["round", (id) => fillet(id, [bodies.disc.pick], 0.3)],
    ]) {
      const body = row(bodies.disc.make());
      const got = volume(bevel(body)) - volume(body);
      const want = volume(row(bevel(bodies.disc.make()))) - volume(body);
      expect(got, name).toBeCloseTo(want, 5);
    }
  });
});
