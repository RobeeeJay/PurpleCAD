// A face narrower than its outline's chords are accurate: the two sides, drawn
// as chords, cross, and the mesher leaves out what it can't fill without a
// word.  The body drew with holes, and a sound fillet that left such a strip
// was refused as broken.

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

// Edges used by only one triangle, after joining coincident corners.
function openEdges({ positions, indices }) {
  const ids = new Map();
  const corner = [];
  for (let i = 0; i < positions.length; i += 3) {
    const key = [0, 1, 2].map((k) => Math.round(positions[i + k] * 1e5)).join();
    if (!ids.has(key)) ids.set(key, ids.size);
    corner.push(ids.get(key));
  }
  const uses = new Map();
  for (let t = 0; t < indices.length; t += 3)
    for (let j = 0; j < 3; j++) {
      const a = corner[indices[t + j]];
      const b = corner[indices[t + ((j + 1) % 3)]];
      if (a === b) continue;
      const key = `${Math.min(a, b)},${Math.max(a, b)}`;
      uses.set(key, (uses.get(key) ?? 0) + 1);
    }
  return [...uses.values()].filter((n) => n === 1).length;
}

describe("a ring with its hole off centre", () => {
  it("is drawn closed however thin its wall gets", () => {
    const gaps = [];
    for (const thin of [0.002, 0.001, 0.0005])
      for (const radius of [1, 3])
        for (const share of [0.6, 0.9, 0.98])
          for (const deviation of [0.2, 0.1, 0.05]) {
            const inner = radius * share;
            const hole = occ.transformShape(
              occ.makeCylinder(-1, inner, 3),
              radius - inner - thin,
              0,
              0,
              0,
              0,
              0,
            );
            const ring = occ.booleanOp(
              [occ.makeCylinder(0, radius, 1), hole],
              "difference",
            );
            const open = openEdges(occ.tessellate(ring, deviation));
            if (open)
              gaps.push(
                `${open} at ${thin}, ${radius}, ${share}, ${deviation}`,
              );
          }
    expect(gaps, `open edges: ${gaps.join("; ")}`).toEqual([]);
  });
});
