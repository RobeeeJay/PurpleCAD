// A chamfer at least as wide as the radius of a rounded corner it runs round.
// MakeChamfer turns the corner with a cone, which has to end on the face, and
// at that width it is down to a point: every rounded box refused a chamfer of
// its own corner radius, though a fillet of the same size went on.
//
// The chamfer leaves the face's outline drawn in by d at the depth where it is
// d from the edge, so what it takes is the area lost to that, added up over d.
// A corner stays round until d is its radius and is sharp from there on.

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
const near = (got, want) =>
  expect(
    Math.abs(got - want) / want,
    `got ${got}, worked out ${want}`,
  ).toBeLessThan(1e-6);
const pick = (edges) => ({ edges, faces: [] });
const edge = (a, b, dir) => ({
  ax: a[0],
  ay: a[1],
  az: a[2],
  bx: b[0],
  by: b[1],
  bz: b[2],
  ...(dir && { dir }),
});
const boolean = (op, ...ids) => occ.booleanOp(ids, op);

// What a chamfer c wide round a w x h face with `corners` corners of radius r
// takes: the sharp face's 2(w + h)d - 4d^2 less what the corners never had.
const taken = (w, h, corners, r, c) => {
  const inside = Math.min(c, r);
  const never = r * r * c - (r ** 3 - (r - inside) ** 3) / 3;
  return (
    (w + h) * c * c - (4 * c ** 3) / 3 - corners * (1 - Math.PI / 4) * never
  );
};

// A box whose upright corners at `at` are rounded by r.
const rounded = (box, at, r) =>
  occ.filletShape(
    occ.makeBox(...box),
    pick(at.map(([x, y]) => edge([x, y, box[2]], [x, y, box[5]]))),
    r,
  );
const cornersOf = ([x0, y0, , x1, y1]) => [
  [x0, y0],
  [x1, y0],
  [x1, y1],
  [x0, y1],
];
const plate = [0, 0, 0, 3, 2, 1];
const front = edge([1.4, 0, 1], [1.6, 0, 1]);
const pocketed = (r, floor = 0.4) => {
  const hole = [0.6, 0.6, floor, 2.4, 1.4, 2];
  return boolean(
    "difference",
    occ.makeBox(...plate),
    rounded(hole, cornersOf(hole), r),
  );
};
const floorEdge = edge([1.4, 0.6, 0.4], [1.6, 0.6, 0.4]);

function openEdges({ positions: P, indices: I }) {
  const key = (i) =>
    [0, 1, 2].map((k) => Math.round(P[i * 3 + k] * 1e5)).join(",");
  const edges = new Map();
  for (let t = 0; t < I.length; t += 3) {
    // A cone's point is meshed with triangles of no area.
    if (new Set([0, 1, 2].map((j) => key(I[t + j]))).size < 3) continue;
    for (let j = 0; j < 3; j++) {
      const [a, b] = [key(I[t + j]), key(I[t + ((j + 1) % 3)])].sort();
      edges.set(`${a}|${b}`, (edges.get(`${a}|${b}`) || 0) + 1);
    }
  }
  return [...edges.values()].filter((n) => n !== 2).length;
}

