// A faceted 4 x 4 x 1 block with a wedge 0.5 high along its +x edge, its end
// wall flush with the block's side. `picks` are the wedge's triangles, as
// keepApart takes them, and `faces` the same triangles as face picks.
export function flushWedgeMesh() {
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
