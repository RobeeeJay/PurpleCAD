// A conform emboss used to wrap its relief as a mesh and sew the triangles
// into a solid, so every face of the relief was a sewn triangle: a tape
// dispenser's two slot reliefs came out as 188 and 315 faces, and Fusion's
// later push/pull of the pockets they leave found no face to move.  On a
// wall of lines and arcs the relief is now built exactly -- its top and
// bottom on the wall's offset surfaces, its sides ruled between them -- and
// the mesh wrap is kept for walls that aren't.
import { describe, it, expect, beforeAll } from "vitest";
import { createRequire } from "module";
import { ensureOcc } from "../init.js";
import { buildEmbossStampShape } from "../../occOps.js";
import { buildEmbossStamp } from "../../embossGeometry.js";
import { extractDevelopableProfile } from "../../embossFaceSet.js";
import { wallPieces } from "../../embossWrap.js";
import { regionsWithShapes } from "../../sceneObjects/closedLoops.js";

const occ = createRequire(import.meta.url)(
  "../../../../native/occ-addon/build/Release/occ_addon.node",
);

beforeAll(async () => {
  await ensureOcc();
}, 60000);

const O = { x: 0, y: 0, z: 0 };
const line = (x1, y1, x2, y2) => ({ type: "line", x1, y1, x2, y2 });

// A slot 0.8 long and 0.3 wide (local units), lines and half circles, with
// the exact curves a sketch region carries.
const slot = (() => {
  const [g] = regionsWithShapes(
    [
      line(-0.25, -0.15, 0.25, -0.15),
      line(0.25, 0.15, -0.25, 0.15),
      {
        type: "arc",
        cx: 0.25,
        cy: 0,
        r: 0.15,
        startAngle: -Math.PI / 2,
        endAngle: Math.PI / 2,
      },
      {
        type: "arc",
        cx: -0.25,
        cy: 0,
        r: 0.15,
        startAngle: Math.PI / 2,
        endAngle: (3 * Math.PI) / 2,
      },
    ],
    32,
    0.05,
  );
  return {
    polygon2D: g.polygon,
    holes: [],
    curves2D: g.curves,
    position: O,
    rotation: O,
  };
})();
const SLOT_AREA = 0.5 * 0.3 + Math.PI * 0.15 * 0.15;
const MARGIN = 0.04; // embossGeometry.js's EMBOSS_MARGIN

// A relief between offsets lo and hi from a wall of radius r, convex
// outwards, over an area A of the wall: each layer's area grows as (r + o)/r.
const reliefVolume = (A, lo, hi, r) =>
  A * (hi - lo + (hi * hi - lo * lo) / (2 * r));

