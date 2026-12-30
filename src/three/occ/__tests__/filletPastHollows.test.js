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

// Straight edges that meet at a corner.  With a hole beside one of them
// MakeFillet handed back a round 0.4 to 1.7% light, and with a small boss 5%;
// with a post or a notch it mostly refused.
describe("rounds that meet at a corner with something beside one of them", () => {
  const whole = () => occ.makeBox(0, 0, -2, 4, 3, 0);
  const [bottom, top, left, right] = [
    edge([0, 0, 0], [4, 0, 0]),
    edge([0, 3, 0], [4, 3, 0]),
    edge([0, 0, 0], [0, 3, 0]),
    edge([4, 0, 0], [4, 3, 0]),
  ];
  const upright = (x, y) => edge([x, y, 0], [x, y, -2]);
  const picked = {
    "three edges at a corner": [bottom, left, upright(0, 0)],
    "the rim": [bottom, top, left, right],
    "the rim and the uprights": [
      ...[bottom, top, left, right],
      ...[upright(0, 0), upright(4, 0), upright(0, 3), upright(4, 3)],
    ],
  };
  const drilled = (b) => cut(b, hole(2, 0.35, 0.25));
  const crossed = (b) => {
    const drill = occ.makeCylinder(-1, 0.25, 5);
    return cut(b, occ.transformShape(drill, 2, 0, -0.35, 0, 0, 0));
  };
  const posted = (b) => join(b, occ.makeBox(1.5, 0.12, -0.5, 2.5, 0.8, 0.6));
  const things = {
    "a hole": [drilled],
    "a hole through the side": [crossed],
    "a pocket": [(b) => cut(b, occ.makeBox(1.5, 0.12, -0.3, 2.5, 0.8, 1))],
    "a post": [posted],
    // Parts the bottom edge in two.
    "a notch": [
      (b) => cut(b, occ.makeBox(1.5, -1, -3, 2.5, 0.15, 1)),
      1.5,
      2.5,
    ],
    "a rib": [
      (b) => join(b, occ.makeBox(1.5, -0.4, -2, 1.9, 0.8, 0.5)),
      1.5,
      1.9,
    ],
  };
  const around = (edges, from, to) =>
    edges.flatMap((e) =>
      e === bottom && from
        ? [edge([0, 0, 0], [from, 0, 0]), edge([to, 0, 0], [4, 0, 0])]
        : [e],
    );
  const taken = (body, edges, r) =>
    volume(body) - volume(fillet(body, edges, r));

  it.each(Object.entries(things))("takes the same past %s", (_, thing) => {
    const [change, from, to] = thing;
    for (const [name, edges] of Object.entries(picked))
      for (const r of [0.2, 0.3]) {
        const body = change(whole());
        const want = volume(body) - volume(change(fillet(whole(), edges, r)));
        expect(
          taken(body, around(edges, from, to), r),
          `${name}, radius ${r}`,
        ).toBeCloseTo(want, 6);
      }
  });

  // The boss stands wholly on what the round takes, and goes with it.  Beside
  // the hole it was closed up as part of the hollow, and left in the air.
  it("takes a small boss along with it, by itself or beside a hole", () => {
    const boss = (b) => join(b, occ.makeBox(3, 0.05, -0.5, 3.2, 0.15, 0.3));
    const bossVolume = 0.2 * 0.1 * 0.3;
    for (const [name, change] of [
      ["by itself", (b) => b],
      ["beside a hole", drilled],
    ])
      for (const edges of [
        picked["three edges at a corner"],
        picked["the rim"],
      ])
        for (const r of [0.2, 0.3]) {
          const flat = change(whole());
          const want = volume(flat) - volume(change(fillet(whole(), edges, r)));
          expect(
            taken(boss(change(whole())), edges, r),
            `${name}, ${edges.length} edges, radius ${r}`,
          ).toBeCloseTo(want + bossVolume, 6);
        }
  });

  // Both within the round's reach.  The hole was closed up with the post, and
  // the post cut down with the rest.
  it("leaves a post standing beside a hole", () => {
    const change = (b) =>
      join(drilled(b), occ.makeBox(2.8, 0.12, -0.5, 3.3, 0.8, 0.6));
    for (const [name, edges] of Object.entries(picked)) {
      const body = change(whole());
      const want = volume(body) - volume(change(fillet(whole(), edges, 0.2)));
      expect(taken(body, edges, 0.2), name).toBeCloseTo(want, 6);
    }
  });
});

