// A full round replaces the flat top of a wall with a half-round of half the
// wall's width.  OCC's fillet can't build it (it has to leave some of every
// face), so it is a cut and a fuse of our own, and these check it against
// volumes worked out by hand: per unit length of wall it removes the square
// r x 2r above the round's axis less the half-disc, r^2 (2 - pi/2), so a wall
// whose middle line is L long loses r^2 (2 - pi/2) L.

import { describe, it, expect, beforeAll } from "vitest";
import { createRequire } from "module";
import { ensureOcc } from "../init.js";
import { ops, buildItemShapeLocal } from "../../occOps.js";

const occ = createRequire(import.meta.url)(
  "../../../../native/occ-addon/build/Release/occ_addon.node",
);
beforeAll(async () => {
  await ensureOcc();
}, 60000);

// Scene units: 1 = 10 mm.  Walls 2 mm wide, so the round's radius is 1 mm.
const R = 0.1;
const perLength = R * R * (2 - Math.PI / 2);
const top = (y) => ({
  edges: [],
  faces: [{ nx: 0, ny: 1, nz: 0, cx: 0, cy: y, cz: 0 }],
});
// The four upright edges of a box `h` either side of the axis.
const uprights = (h, y0, y1) => ({
  edges: [
    [1, 1],
    [1, -1],
    [-1, 1],
    [-1, -1],
  ].map(([x, z]) => ({
    ax: x * h,
    ay: y0,
    az: z * h,
    bx: x * h,
    by: y1,
    bz: z * h,
  })),
  faces: [],
});

// A ring wall 2 mm thick, 7 to 9 mm from the axis, its top at y = 1.
const ring = () =>
  occ.booleanOp(
    [occ.makeCylinder(0, 0.9, 1), occ.makeCylinder(-0.5, 0.7, 2)],
    "difference",
  );
// A square wall with rounded corners: outside 20 mm with 3 mm corners,
// inside 16 mm with 1 mm corners, so the corners share their centres.
const roundedSquare = (innerCorner = 0.1) =>
  occ.booleanOp(
    [
      occ.filletShape(occ.makeBox(-1, 0, -1, 1, 1, 1), uprights(1, 0, 1), 0.3),
      occ.filletShape(
        occ.makeBox(-0.8, -0.5, -0.8, 0.8, 1.5, 0.8),
        uprights(0.8, -0.5, 1.5),
        innerCorner,
      ),
    ],
    "difference",
  );

const removed = (before, after) =>
  occ.shapeVolume(before) - occ.shapeVolume(after);

// Every edge of a closed mesh is shared by exactly two triangles.
function openEdges(id) {
  const { positions: p, indices } = occ.tessellate(id, 0.01);
  const key = (i) =>
    [p[3 * i], p[3 * i + 1], p[3 * i + 2]].map((v) => v.toFixed(6)).join();
  const count = new Map();
  for (let t = 0; t < indices.length; t += 3)
    for (let k = 0; k < 3; k++) {
      const [a, b] = [key(indices[t + k]), key(indices[t + ((k + 1) % 3)])];
      const e = a < b ? a + "|" + b : b + "|" + a;
      count.set(e, (count.get(e) ?? 0) + 1);
    }
  return [...count.values()].filter((n) => n !== 2).length;
}