const surfaces = (id) => {
  const step = occ.exportSTEP([id]);
  const n = (re) => (step.match(re) || []).length;
  return {
    faces: n(/ADVANCED_FACE\(/g),
    cylinders: n(/CYLINDRICAL_SURFACE\(/g),
  };
};

describe("an emboss wrapped round a cylinder", () => {
  // A cylinder of radius 1 along Y, picked where its wall faces +X.
  const face = { cx: 1, cy: 0, cz: 0, nx: 1, ny: 0, nz: 0 };
  const faceSet = {
    cylinder: { ax: 0, ay: 1, az: 0, cx: 0, cy: 0, cz: 0, radius: 1 },
  };
  for (const [deboss, scale] of [
    [false, 1],
    [true, 1],
    [false, 2],
  ])
    it(`is the slot's six exact faces (${deboss ? "deboss" : "emboss"}, scale ${scale})`, () => {
      const stamp = buildEmbossStamp(
        [slot],
        face,
        { projection: "conform", distanceMm: 0.5, scale, deboss },
        [],
        null,
        faceSet,
      );
      expect(stamp?.mode).toBe("conform");
      const id = buildEmbossStampShape(stamp);
      expect(id).toBeGreaterThan(0);
      // Two flat sides, two ruled ends, and the top and bottom on the
      // cylinders 0.05 out and 0.04 in.  Sewn from the wrapped mesh it was
      // one face per triangle.
      const s = surfaces(id);
      expect(s, JSON.stringify(s)).toEqual({ faces: 6, cylinders: 2 });
      const [lo, hi] = deboss ? [-0.05, MARGIN] : [-MARGIN, 0.05];
      const want = reliefVolume(SLOT_AREA * scale * scale, lo, hi, 1);
      const got = occ.shapeVolume(id, 1e-9);
      expect(Math.abs(got - want), `volume ${got}, want ${want}`).toBeLessThan(
        1e-7 * want,
      );
      occ.releaseShape(id);
    });
});

// A D-shaped wall as OCC meshes one: an arc of radius 1 sampled every 10
// degrees from 60 to 300, each stretch split across a diagonal, and the flat
// closing it fanned from a vertex in its middle -- which joins columns that
// aren't neighbours on the curve, so the profile is read by cutting the set
// across.
function dWall() {
  const pts = [];
  for (let deg = 60; deg <= 300; deg += 10) {
    const t = (deg * Math.PI) / 180;
    pts.push([Math.cos(t), Math.sin(t)]);
  }
  const soup = [],
    normals = [];
  const tri = (a, b, c) => {
    soup.push(...a, ...b, ...c);
    const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    const v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    const n = [
      u[1] * v[2] - u[2] * v[1],
      u[2] * v[0] - u[0] * v[2],
      u[0] * v[1] - u[1] * v[0],
    ];
    const l = Math.hypot(...n);
    normals.push(n.map((x) => x / l));
  };
  for (let k = 0; k + 1 < pts.length; k++) {
    const [a, b] = [pts[k], pts[k + 1]];
    tri([...a, -1], [...b, -1], [...b, 1]);
    tri([...a, -1], [...b, 1], [...a, 1]);
  }
  const top = pts[0],
    bot = pts[pts.length - 1];
  const mid = [0.5, 0, 0];
  tri(mid, [...bot, -1], [...bot, 1]);
  tri(mid, [...bot, 1], [...top, 1]);
  tri(mid, [...top, 1], [...top, -1]);
  tri(mid, [...top, -1], [...bot, -1]);
  return extractDevelopableProfile(soup, normals);
}

describe("an emboss wrapped on a wall of an arc and a flat", () => {
  it("reads the wall's cross-section as the arc and the line", () => {
    const dev = dWall();
    expect(dev).toBeTruthy();
    // A cut across the facets meets each diagonal on its chord, inside the
    // circle; kept, those points fit no arc and the wall fell back to the
    // mesh wrap.
    const wall = wallPieces(dev);
    expect(wall, "the wall fits lines and arcs").toBeTruthy();
    const kinds = wall.pieces.map((p) => (p.kind === 1 ? "arc" : "line"));
    expect(kinds.sort()).toEqual(["arc", "line"]);
    const arc = wall.pieces.find((p) => p.kind === 1);
    expect(Math.abs(arc.q[2] - 1), `radius ${arc.q[2]}`).toBeLessThan(1e-9);
    expect(wall.period, "closed").toBeGreaterThan(0);
  });

  it("is the slot's six exact faces on the arc", () => {
    const dev = dWall();
    // Picked on the arc opposite the flat.
    const face = { cx: -1, cy: 0, cz: 0, nx: -1, ny: 0, nz: 0 };
    const stamp = buildEmbossStamp(
      [slot],
      face,
      { projection: "conform", distanceMm: 0.5, scale: 1 },
      [],
      null,
      { developable: dev },
    );
    expect(stamp?.wrapped, "built exactly").toBeTruthy();
    const id = buildEmbossStampShape(stamp);
    expect(id).toBeGreaterThan(0);
    expect(surfaces(id)).toEqual({ faces: 6, cylinders: 2 });
    const want = reliefVolume(SLOT_AREA, -MARGIN, 0.05, 1);
    const got = occ.shapeVolume(id, 1e-9);
    expect(Math.abs(got - want), `volume ${got}, want ${want}`).toBeLessThan(
      1e-7 * want,
    );
    occ.releaseShape(id);
  });

  it("leaves a wall of no lines and arcs to the mesh wrap", () => {
    // An ellipse's samples lie on no circle for more than a few points.
    const curve = [],
      norms = [];
    for (let k = 0; k < 72; k++) {
      const t = (k * Math.PI) / 36;
      curve.push({ u: 2 * Math.cos(t), v: Math.sin(t) });
      const n = { u: Math.cos(t), v: 2 * Math.sin(t) };
      const l = Math.hypot(n.u, n.v);
      norms.push({ u: n.u / l, v: n.v / l });
    }
    expect(wallPieces({ curve, norms })).toBeNull();
  });
});
