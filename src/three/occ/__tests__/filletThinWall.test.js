// Fillets either side of a face too narrow for two rounds, the way Fusion
// makes them (fusionImport/README.md).  OCC refused every one.  Each case is a
// straight prism, so its volume is a section worked out by hand times its
// length.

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

const volume = (id) => occ.shapeVolume(id, 1e-8);
const L = 3;
// A section in x and z, as bars from y = 0 to L.
const bar = (x0, z0, x1, z1) => occ.makeBox(x0, 0, z0, x1, L, z1);
const join = (...ids) => occ.booleanOp(ids, "union");
const cut = (...ids) => occ.booleanOp(ids, "difference");
const edge = (x, z) => ({ ax: x, ay: 0, az: z, bx: x, by: L, bz: z });
// All below the plane through (x, z) that drops by `slope` radians.
const under = (body, x, z, slope) =>
  cut(
    body,
    occ.transformShape(occ.makeBox(-9, -9, 0, 9, 9, 9), x, 0, z, 0, slope, 0),
  );

const integral = (f, a, b) => {
  const n = 4000;
  let sum = 0;
  for (let k = 0; k < n; k++) sum += f(a + ((k + 0.5) * (b - a)) / n);
  return (sum * (b - a)) / n;
};
// What a round takes off a corner whose sides turn by `turn`.
const corner = (r, turn) => r * r * (Math.tan(turn / 2) - turn / 2);

const changesBy = (body, r, edges, area, what) => {
  const before = volume(body);
  const got = occ.filletShape(body, { edges, faces: [] }, r);
  expect(got, `${what} was refused`).toBeGreaterThan(0);
  const change = volume(got) - before;
  expect(
    Math.abs(change - area * L) / Math.abs(area * L),
    `${what} changed by ${change}, worked out ${area * L}`,
  ).toBeLessThan(1e-5);
  const far = occ.booleanOp(
    [got, occ.makeBox(20, 20, 20, 21, 21, 21)],
    "union",
  );
  expect(volume(far), `${what}, joined to a box`).toBeCloseTo(
    before + change + 1,
    6,
  );
};

describe("a strip between two faces that lean together", () => {
  const w = 0.2;
  it("goes, and one round joins the slopes either side of it", () => {
    const ridge = under(
      under(bar(-2, -1, 2, 0), w / 2, 0, Math.PI / 4),
      -w / 2,
      0,
      -Math.PI / 4,
    );
    const area = (w * w) / 4 - corner(0.4, Math.PI / 2);
    changesBy(ridge, 0.4, [edge(-w / 2, 0), edge(w / 2, 0)], area, "a ridge");
  });

  it("goes when one of them is upright", () => {
    const lip = under(bar(0, -2, 2, 0), w, 0, Math.PI / 4);
    const area = (w * w) / 2 - corner(0.15, (3 * Math.PI) / 4);
    changesBy(lip, 0.15, [edge(0, 0), edge(w, 0)], area, "a lip");
  });
});

describe("the top of a wall thinner than two rounds", () => {
  const w = 0.2;
  // From the far edge of what the first round leaves, or of the short side.
  const under1 = (r, a, b) =>
    integral((x) => Math.sqrt(r * r - (x - r) ** 2), a, b);

  it("takes the second round from what the first one left", () => {
    const r = 0.15;
    const left = w - r;
    const depth = Math.sqrt(r * r - (r - left) ** 2);
    const second = left * depth - under1(r, 0, left);
    changesBy(
      join(bar(0, -1, w, 0), bar(-1, -2, 1, -1)),
      r,
      [edge(0, 0), edge(w, 0)],
      -corner(r, Math.PI / 2) - second,
      "a thin wall",
    );
  });

  it("takes one round when one of its sides is shorter than the radius", () => {
    const r = 0.103;
    const h = 0.1;
    const depth = h + Math.sqrt(r * r - (w - r) ** 2);
    changesBy(
      join(bar(0, -1, w, 0), bar(w - 0.05, -1, 1, -h)),
      r,
      [edge(0, 0), edge(w, 0)],
      -(w * depth - under1(r, 0, w)),
      "a wall with a short side",
    );
  });
});