describe("a chamfer round corners rounded by no more than its width", () => {
  // Either side of the radius, where OCC's own chamfer hands over to this.
  it.each([
    [0.2, 0.19],
    [0.2, 0.2],
    [0.2, 0.21],
    [0.1, 0.2],
    [0.05, 0.3],
  ])("takes the right amount off a box: radius %d, chamfer %d", (r, c) => {
    const body = rounded(plate, cornersOf(plate), r);
    const out = occ.chamferShape(body, pick([front]), c, null);
    near(volume(body) - volume(out), taken(3, 2, 4, r, c));
  });

  it("makes sharp corners and rounded ones on one rim", () => {
    const body = rounded(plate, [[0, 0]], 0.1);
    const sides = [
      front,
      edge([3, 0.9, 1], [3, 1.1, 1]),
      edge([1.4, 2, 1], [1.6, 2, 1]),
      edge([0, 0.9, 1], [0, 1.1, 1]),
    ];
    const out = occ.chamferShape(body, pick(sides), 0.2, null);
    near(volume(body) - volume(out), taken(3, 2, 1, 0.1, 0.2));
  });

  it.each([
    [0.2, 0.2],
    [0.1, 0.2],
  ])("fills the foot of a pocket's walls: radius %d, chamfer %d", (r, c) => {
    const body = pocketed(r);
    const out = occ.chamferShape(body, pick([floorEdge]), c, null);
    near(volume(out) - volume(body), taken(1.8, 0.8, 4, r, c));
  });

  it("runs on to a sharp corner that points into the face", () => {
    // A step whose nose is rounded: each side of it is one rim, from the top
    // over the nose and down to the tread.
    const r = 0.1;
    const c = 0.2;
    const step = boolean(
      "difference",
      occ.makeBox(...plate),
      occ.makeBox(1.5, -1, 0.5, 4, 3, 2),
    );
    const body = occ.filletShape(
      step,
      pick([edge([1.5, 0, 1], [1.5, 2, 1])]),
      r,
    );
    const rim = [0, 2].flatMap((y) => [
      edge([0.6, y, 1], [0.8, y, 1]),
      edge([2.2, y, 0.5], [2.4, y, 0.5]),
    ]);
    const out = occ.chamferShape(body, pick(rim), c, null);
    const never = r * r * c - r ** 3 / 3;
    near(
      volume(body) - volume(out),
      2 * ((3.5 * c * c) / 2 - (1 - Math.PI / 4) * never),
    );
  });

  // One side slanting out at 45 degrees: the chamfer ends on it, further along
  // than the edge does.
  it("runs on to a side that slants away at its end", () => {
    const r = 0.1;
    const c = 0.2;
    const slab = occ.makeExtrude(
      new Float64Array([0, 0, 3, 0, 4, 1, 4, 2, 0, 2]),
      [],
      0,
      0,
      1,
    );
    const body = occ.filletShape(slab, pick([edge([0, 0, 0], [0, 0, 1])]), r);
    const out = occ.chamferShape(body, pick([front]), c, null);
    const never = r * r * c - r ** 3 / 3;
    // Along the front (3 + d at depth d) and up the left side (2), less the
    // square they share.
    near(
      volume(body) - volume(out),
      (5 * c * c) / 2 + c ** 3 / 6 - c ** 3 / 3 - (1 - Math.PI / 4) * never,
    );
  });

  // The legs scale the depth: `onFace` in from the edge, `onWall` down it.
  it.each([
    ["on the face", [0, 0, 1], 0.2, 0.3],
    ["on the wall", [0, 0, -1], 0.3, 0.2],
  ])("keeps two distances apart, the first %s", (_, dir, onFace, onWall) => {
    const r = 0.1;
    const body = rounded(plate, cornersOf(plate), r);
    const top = dir[2] > 0;
    // The pick's direction runs along the first face's boundary.
    const along = top ? [1, 0, 0] : [-1, 0, 0];
    const out = occ.chamferShape(
      body,
      pick([edge([1.4, 0, 1], [1.6, 0, 1], along)]),
      top ? onFace : onWall,
      null,
      false,
      top ? onWall : onFace,
    );
    near(
      volume(body) - volume(out),
      (taken(3, 2, 4, r, onFace) * onWall) / onFace,
    );
  });

  it("comes out whole: closed when meshed, and usable by the next step", () => {
    for (const [body, at] of [
      [rounded(plate, cornersOf(plate), 0.1), front],
      [pocketed(0.1), floorEdge],
    ]) {
      const out = occ.chamferShape(body, pick([at]), 0.2, null);
      const own = volume(out);
      expect(openEdges(occ.tessellate(out, 0.01, 0.2)), "open edges").toBe(0);
      const text = occ.shapeToBrep(out);
      // Halves across a corner's point and along a mitre.
      const half = (op) =>
        volume(
          boolean(
            op,
            occ.shapeFromBrep(text),
            occ.makeBox(-1, -1, -1, 0.1, 5, 5),
          ),
        );
      const parts = half("difference") + half("intersection");
      expect(Math.abs(parts - own), "halves against the whole").toBeLessThan(
        1e-6,
      );
      const far = boolean(
        "union",
        occ.shapeFromBrep(text),
        occ.makeBox(9, 9, 9, 10, 10, 10),
      );
      expect(Math.abs(volume(far) - own - 1)).toBeLessThan(1e-6);
    }
  });

  it("is refused when it would leave none of the face", () => {
    const body = rounded(plate, cornersOf(plate), 0.1);
    expect(() => occ.chamferShape(body, pick([front]), 1.05, null)).toThrow(
      /smaller distance/,
    );
  });

  it("is refused in a pocket where something stands in its way", () => {
    const body = boolean(
      "union",
      pocketed(0.1),
      occ.makeBox(1.4, 0.7, 0.3, 1.6, 0.9, 0.7),
    );
    expect(() => occ.chamferShape(body, pick([floorEdge]), 0.2, null)).toThrow(
      /smaller distance/,
    );
  });
});
