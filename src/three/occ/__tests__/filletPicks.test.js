// Which edges a fillet or chamfer takes, and the body it takes them on.  Both bit the
// Fusion medal's Fillet3: two edges between the same pair of vertices were one
// edge to the picker, and the union had left a face going more than a full
// turn round its cylinder, so the rim's fillet failed -- and a retry built the
// rest without it, a partial fillet passed off as the whole one.

import { describe, it, expect, beforeAll } from "vitest";
import { createRequire } from "module";
import { ensureOcc } from "../init.js";
import { windLoopForOcc } from "../../sceneObjects/polygonUtil.js";

const occ = createRequire(import.meta.url)(
  process.env.OCC_ADDON ??
    "../../../../native/occ-addon/build/Release/occ_addon.node",
);
beforeAll(async () => {
  await ensureOcc();
}, 60000);

const removed = (before, after) =>
  occ.shapeVolume(before, 1e-7) - occ.shapeVolume(after, 1e-7);
// Per unit length, a fillet of radius r on a right-angled edge removes the
// square r x r less the quarter disc.
const perLength = (r) => r * r * (1 - Math.PI / 4);

describe("fillet picks", () => {
  // Half a cylinder of radius 1, height 1: its top face is a semicircle and
  // the diameter, two edges between the same two vertices.
  const halfCylinder = () =>
    occ.booleanOp(
      [occ.makeCylinder(0, 1, 1), occ.makeBox(-2, -1, -2, 0, 2, 2)],
      "difference",
    );
  // The arc by its start and middle, as the Fusion import records a curve;
  // the line by its two ends.
  const arc = { ax: 0, ay: 1, az: -1, bx: 1, by: 1, bz: 0 };
  const line = { ax: 0, ay: 1, az: -1, bx: 0, by: 1, bz: 1 };
  const r = 0.1;
  const fillet = (edges) => {
    const body = halfCylinder();
    return removed(body, occ.filletShape(body, { edges, faces: [] }, r));
  };

  // The picker used to tell edges apart by their end vertices alone, so the
  // second of the two was dropped as a duplicate of the first.
  it("takes both of two edges that share their end vertices", () => {
    const both = fillet([arc, line]);
    const arcAlone = fillet([arc]);
    const lineAlone = fillet([line]);
    expect(
      both,
      `both ${both}, arc ${arcAlone}, line ${lineAlone}`,
    ).toBeGreaterThan(arcAlone + 0.5 * lineAlone);
  });

  // When two edges both pass through a pick's points, the one whose middle
  // fits the pick is taken: the diameter for its two ends, not the arc.
  it("takes the straight edge for a pick of its two ends, not the arc", () => {
    const lineAlone = fillet([line]);
    // 2 units of right-angled edge; its ends meet the arc, so allow 15%.
    expect(Math.abs(lineAlone / (perLength(r) * 2) - 1)).toBeLessThan(0.15);
    // The arc is pi long, so taking it instead removes half as much again.
    expect(lineAlone).toBeLessThan(fillet([arc]) * 0.8);
  });
});

describe("a pick of one point on a rim", () => {
  // A vase's rim bevel picks the inner rim by one point (both ends of the
  // pick the same).  Where that point is the vertex the bore's seam runs up
  // to, it lies on the seam as well as the rim; preferring the edge whose
  // middle is nearest the pick took the seam alone, and the bevel failed.
  // Round the rim at four points, one of them on the seam: every one must
  // bevel the whole rim.
  it("bevels the rim wherever on it the point is", () => {
    const d = 0.1;
    // (d^2 / 2) of section, its centroid d / 3 out from the bore's 0.7.
    const want = ((d * d) / 2) * 2 * Math.PI * (0.7 + d / 3);
    for (const angle of [0, Math.PI / 2, Math.PI, (3 * Math.PI) / 2]) {
      const ring = occ.booleanOp(
        [occ.makeCylinder(0, 1, 1), occ.makeCylinder(-1, 0.7, 3)],
        "difference",
      );
      const [x, z] = [0.7 * Math.cos(angle), 0.7 * Math.sin(angle)];
      const pick = { ax: x, ay: 1, az: z, bx: x, by: 1, bz: z };
      const out = occ.chamferShape(ring, { edges: [pick], faces: [] }, d, null);
      const got = removed(ring, out);
      expect(
        Math.abs(got - want) / want,
        `at ${angle.toFixed(2)} rad: removed ${got * 1000} mm3, worked out ${want * 1000}`,
      ).toBeLessThan(0.01);
    }
  });
});

