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
import { budget } from "../../../testBudget.js";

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

// Adaptive integration: the default one misread a lofted round's result by
// 0.5 mm3 (see ShapeVolume).
const removed = (before, after) =>
  occ.shapeVolume(before, 1e-7) - occ.shapeVolume(after, 1e-7);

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

  it("refuses faces that don't go all the way round, or sit on a thin wall", () => {
    const box = occ.makeBox(-1, 0, -1, 1, 1, 1);
    expect(() => occ.fullRoundFaces(box, top(1), 0)).toThrow(
      /all the way round a wall/,
    );
    // The ring's outside face has an edge loop at each end, so it looks like
    // a 10 mm strip; its 5 mm round would bulge through the 2 mm wall.
    const side = {
      edges: [],
      faces: [{ nx: 0, ny: 0, nz: 1, cx: 0, cy: 0.5, cz: 0.9 }],
    };
    expect(() => occ.fullRoundFaces(ring(), side, 0)).toThrow(
      /at least half their width deep/,
    );
  });

  // Volume a round removes from a ring wall, by Pappus: 2 pi times the
  // integral of radius x removed height across the wall, where `surface`
  // gives the new top's height at a radius and `top` the old one's.
  const ringRemoval = (inner, outer, top, surface) => {
    let v = 0;
    const n = 200000;
    const d = (outer - inner) / n;
    for (let k = 0; k < n; k++) {
      const rho = inner + (k + 0.5) * d;
      v += rho * (top(rho) - surface(rho)) * d;
    }
    return 2 * Math.PI * v;
  };

  // The coaster holder's wall top dips into a slot; this one dips into a
  // notch across two sides of the rounded square, a 3 mm circle whose lips
  // are filleted 3 mm so the strip is smooth.  Not flat, so it is lofted.
  // The round's profile is swept square along the top, so it removes its
  // area times the length of the path its centroid follows: the top's
  // middle line, offset down (into the wall) where it bends.
  it("rounds a wall top that dips, lofted to within 1%", () => {
    const Rn = 0.3; // notch radius, centre 0.1 above the top
    const rho = 0.3; // lip fillets
    // makeCylinder stands upright; lay it along z, 1.1 up.
    const notch = occ.rotateShapeAxis(
      occ.makeCylinder(-2, Rn, 4),
      0,
      0,
      0,
      1,
      0,
      0,
      Math.PI / 2,
    );
    const placed = occ.transformShape(notch, 0, 1.1, 0, 0, 0, 0);
    const cut = occ.booleanOp([roundedSquare(), placed], "difference");
    // The lips: where the top meets the notch, across both z walls.
    const xLip = Math.sqrt(Rn * Rn - 0.01);
    const lips = {
      edges: [-1, 1].flatMap((sx) =>
        [-1, 1].map((sz) => ({
          ax: sx * xLip,
          ay: 1,
          az: sz * 0.8,
          bx: sx * xLip,
          by: 1,
          bz: sz * 1,
        })),
      ),
      faces: [],
    };
    const body = occ.filletShape(cut, lips, rho);
    const pick = {
      edges: [],
      faces: [{ nx: 0, ny: 1, nz: 0, cx: 0.9, cy: 1, cz: 0, smoothDeg: 1 }],
    };
    const id = occ.fullRoundFaces(body, pick, 0);

    // The centroid of the removed corners is r - r / (3 (2 - pi / 2)) under
    // the strip.  Over each notch the top is a lip arc, the notch arc and a
    // lip arc, each turning through phi: offset into the wall, the lip arcs
    // (convex) shrink by that and the notch arc (concave) grows.
    const d = R - R / (3 * (2 - Math.PI / 2));
    const phi = Math.atan2(Math.sqrt(0.2), 0.4);
    const span = 2 * Math.sqrt(0.2);
    const notchPath = 2 * phi * (rho - d) + 2 * phi * (Rn + d);
    const middle = 4 * 1.4 + 2 * Math.PI * 0.2;
    const want = perLength * (middle + 2 * (notchPath - span));
    const got = removed(body, id);
    expect(
      Math.abs(got - want) / want,
      `removed ${got * 1000} mm3, worked out ${want * 1000}`,
    ).toBeLessThan(0.01);
    expect(openEdges(id), "open mesh edges").toBe(0);
  }, 120000);

  // Walls that slant to the strip -- a ring whose top is part of a cone --
  // don't make the round this builds, so it is refused, not faked.
  it("refuses a strip whose walls don't stand square to it", () => {
    const tall = occ.booleanOp(
      [occ.makeCylinder(0, 0.9, 2), occ.makeCylinder(-0.5, 0.7, 3)],
      "difference",
    );
    const body = occ.booleanOp(
      [tall, occ.makeCone(0, 4, 0, 1)],
      "intersection",
    );
    const slope = Math.atan(0.25);
    const pick = {
      edges: [],
      faces: [
        {
          nx: Math.sin(slope),
          ny: Math.cos(slope),
          nz: 0,
          cx: 0.8,
          cy: 0.8,
          cz: 0,
          smoothDeg: 1,
        },
      ],
    };
    expect(() => occ.fullRoundFaces(body, pick, 0)).toThrow(
      /stand square to them/,
    );
  });

  // A flat top whose inner wall is only 0.5 mm tall above a floor: a ball
  // can't touch that wall, so that side is a quarter ellipse down to the
  // floor -- and the floor beside the wall must not be cut.  The exact flat
  // construction would cut a groove there, so a short wall sends even a flat
  // strip to the lofted one.
  it("rounds a wall that runs down into a floor without cutting the floor", () => {
    const cup = occ.booleanOp(
      [occ.makeCylinder(0, 0.9, 1), occ.makeCylinder(0.95, 0.7, 1)],
      "difference",
    );
    // Picked on the wall's top, as a click records it: a point on the axis
    // is nearer the floor.
    const onTop = {
      edges: [],
      faces: [{ nx: 0, ny: 1, nz: 0, cx: 0.8, cy: 1, cz: 0 }],
    };
    const id = occ.fullRoundFaces(cup, onTop, 0);
    // Outside: the round about (0.8, 0.9).  Inside: an ellipse about
    // (0.8, 0.95), 1 mm across and 0.5 mm tall.
    const surface = (rho) =>
      rho >= 0.8
        ? 0.9 + Math.sqrt(Math.max(0, 0.01 - (rho - 0.8) ** 2))
        : 0.95 + 0.5 * Math.sqrt(Math.max(0, 0.01 - (rho - 0.8) ** 2));
    const want = ringRemoval(0.7, 0.9, () => 1, surface);
    const got = removed(cup, id);
    expect(
      Math.abs(got - want) / want,
      `removed ${got * 1000} mm3, worked out ${want * 1000}`,
    ).toBeLessThan(0.01);
    // The floor just inside the wall, a hair under its top, is still there.
    const floorTop = occ.booleanOp(
      [id, occ.makeBox(0.5, 0.94, -0.05, 0.69, 0.949, 0.05)],
      "intersection",
    );
    expect(
      occ.shapeVolume(floorTop),
      "floor beside the wall, scene units^3",
    ).toBeCloseTo(0.19 * 0.009 * 0.1, 7);
    expect(openEdges(id), "open mesh edges").toBe(0);
  }, 120000);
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
    it(
      `rebuilds from its recipe to the exact volume${name}`,
      async () => {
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
      },
      budget(60000),
    );
});
