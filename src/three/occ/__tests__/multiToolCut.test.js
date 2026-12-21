// A difference of several tools used to cut them one at a time, and every
// pass re-intersected the whole body.  On a curved body that is most of a
// cut's cost: a Fusion flag cut by the 26 regions of a traced graphic spent
// 11-12 s per region, 310 s in all, where one cut with all 26 as tools took
// 19 s and left the same volume.  A body of many faces shows the same thing
// in a fraction of a second.
import { describe, it, expect, beforeAll } from "vitest";
import { createRequire } from "module";
import { ensureOcc } from "../init.js";

const occ = createRequire(import.meta.url)(
  "../../../../native/occ-addon/build/Release/occ_addon.node",
);

beforeAll(async () => {
  await ensureOcc();
}, 60000);

// A unit sphere of flat triangles, sewn: one face per triangle.
function facetedSphere(rings, segments) {
  const positions = [];
  const indices = [];
  for (let i = 0; i <= rings; i++) {
    const phi = (Math.PI * i) / rings;
    for (let j = 0; j < segments; j++) {
      const theta = (2 * Math.PI * j) / segments;
      positions.push(
        Math.sin(phi) * Math.cos(theta),
        Math.cos(phi),
        Math.sin(phi) * Math.sin(theta),
      );
    }
  }
  const at = (i, j) => i * segments + (j % segments);
  for (let i = 0; i < rings; i++)
    for (let j = 0; j < segments; j++) {
      if (i > 0) indices.push(at(i, j), at(i, j + 1), at(i + 1, j));
      if (i < rings - 1)
        indices.push(at(i, j + 1), at(i + 1, j + 1), at(i + 1, j));
    }
  return occ.makeSolidFromMesh(
    new Float64Array(positions),
    new Uint32Array(indices),
    true,
    false,
  );
}

const volume = (id) => Math.abs(occ.shapeVolume(id, 1e-7));

describe("a difference of several tools", () => {
  it("cuts them all in one pass, not one pass per tool, and removes the same", () => {
    const body = facetedSphere(40, 60);
    // Sixteen small boxes biting into the surface around the equator.
    const tools = Array.from({ length: 16 }, (_, k) => {
      const a = (2 * Math.PI * k) / 16;
      const [x, z] = [Math.cos(a), Math.sin(a)];
      return occ.makeBox(x - 0.05, -0.05, z - 0.05, x + 0.05, 0.05, z + 0.05);
    });
    const ids = [];
    try {
      const timed = (f) => {
        const t = performance.now();
        const id = f();
        ids.push(id);
        return { id, ms: performance.now() - t };
      };
      const one = timed(() => occ.booleanOp([body, tools[0]], "difference"));
      const all = timed(() => occ.booleanOp([body, ...tools], "difference"));
      // The same cut, a tool at a time, as it used to be done.
      let chained = body;
      for (const tool of tools) {
        chained = occ.booleanOp([chained, tool], "difference");
        ids.push(chained);
      }
      expect(
        Math.abs(volume(all.id) - volume(chained)),
        `one pass ${volume(all.id)}, a tool at a time ${volume(chained)}`,
      ).toBeLessThan(1e-9);
      expect(volume(body) - volume(all.id)).toBeGreaterThan(0.001);
      // One tool at a time made this about 16 times the single cut.
      expect(
        all.ms,
        `16 tools took ${all.ms.toFixed(0)} ms, 1 tool ${one.ms.toFixed(0)} ms`,
      ).toBeLessThan(5 * one.ms);
    } finally {
      for (const id of [body, ...tools, ...ids]) if (id) occ.releaseShape(id);
    }
  }, 60000);
});
