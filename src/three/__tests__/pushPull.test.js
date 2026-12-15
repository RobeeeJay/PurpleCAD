// Regression test for the push/pull face op (native addon path via occClient).
// A 2x2x2 cube's faces are moved along their normals: a positive distance
// pulls the face outward (the body grows), a negative one pushes it inward
// (the body shrinks).  Connected side faces stretch to keep the solid valid —
// verified here through the resulting bounding-box extents.

import { describe, it, expect, vi, beforeAll } from "vitest";

vi.mock("../../store", () => {
  const state = {
    pendingOperations: 0,
    beginOperation() {},
    endOperation() {},
  };
  const useStore = () => null;
  useStore.getState = () => state;
  return { useStore };
});

import { ensureOcc } from "../occ/init.js";
import { pushPullFaces } from "../occClient.js";
import { createRequire } from "module";

const addon = createRequire(import.meta.url)(
  "../../../native/occ-addon/build/Release/occ_addon.node",
);

beforeAll(async () => {
  await ensureOcc();
}, 60_000);

// Axis-aligned extent (max - min) of a flat [x,y,z,...] position array.
function extents(positions) {
  let mn = [Infinity, Infinity, Infinity];
  let mx = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < positions.length; i += 3) {
    for (let k = 0; k < 3; k++) {
      mn[k] = Math.min(mn[k], positions[i + k]);
      mx[k] = Math.max(mx[k], positions[i + k]);
    }
  }
  return [mx[0] - mn[0], mx[1] - mn[1], mx[2] - mn[2]];
}

const cube = { id: 1, type: "cube", position: { x: 0, y: 0, z: 0 } };
const topFace = { nx: 0, ny: 1, nz: 0, cx: 0, cy: 1, cz: 0 };

