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
  process.env.OCC_ADDON ??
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

// What a round of radius r takes where the face beside its edge is only h
// wide: the ball rests on that face's far edge, its centre r below the top and
// c in from the side, c^2 = r^2 - (r - h)^2.  Down at s, the round is w in from
// the side, and `along` says how long it is there.  Stepped by the angle round
// the ball, by Simpson's rule.
const roundOnFarEdge = (r, h, along) => {
  const c = Math.sqrt(r * r - (r - h) ** 2);
  const end = Math.acos((r - h) / r);
  const n = 2000;
  let sum = 0;
  for (let i = 0; i <= n; i++) {
    const t = (end * i) / n;
    const w = c - r * Math.sin(t);
    const weight = i === 0 || i === n ? 1 : i % 2 ? 4 : 2;
    sum += weight * w * along(w, r * (1 - Math.cos(t))) * r * Math.sin(t);
  }
  return (sum * end) / n / 3;
};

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

  // Wider than the face, it runs out of the plate's underside: Fusion takes
  // a joystick adapter's 1.2 mm chamfers past sides only 1 mm tall, to 1e-5
  // cm3 of this.  This used to be refused.
  it("runs a chamfer wider than the face out of the far side", () => {
    const body = plate();
    const c = d * 1.2;
    const out = occ.chamferShape(body, pick([plateEdge]), c, null);
    // The triangle less its tip below the plate.
    const across = (c * c - (c - d) ** 2) / 2;
    near(volume(body) - volume(out), across * length, "removed");
  });
});