describe("a step lower than its two rounds", () => {
  it("has the outside round on its riser and the inside one resting on it", () => {
    const r = 0.2;
    const h = 0.3;
    const out = -r + Math.sqrt(4 * r * r - (h - 2 * r) ** 2);
    const fill = integral(
      (z) =>
        out -
        Math.sqrt(r * r - (r - z) ** 2) -
        (z < h - r ? 0 : Math.sqrt(r * r - (z - h + r) ** 2) - r),
      0,
      h / 2,
    );
    changesBy(
      join(bar(-2, -1, 2, 0), bar(-2, 0, 0, h)),
      r,
      [edge(0, h), edge(0, 0)],
      fill - corner(r, Math.PI / 2),
      "a step",
    );
  });
});

describe("a wall exactly two rounds thick", () => {
  it("is rounded over all four edges of its top", () => {
    const r = 0.1;
    const wall = bar(0, 0, 2 * r, 1);
    const end = (y) => ({ ax: 0, ay: y, az: 1, bx: 2 * r, by: y, bz: 1 });
    const shut = (t) => r - Math.sqrt(r * r - (r - t) ** 2);
    const taken = integral(
      (t) => 2 * r * L - (2 * r - 2 * shut(t)) * (L - 2 * shut(t)),
      0,
      r,
    );
    changesBy(
      wall,
      r,
      [edge(0, 1), edge(2 * r, 1), end(0), end(L)],
      -taken / L,
      "a wall's top",
    );
  });

  // The inside corners at its foot are rounded first, and the rims turn along
  // them until they run flat into the block, whose face isn't picked.
  it("is rounded where it meets a taller block, corners and rims together", () => {
    const r = 0.1;
    const H = 1;
    const body = join(
      occ.makeBox(-1, -1, 0, 0, 1, 2),
      occ.makeBox(0, 0, 0, L, 2 * r, H),
    );
    const rim = (y) => ({ ax: 0, ay: y, az: H, bx: L, by: y, bz: H });
    const foot = (y) => ({ ax: 0, ay: y, az: 0, bx: 0, by: y, bz: H });
    const flared = (d) =>
      integral((x) => 2 * r - Math.sqrt((r + d) ** 2 - (r - x) ** 2), 0, r) +
      (L - r) * (r - d) -
      r * L;
    const rims = [...Array(4000)].reduce((sum, _, k) => {
      const t = ((k + 0.5) * r) / 4000;
      return sum + (flared(r - Math.sqrt(r * r - (r - t) ** 2)) * r) / 4000;
    }, 0);
    changesBy(
      body,
      r,
      [rim(0), rim(2 * r), foot(0), foot(2 * r)],
      (2 * (rims + (H - r) * corner(r, Math.PI / 2))) / L,
      "a wall's foot",
    );
  });
});

// Rounding the inside corner first makes the rims smooth with the flare's own
// edges, and OCC ran the round on along those: a sound solid with edges rounded
// that nobody picked.  What Fusion makes of it isn't known.
describe("an inside corner that opens into a flare", () => {
  it("is refused rather than rounded along the flare as well", () => {
    const flared = cut(
      bar(-1, -2, 1, 0),
      bar(-9, -1, 0, 9),
      occ.transformShape(
        occ.makeBox(-9, -9, -9, 0, 9, 0),
        ...[0, 0, -1],
        ...[0, Math.PI / 6, 0],
      ),
    );
    const side = (y) => ({ ax: 0, ay: y, az: -1, bx: 0, by: y, bz: 0 });
    const edges = [edge(0, 0), edge(0, -1), side(0), side(L)];
    let taken = "nothing";
    try {
      taken =
        volume(flared) -
        volume(occ.filletShape(flared, { edges, faces: [] }, 0.1));
    } catch {
      return;
    }
    expect.fail(`it took ${taken} instead`);
  });
});