describe("a union's faces", () => {
  // Disc and hook extruded as one profile, the long arc running round
  // through 2 pi, then a ring wall joined on top: the medal's pattern.
  // Unified, the disc's wall (open at the hook) and the ring's (all the way
  // round) make one face going more than a full turn round the cylinder, and
  // the union keeps them apart (UnifyWithinATurn).  This body doesn't
  // reproduce the medal's failure -- its rim fillets with or without that --
  // so what it checks is that the faces kept apart still make a body whose
  // rim fillets to the worked-out volume; the medal itself, in a private
  // dump, is what fails without it (executeFusionPlan.test.js).
  const run = (start, count, r) => {
    const q = new Float64Array(11);
    [q[0], q[1], q[2], q[5]] = [start, count, 1, r];
    return q;
  };
  const circle = (r, n, cw) =>
    new Float64Array(
      Array.from({ length: n }, (_, k) => {
        const a = ((cw ? -1 : 1) * 2 * Math.PI * k) / n;
        return [r * Math.cos(a), r * Math.sin(a)];
      }).flat(),
    );
  it("kept within a turn still make a body whose rim fillets", () => {
    const R = 3;
    const half = 0.55;
    const legY = Math.sqrt(R * R - half * half);
    const a0 = Math.atan2(legY, -half);
    const a1 = Math.atan2(legY, half) + 2 * Math.PI;
    const K = 64;
    const pts = [half, legY, half, 3.6, -half, 3.6, -half, legY];
    for (let k = 1; k < K; k++) {
      const a = a0 + ((a1 - a0) * k) / K;
      pts.push(R * Math.cos(a), R * Math.sin(a));
    }
    const discHook = occ.makeExtrude(
      new Float64Array(pts),
      [],
      0,
      0,
      0.15,
      run(3, K, R),
    );
    const wall = occ.transformShape(
      occ.makeExtrude(
        circle(R, 64, false),
        [circle(2.1, 64, true)],
        0,
        0,
        0.45,
        run(0, 64, R),
        [run(0, 64, 2.1)],
      ),
      0,
      0,
      0.15,
      0,
      0,
      0,
    );
    const body = occ.booleanOp([discHook, wall], "union");
    // The disc's bottom rim, from the hook's left leg the long way round to
    // its right leg: its start, and its middle.
    const rim = { ax: -half, ay: legY, az: 0, bx: 0, by: -R, bz: 0 };
    const rr = 0.04;
    const out = occ.filletShape(body, { edges: [rim], faces: [] }, rr);
    const length = R * (a1 - a0);
    // A convex circular edge: the removed corner's centroid sits 0.2234 r in
    // from the wall, so it sweeps a slightly smaller circle.
    const want = perLength(rr) * length * (1 - (0.2234 * rr) / R);
    const got = removed(body, out);
    expect(
      Math.abs(got - want) / want,
      `removed ${got * 1000} mm3, worked out ${want * 1000}`,
    ).toBeLessThan(0.01);
  });
});

// Merging a union's faces broke a round centred on the mirror plane: its two
// halves turn opposite ways about their axis, and one came out inside out by
// measure.  It drew right, so only what builds on the body noticed.
describe("half a part joined to its mirror image", () => {
  it.each([0, 0.4, 1.176, 2, 3, 4.3, 5.5])(
    "is twice the half, whichever way round its bore starts (%f rad)",
    (turn) => {
      const bore = occ.transformShape(
        occ.makeCylinder(-2, 2, 4),
        0,
        0,
        0,
        Math.PI / 2,
        turn,
        0,
      );
      const half = occ.booleanOp(
        [occ.makeBox(-6, -6, -0.5, 0, 6, 0.5), bore],
        "difference",
      );
      const whole = occ.booleanOp(
        [half, occ.mirrorShape(half, 0, 0, 0, 1, 0, 0)],
        "union",
      );
      expect(occ.shapeVolume(half)).toBeCloseTo(72 - 2 * Math.PI, 6);
      expect(occ.shapeVolume(whole)).toBeCloseTo(144 - 4 * Math.PI, 6);
    },
  );
});