describe("push/pull faces", () => {
  it("pulling the +Y face outward grows the body along Y only", async () => {
    const result = await pushPullFaces({
      source: cube,
      subGeo: { faces: [topFace] },
      distance: 0.5,
      allItems: [cube],
      printPrecision: 0.01,
    });
    expect(result).toBeTruthy();
    const [ex, ey, ez] = extents(result.geometryData.positions);
    // Base cube is 2 units each way; +0.5 on the top makes it 2.5 tall.
    expect(ey).toBeCloseTo(2.5, 5);
    expect(ex).toBeCloseTo(2.0, 5);
    expect(ez).toBeCloseTo(2.0, 5);
  });

  it("pushing the +Y face inward shrinks the body along Y", async () => {
    const result = await pushPullFaces({
      source: cube,
      subGeo: { faces: [topFace] },
      distance: -0.5,
      allItems: [cube],
      printPrecision: 0.01,
    });
    expect(result).toBeTruthy();
    const [, ey] = extents(result.geometryData.positions);
    expect(ey).toBeCloseTo(1.5, 5);
  });

  it("moves multiple selected faces in one operation", async () => {
    const result = await pushPullFaces({
      source: cube,
      subGeo: {
        faces: [topFace, { nx: 1, ny: 0, nz: 0, cx: 1, cy: 0, cz: 0 }],
      },
      distance: 0.5,
      allItems: [cube],
      printPrecision: 0.01,
    });
    expect(result).toBeTruthy();
    const [ex, ey] = extents(result.geometryData.positions);
    expect(ex).toBeCloseTo(2.5, 5);
    expect(ey).toBeCloseTo(2.5, 5);
  });

  it("throws when the selected face can't be matched on the source", async () => {
    await expect(
      pushPullFaces({
        source: cube,
        subGeo: { faces: [{ nx: 0.7, ny: 0.7, nz: 0, cx: 9, cy: 9, cz: 9 }] },
        distance: 0.5,
        allItems: [cube],
        printPrecision: 0.01,
      }),
    ).rejects.toThrow();
  });

  // A click's point needn't be on the face, so a pick takes the nearest face
  // with its normal however far off.  The Fusion import's points ARE on the
  // face, and taking the nearest would move some other face when Fusion's is
  // on another body; with onFace a point off every face is refused.
  it("refuses an onFace pick whose point is on no face", async () => {
    const above = { ...topFace, cy: 3 };
    const loose = await pushPullFaces({
      source: cube,
      subGeo: { faces: [above] },
      distance: 0.5,
      allItems: [cube],
      printPrecision: 0.01,
    });
    expect(extents(loose.geometryData.positions)[1]).toBeCloseTo(2.5, 5);
    await expect(
      pushPullFaces({
        source: cube,
        subGeo: { faces: [{ ...above, onFace: true }] },
        distance: 0.5,
        allItems: [cube],
        printPrecision: 0.01,
      }),
    ).rejects.toThrow(/couldn't find a matching face/);
  });

  // Fusion's Offset Faces names a curved face by a point on it and the
  // normal there, which is not the normal at the face's middle that a click
  // is matched by.  On the face, the wall of a radius-1 cylinder is found and
  // offset to radius 1.5.
  it("offsets a curved face picked onFace by a point on it", async () => {
    const cylinder = {
      id: 2,
      type: "cylinder",
      position: { x: 0, y: 0, z: 0 },
    };
    const wall = { nx: 1, ny: 0, nz: 0, cx: 1, cy: 0.3, cz: 0, onFace: true };
    const result = await pushPullFaces({
      source: cylinder,
      subGeo: { faces: [wall] },
      distance: 0.5,
      allItems: [cylinder],
      printPrecision: 0.01,
    });
    const [ex, ey, ez] = extents(result.geometryData.positions);
    expect(ex, `width ${ex}`).toBeCloseTo(3, 2);
    expect(ez, `depth ${ez}`).toBeCloseTo(3, 2);
    expect(ey, `height ${ey}`).toBeCloseTo(2, 5);
  });

  // A pulled flat face is swept straight off itself, so the top of a
  // trapezoid prism grows square sides above its sloping ones.  Offset Faces
  // extends the sloping sides to meet the moved top instead: the top narrows
  // from 1 to 0.5 as it rises 0.5, and adds 0.375 of volume, not 0.5.
  it("offset mode extends the sloping sides to meet a pulled top", async () => {
    const trapezoid = {
      id: 3,
      type: "extrude",
      position: { x: 0, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0 },
      scale: { x: 1, y: 1, z: 1 },
      depth: 1,
      profile: {
        type: "face",
        polygon2D: [
          { x: -1, y: 0 },
          { x: 1, y: 0 },
          { x: 0.5, y: 1 },
          { x: -0.5, y: 1 },
        ],
        holes: [],
      },
    };
    const pull = (offset) =>
      pushPullFaces({
        source: trapezoid,
        subGeo: { faces: [{ nx: 0, ny: 1, nz: 0 }] },
        distance: 0.5,
        offset,
        allItems: [trapezoid],
        printPrecision: 0.01,
      });
    const prism = await pull(false);
    const offset = await pull(true);
    const prismVol = meshVolume(prism.geometryData);
    const offsetVol = meshVolume(offset.geometryData);
    expect(prismVol, `prism volume ${prismVol}`).toBeCloseTo(2.0, 4);
    expect(offsetVol, `offset volume ${offsetVol}`).toBeCloseTo(1.875, 4);
    expect(topWidth(prism.geometryData.positions)).toBeCloseTo(1, 4);
    expect(topWidth(offset.geometryData.positions)).toBeCloseTo(0.5, 4);
  });

  // A per-axis scale rebuilds a body through a general transform, which hands
  // back its flat faces as planar B-spline surfaces and its circles as B-spline
  // curves; a boolean bakes its inputs' scales in.  Push/pull swept a prism
  // only off a face OCC calls a plane, so such a top went to the offset path
  // instead, which can't extend a B-spline bore to meet it: "the faces could
  // not be offset together".  Here a 4 x 4 square stretched to 8 x 8 x 0.5 is
  // cut by a radius-1 circle stretched to radius 0.5; its top, 64 - pi / 4,
  // pulled 0.1 gains that times 0.1.  Both are imported bodies: a box,
  // cylinder or extrusion is now built at its size, but an imported body's
  // recipe is its exact shape, which still stretches as a solid.
  it("pulls a stretched body's flat top as a prism", async () => {
    const at0 = { x: 0, y: 0, z: 0 };
    const imported = (id, shape, scale, z) => {
      const body = {
        id,
        type: "csg",
        position: { x: 0, y: 0, z },
        rotation: at0,
        scale,
        regenerator: { kind: "importedShape", brep: addon.shapeToBrep(shape) },
      };
      addon.releaseShape(shape);
      return body;
    };
    const square = imported(
      4,
      addon.makeBox(-2, -2, 0, 2, 2, 1),
      { x: 2, y: 2, z: 0.5 },
      0,
    );
    // A radius-1 cylinder turned onto Z, 2 long, made radius 0.5 and 4 long.
    const cyl = addon.makeCylinder(-1, 1, 2);
    const bore = imported(
      5,
      addon.transformShape(cyl, 0, 0, 0, Math.PI / 2, 0, 0),
      { x: 0.5, y: 0.5, z: 2 },
      0.25,
    );
    addon.releaseShape(cyl);
    const plate = {
      id: 6,
      type: "csg",
      position: at0,
      rotation: at0,
      scale: { x: 1, y: 1, z: 1 },
      regenerator: {
        kind: "boolean",
        op: "difference",
        inputIds: [4, 5],
        originalCenter: at0,
      },
    };
    const pull = (distance) =>
      pushPullFaces({
        source: plate,
        subGeo: { faces: [{ nx: 0, ny: 0, nz: 1 }] },
        distance,
        allItems: [square, bore, plate],
        printPrecision: 0.01,
      });
    const before = meshVolume((await pull(0)).geometryData);
    const after = meshVolume((await pull(0.1)).geometryData);
    const want = (64 - Math.PI / 4) * 0.1;
    expect(
      Math.abs(after - before - want),
      `gained ${after - before}, want ${want}`,
    ).toBeLessThan(1e-4);
  });

  // A stretched box and a stretched cylinder are built at their size, not
  // stretched by a general transform: stretched, the bore's wall was a
  // B-spline, which the offset can't extend to meet the moved top, and
  // Offset refused the plate outright.  A 4 x 1 x 4 plate (a cube scaled 2,
  // 0.5, 2) bored by a cylinder scaled 0.5, 1, 0.5 has a top of 16 - pi / 4.
  it("offsets the top of a plate made from stretched primitives", async () => {
    const at0 = { x: 0, y: 0, z: 0 };
    const box = {
      id: 7,
      type: "cube",
      position: at0,
      rotation: at0,
      scale: { x: 2, y: 0.5, z: 2 },
    };
    const bore = {
      id: 8,
      type: "cylinder",
      position: at0,
      rotation: at0,
      scale: { x: 0.5, y: 1, z: 0.5 },
    };
    const plate = {
      id: 9,
      type: "csg",
      position: at0,
      rotation: at0,
      scale: { x: 1, y: 1, z: 1 },
      regenerator: {
        kind: "boolean",
        op: "difference",
        inputIds: [7, 8],
        originalCenter: at0,
      },
    };
    const pull = (distance) =>
      pushPullFaces({
        source: plate,
        subGeo: { faces: [{ nx: 0, ny: 1, nz: 0 }] },
        distance,
        offset: true,
        allItems: [box, bore, plate],
        printPrecision: 0.01,
      });
    const before = meshVolume((await pull(0)).geometryData);
    const after = meshVolume((await pull(0.1)).geometryData);
    // The mesh's bore is a polygon inside the circle, so the slab it adds
    // reads a little over: 1e-4 measured.
    const want = (16 - Math.PI / 4) * 0.1;
    expect(
      Math.abs(after - before - want),
      `gained ${after - before}, want ${want}`,
    ).toBeLessThan(5e-4);
  });

  // A stretched extrusion is built at its size too: its arcs stretched into
  // ellipses (or kept circles), not its wall into a B-spline the offset
  // couldn't extend.
  it("offsets the top of a plate bored by a stretched extrusion", async () => {
    const at0 = { x: 0, y: 0, z: 0 };
    const N = 48;
    const circle = Array.from({ length: N }, (_, k) => ({
      x: Math.cos((2 * Math.PI * k) / N),
      y: Math.sin((2 * Math.PI * k) / N),
    }));
    const box = {
      id: 7,
      type: "cube",
      position: at0,
      rotation: at0,
      scale: { x: 2, y: 0.5, z: 2 },
    };
    // A radius-1 circle extruded 1, turned so it runs up world Y from -1,
    // and stretched 2 along its axis: through the plate either way.
    const bore = (scale) => ({
      id: 8,
      type: "extrude",
      depth: 1,
      position: { x: 0, y: -1, z: 0 },
      rotation: { x: -Math.PI / 2, y: 0, z: 0 },
      scale,
      profile: {
        type: "face",
        polygon2D: circle,
        holes: [],
        curves2D: {
          outer: [{ start: 0, count: N, type: "arc", cx: 0, cy: 0, r: 1 }],
          holes: [],
        },
      },
    });
    const plate = {
      id: 9,
      type: "csg",
      position: at0,
      rotation: at0,
      scale: { x: 1, y: 1, z: 1 },
      regenerator: {
        kind: "boolean",
        op: "difference",
        inputIds: [7, 8],
        originalCenter: at0,
      },
    };
    for (const scale of [
      { x: 0.5, y: 0.5, z: 2 },
      { x: 0.5, y: 0.25, z: 2 },
    ]) {
      const pull = (distance) =>
        pushPullFaces({
          source: plate,
          subGeo: { faces: [{ nx: 0, ny: 1, nz: 0 }] },
          distance,
          offset: true,
          allItems: [box, bore(scale), plate],
          printPrecision: 0.01,
        });
      const before = meshVolume((await pull(0)).geometryData);
      const after = meshVolume((await pull(0.1)).geometryData);
      const want = (16 - Math.PI * scale.x * scale.y) * 0.1;
      expect(
        Math.abs(after - before - want),
        `bore stretched ${JSON.stringify(scale)}: gained ${after - before}, want ${want}`,
      ).toBeLessThan(5e-4);
    }
  });

  it("offsets the top of a plate with an oval bore", async () => {
    const at0 = { x: 0, y: 0, z: 0 };
    const box = {
      id: 7,
      type: "cube",
      position: at0,
      rotation: at0,
      scale: { x: 2, y: 0.5, z: 2 },
    };
    // Stretched across its section: an ellipse 0.5 by 0.25.  Built by a
    // general transform its wall was a B-spline the offset couldn't extend.
    const bore = {
      id: 8,
      type: "cylinder",
      position: at0,
      rotation: at0,
      scale: { x: 0.5, y: 1, z: 0.25 },
    };
    const plate = {
      id: 9,
      type: "csg",
      position: at0,
      rotation: at0,
      scale: { x: 1, y: 1, z: 1 },
      regenerator: {
        kind: "boolean",
        op: "difference",
        inputIds: [7, 8],
        originalCenter: at0,
      },
    };
    const pull = (distance) =>
      pushPullFaces({
        source: plate,
        subGeo: { faces: [{ nx: 0, ny: 1, nz: 0 }] },
        distance,
        offset: true,
        allItems: [box, bore, plate],
        printPrecision: 0.01,
      });
    const before = meshVolume((await pull(0)).geometryData);
    const after = meshVolume((await pull(0.1)).geometryData);
    const want = (16 - Math.PI * 0.5 * 0.25) * 0.1;
    expect(
      Math.abs(after - before - want),
      `gained ${after - before}, want ${want}`,
    ).toBeLessThan(5e-4);
  });
});

// Enclosed volume of a closed triangle mesh (divergence theorem).
function meshVolume({ positions, indices }) {
  let v = 0;
  const p = (i) => [
    positions[3 * i],
    positions[3 * i + 1],
    positions[3 * i + 2],
  ];
  for (let t = 0; t < indices.length; t += 3) {
    const [a, b, c] = [p(indices[t]), p(indices[t + 1]), p(indices[t + 2])];
    v +=
      (a[0] * (b[1] * c[2] - b[2] * c[1]) +
        a[1] * (b[2] * c[0] - b[0] * c[2]) +
        a[2] * (b[0] * c[1] - b[1] * c[0])) /
      6;
  }
  return Math.abs(v);
}

// Width along X of the vertices at the body's highest Y.
function topWidth(positions) {
  let top = -Infinity;
  for (let i = 1; i < positions.length; i += 3)
    top = Math.max(top, positions[i]);
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = 0; i < positions.length; i += 3)
    if (Math.abs(positions[i + 1] - top) < 1e-6) {
      lo = Math.min(lo, positions[i]);
      hi = Math.max(hi, positions[i]);
    }
  return hi - lo;
}
