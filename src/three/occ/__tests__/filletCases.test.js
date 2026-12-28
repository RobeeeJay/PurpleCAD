// The small bodies PurpleCADRuleProbe fillets in Fusion, built here from the
// same file.  A block built wrong, or a pick beside the edge it means, would
// read as a rule of Fusion's, so both are checked before Fusion sees them.

import { describe, it, expect, beforeAll } from "vitest";
import { readFileSync } from "fs";
import { createRequire } from "module";
import { ensureOcc } from "../init.js";

const occ = createRequire(import.meta.url)(
  "../../../../native/occ-addon/build/Release/occ_addon.node",
);
const { blocks } = JSON.parse(
  readFileSync(
    new URL(
      "../../../../tools/fusion-probe/PurpleCADRuleProbe/fillet-cases.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
beforeAll(async () => {
  await ensureOcc();
}, 60000);

const RAD = Math.PI / 180;
const AXES = { x: [1, 0, 0], y: [0, 1, 0], z: [0, 0, 1] };
const degrees = (v, angle) =>
  v === "angle" ? angle : v === "-angle" ? -angle : v;

function makeCylinder([ax, ay, az], [bx, by, bz], r) {
  const d = [bx - ax, by - ay, bz - az];
  const length = Math.hypot(...d);
  let id = occ.makeCylinder(0, r / 10, length / 10);
  // Made up the y axis; turned onto the one asked for about y x d.
  if (d[0]) id = occ.rotateShapeAxis(id, 0, 0, 0, 0, 0, 1, -90 * RAD);
  if (d[2]) id = occ.rotateShapeAxis(id, 0, 0, 0, 1, 0, 0, 90 * RAD);
  return occ.transformShape(id, ax / 10, ay / 10, az / 10, 0, 0, 0);
}

function build(block, angle) {
  let body = 0;
  for (const [how, kind, a, b, extra] of block.ops) {
    let tool;
    if (kind === "cylinder") tool = makeCylinder(a, b, extra);
    else {
      tool = occ.makeBox(...a.map((v) => v / 10), ...b.map((v) => v / 10));
      if (extra)
        tool = occ.rotateShapeAxis(
          tool,
          ...extra.at.map((v) => v / 10),
          ...AXES[extra.axis],
          degrees(extra.deg, angle) * RAD,
        );
    }
    body = body
      ? occ.booleanOp([body, tool], how === "add" ? "union" : "difference")
      : tool;
  }
  return body;
}

const pick = (p) => {
  const [x, y, z] = p.map((v) => v / 10);
  return { ax: x, ay: y, az: z, bx: x, by: y, bz: z };
};
const fillet = (body, picks, r) =>
  occ.filletShape(body, { edges: picks.map(pick), faces: [] }, r / 10);
const mm3 = (id) => occ.shapeVolume(id, 1e-7) * 1000;

// A round of radius r on an edge the faces turn through `turn` at covers the
// kite between its two contacts less the disc's sector.
const worked = ({ length, sign, turn = 90 }, r, angle) => {
  const half = (degrees(turn, angle) * RAD) / 2;
  return sign * length * r * r * (Math.tan(half) - half);
};

describe("the fillet blocks Fusion is asked about", () => {
  it("have names of their own and radii their sums cover", () => {
    expect(new Set(blocks.map((b) => b.name)).size).toBe(blocks.length);
    for (const { name, sum, radii } of blocks)
      if (sum) expect(Math.min(...radii), name).toBeLessThanOrEqual(sum.upTo);
  });

  for (const block of blocks)
    for (const angle of block.angles ?? [null]) {
      const name = angle === null ? block.name : `${block.name} ${angle}`;
      it(`${name}: is one solid, and every first pick is on an edge`, () => {
        const body = build(block, angle);
        expect(occ.shapeSolids(body).length, "solids").toBe(1);
        // Too small a round to run into anything, so only a pick that misses
        // its edge, or takes a second one, can change what it takes off.
        const tiny = 0.05;
        // OCC takes no edge its faces turn less than about 6 degrees at, so
        // nothing here can try the pick; the steeper blocks share the recipe.
        if (angle !== null && angle < 6) return;
        for (const { picks } of block.stages[0])
          for (const p of picks) {
            const moved = mm3(fillet(body, [p], tiny)) - mm3(body);
            expect(Math.abs(moved), `pick ${p} moved nothing`).toBeGreaterThan(
              0,
            );
            if (block.sum && picks.length === 1) {
              const want = worked(block.sum, tiny, angle);
              expect(
                Math.abs(moved / want - 1),
                `pick ${p}: moved ${moved} mm3, worked out ${want}`,
              ).toBeLessThan(0.01);
            }
          }
      });
    }

  for (const block of blocks.filter((b) => b.sum))
    for (const angle of block.angles ?? [null])
      it(`${block.name}${angle ? ` ${angle}` : ""}: our round matches the sum worked out by hand`, () => {
        const body = build(block, angle);
        const picks = block.stages[0].flatMap((s) => s.picks);
        // At the limit itself the round takes a face whole, which is one of
        // the things being asked; below it nothing is in the way.
        const plain = block.radii.filter((r) => r < block.sum.upTo);
        for (const r of plain) {
          const moved = mm3(fillet(body, picks, r)) - mm3(body);
          const want = worked(block.sum, r, angle);
          expect(
            Math.abs(moved / want - 1),
            `radius ${r}: moved ${moved} mm3, worked out ${want}`,
          ).toBeLessThan(1e-4);
        }
      });
});