// A distance-and-angle chamfer measures its distance on one of the edge's two
// faces and its angle from that face, so the other face takes d tan(angle).
// Which face is the one whose boundary runs along the edge the way the pick's
// `dir` points at its point b, as Fusion chooses it (fusionImport/README.md).
describe("an angle chamfer's distance face", () => {
  const d = 0.05;
  const angle = Math.PI / 3;
  const long = d * Math.tan(angle);

  // A block 0.3 tall with a bore of radius 0.4 along y; the rim is the circle
  // where the bore meets the top.  The removed ring's cross-section is a
  // right triangle with legs a across the top and h down the bore, so by
  // Pappus it takes pi a h (r + a / 3): which leg is d changes the volume.
  const r = 0.4;
  const bored = () =>
    occ.booleanOp(
      [occ.makeBox(-1, 0, -1, 1, 0.3, 1), occ.makeCylinder(-0.1, r, 0.6)],
      "difference",
    );
  const ring = (a, h) => Math.PI * a * h * (r + a / 3);
  // The pick starts at (r, 0.3, 0); b is a point further round, and dir the
  // rim's direction there, counterclockwise about +y or clockwise.
  const rim = (b, ccw) => {
    const [x, z] = b;
    const s = ccw ? 1 : -1;
    const body = bored();
    const edge = {
      ax: r,
      ay: 0.3,
      az: 0,
      bx: x,
      by: 0.3,
      bz: z,
      dir: [(s * z) / r, 0, (-s * x) / r],
    };
    return removed(
      body,
      occ.chamferShape(body, { edges: [edge], faces: [] }, d, angle),
    );
  };

  it("takes the distance down the bore when the rim runs counterclockwise about it", () => {
    const want = ring(long, d);
    for (const b of [
      [-r, 0],
      [0, r],
    ]) {
      const got = rim(b, true);
      expect(got, `b at ${b}: removed ${got}, want ${want}`).toBeCloseTo(
        want,
        7,
      );
    }
  });

  it("takes the distance across the top when the rim runs clockwise", () => {
    const want = ring(d, long);
    for (const b of [
      [-r, 0],
      [0, -r],
    ]) {
      const got = rim(b, false);
      expect(got, `b at ${b}: removed ${got}, want ${want}`).toBeCloseTo(
        want,
        7,
      );
    }
  });

  // A unit cube's edge along x where its top (y = 1) meets its front (z = 1).
  // Running +x, the top's boundary runs with it, so the distance is on the
  // top.  The removed triangle's volume can't tell its legs apart; a slab
  // eps thick under the top can, since there the cut is the top's leg wide:
  // it takes a (eps - eps^2 / 2h).
  it("takes the distance on the top for a box edge running along +x, and on the front against it", () => {
    const eps = 0.01;
    const inSlab = (dirX) => {
      const body = occ.makeBox(0, 0, 0, 1, 1, 1);
      const edge = {
        ax: 0,
        ay: 1,
        az: 1,
        bx: 1,
        by: 1,
        bz: 1,
        dir: [dirX, 0, 0],
      };
      const cut = occ.chamferShape(
        body,
        { edges: [edge], faces: [] },
        d,
        angle,
      );
      const slab = () => occ.makeBox(-1, 1 - eps, -1, 2, 2, 2);
      return removed(
        occ.booleanOp([body, slab()], "intersection"),
        occ.booleanOp([cut, slab()], "intersection"),
      );
    };
    const slab = (a, h) => a * (eps - (eps * eps) / (2 * h));
    const along = inSlab(1);
    const against = inSlab(-1);
    expect(along, `along +x: ${along}`).toBeCloseTo(slab(d, long), 8);
    expect(against, `against: ${against}`).toBeCloseTo(slab(long, d), 8);
  });
});

describe("face picks a Fusion import makes", () => {
  // A 2 x 2 x 2 block; the picks are on its top face, or the depth of a
  // Fusion emboss (0.0375 units) above it, where the import built no relief.
  const block = () => occ.makeBox(-1, -1, -1, 1, 1, 1);
  const top = (z, onFace) => ({
    edges: [],
    faces: [{ nx: 0, ny: 0, nz: 1, cx: 0.3, cy: 0.2, cz: z, onFace }],
  });
  const r = 0.1;

  it("rounds the rim of the face a pick lies on", () => {
    const body = block();
    const out = occ.filletShape(body, top(1, true), r);
    const cut = removed(body, out);
    // Four 2-unit edges, less a little where they meet at the corners.
    expect(
      Math.abs(cut / (perLength(r) * 8) - 1),
      `removed ${cut}`,
    ).toBeLessThan(0.05);
  });

  // A pick no face lies under used to take the nearest face however far, and
  // a Fusion fillet on an emboss the import never built rounded the rims of
  // the wall beside it without a word.
  it("refuses a pick that lies on no face, for a fillet and a chamfer", () => {
    expect(occ.filletShape(block(), top(1.0375, true), r)).toBe(0);
    expect(occ.chamferShape(block(), top(1.0375, true), r, null)).toBe(0);
  });

  // A click in the app is a hit point, and still takes the nearest face.
  it("still takes the nearest face for a pick not marked onFace", () => {
    const body = block();
    const out = occ.filletShape(body, top(1.0375, false), r);
    expect(out, "the fillet was refused").not.toBe(0);
    expect(removed(body, out)).toBeGreaterThan(perLength(r) * 4);
  });
});

