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

import { createRequire } from "module";
import { ensureOcc } from "../occ/init.js";
import { pushPullFaces } from "../occClient.js";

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

  // Pushed in, the same top's sides lean away from it, and the offset trims
  // them where they meet it lower down: the top widens from 1 to 1.5 as it
  // sinks 0.5, and 0.625 goes, where a prism would leave a lip on each side
  // and take 0.5.  It is the prism plus a thin column beyond each edge, cut
  // from the body, so all the column takes is the lip.
  it("offset mode trims the sloping sides to meet a pushed top", async () => {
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
    const pushed = await pushPullFaces({
      source: trapezoid,
      subGeo: { faces: [{ nx: 0, ny: 1, nz: 0 }] },
      distance: -0.5,
      offset: true,
      allItems: [trapezoid],
      printPrecision: 0.01,
    });
    const v = meshVolume(pushed.geometryData);
    expect(v, `volume ${v}`).toBeCloseTo(0.875, 6);
    expect(topWidth(pushed.geometryData.positions)).toBeCloseTo(1.5, 6);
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

// Offset Faces results used to be stored however BRepOffset returned them.  On
// a body with a hole through it that is a closed shell, not a solid: it drew
// and measured right, and the next boolean refused it (a shell can't be fused
// with a solid), so the failure showed up as a later join "producing
// nothing".  A Fusion import's lid broke that way at its first offset.
describe("an Offset Faces result is a solid later steps can build on", () => {
  const takesBoolean = (id) =>
    !!addon.booleanOp([id, addon.makeBox(50, 50, 50, 51, 51, 51)], "union");

  it("comes back a solid from a body with a hole through it", () => {
    // Slanted walls, so the leg's neighbours aren't square to it and the
    // offset, not a prism, moves it.
    const slab = () =>
      addon.makeExtrude(
        new Float64Array([-2, -2, 2, -2, 1.5, 2, -1.5, 2]),
        [],
        0,
        0,
        1,
      );
    const frame = addon.booleanOp(
      [slab(), addon.makeBox(-0.5, -0.5, -1, 0.5, 0.5, 2)],
      "difference",
    );
    const n = Math.hypot(4, 0.5);
    const leg = {
      faces: [{ nx: 4 / n, ny: 0.5 / n, nz: 0, cx: 1.75, cy: 0, cz: 0.5 }],
    };
    const moved = addon.pushPullFaces(frame, leg, -0.2, true);
    expect(takesBoolean(moved), "a boolean takes the result").toBe(true);
    // The same offset of the same slab without the hole, less the hole.
    const want =
      addon.shapeVolume(addon.pushPullFaces(slab(), leg, -0.2, true)) - 1;
    const v = addon.shapeVolume(moved);
    expect(Math.abs(v - want), `volume ${v}, want ${want}`).toBeLessThan(1e-9);
  });

  // It used to come back as an empty shape with an id, as if it had worked,
  // and the body vanished.  OCC's offset can lose a body in the same way at a
  // distance that fits (a scanned speaker's back, 320 cm3, became two faces
  // turned inside out); no simple shape found does that, so this is the case
  // that holds the check.
  it("refuses a face pushed out through the far side of the body", () => {
    const slab = addon.makeExtrude(
      new Float64Array([-2, -2, 2, -2, 1.5, 2, -1.5, 2]),
      [],
      0,
      0,
      1,
    );
    const n = Math.hypot(4, 0.5);
    const side = {
      faces: [{ nx: 4 / n, ny: 0.5 / n, nz: 0, cx: 1.75, cy: 0, cz: 0.5 }],
    };
    expect(() => addon.pushPullFaces(slab, side, -5, true)).toThrow(
      "Push/pull failed — try a smaller distance (nothing of the body would be left)",
    );
    // Nearly through still leaves what is left.
    const left = addon.shapeVolume(addon.pushPullFaces(slab, side, -3.6, true));
    expect(left).toBeGreaterThan(0.2);
  });

  // A cut can leave a body in two lumps, which Fusion keeps as one body when
  // it names neither apart (a tape dispenser's sliver).  BRepOffset refuses
  // shells that aren't connected, so the lump holding the face is offset on
  // its own and the other kept as it was.
  it("offsets a face of one solid of a body made of two", () => {
    // A cone's side, whose caps aren't square to it, so BRepOffset moves it.
    const cone = () => addon.makeCone(0, 1, 0.5, 1);
    const body = addon.booleanOp(
      [cone(), addon.makeBox(10, 0, 0, 11, 1, 1)],
      "union",
    );
    const n = Math.hypot(1, 0.5);
    const side = {
      faces: [
        {
          nx: 1 / n,
          ny: 0.5 / n,
          nz: 0,
          cx: 0.75,
          cy: 0.5,
          cz: 0,
          onFace: true,
        },
      ],
    };
    for (const d of [0.1, -0.05]) {
      const moved = addon.pushPullFaces(body, side, d, true);
      // The cone offset alone, and the box as it was.
      const want =
        addon.shapeVolume(addon.pushPullFaces(cone(), side, d, true)) + 1;
      const v = addon.shapeVolume(moved);
      expect(
        Math.abs(v - want),
        `by ${d}: volume ${v}, want ${want}`,
      ).toBeLessThan(1e-9);
      const box = addon.booleanOp(
        [moved, addon.makeBox(5, -5, -5, 15, 5, 5)],
        "intersection",
      );
      const bv = addon.shapeVolume(box);
      expect(Math.abs(bv - 1), `by ${d}: the box's volume ${bv}`).toBeLessThan(
        1e-9,
      );
      expect(takesBoolean(moved), `by ${d}: a boolean takes it`).toBe(true);
    }
  });

  // Pocket ceilings offset down flush with the bottom.  BRepOffset left this
  // plate's bottom in five faces, and on a Fusion import's base gave an
  // invalid solid.  Each ceiling's neighbours are square to it, so the offset
  // is the prism a pull makes, which fills the pockets and leaves the bottom
  // one face, as Fusion has it -- the import's next step extrudes all of it.
  it("fills pockets offset flush with the bottom, leaving one bottom face", () => {
    let plate = addon.makeBox(-2, 0, -2, 2, 1, 2);
    const at = [
      [-1.2, -1.2],
      [1.2, -1.2],
      [-1.2, 1.2],
      [1.2, 1.2],
    ];
    for (const [x, z] of at)
      plate = addon.booleanOp(
        [plate, addon.makeBox(x - 0.4, 0, z - 0.4, x + 0.4, 0.5, z + 0.4)],
        "difference",
      );
    const ceilings = at.map(([x, z]) => ({
      nx: 0,
      ny: -1,
      nz: 0,
      cx: x,
      cy: 0.5,
      cz: z,
    }));
    const filled = addon.pushPullFaces(plate, { faces: ceilings }, 0.5, true);
    const v = addon.shapeVolume(filled);
    expect(Math.abs(v - 16), `volume ${v}`).toBeLessThan(1e-9);
    expect(takesBoolean(filled), "a boolean takes the result").toBe(true);
    const bottom = addon.faceOutline(
      filled,
      { faces: [{ nx: 0, ny: -1, nz: 0, cx: 0, cy: 0, cz: 0, onFace: true }] },
      0.001,
    );
    expect(bottom?.loops.length, "loops round the bottom face").toBe(1);
  });

  // A rim's inside corner with a triangular gusset that hangs below the rim
  // as a tab, its two square legs pushed in under the 45-degree side.
  // BRepOffset left out the edge between that side and the rim's underside
  // where the tab's top got narrower: here an invalid solid, and on a Fusion
  // lid one that passed BRepCheck and measured MORE volume than before the
  // push.  The side leans over the legs, so the push is the prism cut.
  it("pushes a corner tab's legs in under its sloping side by the strip they sweep", () => {
    const leg = 0.7;
    const tab = 0.18;
    const t = 0.02;
    const rim = addon.booleanOp(
      [
        addon.makeBox(-1, -1, tab, 5, 5, tab + 0.5),
        addon.makeBox(0, 0, tab - 1, 4, 4, tab + 0.4),
      ],
      "difference",
    );
    const gusset = addon.makeExtrude(
      new Float64Array([4, 4, 4 - leg, 4, 4, 4 - leg]),
      [],
      0,
      0,
      tab + 0.4,
    );
    const body = addon.booleanOp([rim, gusset], "union");
    const legs = {
      faces: [
        {
          nx: 0,
          ny: 1,
          nz: 0,
          cx: 4 - leg / 2,
          cy: 4,
          cz: tab / 2,
          onFace: true,
        },
        {
          nx: 1,
          ny: 0,
          nz: 0,
          cx: 4,
          cy: 4 - leg / 2,
          cz: tab / 2,
          onFace: true,
        },
      ],
    };
    const pushed = addon.pushPullFaces(body, legs, -t, true);
    // The tab's section shrinks from legs of `leg` to legs of `leg - 2t`.
    const want =
      addon.shapeVolume(body) - 0.5 * (leg ** 2 - (leg - 2 * t) ** 2) * tab;
    const v = addon.shapeVolume(pushed);
    expect(Math.abs(v - want), `volume ${v}, want ${want}`).toBeLessThan(1e-9);
    const m = meshVolume(addon.tessellate(pushed, 0.01));
    expect(Math.abs(m - v), `mesh ${m}, solid ${v}`).toBeLessThan(1e-4);
    expect(takesBoolean(pushed), "a boolean takes the result").toBe(true);
  });

  // Fusion's Offset Faces carries a chamfer along with the face it bevels: a
  // chess board base's countersinks, its bottom offset 1 mm down, came out
  // 1 mm lower and no wider, the bores run on down to meet them.  Extended as
  // a cone, as BRepOffset does it, the base came out 0.068 cm3 short.  So the
  // body only gains or loses the bottom's area less the bore's.  The bores
  // differ only in how their cylinder is laid out, and each tripped something:
  // mirrored, its merge came back invalid (and the fallback had been
  // rewritten by the failed merge); turned over, the cone met it in two arcs,
  // not one circle; mirrored and turned, the merge made one face going 2 rad
  // past a full turn, which BRepCheck passes and the mesher draws wrong.
  it("carries a countersink along with the bottom face it opens in", () => {
    const bores = {
      plain: () => addon.makeCylinder(-1.5, 0.285, 3),
      mirrored: () =>
        addon.mirrorShape(addon.makeCylinder(-1.5, 0.285, 3), 0, 0, 0, 0, 1, 0),
      "turned over": () =>
        addon.transformShape(
          addon.makeCylinder(-1.5, 0.285, 3),
          0,
          0,
          0,
          Math.PI,
          0,
          0,
        ),
      "mirrored and turned": () =>
        addon.mirrorShape(
          addon.transformShape(
            addon.makeCylinder(-1.5, 0.285, 3),
            0,
            0,
            0,
            Math.PI,
            1,
            0,
          ),
          0,
          0,
          0,
          0,
          1,
          0,
        ),
    };
    const plate = (bore) =>
      addon.booleanOp(
        [
          addon.booleanOp(
            [addon.makeBox(-2, 0, -2, 2, 1, 2), bore()],
            "difference",
          ),
          addon.makeCone(-0.0001, 0.3851, 0.285, 0.1001),
        ],
        "difference",
      );
    const bottom = {
      faces: [{ nx: 0, ny: -1, nz: 0, cx: 1.5, cy: 0, cz: 1.5, onFace: true }],
    };
    const area = 16 - Math.PI * 0.285 ** 2;
    for (const [name, bore] of Object.entries(bores))
      for (const d of [0.1, -0.05]) {
        const at = `${name} bore by ${d}`;
        const p = plate(bore);
        const moved = addon.pushPullFaces(p, bottom, d, true);
        const want = addon.shapeVolume(p) + d * area;
        const v = addon.shapeVolume(moved);
        expect(
          Math.abs(v - want),
          `${at}: volume ${v}, want ${want}`,
        ).toBeLessThan(1e-9);
        const m = meshVolume(addon.tessellate(moved, 0.001));
        expect(Math.abs(m - v), `${at}: mesh ${m}, solid ${v}`).toBeLessThan(
          1e-3,
        );
        expect(takesBoolean(moved), `${at}: a boolean takes the result`).toBe(
          true,
        );
        // With the bore's seams kept, the rest still merges: the plate's
        // side is one face again, as tall as the plate now is.
        const side = addon.faceOutline(
          moved,
          {
            faces: [
              { nx: 1, ny: 0, nz: 0, cx: 2, cy: 0.5, cz: 0, onFace: true },
            ],
          },
          0.001,
        );
        const ys = [...(side?.loops[0].pts ?? [])].filter(
          (_, i) => i % 3 === 1,
        );
        const tall = Math.max(...ys) - Math.min(...ys);
        expect(
          Math.abs(tall - (1 + d)),
          `${at}: side ${tall} tall`,
        ).toBeLessThan(1e-9);
      }
  });

  it("carries a chamfered round end's chamfer along with the end face", () => {
    const post = () =>
      addon.booleanOp(
        [
          addon.makeCylinder(0, 1, 2),
          addon.booleanOp(
            [
              addon.makeCylinder(1.8, 1.1, 0.3),
              addon.makeCone(1.8, 1, 0.8, 0.2),
            ],
            "difference",
          ),
        ],
        "difference",
      );
    const end = {
      faces: [{ nx: 0, ny: 1, nz: 0, cx: 0.3, cy: 2, cz: 0, onFace: true }],
    };
    for (const d of [0.3, -0.1]) {
      const p = post();
      const moved = addon.pushPullFaces(p, end, d, true);
      const want = addon.shapeVolume(p) + d * Math.PI;
      const v = addon.shapeVolume(moved);
      expect(
        Math.abs(v - want),
        `by ${d}: volume ${v}, want ${want}`,
      ).toBeLessThan(1e-9);
      expect(takesBoolean(moved), `by ${d}: a boolean takes the result`).toBe(
        true,
      );
    }
  });

  // A peg standing on the face, its foot chamfered: the face's loop round
  // the foot is the cone's wide circle, and the cone runs up out of the face
  // to the peg.  Fusion carries the chamfer whole with the face, as it does a
  // countersink's, and the plain peg above it gets shorter (a tape
  // dispenser's hinge peg); BRepOffset left two faces elsewhere on that body
  // unorientable.
  it("carries a peg's chamfered foot along with the face it stands on", () => {
    const part = (top) =>
      addon.booleanOp(
        [
          addon.booleanOp(
            [
              addon.makeBox(-2, 0, -2, 2, top, 2),
              addon.makeCylinder(top, 0.15, 2 - top),
            ],
            "union",
          ),
          addon.makeCone(top, 0.3, 0.15, 0.15),
        ],
        "union",
      );
    const face = {
      faces: [{ nx: 0, ny: 1, nz: 0, cx: 1.5, cy: 1, cz: 1.5, onFace: true }],
    };
    for (const d of [0.1, -0.05]) {
      const moved = addon.pushPullFaces(part(1), face, d, true);
      const gap = apart(moved, part(1 + d));
      expect(gap, `by ${d}: volume apart ${gap}`).toBeLessThan(1e-9);
      expect(takesBoolean(moved), `by ${d}: a boolean takes it`).toBe(true);
    }
  });

  // BRepOffset rebuilds every face of the body, and where it meets two
  // spline sides again it can leave a vertex a micron or so further from the
  // new edge than the tolerance it gave it.  BRepCheck then calls the solid
  // invalid, and a Fusion label cog's offset was refused although its volume
  // matched Fusion's to 2e-7.  A flower of cubic beziers with a stadium boss
  // on it does the same: the boss's flat is pushed in, its round ends follow
  // (they meet it tangentially), and the result comes back valid.
  it("offsets a flat on a body whose spline sides the offset rebuilds a hair off", () => {
    const flower = (n) => {
      const pts = [];
      const runs = [];
      const at = (a, r) => [r * Math.cos(a), r * Math.sin(a)];
      for (let i = 0; i < n; i++) {
        const a0 = (2 * Math.PI * i) / n;
        const a1 = (2 * Math.PI * (i + 1)) / n;
        const q = (a1 - a0) / 4;
        const b = [at(a0, 2), at(a0 + q, 2.3), at(a1 - q, 2.3), at(a1, 2)];
        for (let k = 0; k < 8; k++) {
          const t = k / 8;
          const w = [(1 - t) ** 3, 3 * (1 - t) ** 2 * t, 3 * (1 - t) * t * t];
          w.push(t ** 3);
          for (const c of [0, 1])
            pts.push(w.reduce((s, wj, j) => s + wj * b[j][c], 0));
        }
        runs.push(i * 8, 8, 2, ...b.flat());
      }
      return addon.makeExtrude(
        new Float64Array(pts),
        [],
        0,
        0,
        1.2,
        new Float64Array(runs),
      );
    };
    // Flats from x = -1 to 1 at y = +-r, half circles of radius r at the ends.
    const area = (r) => 4 * r + Math.PI * r * r;
    const stadium = () => {
      const pts = [];
      const runs = [];
      for (const side of [1, -1]) {
        runs.push(pts.length / 2, 8, 1, side, 0, 0.5, 0, 0, 0, 0, 0);
        for (let k = 0; k <= 8; k++) {
          const a = (side > 0 ? -Math.PI / 2 : Math.PI / 2) + (Math.PI * k) / 8;
          pts.push(side + 0.5 * Math.cos(a), 0.5 * Math.sin(a));
        }
      }
      return addon.makeExtrude(
        new Float64Array(pts),
        [],
        0,
        0,
        2.4,
        new Float64Array(runs),
      );
    };
    const flat = {
      faces: [{ nx: 0, ny: 1, nz: 0, cx: 0, cy: 0.5, cz: 1.8, onFace: true }],
    };
    for (const n of [5, 7]) {
      const body = addon.booleanOp([flower(n), stadium()], "union");
      const before = addon.shapeVolume(body);
      const moved = addon.pushPullFaces(body, flat, -0.01, true);
      // The boss stands 1.2 clear of the flower, all round it 0.01 thinner.
      // Not to 1e-9 as above: the offset re-approximates the spline sides,
      // which moves them by 1.3e-5 and 1.6e-5 here.
      const want = (area(0.5) - area(0.49)) * 1.2;
      const lost = before - addon.shapeVolume(moved);
      expect(
        Math.abs(lost - want),
        `${n} petals: lost ${lost}, want ${want}`,
      ).toBeLessThan(1e-4);
      expect(takesBoolean(moved), `${n} petals: a boolean takes it`).toBe(true);
    }
  });

  // How far apart two solids are: the volume either has that the other
  // hasn't.
  const apart = (a, b) =>
    [
      addon.booleanOp([a, b], "difference"),
      addon.booleanOp([b, a], "difference"),
    ]
      .map((id) => (id ? addon.shapeVolume(id) : 0))
      .reduce((x, y) => x + y);

  // A block with a bore and a cross-shaped keyway cut part way down it, the
  // bore carrying on above the keyway, as a Ryobi bit adapter's does.
  // Offsetting the keyway's 12 walls widens it, and BRepOffset either failed
  // ("could not be offset together", here) or, on the adapter, left out a
  // 0.1 mm step at the top of each wall where the bore above an arm meets the
  // bore beside it, papered over by a 52 um vertex tolerance: a solid that
  // passed BRepCheck and broke at the next copy of its geometry, so the
  // adapter's next offset, of the bore, failed.  The walls are prisms, with a
  // column at each inside corner and a thin one beyond each wall where the
  // bore leans away.  The bore, one face all round once the keyway's walls
  // are unified, is a face BRepOffset can't offset at all; pushed in, it is a
  // ring cut from the body.  Each must match the block cut with the keyway,
  // then the bore, that much wider, and the bore's offset is made after a
  // move, as the recalculation re-centres a body before the next step.
  it("widens a bore's keyway and then the bore as if both were cut wider", () => {
    // Half-width, arm length and bore radius; the keyway is 0.2 deep in a
    // block 0.3 thick.
    const [w, l, r, d] = [0.1, 0.5, 0.4, 0.01];
    const keyed = (w, l, r) => {
      let b = addon.booleanOp(
        [addon.makeBox(-1, 0, -1, 1, 0.3, 1), addon.makeCylinder(-0.1, r, 0.6)],
        "difference",
      );
      b = addon.booleanOp(
        [b, addon.makeBox(-l, -0.1, -w, l, 0.2, w)],
        "difference",
      );
      return addon.booleanOp(
        [b, addon.makeBox(-w, -0.1, -l, w, 0.2, l)],
        "difference",
      );
    };
    // Each wall by a point on it beyond the bore, its normal into the keyway.
    const mid = (Math.sqrt(r * r - w * w) + l) / 2;
    const walls = [];
    for (const s of [1, -1]) {
      for (const x of [mid, -mid])
        walls.push({ nx: 0, ny: 0, nz: -s, cx: x, cy: 0.1, cz: s * w });
      for (const z of [mid, -mid])
        walls.push({ nx: -s, ny: 0, nz: 0, cx: s * w, cy: 0.1, cz: z });
      walls.push({ nx: -s, ny: 0, nz: 0, cx: s * l, cy: 0.1, cz: 0 });
      walls.push({ nx: 0, ny: 0, nz: -s, cx: 0, cy: 0.1, cz: s * l });
    }
    const keyway = { faces: walls.map((f) => ({ ...f, onFace: true })) };
    const widened = addon.pushPullFaces(keyed(w, l, r), keyway, -d, true);
    const gap = apart(widened, keyed(w + d, l + d, r));
    expect(gap, `keyway: volume apart ${gap}`).toBeLessThan(1e-9);
    expect(takesBoolean(widened), "a boolean takes the widened keyway").toBe(
      true,
    );

    const [tx, ty, tz] = [0.4, -1.7, 0.3];
    const moved = addon.transformShape(widened, tx, ty, tz, 0, 0, 0);
    const a = r * Math.SQRT1_2;
    const bore = {
      faces: [
        {
          nx: -Math.SQRT1_2,
          ny: 0,
          nz: -Math.SQRT1_2,
          cx: tx + a,
          cy: ty + 0.1,
          cz: tz + a,
          onFace: true,
        },
      ],
    };
    const wider = addon.pushPullFaces(moved, bore, -d, true);
    const want = keyed(w + d, l + d, r + d);
    const boreGap = apart(
      wider,
      addon.transformShape(want, tx, ty, tz, 0, 0, 0),
    );
    expect(boreGap, `bore: volume apart ${boreGap}`).toBeLessThan(1e-9);
    expect(takesBoolean(wider), "a boolean takes the widened bore").toBe(true);
  });

  // BRepOffset refuses every one of these bodies, as it did 53 Offset Faces
  // of the sample Fusion designs: what sets it off here is a channel, wider
  // below than at the top, that ends part way along.  Each push is a cut, and
  // must come out as the body made that size to begin with.
  describe("faces pushed in beside slopes and round walls", () => {
    const at = (nx, ny, nz, cx, cy, cz) => ({
      nx,
      ny,
      nz,
      cx,
      cy,
      cz,
      onFace: true,
    });
    const top = at(0, 1, 0, 0.2, 1, 1.7);
    const offset = (id, faces, d) =>
      addon.pushPullFaces(id, { faces }, -d, true);
    const cut = (...ids) => addon.booleanOp(ids, "difference");
    const block = (h) => addon.makeBox(0, 0, 0, 4, h, 3);
    const extrude = (...pts) =>
      addon.makeExtrude(new Float64Array(pts), [], 0, 0, 3);
    // A rod along Z from half way through the 3 deep bodies here and out.
    const rod = (x, y, r) =>
      addon.transformShape(
        addon.makeCylinder(0, r, 4),
        x,
        y,
        1.5,
        Math.PI / 2,
        0,
        0,
      );
    const channel = () => rod(1.8, 0.8, 0.4);
    const bore = () =>
      addon.transformShape(addon.makeCylinder(-3, 0.3, 9), 3, 0, 1.5, 0, 0, 0);

    const cases = {
      "round walls that run in under it": () => {
        const body = (h) => cut(block(h), channel());
        return [offset(body(1), [top], 0.1), body(0.9)];
      },
      "a round wall that runs away from it": () => {
        const body = (h) => cut(block(h), channel(), rod(3, 1.1, 0.4));
        return [offset(body(1), [top], 0.1), body(0.9)];
      },
      // The wall's foot runs on down its own slope.
      "a slope standing on it": () => {
        const body = (h) =>
          cut(
            extrude(0, 0, 4, 0, 4, 2, 3.5, 2, 3 - (1 - h) / 2, h, 0, h),
            channel(),
            bore(),
          );
        return [offset(body(1), [top], 0.1), body(0.9)];
      },
      "a seam that divides it": () => {
        const mesh = addon.tessellate(block(1), 0.01, 0.1);
        const sewn = addon.makeSolidFromMesh(
          Float64Array.from(mesh.positions),
          mesh.indices,
          true,
          true,
        );
        return [
          offset(cut(sewn, channel()), [top], 0.1),
          cut(block(0.9), channel()),
        ];
      },
      "the ends of a round groove": () => {
        const body = (r) => cut(block(1), rod(1.8, 1.05, r));
        return [offset(body(0.3), [at(0, 1, 0, 1.8, 0.75, 2)], 0.1), body(0.4)];
      },
      // The cone of a drilled hole's tip runs on up as the hole widens.
      "the cone at the end of a drilled hole": () => {
        const body = (r) =>
          cut(
            block(1),
            ...[
              addon.makeCylinder(0.2 + r, r, 1),
              addon.makeCone(0.2, 0, r, r),
            ].map((id) => addon.transformShape(id, 2, 0, 1.5, 0, 0, 0)),
          );
        const wall = [at(-1, 0, 0, 2.3, 0.8, 1.5)];
        return [offset(body(0.3), wall, 0.02), body(0.32)];
      },
      "the end of a slot with flat and round walls": () => {
        const body = (r) =>
          cut(
            block(1),
            rod(1, 0.5, r),
            rod(2, 0.5, r),
            addon.makeBox(1, 0.5 - r, 1.5, 2, 0.5 + r, 5),
          );
        const walls = [
          at(0, 1, 0, 1.5, 0.3, 2),
          at(0, -1, 0, 1.5, 0.7, 2),
          at(1, 0, 0, 0.8, 0.5, 2),
          at(-1, 0, 0, 2.2, 0.5, 2),
        ];
        return [offset(body(0.2), walls, 0.1), body(0.3)];
      },
    };
    for (const [name, make] of Object.entries(cases))
      it(`moves a face beside ${name}`, () => {
        const [moved, want] = make();
        const gap = apart(moved, want);
        expect(gap, `volume apart ${gap}`).toBeLessThan(1e-7);
        expect(takesBoolean(moved), "a boolean takes it").toBe(true);
      });

    // Fusion carries a chamfer along with the face it bevels, and one case
    // of it doesn't say which slopes it takes for one.
    it("refuses a face beside a slope that could be its chamfer", () => {
      const body = cut(
        extrude(0, 0, 3.5, 0, 3.5, 0.5, 3, 1, 0, 1),
        channel(),
        bore(),
      );
      expect(() => offset(body, [top], 0.1)).toThrow("Push/pull failed");
    });
  });

  // Two sides of a block pulled out meet past the corner between them, which
  // neither side's prism covers: a column along that edge fills it.
  it("pulls two sides of a block out to meet at their corner", () => {
    const sides = {
      faces: [
        { nx: 1, ny: 0, nz: 0, cx: 1, cy: 0.5, cz: 0.5, onFace: true },
        { nx: 0, ny: 0, nz: 1, cx: 0.5, cy: 0.5, cz: 1, onFace: true },
      ],
    };
    const grown = addon.pushPullFaces(
      addon.makeBox(0, 0, 0, 1, 1, 1),
      sides,
      0.2,
      true,
    );
    const gap = apart(grown, addon.makeBox(0, 0, 0, 1.2, 1, 1.2));
    expect(gap, `volume apart ${gap}`).toBeLessThan(1e-9);
  });

  // Fusion makes room round an emboss by offsetting the floor of the pocket
  // it leaves.  On a tape dispenser that floor is a cylinder and the pocket's
  // round ends are ruled, and BRepOffset couldn't offset them together.  Each
  // side runs on along the floor's normals, so the floor thickened along
  // them is the offset.
  it("offsets a slot's floor in a cylinder, its ruled ends running on", async () => {
    const { buildEmbossStamp } = await import("../embossGeometry.js");
    const { buildEmbossStampShape } = await import("../occOps.js");
    const { regionsWithShapes } =
      await import("../sceneObjects/closedLoops.js");
    const end = (cx, a0) => ({
      type: "arc",
      cx,
      cy: 0,
      r: 0.15,
      startAngle: a0,
      endAngle: a0 + Math.PI,
    });
    const [g] = regionsWithShapes(
      [
        { type: "line", x1: -0.25, y1: -0.15, x2: 0.25, y2: -0.15 },
        { type: "line", x1: 0.25, y1: 0.15, x2: -0.25, y2: 0.15 },
        end(0.25, -Math.PI / 2),
        end(-0.25, Math.PI / 2),
      ],
      32,
      0.05,
    );
    const O = { x: 0, y: 0, z: 0 };
    // Sunk 0.05 into a cylinder of radius 1 along Y, where it faces +X.
    const stamp = buildEmbossStamp(
      [
        {
          polygon2D: g.polygon,
          holes: [],
          curves2D: g.curves,
          position: O,
          rotation: O,
        },
      ],
      { cx: 1, cy: 0, cz: 0, nx: 1, ny: 0, nz: 0 },
      { projection: "conform", distanceMm: 0.5, scale: 1, deboss: true },
      [],
      null,
      { cylinder: { ax: 0, ay: 1, az: 0, cx: 0, cy: 0, cz: 0, radius: 1 } },
    );
    const body = addon.booleanOp(
      [addon.makeCylinder(-1, 1, 2), buildEmbossStampShape(stamp)],
      "difference",
    );
    const floor = {
      faces: [{ nx: 1, ny: 0, nz: 0, cx: 0.95, cy: 0, cz: 0, onFace: true }],
    };
    // The slot's area on the wall, which shrinks with the radius as r / 1.
    const area = 0.5 * 0.3 + Math.PI * 0.15 ** 2;
    for (const d of [-0.02, 0.01]) {
      const moved = addon.pushPullFaces(body, floor, d, true);
      expect(moved, `offset by ${d}`).toBeGreaterThan(0);
      const r = 0.95 + d;
      const want =
        addon.shapeVolume(body, 1e-7) + (area * (r * r - 0.95 * 0.95)) / 2;
      const v = addon.shapeVolume(moved, 1e-7);
      expect(
        Math.abs(v - want),
        `by ${d}: volume ${v}, want ${want}`,
      ).toBeLessThan(1e-7);
      expect(takesBoolean(moved), `by ${d}: a boolean takes it`).toBe(true);
    }
  });
});
