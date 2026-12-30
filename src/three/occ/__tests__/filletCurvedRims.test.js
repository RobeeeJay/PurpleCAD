// The top rim of a round or round-cornered plate, with notches, holes, ribs and
// bosses in its way.  Fusion runs a round straight on past them, so each case is
// held against the plain plate rounded, with the notches cut and the rest joined
// on afterwards.  MakeFillet refused many of these, ended some at the notch and
// squeezed the ball in beside a hole or a boss, and called those done.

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
const round = (body, edges, r) =>
  occ.filletShape(body, { edges, faces: [] }, r);

// A piece of a rim seen from above, y up: where it is `s` along, and which way
// is out there.
const line = ([ax, az], [bx, bz], out) => {
  const length = Math.hypot(bx - ax, bz - az);
  return {
    length,
    at: (s) => [ax + ((bx - ax) * s) / length, az + ((bz - az) * s) / length],
    out: () => out,
  };
};
const arc = ([ox, oz], r, from, to) => {
  const way = (s) => from + s / r;
  return {
    length: r * (to - from),
    round: true,
    at: (s) => [ox + r * Math.cos(way(s)), oz + r * Math.sin(way(s))],
    out: (s) => [Math.cos(way(s)), Math.sin(way(s))],
  };
};
const disc = (h) => ({
  h,
  make: () => occ.makeCylinder(0, 1, h),
  rim: [arc([0, 0], 1, 0, 2 * Math.PI)],
});
// 2 by 1.6, its corners rounded to c.
const plate = (c, h) => ({
  h,
  make: () =>
    round(
      box(-1, 0, -0.8, 1, h, 0.8),
      [-1, 1].flatMap((x) =>
        [-0.8, 0.8].map((z) => edge([x, 0, z], [x, h, z])),
      ),
      c,
    ),
  rim: [
    line([-1 + c, -0.8], [1 - c, -0.8], [0, -1]),
    arc([1 - c, -0.8 + c], c, -Math.PI / 2, 0),
    line([1, -0.8 + c], [1, 0.8 - c], [1, 0]),
    arc([1 - c, 0.8 - c], c, 0, Math.PI / 2),
    line([1 - c, 0.8], [-1 + c, 0.8], [0, 1]),
    arc([-1 + c, 0.8 - c], c, Math.PI / 2, Math.PI),
    line([-1, 0.8 - c], [-1, -0.8 + c], [-1, 0]),
    arc([-1 + c, -0.8 + c], c, Math.PI, 1.5 * Math.PI),
  ],
});

// What is in the way: a shape drawn with x pointing out of the rim at x = 0, y
// up from the plate's underside, and whether the edge is gone at a place `u` out
// and `v` along.
const notch = (deep, wide) => ({
  shape: () => box(-deep, -1, -wide / 2, 1, 3, wide / 2),
  gone: (u, v) => u > -deep && u < 1 && Math.abs(v) < wide / 2,
});
// One from above, down to `floor`.
const dip = (deep, wide, floor) => ({
  ...notch(deep, wide),
  shape: () => box(-deep, floor, -wide / 2, 1, 3, wide / 2),
});
// One from below, up to `top`.
const under = (deep, wide, top) => ({
  shape: () => box(-deep, -1, -wide / 2, 1, top, wide / 2),
});
// Right through from above, its middle `back` from the rim.
const hole = (r, back) => ({
  shape: () =>
    occ.transformShape(occ.makeCylinder(-1, r, 4), -back, 0, 0, 0, 0, 0),
  gone: (u, v) => Math.hypot(u + back, v) < r,
});
// Into the side, its middle at height y.
const sideHole = (r, y, deep) => ({
  shape: () =>
    occ.transformShape(
      occ.makeCylinder(-deep, r, deep + 1),
      ...[0, y, 0],
      ...[0, 0, -Math.PI / 2],
    ),
});
const rib = (out, wide, top) => ({
  joined: true,
  shape: () => box(-0.05, 0, -wide / 2, out, top, wide / 2),
});
// On top of the plate, `back` from the rim.
const boss = (back, long, wide, top) => ({
  joined: true,
  shape: () => box(-back - long, 0.2, -wide / 2, -back, top, wide / 2),
});