// Fusion names an edge by its start and its middle, not its two ends, so the
// pick is matched by both points lying on the edge.  That test is loose (0.05
// units) for points read off a mesh, and on a tape dispenser it took the
// edge at the foot of a 0.0375-unit emboss along with the top edge the pick
// was on: the fillet rounded the top and filled the foot.
describe("an edge picked by its start and middle", () => {
  const h = 0.0375;
  const ribbed = () =>
    occ.booleanOp(
      [occ.makeBox(0, 0, 0, 4, 1, 2), occ.makeBox(0, 1, 0.5, 4, 1 + h, 1.5)],
      "union",
    );
  it("takes the edge the points lie on, not one beside it", () => {
    const body = ribbed();
    const r = 0.01;
    const edge = { ax: 0, ay: 1 + h, az: 1.5, bx: 2, by: 1 + h, bz: 1.5 };
    const out = occ.filletShape(body, { edges: [edge], faces: [] }, r);
    const cut = occ.shapeVolume(body, 1e-7) - occ.shapeVolume(out, 1e-7);
    // The top edge alone: 4 long, a square less a quarter disc across.
    const want = 4 * r * r * (1 - Math.PI / 4);
    expect(
      Math.abs(cut - want),
      `removed ${cut}, the top edge alone ${want}`,
    ).toBeLessThan(1e-9);
  });
});