// Where two pieces meet at an inside corner of an L-shaped plate, each used to
// stop square at the corner and leave a nub of the plate standing between them.
// Down at s the outline is w in from where it was, which takes its length by w
// less a square of w for each corner that sticks out, more one for the corner
// that goes in: 16 w - 4 w^2 here.
describe("a bevel as wide as the plate, round an inside corner", () => {
  const corners = [
    [0, 0],
    [4, 0],
    [4, 2],
    [2, 2],
    [2, 4],
    [0, 4],
  ];
  const ell = () =>
    occ.booleanOp(
      [occ.makeBox(0, 0, 0, 4, 2, d), occ.makeBox(0, 0, 0, 2, 4, d)],
      "union",
    );
  const rim = corners.map(([x, y], i) => {
    const [u, v] = corners[(i + 1) % corners.length];
    return { ax: x, ay: y, az: d, bx: u, by: v, bz: d };
  });

  it("chamfers it", () => {
    const body = ell();
    const out = occ.chamferShape(body, pick(rim), d, null);
    // w falls from d to nothing.
    near(volume(body) - volume(out), 8 * d * d - (4 * d ** 3) / 3, "removed");
  });

  it("rounds it", () => {
    const body = ell();
    const out = occ.filletShape(body, pick(rim), d);
    near(
      volume(body) - volume(out),
      roundOnFarEdge(d, d, (w) => 16 - 4 * w),
      "removed",
    );
  });

  // The same corner turned inside out: the foot of a square post, filled.
  it("fills round the foot of a post as tall as the fillet", () => {
    const body = occ.booleanOp(
      [occ.makeBox(-4, -4, -1, 5, 5, 0), occ.makeBox(0, 0, 0, 1, 1, d)],
      "union",
    );
    const foot = [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 1],
    ];
    const edges = foot.map(([x, y], i) => {
      const [u, v] = foot[(i + 1) % 4];
      return { ax: x, ay: y, az: 0, bx: u, by: v, bz: 0 };
    });
    const out = occ.filletShape(body, pick(edges), d);
    near(
      volume(out) - volume(body),
      roundOnFarEdge(d, d, (w) => 4 + 4 * w),
      "added",
    );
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

  // This used to run on out of the far side, as a chamfer does.  Fusion's
  // rests on the face's far edge (roundOnFarEdge, below).
  it("rests a fillet wider than the face on the face's far edge", () => {
    const body = plate();
    const r = d * 1.2;
    const out = occ.filletShape(body, pick([plateEdge]), r);
    near(
      volume(body) - volume(out),
      roundOnFarEdge(r, d, () => length),
      "removed",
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

// The same round an arc: a bevel of d on the rim of a ring d wide takes the
// ring.  The wire guide chamfers the mouth of a 1 mm groove round a 20 mm
// cylinder by 1 mm, and OCC refused it at exactly 1 mm (0.9999 built).  The
// body is a disc with one d narrower on it, so the ring between them is d
// wide: its rim is an outside edge, and where it meets the upper wall an
// inside one.  The piece is the corner's section turned about the axis, so by
// Pappus it is the section's area times 2 pi times its centroid's radius.
describe("a bevel as wide as the ring beside an arc", () => {
  const R = 2;
  const ringed = () =>
    occ.booleanOp(
      [occ.makeCylinder(0, R, 1), occ.makeCylinder(1, R - d, 1)],
      "union",
    );
  const circle = (r) => ({ ax: r, ay: 1, az: 0, bx: -r, by: 1, bz: 0 });

  it("cuts a chamfer away round the rim", () => {
    const body = ringed();
    const out = occ.chamferShape(body, pick([circle(R)]), d, null);
    // The triangle's centroid is d / 3 in from the rim.
    const want = Math.PI * d * d * (R - d / 3);
    near(volume(body) - volume(out), want, "removed");
  });

  it("fills a chamfer in round the inside corner", () => {
    const body = ringed();
    const out = occ.chamferShape(body, pick([circle(R - d)]), d, null);
    const want = Math.PI * d * d * (R - d + d / 3);
    near(volume(out) - volume(body), want, "added");
  });

  it("rounds the rim down to the ring's inner edge", () => {
    const body = ringed();
    const out = occ.filletShape(body, pick([circle(R)]), d);
    // A square less a quarter disc has its centroid d / (6 (1 - pi / 4))
    // out from the disc's centre, which is d in from the rim.
    const want = 2 * Math.PI * d * d * ((R - d) * (1 - Math.PI / 4) + d / 6);
    near(volume(body) - volume(out), want, "removed");
  });

  // Half the ring, cut through the axis: the piece turns through half a turn,
  // from the arc's start, and its ends lie on the cut faces.
  it("cuts a chamfer along half the rim", () => {
    const body = occ.booleanOp(
      [ringed(), occ.makeBox(0, -1, -5, 5, 5, 5)],
      "intersection",
    );
    const half = { ax: 0, ay: 1, az: R, bx: R, by: 1, bz: 0 };
    const out = occ.chamferShape(body, pick([half]), d, null);
    const want = (Math.PI * d * d * (R - d / 3)) / 2;
    near(volume(body) - volume(out), want, "removed");
  });

  // The rim's direction names the face the distance is on: one way round it's the ring,
  // which the chamfer takes whole, the other way the wall.  By Pappus, a
  // triangle p across the ring and q down the wall takes
  // pi p q (R - p / 3).
  const legs = (p, q) => Math.PI * p * q * (R - p / 3);
  const rim = (way) => ({ ...circle(R), dir: [0, 0, way] });

  it("cuts an angled chamfer away round the rim, either way round", () => {
    const body = ringed();
    const angle = Math.PI / 6;
    const q = d * Math.tan(angle);
    const took = (way) =>
      volume(body) - volume(occ.chamferShape(body, pick([rim(way)]), d, angle));
    const [onRing, onWall] = [took(1), took(-1)].sort((x, y) => y - x);
    near(onWall, legs(d, q), "removed with the distance on the ring");
    near(onRing, legs(q, d), "removed with the distance on the wall");
  });

  it("cuts a two-distance chamfer away round the rim", () => {
    const body = ringed();
    const took = (way) =>
      volume(body) -
      volume(occ.chamferShape(body, pick([rim(way)]), d, null, false, 0.2));
    const [onWall, onRing] = [took(1), took(-1)].sort((x, y) => x - y);
    near(onWall, legs(d, 0.2), "removed with the first distance on the ring");
    near(onRing, legs(0.2, d), "removed with the first distance on the wall");
  });
});

// Beside a longer chain of edges, one face can be just as wide as the bevel
// and the rest wider, so there is no piece to build for the chain as a whole.
// It is built a ten-thousandth smaller instead, and the strip that leaves of
// the narrow face closed up, so the size is right to about that.
describe("a bevel with one face beside it just as wide", () => {
  const faceCount = (id) => occ.shapeToBrep(id).match(/^Fa$/gm).length;
  const closely = (got, want, what) =>
    expect(
      Math.abs(got - want) / want,
      `${what} ${got}, worked out ${want}`,
    ).toBeLessThan(4e-4);

  // A block on a wider base that comes up to d below the block's top on one
  // side.  Chamfered by d all round, the top loses a frustum's worth:
  // d^2 (a + b) - 4 d^3 / 3.
  it("chamfers a rim whose one side is only as tall as the chamfer", () => {
    const a = 4;
    const b = 3;
    const body = occ.booleanOp(
      [occ.makeBox(0, 0, 0, a, b, 2), occ.makeBox(0, -1, 0, a, 0, 2 - d)],
      "union",
    );
    const rim = [
      { ax: 0, ay: 0, az: 2, bx: a, by: 0, bz: 2 },
      { ax: a, ay: 0, az: 2, bx: a, by: b, bz: 2 },
      { ax: a, ay: b, az: 2, bx: 0, by: b, bz: 2 },
      { ax: 0, ay: b, az: 2, bx: 0, by: 0, bz: 2 },
    ];
    const out = occ.chamferShape(body, pick(rim), d, null);
    closely(
      volume(body) - volume(out),
      d * d * (a + b) - (4 * d ** 3) / 3,
      "removed",
    );
    // Bottom, back, two ends, base front and top, block top, four chamfers:
    // no strip left of the side the chamfer took.
    expect(faceCount(out)).toBe(11);
  });

  // A wall 2 d thick, both top edges rounded by d: the rounds meet along the
  // middle of its top.  One after the other, each is exact.
  it("rounds a wall over from both sides", () => {
    const body = occ.makeBox(0, 0, 0, length, 2 * d, 2);
    const edges = [
      { ax: 0, ay: 0, az: 2, bx: length, by: 0, bz: 2 },
      { ax: 0, ay: 2 * d, az: 2, bx: length, by: 2 * d, bz: 2 },
    ];
    const out = occ.filletShape(body, pick(edges), d);
    near(volume(body) - volume(out), 2 * roundPiece, "removed");
  });

  // A top 1 wide, 0.5 of it taken from each side and 0.3 off each wall.
  it("chamfers a wall's top away from both sides, at two distances", () => {
    const wall = occ.makeBox(0, 0, 0, length, 1, 2);
    const both = [
      { ax: 0, ay: 0, az: 2, bx: length, by: 0, bz: 2, dir: [1, 0, 0] },
      { ax: length, ay: 1, az: 2, bx: 0, by: 1, bz: 2, dir: [-1, 0, 0] },
    ];
    const out = occ.chamferShape(wall, pick(both), d, null, false, 0.3);
    near(volume(wall) - volume(out), 2 * ((d * 0.3) / 2) * length, "removed");
  });

  // This used to expect a refusal: a Pi case's two overlapping rounds are one
  // lopsided one in Fusion.  That is because one side of its tab is shorter than
  // the radius; on a wall as tall as this one Fusion makes the rounds in turn,
  // the second ball resting on the edge the first left (filletThinWall.test.js).
  it("rounds both edges of a wall thinner than two radii, one after the other", () => {
    const wall = occ.makeBox(0, 0, 0, length, 1, 2);
    const both = [
      { ax: 0, ay: 0, az: 2, bx: length, by: 0, bz: 2 },
      { ax: 0, ay: 1, az: 2, bx: length, by: 1, bz: 2 },
    ];
    const r = 0.515;
    const left = 1 - r;
    const depth = Math.sqrt(r * r - (r - left) ** 2);
    // Under the arc of the second round, from the wall's side to that edge.
    const s = r - left;
    const arc =
      (r * r * (Math.PI / 2 - Math.asin(s / r)) -
        s * Math.sqrt(r * r - s * s)) /
      2;
    const out = occ.filletShape(wall, pick(both), r);
    near(
      volume(wall) - volume(out),
      (r * r * (1 - Math.PI / 4) + left * depth - arc) * length,
      "removed",
    );
  });
});

// The plain bevel, cut from what lies under the face.
describe("a bevel that runs into something", () => {
  const c = 0.3;
  const rim = (a, b, z) => [
    { ax: 0, ay: 0, az: z, bx: a, by: 0, bz: z },
    { ax: a, ay: 0, az: z, bx: a, by: b, bz: z },
    { ax: a, ay: b, az: z, bx: 0, by: b, bz: z },
    { ax: 0, ay: b, az: z, bx: 0, by: 0, bz: z },
  ];

  // A box's lid rim, its wall 0.79 of the chamfer thick.  The chamfer takes
  // the whole of the rim and comes out inside, and the hollow stays as it
  // was: the frustum's ring less what of it lies over the hollow.
  it("chamfers a hollow box whose wall is thinner than the chamfer", () => {
    const [a, b, t] = [4, 3, 0.237];
    const body = occ.booleanOp(
      [occ.makeBox(0, 0, 0, a, b, 2), occ.makeBox(t, t, 0.2, a - t, b - t, 3)],
      "difference",
    );
    const out = occ.chamferShape(body, pick(rim(a, b, 2)), c, null);
    const ring = (x, y, leg) => leg * leg * (x + y) - (4 * leg ** 3) / 3;
    near(
      volume(body) - volume(out),
      ring(a, b, c) - ring(a - 2 * t, b - 2 * t, c - t),
      "removed",
    );
  });

  // A flange 1.5 mm proud of a square chimney and 5 mm thick, its underside
  // chamfered by the whole 1.5 mm at an angle that stops 0.4 um short of its
  // top.  OCC takes corners 1 um apart for one, and the result came out 0.07%
  // heavy; the next step on it, an offset, was refused.
  it("chamfers a flange whose side it stops just short of the top of", () => {
    const [out, neck, leg] = [3.16, 3.01, 0.15];
    const down = 0.49996;
    const body = occ.booleanOp(
      [
        occ.makeBox(-neck, -neck, 0, neck, neck, 0.8),
        occ.makeBox(-out, -out, 0.8, out, out, 1.3),
      ],
      "union",
    );
    // Run the way that puts the distance on the underside.
    const edges = rim(2 * out, 2 * out, 0.8).map((e) => ({
      ax: e.ax - out,
      ay: e.ay - out,
      az: 0.8,
      bx: e.bx - out,
      by: e.by - out,
      bz: 0.8,
      dir: [e.ax - e.bx, e.ay - e.by, 0],
    }));
    const done = occ.chamferShape(
      body,
      pick(edges),
      leg,
      Math.atan(down / leg),
    );
    near(
      volume(body) - volume(done),
      leg * down * 4 * out - (4 * leg * leg * down) / 3,
      "removed",
    );
  });

  // Two slots nearer each other than twice the chamfer: where the two
  // chamfers meet, each takes what the other leaves, the shared part once.
  it("chamfers two holes whose chamfers run into each other", () => {
    const gap = 0.4;
    const slot = (x) => occ.makeBox(x, 0, -1, x + 1, 2, 3);
    const body = occ.booleanOp(
      [occ.makeBox(-2, -2, 0, 5, 4, 1), slot(0), slot(1 + gap)],
      "difference",
    );
    const loop = (x) =>
      rim(1, 2, 1).map((e) => ({ ...e, ax: e.ax + x, bx: e.bx + x }));
    const out = occ.chamferShape(
      body,
      pick([...loop(0), ...loop(1 + gap)]),
      c,
      null,
    );
    // Round a slot the frustum grows outwards.  The overlap is a ridge, w
    // wide at the top and w / 2 deep, over the slot's length plus the mitred
    // ends, where both grow by the same amount: at depth s it is w - 2 s wide
    // and 2 + 2 (c - s) long.
    const one = c * c * 3 + (4 * c ** 3) / 3;
    const w = 2 * c - gap;
    const overlap =
      (w * w * (2 + 2 * c)) / 4 -
      2 * ((w * (w / 2) ** 2) / 2 - (2 * (w / 2) ** 3) / 3);
    near(volume(body) - volume(out), 2 * one - overlap, "removed");
  });
});

// A round wider than the face beside its edge is tall.  These used to expect
// the round to run on as if that face carried on below the base; that was
// guessed from one part whose round overshoots by under a micron.  Fusion's
// rests on the face's far edge (roundOnFarEdge), measured on blocks made for
// it (src/three/fusionImport/README.md).
describe("a round taller than the face beside it", () => {
  const h = 0.2;
  const r = 0.4;
  // The piece taken, measured by itself: the difference of two bodies'
  // volumes carries each one's integration error, ~1e-5 here.
  const taken = (body, out) => volume(occ.booleanOp([body, out], "difference"));
  const island = (...boxes) =>
    occ.booleanOp(
      [
        occ.makeBox(-1, -1, -1, 5, 5, 0),
        ...boxes.map(([a, b, c, e]) => occ.makeBox(a, b, 0, c, e, h)),
      ],
      "union",
    );
  const outline = (points) =>
    points.map(([x, y], i) => {
      const [u, v] = points[(i + 1) % points.length];
      return { ax: x, ay: y, az: h, bx: u, by: v, bz: h };
    });

  it("rests on the foot of a rib on a flat base", () => {
    const body = occ.booleanOp(
      [occ.makeBox(0, 0, 0, 10, 2, 6), occ.makeBox(0, 2, 2, 10, 2 + h, 4)],
      "union",
    );
    const edges = [2, 4].map((z) => ({
      ax: 0,
      ay: 2 + h,
      az: z,
      bx: 10,
      by: 2 + h,
      bz: z,
    }));
    const out = occ.filletShape(body, pick(edges), r);
    near(taken(body, out), 2 * roundOnFarEdge(r, h, () => 10), "removed");
  });

  it("fills the corner under a short step up to the step's edge", () => {
    const body = occ.booleanOp(
      [
        occ.makeBox(0, 0, 0, length, 4, 1),
        occ.makeBox(0, 0, 1, length, 1, 1 + h),
      ],
      "union",
    );
    const foot = { ax: 0, ay: 1, az: 1, bx: length, by: 1, bz: 1 };
    const out = occ.filletShape(body, pick([foot]), r);
    near(
      volume(out) - volume(body),
      roundOnFarEdge(r, h, () => length),
      "added",
    );
  });

  // Mitred at the corners: s down from the top, what is left is the island's
  // outline moved in by w.
  it("rounds a low island all the way round", () => {
    const body = island([0, 0, 3, 2]);
    const rim = outline([
      [0, 0],
      [3, 0],
      [3, 2],
      [0, 2],
    ]);
    const out = occ.filletShape(body, pick(rim), r);
    near(
      taken(body, out),
      roundOnFarEdge(r, h, (w) => 10 - 4 * w),
      "removed",
    );
  });

  // At the inside corner the two rounds run on until they meet, so the outline
  // there loses its corner's square instead of sharing it.
  it("rounds a low L-shaped island all the way round", () => {
    const body = island([0, 0, 4, 2], [0, 0, 2, 4]);
    const rim = outline([
      [0, 0],
      [4, 0],
      [4, 2],
      [2, 2],
      [2, 4],
      [0, 4],
    ]);
    const out = occ.filletShape(body, pick(rim), r);
    near(
      taken(body, out),
      roundOnFarEdge(r, h, (w) => 16 - 4 * w),
      "removed",
    );
  });

  it("rests on the foot of a band round a cylinder", () => {
    const R = 3;
    const body = occ.booleanOp(
      [occ.makeCylinder(-4, R, 8), occ.makeCylinder(-1, R + h, 2)],
      "union",
    );
    const edges = [1, -1].map((y) => ({
      ax: R + h,
      ay: y,
      az: 0,
      bx: 0,
      by: y,
      bz: R + h,
    }));
    const out = occ.filletShape(body, pick(edges), r);
    const round = roundOnFarEdge(r, h, (w, s) => 2 * Math.PI * (R + h - s));
    near(taken(body, out), 2 * round, "removed");
  });

  // Fusion makes one round of the two and wrecks the wall: 382 of its 400 mm3
  // went on a wall 2 mm thick.
  it("refuses both edges of a wall thinner than the radius", () => {
    const wall = occ.makeBox(0, 0, 0, length, h, 2);
    const both = [0, h].map((y) => ({
      ax: 0,
      ay: y,
      az: 2,
      bx: length,
      by: y,
      bz: 2,
    }));
    expect(() => occ.filletShape(wall, pick(both), r)).toThrow(/Fillet failed/);
  });

  // The tape dispenser's reliefs have curved ends, which no exact piece is
  // built for.  Run past the foot, the round misses it by
  // r - sqrt(r^2 - (r - h)^2): right to a micron when they are nearly as tall
  // as the round, and otherwise refused.
  describe("round an oval, whose side is neither flat nor a cylinder", () => {
    const [a, b] = [3, 2];
    const oval = (tall) =>
      occ.booleanOp(
        [
          occ.makeBox(-4, -4, -4, 4, 0, 4),
          occ.makeEllipticCone(0, a, b, a, b, tall),
        ],
        "union",
      );
    const rim = (tall) => ({ ax: a, ay: tall, az: 0, bx: -a, by: tall, bz: 0 });

    it("rounds it when the foot is within a micron", () => {
      const tall = r - 0.008;
      const body = oval(tall);
      const out = occ.filletShape(body, pick([rim(tall)]), r);
      expect(out, "the round was refused").toBeGreaterThan(0);
      let around = 0;
      const n = 2000;
      for (let i = 0; i < n; i++) {
        const t = (2 * Math.PI * i) / n;
        around += Math.hypot(a * Math.sin(t), b * Math.cos(t));
      }
      around *= (2 * Math.PI) / n;
      const want = roundOnFarEdge(r, tall, (w) => around - Math.PI * w);
      const got = taken(body, out);
      expect(
        Math.abs(got - want) / want,
        `removed ${got}, worked out ${want}`,
      ).toBeLessThan(2e-3);
    });

    it("refuses it when the round would miss the foot", () => {
      expect(() => occ.filletShape(oval(h), pick([rim(h)]), r)).toThrow(
        /Fillet failed/,
      );
    });
  });
});

// Two ribs `w` wide standing off a plate and running into a flange as high as
// they are, so rib tops and flange are one face.  A chamfer of `w` along a
// rib's outside takes its whole top, and stops at the flange.
describe("a chamfer as wide as a rib that runs into a flush flange", () => {
  const w = 0.1;
  const ribbed = () =>
    occ.booleanOp(
      [
        occ.makeBox(-0.5, 0, -1, 1.25, 2, 0),
        occ.makeBox(0, 0, 0, w, 1, 0.2),
        occ.makeBox(0.65, 0, 0, 0.75, 1, 0.2),
        occ.makeBox(-0.3, 1, 0, 1.05, 1.5, 0.2),
      ],
      "union",
    );
  const along = (x) => ({ ax: x, ay: 0, az: 0.2, bx: x, by: 1, bz: 0.2 });
  const here = () => occ.makeBox(-2, -2, -2, 3, 3, 3);
  const volumeHere = (id) =>
    volume(occ.booleanOp([id, here()], "intersection"));

  // OCC builds these closed but fails its own check, and a repair makes them
  // good.  Only fillets were repaired; these were refused.
  it.each([
    ["one rib", [0]],
    ["both ribs", [0, 0.75]],
  ])("chamfers %s", (_, xs) => {
    const body = ribbed();
    const out = occ.chamferShape(body, pick(xs.map(along)), w, null);
    near(volume(body) - volume(out), ((w * w) / 2) * xs.length, "removed");
  });

  // OCC can leave two corners on one spot with an edge between them.  A fan
  // duct's chamfer did, passed every check, and lost all its faces to the
  // first body that touched the corner.  Unrounded lengths bring it on.
  it("leaves no edge without a length", () => {
    const [l, gap] = [0.8192496738951884, 0.3760272953082003];
    const x = w + gap;
    const joined = occ.booleanOp(
      [
        occ.makeBox(-0.5, 0, -1, x + w + 0.5, l + 1, 0),
        occ.makeBox(0, 0, 0, w, l, 0.2),
        occ.makeBox(x, 0, 0, x + w, l, 0.2),
        occ.makeBox(-0.3, l, 0, x + w + 0.3, l + 0.28050149661512186, 0.2),
      ],
      "union",
    );
    // Saved and read back, as a recalculation leaves it.
    const body = occ.shapeFromBrep(occ.shapeToBrep(joined));
    const edge = (at) => ({ ax: at, ay: 0, az: 0.2, bx: at, by: l, bz: 0.2 });
    const out = occ.chamferShape(body, pick([edge(0), edge(x + w)]), w, null);
    near(volume(body) - volume(out), w * w * l, "removed");
    // An edge's curve, in BREP text: "1  curve location first last".
    const lengths = [
      ...occ.shapeToBrep(out).matchAll(/^1 {2}\d+ \d+ (.+) (.+)$/gm),
    ].map(([, first, last]) => Number(last) - Number(first));
    expect(lengths.length).toBeGreaterThan(30);
    expect(Math.min(...lengths)).toBeGreaterThan(1e-7);
  });

  // A body with a hole in its surface somewhere is invalid before the bevel,
  // so an invalid result used to pass whatever was wrong with it: here the
  // next boolean lost the ribs and the plate, as a fan duct's did.
  it("chamfers them as well on a body that is broken somewhere else", () => {
    // prettier-ignore
    const corners = [5,0,0, 6,0,0, 6,1,0, 5,1,0, 5,0,1, 6,0,1, 6,1,1, 5,1,1];
    // A cube, less one of its twelve triangles.
    // prettier-ignore
    const triangles = [0,2,1, 0,3,2, 4,5,6, 4,6,7, 0,1,5, 0,5,4, 1,2,6, 1,6,5,
      2,3,7, 2,7,6, 3,0,4];
    const holed = occ.makeSolidFromMesh(
      new Float64Array(corners),
      new Uint32Array(triangles),
      true,
      false,
    );
    const body = occ.makeCompound([ribbed(), holed]);
    const out = occ.chamferShape(body, pick([0, 0.75].map(along)), w, null);
    near(volumeHere(body) - volumeHere(out), w * w, "removed");
  });
});

// A cone foot and the 45 degree chamfer that carries it on up a shaft are two
// cones in one line.  Merging them, OCC put the new face's rim 0.83 mm off
// under a tolerance as wide: valid and the right volume, but drawn 0.6% light,
// and the next boolean on it went wrong.
describe("a chamfer that carries a cone on", () => {
  const r = 0.815;
  const w = 0.085;
  // Not 0.9 and 1.1: the last digit is what set the merge off.
  const foot = () => occ.makeCone(-0.15, r + w + 0.2, r + w, 0.2);
  const drawn = (id) => {
    const { positions: p, indices } = occ.tessellate(id, 0.001);
    const at = (k) => [p[3 * k], p[3 * k + 1], p[3 * k + 2]];
    let six = 0;
    for (let k = 0; k < indices.length; k += 3) {
      const [a, b, c] = [0, 1, 2].map((j) => at(indices[k + j]));
      six +=
        a[0] * (b[1] * c[2] - b[2] * c[1]) -
        a[1] * (b[0] * c[2] - b[2] * c[0]) +
        a[2] * (b[0] * c[1] - b[1] * c[0]);
    }
    return six / 6;
  };
  const cone = (r0, r1, h) => (Math.PI * h * (r0 * r0 + r0 * r1 + r1 * r1)) / 3;
  const whole = cone(1.1, 0.815, 0.285) + Math.PI * r * r * 0.015;
  const sound = (id) => {
    near(volume(id), whole, "volume");
    expect(Math.abs(drawn(id) / whole - 1), `drawn ${drawn(id)}`).toBeLessThan(
      1e-3,
    );
    const box = () => occ.makeBox(r - 0.3, -0.25, -0.3, r + 0.3, 0.35, 0.3);
    const cut = volume(occ.booleanOp([id, box()], "difference"));
    const common = volume(occ.booleanOp([id, box()], "intersection"));
    const union = volume(occ.booleanOp([id, box()], "union"));
    near(cut + common, whole, "cut and common");
    near(union, cut + volume(box()), "union");
  };

  it("is drawn as big as it is, and can be cut and joined", () => {
    const body = occ.booleanOp(
      [foot(), occ.makeCylinder(0.04, r, 0.15 - 0.04)],
      "union",
    );
    const rim = { ax: r, ay: 0.05, az: 0, bx: -r, by: 0.05, bz: 0 };
    sound(occ.chamferShape(body, pick([rim]), w, null));
  });

  it("is as sound made by joining the two cones", () => {
    sound(
      occ.booleanOp(
        [
          foot(),
          occ.makeCone(0.05, r + w, r, w),
          occ.makeCylinder(0.1, r, 0.05),
        ],
        "union",
      ),
    );
  });
});

// A block skimmed in two passes, and a pocket cut along the line where they
// met: one top, in two faces.  Any edge on such a line came back from OCC
// broken, at any size, and was refused.
describe("a bevel along the line between two faces of one plane", () => {
  const cut = (body, ...box) =>
    occ.booleanOp([body, occ.makeBox(...box)], "difference");
  const skimmed = () => {
    let body = occ.makeBox(0, 0, 0, 4, 3, 1.5);
    body = cut(body, -1, -1, 1, 5, 2, 2);
    body = cut(body, -1, 2, 1, 5, 4, 2);
    return cut(body, 1, 1, 0.5, 3, 2, 2);
  };
  const along = pick([{ ax: 1, ay: 2, az: 1, bx: 3, by: 2, bz: 1 }]);
  const r = 0.1;

  it("rounds it", () => {
    const body = skimmed();
    const out = occ.filletShape(body, along, r);
    near(volume(body) - volume(out), r * r * (1 - Math.PI / 4) * 2, "removed");
  });

  it("chamfers it", () => {
    const body = skimmed();
    const out = occ.chamferShape(body, along, r, null);
    near(volume(body) - volume(out), r * r, "removed");
  });
});

// Two rounds that meet in the middle of a tab's top, the tab a hair lower
// than they are tall, so each just runs onto the wall it stands on.
describe("both edges of a tab as thick as its two rounds", () => {
  const r = 0.1;
  const rounded = (h) => {
    const body = occ.booleanOp(
      [
        occ.makeBox(-2, -0.2, -0.6, 2, 0, 2),
        occ.makeBox(-2, -3, 1.6, 2, 0, 2),
        occ.makeBox(-0.5, -0.01, -r, 0.5, h, r),
      ],
      "union",
    );
    const edges = [-r, r].map((z) => ({
      ax: -0.5,
      ay: h,
      az: z,
      bx: 0.5,
      by: h,
      bz: z,
    }));
    return volume(body) - volume(occ.filletShape(body, pick(edges), r));
  };
  const both = 2 * r * r * (1 - Math.PI / 4);

  // The cut for the second round left its piece standing, and the tab came
  // back with one edge sharp and nothing said.
  it("rounds the second edge too when it is 0.1% short", () => {
    expect(rounded(0.0999) / both).toBeCloseTo(1, 3);
  });

  // The joins' tolerance read as the round taking too much.
  it("takes them when it is 1.5% short", () => {
    expect(rounded(0.0985) / both).toBeCloseTo(1, 2);
  });
});

// The piece a whole face goes with ended square at the edge's own end, and past
// it, where the other face runs on or falls short, left a wedge or took one.
describe("a bevel as wide as the face, whose end slopes", () => {
  const prism = (outline, z0, z1) =>
    occ.transformShape(
      occ.makeExtrude(new Float64Array(outline.flat()), [], 0, 0, z1 - z0),
      ...[0, 0, z0],
      ...[0, 0, 0],
    );
  const w = 0.4;
  const top = { ax: 0, ay: 0, az: w, bx: length, by: 0, bz: w };
  // A plate w thick whose far end is `slope` longer for every one it goes back.
  const plateWith = (slope) =>
    prism(
      [
        [0, 0],
        [length, 0],
        [length + 2 * slope, 2],
        [0, 2],
      ],
      0,
      w,
    );
  // What is taken where it goes `deep` into the plate at y, that far back.
  const over = (deep, slope) => {
    const n = 20000;
    let sum = 0;
    for (let i = 0; i < n; i++) {
      const y = ((i + 0.5) * w) / n;
      sum += (deep(y) * (length + slope * y) * w) / n;
    }
    return sum;
  };
  const chamfered = (y) => w - y;
  const rounded = (y) => w - Math.sqrt(w * w - (w - y) ** 2);

  it.each([0.5, -0.5])("follows an end that slopes by %s", (slope) => {
    const body = () => plateWith(slope);
    const picks = pick([top]);
    const left = (id) => volume(body()) - volume(id);
    near(
      left(occ.chamferShape(body(), picks, w)),
      over(chamfered, slope),
      "chamfer",
    );
    const round = left(occ.filletShape(body(), picks, w));
    const want = over(rounded, slope);
    expect(
      Math.abs(round - want) / want,
      `round ${round}, worked out ${want}`,
    ).toBeLessThan(2e-6);
  });

  it("fills a step out to an end that slopes", () => {
    const h = 0.5;
    const back = 1;
    const plate = prism(
      [
        [0, 0],
        [length, 0],
        [length + 1, 2],
        [0, 2],
      ],
      0,
      h,
    );
    const step = prism(
      [
        [0, back],
        [length + 0.5, back],
        [length + 1, 2],
        [0, 2],
      ],
      h,
      h + w,
    );
    const body = occ.booleanOp([plate, step], "union");
    const before = volume(body);
    const foot = { ax: 0, ay: back, az: h, bx: length + 0.5, by: back, bz: h };
    const got = occ.chamferShape(body, pick([foot]), w);
    // The fill starts at y = back - w, where the plate is longer by half that,
    // and is as high as it has gone on from there.
    const want = over((y) => y, 0.5) + (0.5 * (back - w) * w * w) / 2;
    near(volume(got) - before, want, "fill");
  });
});