// Each thing with the piece of the rim it is on and how far along that.
function check(what, plain, r, things) {
  const placed = things.map(([thing, piece, part]) => {
    const on = plain.rim[piece];
    const [x, z] = on.at(on.length * part);
    const [ox, oz] = on.out(on.length * part);
    return {
      ...thing,
      make: () =>
        occ.transformShape(
          thing.shape(),
          ...[x, 0, z],
          ...[0, Math.atan2(-oz, ox), 0],
        ),
      isGone: (px, pz) =>
        thing.gone?.(
          (px - x) * ox + (pz - z) * oz,
          -(px - x) * oz + (pz - z) * ox,
        ) ?? false,
    };
  });
  const build = (body) =>
    placed.reduce(
      (b, t) => (t.joined ? join(b, t.make()) : cut(b, t.make())),
      body,
    );
  const whole = [];
  const left = [];
  for (const on of plain.rim) {
    const pick = (list, from, to) => {
      // An arc is named by two points on it, so one past a half turn by several.
      const n = on.round && to - from > 0.45 * 2 * Math.PI ? 3 : 1;
      for (let i = 0; i < n; i++) {
        const at = (k) => {
          const [x, z] = on.at(from + ((to - from) * (i + k)) / n);
          return [x, plain.h, z];
        };
        list.push(edge(at(0.08), at(0.92)));
      }
    };
    pick(whole, 0, on.length);
    const steps = Math.ceil(on.length * 400);
    let from = -1;
    for (let i = 0; i <= steps; i++) {
      const s = (on.length * (i + 0.5)) / (steps + 1);
      const gone = i === steps || placed.some((t) => t.isGone(...on.at(s)));
      if (!gone && from < 0) from = s;
      if (gone && from >= 0) {
        pick(left, from, s - on.length / (steps + 1));
        from = -1;
      }
    }
  }
  const body = build(plain.make());
  const before = volume(body);
  const want = build(round(plain.make(), whole, r));
  const due = before - volume(want);
  const got = round(body, left, r);
  expect(got, `${what} was refused`).toBeGreaterThan(0);
  const taken = before - volume(got);
  expect(
    Math.abs(taken / due - 1),
    `${what}: took ${taken}, built up is ${due}`,
  ).toBeLessThan(1e-4);
  // Sound enough to build on, not only the right size.
  const far = join(got, box(20, 20, 20, 21, 21, 21));
  expect(volume(far), `${what}, joined to a box`).toBeCloseTo(
    volume(got) + 1,
    5,
  );
}

describe("a round along the rim of a round plate", () => {
  // The disc's top, cut into by a notch, was read as a strip as wide as the
  // notch is deep, and the round came out that wide.
  it.each([
    ["a shallow notch", 0.5, 0.1, notch(0.03, 0.1)],
    ["a wide shallow notch", 0.5, 0.1, notch(0.03, 0.4)],
    ["a shallow notch under a wider round", 0.5, 0.2, notch(0.03, 0.4)],
    ["a deeper notch, narrow", 0.5, 0.1, notch(0.07, 0.1)],
    ["a notch from above", 0.64, 0.15, dip(0.04, 0.3, 0.61)],
    ["a groove across it", 0.66, 0.15, dip(3, 0.48, 0.61)],
    ["a notch that stops under it", 0.5, 0.1, under(0.07, 0.4, 0.42)],
  ])("goes on past %s", (what, h, r, thing) => {
    check(what, disc(h), r, [[thing, 0, 0.3]]);
  });
});

it("isn't squeezed in between a disc's rim and a boss", () => {
  check("a boss, a notch and a hole", disc(0.45), 0.1, [
    [boss(0.03, 0.18, 0.27, 0.72), 0, 0.702],
    [dip(0.3, 0.19, 0.32), 0, 0.422],
    [hole(0.15, 0.17), 0, 0.856],
  ]);
});

describe("a round along the rim of a plate with rounded corners", () => {
  it.each([
    ["where a side meets a corner", 0.25, 0.42, 0.08, notch(0.05, 0.21), 0.17],
    ["wider than the corner", 0.25, 0.61, 0.1, notch(0.07, 0.38), 0.377],
    ["deeper than the round", 0.25, 0.6, 0.08, notch(0.13, 0.09), 0.833],
    ["in a tight corner", 0.4, 0.56, 0.2, notch(0.08, 0.14), 0.566],
    ["wide, in a tight corner", 0.4, 0.59, 0.15, notch(0.14, 0.4), 0.477],
    ["in a corner as tight as it", 0.15, 0.79, 0.15, notch(0.21, 0.11), 0.361],
    [
      "under a corner as tight as it",
      0.15,
      0.7,
      0.15,
      under(0.24, 0.4, 0.58),
      0.595,
    ],
  ])("goes on past a notch %s", (what, c, h, r, thing, part) => {
    check(`a notch ${what}`, plate(c, h), r, [[thing, 5, part]]);
  });

  it("goes on past two notches and a groove", () => {
    check("two notches and a groove", plate(0.15, 0.55), 0.15, [
      [dip(0.05, 0.16, 0.33), 4, 0.447],
      [dip(3, 0.49, 0.49), 6, 0.84],
      [under(0.29, 0.37, 0.41), 3, 0.646],
    ]);
  });

  // 0.1 to 2 % light: the ball had been pushed in between the rim and the boss's
  // foot or the hole's mouth, which holds it off one of the two walls.
  it.each([
    [
      "a boss and a side hole",
      ...[0.4, 0.44, 0.15],
      [
        [boss(0.12, 0.13, 0.22, 0.77), 1, 0.678],
        [sideHole(0.08, 0.27, 0.31), 7, 0.533],
      ],
    ],
    [
      "a side hole, a notch and a rib",
      ...[0.15, 0.67, 0.15],
      [
        [notch(0.1, 0.09), 7, 0.399],
        [sideHole(0.09, 0.5, 0.27), 2, 0.596],
        [rib(0.1, 0.14, 0.43), 5, 0.278],
      ],
    ],
  ])("isn't squeezed in beside %s", (what, c, h, r, things) => {
    check(what, plate(c, h), r, things);
  });
});
