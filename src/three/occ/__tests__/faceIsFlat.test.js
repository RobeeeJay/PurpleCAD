// Face to Ground lays a body only on a FLAT face. Whether a face is flat is
// judged over the whole face, not the triangle clicked: one facet of a curved
// wall is flat on its own.
import { describe, it, expect, beforeAll } from "vitest";
import * as THREE from "three";
import { ensureOcc } from "../init.js";
import { ops } from "../../occOps.js";
import {
  regionsWithShapes,
  withWinding,
} from "../../sceneObjects/closedLoops.js";
import { csgDisplayGeometry } from "../../sceneObjects/sceneBuilder.js";
import { faceIsFlat } from "../../faceToGround.js";
import { budget } from "../../../testBudget.js";

beforeAll(async () => {
  await ensureOcc();
}, budget(120000));

const O = { x: 0, y: 0, z: 0 };
const normalOf = (g, t) => {
  const p = g.attributes.position;
  const i = (k) => g.index.getX(3 * t + k);
  const a = new THREE.Vector3().fromBufferAttribute(p, i(0));
  const b = new THREE.Vector3().fromBufferAttribute(p, i(1));
  const c = new THREE.Vector3().fromBufferAttribute(p, i(2));
  return b.sub(a).cross(c.sub(a)).normalize();
};

describe("faceIsFlat on an exact OCC body", () => {
  // An exact cylinder with its top rim filleted: its top plane meets the
  // fillet smoothly, so by angle alone the plane runs on into the fillet.
  let g;
  beforeAll(async () => {
    const SHAPES = [{ type: "circle", cx: 0, cy: 0, r: 1 }];
    const sketch = {
      id: 1,
      type: "sketch",
      shapes: SHAPES,
      position: O,
      rotation: O,
    };
    const [r] = regionsWithShapes(SHAPES, 32, 0.05);
    const cylinder = {
      id: 2,
      type: "extrude",
      position: O,
      rotation: O,
      scale: { x: 1, y: 1, z: 1 },
      depth: 1,
      profile: {
        type: "sketchLoop",
        sketchId: 1,
        polygon2D: r.polygon,
        holes: [],
        loopShapes: r.loopShapes,
        curves2D: r.curves,
        profileCentroid: { x: 0.1, y: 0 },
      },
    };
    // One segment of the top rim as drawn, as the viewport picks it.
    const v = withWinding(r.polygon, true);
    const res = await ops.chamferOrFilletItem({
      source: cylinder,
      subGeo: {
        edges: [
          { ax: v[3].x, ay: v[3].y, az: 1, bx: v[4].x, by: v[4].y, bz: 1 },
        ],
        faces: [],
      },
      amount: 0.2,
      segments: 3,
      allItems: [sketch, cylinder],
      printPrecision: 0.05,
    });
    expect(
      res.geometryData.edges?.length,
      "an OCC mesh carries edges",
    ).toBeGreaterThan(0);
    g = csgDisplayGeometry(res.geometryData);
  }, budget(120000));

  // Sort triangles by how they face the cylinder's axis: the two planes face
  // along it, the wall across it, the fillet in between.
  const kinds = () => {
    const T = g.index.count / 3;
    const groups = new Map();
    for (let t = 0; t < T; t++) {
      const n = normalOf(g, t);
      const key = n
        .toArray()
        .map((x) => Math.round(x * 1e4))
        .join(",");
      groups.set(key, [...(groups.get(key) ?? []), t]);
    }
    const [[k1]] = [...groups.entries()].sort(
      (a, b) => b[1].length - a[1].length,
    );
    const axis = new THREE.Vector3(
      ...k1.split(",").map((x) => +x / 1e4),
    ).normalize();
    const out = { plane: [], wall: [], fillet: [] };
    for (let t = 0; t < T; t++) {
      const d = Math.abs(normalOf(g, t).dot(axis));
      if (d > 0.9999) out.plane.push(t);
      else if (d < 0.01) out.wall.push(t);
      else if (d > 0.2 && d < 0.95) out.fillet.push(t);
    }
    return out;
  };

  it("takes both end planes as flat, the one beside the fillet included", () => {
    const { plane } = kinds();
    expect(plane.length).toBeGreaterThan(0);
    const bad = plane.filter(
      (t) => !faceIsFlat(g, t, { exactFaces: true, smoothDeg: 30 }),
    );
    expect(bad, `plane triangles judged curved: ${bad.length}`).toEqual([]);
  });

  it("refuses the curved wall and the fillet", () => {
    const { wall, fillet } = kinds();
    expect([wall.length, fillet.length].every((n) => n > 0)).toBe(true);
    for (const [what, tris] of [
      ["wall", wall],
      ["fillet", fillet],
    ]) {
      const flat = tris.filter((t) =>
        faceIsFlat(g, t, { exactFaces: true, smoothDeg: 30 }),
      );
      expect(flat, `${what} triangles judged flat`).toEqual([]);
    }
  });

  // Why exact faces are used where they exist: by angle the top plane runs on
  // smoothly into the fillet and would be refused.
  it("would refuse the plane beside the fillet by angle alone", () => {
    const { plane } = kinds();
    const byAngle = plane.filter(
      (t) => !faceIsFlat(g, t, { exactFaces: false, smoothDeg: 30 }),
    );
    expect(byAngle.length, "plane triangles curved by angle").toBeGreaterThan(
      0,
    );
  });
});

describe("faceIsFlat on a mesh without face data", () => {
  const opts = { exactFaces: false, smoothDeg: 30 };

  it("takes a box face as flat", () => {
    const g = new THREE.BoxGeometry(2, 1, 3);
    for (let t = 0; t < g.index.count / 3; t++)
      expect(faceIsFlat(g, t, opts), `triangle ${t}`).toBe(true);
  });

  // 32 segments: neighbouring wall facets turn by 11.25 degrees, under the
  // 30-degree curve angle, so they make one curved surface.
  it("refuses a faceted cylinder's wall but takes its ends", () => {
    const g = new THREE.CylinderGeometry(1, 1, 2, 32);
    let wall = 0,
      ends = 0;
    for (let t = 0; t < g.index.count / 3; t++) {
      const ny = Math.abs(normalOf(g, t).y);
      if (ny < 0.01) {
        wall++;
        expect(faceIsFlat(g, t, opts), `wall triangle ${t}`).toBe(false);
      } else if (ny > 0.999) {
        ends++;
        expect(faceIsFlat(g, t, opts), `end triangle ${t}`).toBe(true);
      }
    }
    expect([wall, ends]).toEqual([64, 64]);
  });

  // An imported "flat" face is microns out of plane; it is still flat.
  it("takes a plane with micron noise as flat", () => {
    const g = new THREE.PlaneGeometry(10, 10, 20, 20);
    const p = g.attributes.position;
    for (let i = 0; i < p.count; i++)
      p.setZ(i, 0.0003 * Math.sin(i * 12.9898) * Math.cos(i * 78.233));
    for (const t of [0, 100, 400, 799])
      expect(faceIsFlat(g, t, opts), `triangle ${t}`).toBe(true);
  });
});