// Fusion has one edge where a body here can have several, and names it by two
// points that then lie on different pieces.  The picker used to take every
// edge whose middle was within 0.05 of the straight line between them.
describe("a pick across several pieces of an edge", () => {
  const pick = (a, b) => ({
    edges: [{ ax: a[0], ay: a[1], az: a[2], bx: b[0], by: b[1], bz: b[2] }],
    faces: [],
  });

  // The front of a plate 0.08 thick is three faces, so its top edge is three
  // pieces.  The two upright edges between them have their middles 0.04 below
  // the pick, and were bevelled as well: 7% too much, and nothing said.
  it("takes the pieces of a straight edge and nothing beside them", () => {
    const front = [0, 0, 0.5, 0, 1.4, 0, 2, 0, 2, 1, 0, 1];
    const plate = occ.makeExtrude(new Float64Array(front), [], 0, 0, 0.08);
    const top = pick([0, 0, 0.08], [2, 0, 0.08]);
    const chamfer = removed(plate, occ.chamferShape(plate, top, 0.01));
    expect(chamfer, "chamfer").toBeCloseTo((2 * 0.01 * 0.01) / 2, 9);
    const fillet = removed(plate, occ.filletShape(plate, top, 0.01));
    expect(fillet, "fillet").toBeCloseTo(2 * perLength(0.01), 9);
  });

  // As deep as the front is high, a chamfer is made piece by piece, only on
  // the pieces named: with one of the three named, the rest stayed sharp.
  it("takes every piece, not only the one an end lies on", () => {
    const front = [0, 0, 0.5, 0, 1.4, 0, 2, 0, 2, 1, 0, 1];
    const plate = occ.makeExtrude(new Float64Array(front), [], 0, 0, 0.1);
    const whole = pick([0, 0, 0.1], [2, 0, 0.1]);
    const last = pick([1.4, 0, 0.1], [2, 0, 0.1]);
    const taken = (p) => removed(plate, occ.chamferShape(plate, p, 0.1));
    expect(taken(last), "its last piece alone").toBeCloseTo(0.003, 6);
    expect(taken(whole), "the whole edge").toBeCloseTo(0.01, 6);
  });

  // A quarter disc's round side in two arcs, met 1 degree short of the pick's
  // middle: 0.017 past the first arc's end, which was near enough for the
  // first to be taken for the whole of the side.
  it("takes every piece of a curve whose middle is just past the first", () => {
    const at = (deg) =>
      [Math.cos, Math.sin].map((f) => f((deg * Math.PI) / 180));
    const n = 22;
    const outline = [{ x: 0, y: 0 }];
    const add = (deg) => outline.push({ x: at(deg)[0], y: at(deg)[1] });
    for (let k = 0; k <= n; k++) add(2 * k);
    for (let k = 1; k <= n; k++) add(44 + (46 * k) / n);
    const round = { type: "arc", cx: 0, cy: 0, r: 1, count: n };
    const h = 0.1;
    const { flat, curves } = windLoopForOcc(
      outline,
      [1, 1 + n].map((start) => ({ ...round, start })),
      true,
    );
    const plate = occ.makeExtrude(flat, [], 0, 0, h, curves, []);
    const p = (deg) => [...at(deg), h];
    const taken = (picks) =>
      removed(plate, occ.chamferShape(plate, { edges: picks, faces: [] }, h));
    const whole = taken(pick(p(0), p(45)).edges);
    const both = taken([
      ...pick(p(0), p(22)).edges,
      ...pick(p(60), p(90)).edges,
    ]);
    expect(whole, `both arcs picked apart: ${both}`).toBeCloseTo(both, 9);
    // The triangle under the edge, turned a quarter of the way round.
    const want = ((h * h) / 2) * (1 - h / 3) * (Math.PI / 2);
    expect(both).toBeCloseTo(want, 7);
  });

  // A slot-shaped block, 3 x 1 x 0.4, whose rim is two half circles and two
  // straight lines running smoothly into each other.
  const at = (id, x, z) => occ.transformShape(id, x, 0, z, 0, 0, 0);
  const slot = () =>
    occ.booleanOp(
      [
        occ.makeBox(-1, 0, -0.5, 1, 0.4, 0.5),
        at(occ.makeCylinder(0, 0.5, 0.4), -1, 0),
        at(occ.makeCylinder(0, 0.5, 0.4), 1, 0),
      ],
      "union",
    );
  const hole = (x, z, r) => at(occ.makeCylinder(-1, r, 3), x, z);

  // MakeFillet runs round the whole rim from any piece of it, but refuses when
  // a hole is in its way; the ways past that refusal were given the one piece
  // picked, and stopped at the next.
  it("rounds the whole smooth rim past a hole, from any one piece", () => {
    const line = pick([-1, 0.4, 0.5], [1, 0.4, 0.5]);
    const r = 0.25;
    const whole = () => occ.filletShape(slot(), line, r);
    for (const [x, z, size] of [
      [1.35, 0, 0.14],
      [0, 0.3, 0.15],
      [0.9, 0.3, 0.15],
    ]) {
      const cut = (body) =>
        occ.booleanOp([body, hole(x, z, size)], "difference");
      const holed = cut(slot());
      const got = removed(holed, occ.filletShape(holed, line, r));
      const want = removed(holed, cut(whole()));
      expect(got, `hole of ${size} at ${x}, ${z}`).toBeCloseTo(want, 6);
    }
  });

  // A hole across a rod where the rod's face meets itself: the rim there is two
  // edges, and the pick's points one on each.  Matched to neither, it was left
  // sharp, and the same pick on the far side rounded.
  it("takes the rim of a hole drilled where a round face closes on itself", () => {
    const [R, r] = [1, 0.3];
    const rod = () => {
      const drill = occ.makeCylinder(-3, r, 6);
      const across = occ.transformShape(drill, 0, 0, 0, Math.PI / 2, 0, 0);
      return occ.booleanOp([occ.makeCylinder(-2, R, 4), across], "difference");
    };
    const rim = (side, degrees) => {
      const [a, b] = [Math.cos, Math.sin].map(
        (f) => r * f((degrees * Math.PI) / 180),
      );
      return [b, a, side * Math.sqrt(R * R - b * b)];
    };
    const taken = (side, from, to) => {
      const body = rod();
      const picked = pick(rim(side, from), rim(side, to));
      const got = occ.filletShape(body, picked, 0.05);
      return got ? removed(body, got) : 0;
    };
    const plain = taken(-1, 60, 290);
    expect(plain).toBeGreaterThan(2 * Math.PI * r * perLength(0.05));
    for (const side of [1, -1])
      for (const [from, to] of [
        [60, 290],
        [30, 210],
        [120, 300],
      ])
        expect(
          taken(side, from, to),
          `side ${side}, points at ${from} and ${to} degrees`,
        ).toBeCloseTo(plain, 6);
  });
});