// A plate with rounded corners and its whole rim picked, one smooth run of
// lines and arcs.  One shallow notch in a side was enough to have it refused by
// every way there was: the corner on each side of the notch was made without
// the other.
describe("the whole rim of a plate with notches, holes and a rib", () => {
  const c = 0.7;
  const plate = () =>
    [
      [c, c],
      [4 - c, c],
      [c, 3 - c],
      [4 - c, 3 - c],
    ].reduce(
      (b, [x, y]) => {
        const corner = occ.makeCylinder(-1, c, 1);
        return join(b, occ.transformShape(corner, x, y, 0, Math.PI / 2, 0, 0));
      },
      join(
        occ.makeBox(c, 0, -1, 4 - c, 3, 0),
        occ.makeBox(0, c, -1, 4, 3 - c, 0),
      ),
    );
  const box = (...sides) => occ.makeBox(...sides);
  const changes = {
    side: (b) => cut(b, box(3.9, 1.2, -2, 5, 1.7, 1)),
    front: (b) => cut(b, box(1.8, -1, -2, 2.1, 0.12, 1)),
    back: (b) => cut(b, box(1.5, 2.95, -2, 2.6, 4, 1)),
    top: (b) => cut(b, box(-1, 1.3, -0.12, 1, 1.6, 1)),
    hole: (b) => cut(b, hole(2.6, 0.15, 0.1)),
    post: (b) => join(b, box(1.2, 0.05, -0.5, 1.4, 0.8, 0.6)),
    pocket: (b) => cut(b, box(0.1, 1.2, -0.3, 0.5, 1.5, 1)),
    rib: (b) => join(b, box(1, -0.3, -1, 1.4, 0.6, 0.5)),
  };
  // Every edge of the rim, as the body has them now.
  const rimOf = (body) => {
    const drawn = occ.tessellate(
      occ.shapeFromBrep(occ.shapeToBrep(body)),
      0.01,
      0.2,
    );
    const at = (i) => [0, 1, 2].map((k) => drawn.positions[3 * i + k]);
    const onRim = ([x, y, z]) => {
      const inX = Math.min(Math.max(x, c), 4 - c);
      const inY = Math.min(Math.max(y, c), 3 - c);
      const off = Math.hypot(x - inX, y - inY);
      const side = Math.max(Math.abs(x - 2) - 2, Math.abs(y - 1.5) - 1.5);
      return (
        Math.abs(z) < 1e-6 &&
        (x !== inX && y !== inY
          ? Math.abs(off - c) < 2e-3
          : Math.abs(side) < 1e-6)
      );
    };
    const edges = [];
    for (let k = 0; k < drawn.edges.length; k += 2) {
      const [a, b] = [at(drawn.edges[k]), at(drawn.edges[k + 1])];
      const middle = a.map((v, i) => (v + b[i]) / 2);
      if ([a, middle, b].every(onRim)) edges.push(edge(a, b));
    }
    return edges;
  };

  it.each([
    [["side"]],
    [["top"]],
    [["side", "hole"]],
    [["side", "back", "hole", "rib"]],
    [["side", "back", "post", "pocket"]],
    [["side", "front", "back", "top", "hole", "rib", "pocket"]],
  ])(
    "is rounded past %s",
    (names) => {
      const change = (b) => names.reduce((id, name) => changes[name](id), b);
      for (const r of [0.2, 0.08]) {
        const body = change(plate());
        const rounded = fillet(plate(), [edge([c, 0, 0], [4 - c, 0, 0])], r);
        const want = volume(body) - volume(change(rounded));
        const got = volume(body) - volume(fillet(body, rimOf(body), r));
        expect(got, `radius ${r}`).toBeCloseTo(want, 6);
      }
    },
    60000,
  );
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
