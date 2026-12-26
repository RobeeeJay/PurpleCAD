// Every op rebuilds its body from its whole recipe, so a timeline ran its
// first slow boolean again at every later step: importing one Fusion speaker
// did the same 7 s cut nine times in two minutes.  The addon now keeps a slow
// boolean's result, a slow loft's and a slow push/pull's, and hands a copy back when asked for
// the same one again.
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { createRequire } from "module";
import { ensureOcc } from "../init.js";

const occ = createRequire(import.meta.url)(
  "../../../../native/occ-addon/build/Release/occ_addon.node",
);

beforeAll(async () => {
  await ensureOcc();
}, 60000);
beforeEach(() => occ.clearAll());

// A torus of flat triangles, one face each: slow enough to cut to be kept.
function facetedTorus() {
  const [rings, sides] = [90, 30];
  const positions = [];
  const indices = [];
  for (let i = 0; i < rings; i++)
    for (let j = 0; j < sides; j++) {
      const u = (2 * Math.PI * i) / rings;
      const v = (2 * Math.PI * j) / sides;
      const r = 2 + 0.5 * Math.cos(v);
      positions.push(r * Math.cos(u), r * Math.sin(u), 0.5 * Math.sin(v));
      const at = (a, b) => (a % rings) * sides + (b % sides);
      indices.push(at(i, j), at(i + 1, j), at(i + 1, j + 1));
      indices.push(at(i, j), at(i + 1, j + 1), at(i, j + 1));
    }
  return occ.makeSolidFromMesh(
    new Float64Array(positions),
    new Uint32Array(indices),
    true,
    false,
  );
}

// Everything made afresh, as each op's rebuild does, so no shape id or
// address is shared between two calls.
function cutTorus(boxTop, op = "difference") {
  const torus = facetedTorus();
  const box = occ.makeBox(-3, -3, -1, 3, 3, boxTop);
  const id = occ.booleanOp([torus, box], op);
  occ.releaseShape(torus);
  occ.releaseShape(box);
  return id;
}
const meshOf = (id) => {
  const { positions, indices } = occ.tessellate(id, 0.05);
  return { positions: [...positions], indices: [...indices] };
};
const volume = (id) => occ.shapeVolume(id, 1e-7);

describe("a slow boolean asked for again", () => {
  it("comes back without being built again, and exactly the same", () => {
    const first = cutTorus(0.1);
    // Drawn and then built on, as a step's result is: neither may reach the
    // kept copy.
    const mesh = meshOf(first);
    occ.booleanOp([first, occ.makeBox(1, -1, 0, 4, 1, 1)], "difference");
    const before = occ.rememberedHits();
    const again = cutTorus(0.1);
    expect(occ.rememberedHits() - before).toBe(1);
    expect(again).not.toBe(first);
    expect(meshOf(again)).toEqual(mesh);
    expect(volume(again)).toBeCloseTo(volume(first), 12);
  }, 60000);

  it("is built again when a tool moved, or the operation is another", () => {
    const first = cutTorus(0.1);
    const before = occ.rememberedHits();
    const moved = cutTorus(0.1000001);
    const kept = cutTorus(0.1, "intersection");
    expect(occ.rememberedHits() - before).toBe(0);
    expect(volume(moved)).toBeLessThan(volume(first));
    expect(volume(kept)).toBeGreaterThan(volume(first));
  }, 60000);

  it("is forgotten when every shape is cleared", () => {
    cutTorus(0.1);
    occ.clearAll();
    const before = occ.rememberedHits();
    cutTorus(0.1);
    expect(occ.rememberedHits() - before).toBe(0);
  }, 60000);
});

// A loft between outlines of many pieces is slower than any cut: a frilly
// Fusion cupcake's took 168 s, and the check of its volume and every step
// after it lofted it again.
describe("a slow loft asked for again", () => {
  // A gear-like outline, its teeth not lined up with the other's, so OCC has
  // to pair their corners up.
  const frill = (teeth, r, z) =>
    new Float64Array(
      Array.from({ length: 2 * teeth }, (_, k) => {
        const a = (Math.PI * k) / teeth;
        const at = k % 2 ? r : 0.9 * r;
        return [at * Math.cos(a), at * Math.sin(a), z];
      }).flat(),
    );
  const loft = (top) => occ.makeLoft(frill(160, 2, 0), frill(151, 3, top));

  it("comes back without being built again, and exactly the same", () => {
    const first = loft(2);
    const mesh = meshOf(first);
    const before = occ.rememberedHits();
    const again = loft(2);
    expect(occ.rememberedHits() - before).toBe(1);
    expect(meshOf(again)).toEqual(mesh);
    const taller = loft(2.5);
    expect(occ.rememberedHits() - before).toBe(1);
    expect(volume(taller)).toBeGreaterThan(volume(first));
  }, 60000);
});

// Offsetting three faces of a Fusion cupcake took 47 s, and five later steps
// on it each offset them again.
describe("a slow push/pull asked for again", () => {
  // The top of the torus, its flat underside the face that moves.
  const move = (by) => {
    const body = cutTorus(-0.1);
    const face = { nx: 0, ny: 0, nz: -1, cx: 2, cy: 0, cz: -0.1 };
    return occ.pushPullFaces(body, { faces: [face] }, by);
  };

  it("comes back without being built again, and exactly the same", () => {
    const first = move(0.2);
    const mesh = meshOf(first);
    // The cut under it is remembered too, so count from after one.
    const cut = occ.rememberedHits();
    cutTorus(-0.1);
    expect(occ.rememberedHits() - cut).toBe(1);
    const again = move(0.2);
    expect(occ.rememberedHits() - cut).toBe(3);
    expect(meshOf(again)).toEqual(mesh);
    expect(volume(again)).toBeCloseTo(volume(first), 12);
  }, 60000);

  it("is built again when the distance is another", () => {
    const first = move(0.2);
    const before = occ.rememberedHits();
    const further = move(0.2000001);
    // Only the cut.
    expect(occ.rememberedHits() - before).toBe(1);
    expect(volume(further)).toBeGreaterThan(volume(first));
  }, 60000);
});
