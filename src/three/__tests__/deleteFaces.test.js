// The native Delete Face op: faces go and the faces round them are extended to
// close the gap, as Fusion's Delete Face does on a solid. Volumes are checked
// because a "healed" body that kept the face, or healed into something else,
// still passes as a valid solid.

import { describe, it, expect } from "vitest";
import { createRequire } from "module";

const addon = createRequire(import.meta.url)(
  "../../../native/occ-addon/build/Release/occ_addon.node",
);

// A 4 x 4 x 1 block (volume 16) with a 1 x 1 x 1 boss on its top.
function blockWithBoss() {
  return addon.booleanOp(
    [
      addon.makeBox(-2, -2, 0, 2, 2, 1),
      addon.makeBox(-0.5, -0.5, 1, 0.5, 0.5, 2),
    ],
    "union",
  );
}
const bossFaces = [
  { nx: 0, ny: 0, nz: 1, cx: 0, cy: 0, cz: 2 },
  { nx: 1, ny: 0, nz: 0, cx: 0.5, cy: 0, cz: 1.5 },
  { nx: -1, ny: 0, nz: 0, cx: -0.5, cy: 0, cz: 1.5 },
  { nx: 0, ny: 1, nz: 0, cx: 0, cy: 0.5, cz: 1.5 },
  { nx: 0, ny: -1, nz: 0, cx: 0, cy: -0.5, cz: 1.5 },
].map((f) => ({ ...f, onFace: true }));

// The same block as triangles, with a pyramid 0.2 high on the middle of its
// top: a faceted body like the ones Fusion's Convert Mesh makes.
function pyramidMesh() {
  const P = [];
  const T = [];
  const v = (x, y, z) => (P.push(x, y, z), P.length / 3 - 1);
  const o = [v(-2, -2, 1), v(2, -2, 1), v(2, 2, 1), v(-2, 2, 1)];
  const i = [
    v(-0.5, -0.5, 1),
    v(0.5, -0.5, 1),
    v(0.5, 0.5, 1),
    v(-0.5, 0.5, 1),
  ];
  const apex = v(0, 0, 1.2);
  const b = [v(-2, -2, 0), v(2, -2, 0), v(2, 2, 0), v(-2, 2, 0)];
  for (let k = 0; k < 4; k++) {
    const n = (k + 1) % 4;
    T.push(o[k], o[n], i[n], o[k], i[n], i[k]);
    T.push(i[k], i[n], apex);
    T.push(b[k], b[n], o[n], b[k], o[n], o[k]);
  }
  T.push(b[0], b[2], b[1], b[0], b[3], b[2]);
  const pt = (k) => P.slice(k * 3, k * 3 + 3);
  const faces = [0, 1, 2, 3].map((k) => {
    const a = pt(i[k]);
    const c = pt(i[(k + 1) % 4]);
    const t = pt(apex);
    const e1 = [0, 1, 2].map((j) => c[j] - a[j]);
    const e2 = [0, 1, 2].map((j) => t[j] - a[j]);
    const n = [
      e1[1] * e2[2] - e1[2] * e2[1],
      e1[2] * e2[0] - e1[0] * e2[2],
      e1[0] * e2[1] - e1[1] * e2[0],
    ];
    const l = Math.hypot(...n);
    const [cx, cy, cz] = [0, 1, 2].map((j) => (a[j] + c[j] + t[j]) / 3);
    return {
      nx: n[0] / l,
      ny: n[1] / l,
      nz: n[2] / l,
      cx,
      cy,
      cz,
      onFace: true,
    };
  });
  return { pos: new Float64Array(P), idx: new Uint32Array(T), faces };
}

