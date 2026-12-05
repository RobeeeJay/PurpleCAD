// Which edges a fillet or chamfer takes, and the body it takes them on.  Both bit the
// Fusion medal's Fillet3: two edges between the same pair of vertices were one
// edge to the picker, and the union had left a face going more than a full
// turn round its cylinder, so the rim's fillet failed -- and a retry built the
// rest without it, a partial fillet passed off as the whole one.

import { describe, it, expect, beforeAll } from "vitest";
import { createRequire } from "module";
import { ensureOcc } from "../init.js";

const occ = createRequire(import.meta.url)(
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