describe("fullRoundFaces", () => {
  // The ring's round is tangent to a concave wall all the way round.  Cut in
  // one go, OCC left that wall's corner standing (11.8 of 21.6 mm3 removed)
  // and called the result valid; this is the case that would show it again.
  it("rounds the top of a ring wall off, to its exact volume", () => {
    const body = ring();
    const id = occ.fullRoundFaces(body, top(1), 0);
    const want = perLength * 2 * Math.PI * 0.8;
    const got = removed(body, id);
    expect(
      Math.abs(got - want) / want,
      `removed ${got * 1000} mm3, worked out ${want * 1000}`,
    ).toBeLessThan(1e-5);
    expect(openEdges(id), "open mesh edges").toBe(0);
  });

  it("rounds a square wall with rounded corners off the same way", () => {
    const body = roundedSquare();
    const id = occ.fullRoundFaces(body, top(1), 0);
    // The middle line: four 14 mm straights and a 2 mm-radius circle.
    const want = perLength * (4 * 1.4 + 2 * Math.PI * 0.2);
    const got = removed(body, id);
    expect(
      Math.abs(got - want) / want,
      `removed ${got * 1000} mm3, worked out ${want * 1000}`,
    ).toBeLessThan(1e-5);
    expect(openEdges(id), "open mesh edges").toBe(0);
  });

  // Half the width is the only radius a full round has, so a Fusion fillet
  // of these faces at any other radius is some other fillet.
  it("takes the radius from the width, and refuses any other", () => {
    expect(() => occ.fullRoundFaces(ring(), top(1), 0.05)).toThrow(
      "A full round of these faces has radius 1 mm (half their width), not 0.5 mm.",
    );
    expect(occ.fullRoundFaces(ring(), top(1), R)).toBeGreaterThan(0);
  });

  it("refuses a wall that narrows, saying how wide it runs", () => {
    expect(() => occ.fullRoundFaces(roundedSquare(0.2), top(1), 0)).toThrow(
      /one width all the way; these run from 2 to 2\.4\d* mm/,
    );
  });

  it("refuses faces that don't go all the way round, or aren't flat", () => {
    const box = occ.makeBox(-1, 0, -1, 1, 1, 1);
    expect(() => occ.fullRoundFaces(box, top(1), 0)).toThrow(
      /all the way round a wall/,
    );
    const side = {
      edges: [],
      faces: [{ nx: 0, ny: 0, nz: 1, cx: 0, cy: 0.5, cz: 0.9 }],
    };
    expect(() => occ.fullRoundFaces(ring(), side, 0)).toThrow(/flat wall top/);
  });
});

// A cup: a 2 mm wall, 7 to 9 mm out, standing on a floor, as a Boolean item.
async function cup(scale = { x: 1, y: 1, z: 1 }) {
  const O = { x: 0, y: 0, z: 0 };
  const S = { x: 1, y: 1, z: 1 };
  const outer = {
    id: 1,
    type: "cylinder",
    position: O,
    rotation: O,
    scale: { x: 0.9, y: 0.9, z: 0.9 },
  };
  const inner = {
    id: 2,
    type: "cylinder",
    position: { x: 0, y: 0.5, z: 0 },
    rotation: O,
    scale: { x: 0.7, y: 0.7, z: 0.7 },
  };
  const allItems = [outer, inner];
  const r = await ops.performCsg({
    selectedItems: allItems,
    allItems,
    operation: "difference",
    printPrecision: 0.05,
  });
  const item = {
    id: 3,
    type: "csg",
    position: r.position,
    rotation: O,
    scale: { ...S, ...scale },
    geometryData: r.geometryData,
    regenerator: {
      kind: "boolean",
      op: "difference",
      inputIds: [1, 2],
      originalCenter: r.position,
      regeneratedAt: 0.05,
    },
  };
  return { item, allItems: [...allItems, item] };
}

describe("a full-round fillet step", () => {
  // The cup's top is 0.9 above its centre, and further when it is stretched
  // upright: the rebuild has to apply the source's scale before the round
  // looks for its faces.
  for (const [name, scale, topY] of [
    ["", { x: 1, y: 1, z: 1 }, 0.9],
    [", stretched upright", { x: 1, y: 1.5, z: 1 }, 1.35],
  ])
    it(`rebuilds from its recipe to the exact volume${name}`, async () => {
      const { item, allItems } = await cup(scale);
      const regenerator = {
        kind: "chamfer",
        source: item,
        subGeo: top(topY),
        amount: 0,
        segments: 3,
        fullRound: true,
      };
      const before = buildItemShapeLocal(item, allItems, 0.05);
      const after = buildItemShapeLocal(
        { id: 4, type: "csg", position: item.position, regenerator },
        allItems,
        0.05,
      );
      const want = perLength * 2 * Math.PI * 0.8;
      const got = removed(before, after);
      expect(
        Math.abs(got - want) / want,
        `removed ${got * 1000} mm3, worked out ${want * 1000}`,
      ).toBeLessThan(1e-5);

      // The tool's path, which also meshes the result.
      const r = await ops.chamferOrFilletItem({
        source: item,
        subGeo: top(topY),
        amount: 0,
        segments: 3,
        fullRound: true,
        allItems,
        printPrecision: 0.05,
      });
      expect(r.geometryData.positions.length).toBeGreaterThan(0);
    }, 60000);
});