// A faceted 4 x 4 x 1 block with a wedge 0.5 high along its +x edge, its end
// wall flush with the block's side. `picks` are the wedge's triangles, as
// keepApart takes them, and `faces` the same triangles as face picks.
function flushWedgeMesh() {
  const polys = [
    [
      [0, 0, -1],
      [
        [-2, -2, 0],
        [-2, 2, 0],
        [2, 2, 0],
        [2, -2, 0],
      ],
    ],
    [
      [-1, 0, 0],
      [
        [-2, -2, 0],
        [-2, -2, 1],
        [-2, 2, 1],
        [-2, 2, 0],
      ],
    ],
    [
      [0, -1, 0],
      [
        [-2, -2, 0],
        [2, -2, 0],
        [2, -2, 1],
        [1.5, -2, 1],
        [-2, -2, 1],
      ],
    ],
    [
      [0, 1, 0],
      [
        [-2, 2, 0],
        [-2, 2, 1],
        [1.5, 2, 1],
        [2, 2, 1],
        [2, 2, 0],
      ],
    ],
    [
      [1, 0, 0],
      [
        [2, -2, 0],
        [2, 2, 0],
        [2, 2, 1],
        [2, 1, 1],
        [2, -1, 1],
        [2, -2, 1],
      ],
    ],
    [
      [0, 0, 1],
      [
        [-2, -2, 1],
        [1.5, -2, 1],
        [1.5, -1, 1],
        [1.5, 1, 1],
        [1.5, 2, 1],
        [-2, 2, 1],
      ],
    ],
    [
      [0, 0, 1],
      [
        [1.5, -2, 1],
        [2, -2, 1],
        [2, -1, 1],
        [1.5, -1, 1],
      ],
    ],
    [
      [0, 0, 1],
      [
        [1.5, 1, 1],
        [2, 1, 1],
        [2, 2, 1],
        [1.5, 2, 1],
      ],
    ],
    [
      [1, 0, 0],
      [
        [2, -1, 1],
        [2, 1, 1],
        [2, 1, 1.5],
        [2, -1, 1.5],
      ],
      true,
    ],
    [
      [-1, 0, 1],
      [
        [1.5, -1, 1],
        [2, -1, 1.5],
        [2, 1, 1.5],
        [1.5, 1, 1],
      ],
      true,
    ],
    [
      [0, -1, 0],
      [
        [1.5, -1, 1],
        [2, -1, 1],
        [2, -1, 1.5],
      ],
      true,
    ],
    [
      [0, 1, 0],
      [
        [1.5, 1, 1],
        [2, 1, 1.5],
        [2, 1, 1],
      ],
      true,
    ],
  ];
  const sub = (a, b) => a.map((x, i) => x - b[i]);
  const cross = (a, b) => [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
  const P = [];
  const T = [];
  const picks = [];
  const faces = [];
  for (const [n, pts, wedge] of polys) {
    const l = Math.hypot(...n);
    const u = n.map((x) => x / l);
    for (let k = 1; k + 1 < pts.length; k++) {
      let tri = [pts[0], pts[k], pts[k + 1]];
      const c = cross(sub(tri[1], tri[0]), sub(tri[2], tri[0]));
      const d = c[0] * n[0] + c[1] * n[1] + c[2] * n[2];
      if (Math.abs(d) < 1e-12) continue;
      if (d < 0) tri = [tri[0], tri[2], tri[1]];
      for (const p of tri) T.push(P.push(...p) / 3 - 1);
      if (!wedge) continue;
      const [cx, cy, cz] = [0, 1, 2].map(
        (j) => (tri[0][j] + tri[1][j] + tri[2][j]) / 3,
      );
      picks.push(cx, cy, cz, ...u);
      faces.push({ cx, cy, cz, nx: u[0], ny: u[1], nz: u[2], onFace: true });
    }
  }
  return {
    pos: new Float64Array(P),
    idx: new Uint32Array(T),
    picks: new Float64Array(picks),
    faces,
  };
}

describe("deleteFaces", () => {
  it("deleting every face of a boss leaves the block it stood on", () => {
    const out = addon.deleteFaces(blockWithBoss(), { faces: bossFaces });
    const v = addon.shapeVolume(out);
    expect(v, `volume ${v}`).toBeCloseTo(16, 9);
  });

  it("deleting a pyramid's triangles from a sewn faceted body leaves a flat top", () => {
    // The import sew merges the flat top's triangles into one face, which can
    // then be extended over the pyramid's foot.
    const m = pyramidMesh();
    const body = addon.makeSolidFromMesh(m.pos, m.idx, true, false);
    const out = addon.deleteFaces(body, { faces: m.faces });
    const v = addon.shapeVolume(out);
    expect(v, `volume ${v}`).toBeCloseTo(16, 9);
  });

  it("refuses faces it can't remove instead of returning the body unchanged", () => {
    // With every triangle its own face, OCC can't extend the flat triangles
    // round the pyramid over it. It says so only as a warning and hands back
    // the body with the pyramid still on it.
    const m = pyramidMesh();
    const body = addon.makeSolidFromMesh(m.pos, m.idx, true, true);
    let result;
    try {
      const out = addon.deleteFaces(body, { faces: m.faces });
      result = `returned a body of volume ${addon.shapeVolume(out)}`;
    } catch (err) {
      result = err.message;
    }
    expect(result).toMatch(/can't be extended to close the gap/);
  });

  it("deletes triangles flush with a flat face when the sew keeps them apart", () => {
    // The wedge's end wall lies in the block's side. Merged by the import
    // sew, it becomes part of that side, and deleting it means deleting the
    // whole side; kept apart, it goes alone and the block is left.
    const m = flushWedgeMesh();
    const body = addon.makeSolidFromMesh(m.pos, m.idx, true, false, m.picks);
    const before = addon.shapeVolume(body);
    expect(before, `volume ${before}`).toBeCloseTo(16.25, 9);
    const out = addon.deleteFaces(body, { faces: m.faces });
    const v = addon.shapeVolume(out);
    expect(v, `volume ${v}`).toBeCloseTo(16, 9);
  });

  it("can't delete a flush triangle the sew merged into its neighbour", () => {
    // Why keepApart exists: without it the pick on the end wall names the
    // block's whole side.
    const m = flushWedgeMesh();
    const body = addon.makeSolidFromMesh(m.pos, m.idx, true, false);
    let result;
    try {
      const out = addon.deleteFaces(body, { faces: m.faces });
      result = `returned a body of volume ${addon.shapeVolume(out)}`;
    } catch (err) {
      result = err.message;
    }
    expect(result).toMatch(/can't be extended to close the gap/);
  });

  it("refuses a pick that matches no face", () => {
    const out = addon.deleteFaces(blockWithBoss(), {
      faces: [{ nx: 0, ny: 0, nz: 1, cx: 9, cy: 9, cz: 9, onFace: true }],
    });
    expect(out).toBe(0);
  });
});
