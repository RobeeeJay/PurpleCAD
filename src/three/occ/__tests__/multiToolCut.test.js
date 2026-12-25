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

// OCC's fuse can lose a body without a word: an arm cuff joined to the
// cylinder that had cut it came back empty, and the rest of the join went on
// without either.  A body turned inside out does the same to a box it overlaps.
describe("a union that loses one of its bodies", () => {
  // A box from x - 1 to x + 1, sewn from triangles; `open` leaves a side off.
  const sewnBox = (x, open) => {
    const positions = [];
    for (const z of [-1, 1])
      for (const y of [-1, 1])
        for (const side of [-1, 1]) positions.push(x + side, y, z);
    const indices = [
      [0, 2, 3, 1],
      ...(open ? [] : [[4, 5, 7, 6]]),
      [0, 1, 5, 4],
      [2, 6, 7, 3],
      [0, 4, 6, 2],
      [1, 3, 7, 5],
    ].flatMap(([a, b, c, d]) => [a, b, c, a, c, d]);
    return occ.makeSolidFromMesh(
      new Float64Array(positions),
      new Uint32Array(indices),
      true,
      false,
    );
  };
  const box = () => occ.makeBox(0, -1, -1, 3, 2, 2);

  it("is refused rather than returned", () => {
    // The last line of the text is the whole shape, "+1": turned round.
    const inside = occ
      .shapeToBrep(sewnBox(0, false))
      .replace(/\+(\d+ \d+\s*)$/, "-$1");
    expect(occ.shapeVolume(occ.shapeFromBrep(inside))).toBeCloseTo(-8, 6);
    for (const order of [(a) => a, (a) => a.reverse()]) {
      const id = occ.booleanOp(
        order([occ.shapeFromBrep(inside), box()]),
        "union",
      );
      expect(id, id && `volume ${occ.shapeVolume(id, 1e-9)} of 27`).toBe(0);
    }
  });

  // The Boolean and Extrude tools go ahead with an imported mesh that isn't
  // closed and warn that the result may have holes; what is missing from it
  // says nothing about a body lost.
  it("is let through when one of them is open", () => {
    for (const order of [(a) => a, (a) => a.reverse()])
      expect(occ.booleanOp(order([sewnBox(0, true), box()]), "union")).not.toBe(
        0,
      );
  });

  it("isn't mistaken for one of bodies that overlap, or are apart", () => {
    const whole = (x) =>
      occ.shapeVolume(occ.booleanOp([sewnBox(x, false), box()], "union"), 1e-9);
    expect(whole(1)).toBeCloseTo(27, 6);
    expect(whole(9)).toBeCloseTo(35, 6);
    // Far apart too.  The check first used OCC's plain volume integral, which
    // reads some imported bodies wrong by more the farther off they are, and
    // refused good unions of them; no shape made here is one of those.
    const ball = () => occ.makeTorus(3, 1);
    const torus = 2 * Math.PI ** 2 * 3;
    for (const x of [50, 500, 5000]) {
      const far = occ.transformShape(ball(), x, x, 0, 0.3, 0.2, 0);
      const both = occ.booleanOp([ball(), far], "union");
      expect(both, `${x} away`).not.toBe(0);
      const solids = occ.shapeSolids(both);
      const sum = solids.reduce((a, s) => a + occ.shapeVolume(s, 1e-9), 0);
      expect(sum, `${x} away`).toBeCloseTo(2 * torus, 4);
    }
  });
});
