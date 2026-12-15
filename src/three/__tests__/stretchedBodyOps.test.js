// A chamfer, push/pull, shell, draft or hole on a scaled body works on the
// body as drawn.  They used to work on its UNSCALED shape and keep the body's
// scale, so the result was stretched afterwards: a 0.2 chamfer on a body
// scaled 2 along X came out 0.4 by 0.2, a uniform scale of 2 doubled it, and a
// 12 degree draft on a body made twice as tall read 6.  Now the op builds the
// source with its scale in, carries the selection (picked on the unscaled
// mesh) onto it, and its result is drawn at scale 1.

import { describe, it, expect, vi, beforeAll } from "vitest";

let storeState = {
  pendingOperations: 0,
  beginOperation() {},
  endOperation() {},
  variables: [],
};
vi.mock("../../store", () => {
  const useStore = () => null;
  useStore.getState = () => storeState;
  useStore.setState = (patch) => {
    storeState = { ...storeState, ...patch };
  };
  return { useStore };
});
vi.mock("three/addons/lines/Line2.js", () => ({ Line2: class {} }));
vi.mock("three/addons/lines/LineMaterial.js", () => ({
  LineMaterial: class {},
}));
vi.mock("three/addons/lines/LineGeometry.js", () => ({
  LineGeometry: class {
    setPositions() {}
  },
}));
vi.mock("../objectMaterials.js", () => ({ createMaterial: () => ({}) }));

import { ensureOcc } from "../occ/init.js";
import {
  chamferOrFilletItem,
  pushPullFaces,
  shellItem,
  holeItem,
  draftItem,
  performCsg,
} from "../occClient.js";
import { recalculateTimeline } from "../regenerateOrchestrator.js";

beforeAll(async () => {
  await ensureOcc();
}, 60000);

const O = { x: 0, y: 0, z: 0 };
const cube = (scale) => ({
  id: 1,
  type: "cube",
  position: O,
  rotation: O,
  scale,
});
const STRETCH = { x: 2, y: 1, z: 1 };
const O1 = { x: 1, y: 1, z: 1 };
// The +X face and the edge up Z at its top, as picked on the unscaled
// 2 x 2 x 2 mesh.
const plusX = { nx: 1, ny: 0, nz: 0, cx: 1, cy: 0, cz: 0 };
const topRightEdge = { ax: 1, ay: 1, az: -1, bx: 1, by: 1, bz: 1 };

function meshVolume({ positions: P, indices: I }) {
  let v = 0;
  for (let t = 0; t < I.length; t += 3) {
    const [a, b, c] = [I[t] * 3, I[t + 1] * 3, I[t + 2] * 3];
    v +=
      P[a] * (P[b + 1] * P[c + 2] - P[b + 2] * P[c + 1]) -
      P[a + 1] * (P[b] * P[c + 2] - P[b + 2] * P[c]) +
      P[a + 2] * (P[b] * P[c + 1] - P[b + 1] * P[c]);
  }
  return v / 6;
}
const extent = (positions, k) => {
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = k; i < positions.length; i += 3) {
    lo = Math.min(lo, positions[i]);
    hi = Math.max(hi, positions[i]);
  }
  return [lo, hi];
};

describe("an op on a scaled body measures what is drawn", () => {
  it("a chamfer is the size it was given, stretched or scaled evenly", async () => {
    for (const [scale, want] of [
      // 4 x 2 x 2 less a 0.2 x 0.2 corner 2 long.
      [STRETCH, 16 - 0.02 * 2],
      // 4 x 4 x 4 less a 0.2 x 0.2 corner 4 long.
      [{ x: 2, y: 2, z: 2 }, 64 - 0.02 * 4],
    ]) {
      const r = await chamferOrFilletItem({
        source: cube(scale),
        subGeo: { edges: [topRightEdge], faces: [] },
        amount: 0.2,
        segments: 1,
        allItems: [],
        printPrecision: 0.01,
      });
      const v = meshVolume(r.geometryData);
      expect(
        Math.abs(v - want),
        `scale ${JSON.stringify(scale)}: volume ${v}, want ${want}`,
      ).toBeLessThan(1e-6);
      // The stored selection stays in the frame it was picked in.
      const e = r.resolvedSubGeo.edges[0];
      expect([e.ax, e.ay, e.bz]).toEqual([1, 1, 1]);
    }
  });

  it("a push/pull moves the face by its distance", async () => {
    const r = await pushPullFaces({
      source: cube(STRETCH),
      subGeo: { faces: [plusX] },
      distance: 0.5,
      allItems: [],
      printPrecision: 0.01,
    });
    const [lo, hi] = extent(r.geometryData.positions, 0);
    expect(hi - lo, `x extent ${hi - lo}`).toBeCloseTo(4.5, 9);
  });

  it("a shell's wall is the thickness it was given on every side", async () => {
    const r = await shellItem({
      source: cube(STRETCH),
      thickness: 0.1,
      openFaces: [{ nx: 0, ny: 1, nz: 0, cx: 0, cy: 1, cz: 0 }],
      allItems: [],
      printPrecision: 0.01,
    });
    // 4 x 2 x 2 less a 3.8 x 1.9 x 1.8 void open at the top.
    const want = 16 - 3.8 * 1.9 * 1.8;
    const v = meshVolume(r.geometryData);
    expect(Math.abs(v - want), `volume ${v}, want ${want}`).toBeLessThan(1e-6);
  });

  it("a draft tapers by its angle over the height drawn", async () => {
    const r = await draftItem({
      source: cube({ x: 1, y: 2, z: 1 }),
      neutral: { nx: 0, ny: 1, nz: 0, cx: 0, cy: 1, cz: 0 },
      faces: [plusX],
      angleDeg: 12,
      flip: false,
      allItems: [],
      printPrecision: 0.01,
    });
    const { positions } = r.geometryData;
    const { cx, cy } = r.centerOffset;
    let bottomX = -Infinity;
    for (let i = 0; i < positions.length; i += 3)
      if (positions[i + 1] + cy < -1.9)
        bottomX = Math.max(bottomX, positions[i] + cx);
    // Neutral at the top (y = 2): the bottom edge 4 below moves 4 tan 12.
    const want = 4 * Math.tan((12 * Math.PI) / 180);
    expect(Math.abs(bottomX - 1), `bottom edge at x ${bottomX}`).toBeCloseTo(
      want,
      6,
    );
  });

  it("a hole is round, its size, where it was picked", async () => {
    // Picked at x 0.5 on the unscaled top: x 1 on the body drawn.
    const r = await holeItem({
      source: cube(STRETCH),
      hole: {
        point: { x: 0.5, y: 1, z: 0 },
        dir: { x: 0, y: -1, z: 0 },
        length: 20,
        diameter: 5,
      },
      allItems: [],
      printPrecision: 0.01,
    });
    const { positions } = r.geometryData;
    const { cx, cy, cz } = r.centerOffset;
    // The bore's rim on the top face: every vertex there off the outline,
    // 0.25 from the hole's axis.
    const rim = [];
    for (let i = 0; i < positions.length; i += 3) {
      const x = positions[i] + cx;
      const y = positions[i + 1] + cy;
      const z = positions[i + 2] + cz;
      if (y > 0.999 && Math.abs(x) < 1.9 && Math.abs(z) < 0.9)
        rim.push(Math.hypot(x - 1, z));
    }
    expect(rim.length, "rim vertices").toBeGreaterThan(8);
    for (const d of rim) expect(d, `rim at ${d}`).toBeCloseTo(0.25, 6);
  });
});

describe("a body an op built on its drawn source rebuilds where it is drawn", () => {
  // The push/pull result as its step stores it, used as a later op's input:
  // rebuilt from its recipe, it must land on its drawn mesh.  Rebuilt on the
  // unscaled source (the old recipe path) it came out 2.5 wide, not 4.5.
  it("its recipe rebuild matches its mesh", async () => {
    const source = cube(STRETCH);
    const subGeo = { faces: [plusX] };
    const r = await pushPullFaces({
      source,
      subGeo,
      distance: 0.5,
      allItems: [],
      printPrecision: 0.01,
    });
    const { cx, cy, cz } = r.centerOffset;
    const pulled = {
      id: 1,
      type: "csg",
      position: { x: cx, y: cy, z: cz },
      rotation: O,
      scale: { x: 1, y: 1, z: 1 },
      geometryData: r.geometryData,
      regenerator: {
        kind: "pushpull",
        drawnScale: true,
        source,
        subGeo,
        distance: 0.5,
        centerOffset: r.centerOffset,
      },
    };
    const far = {
      ...cube({ x: 1, y: 1, z: 1 }),
      id: 2,
      position: { x: 50, y: 50, z: 50 },
    };
    const cut = await performCsg({
      selectedItems: [pulled, far],
      allItems: [pulled, far],
      operation: "difference",
      printPrecision: 0.01,
    });
    const P = cut.geometryData.positions;
    const box = [0, 1, 2].map((k) =>
      extent(P, k).map(
        (v) => v + [cut.position.x, cut.position.y, cut.position.z][k],
      ),
    );
    expect(
      box.flat().map((v) => Math.round(v * 1e6) / 1e6),
      `world box ${JSON.stringify(box)}`,
    ).toEqual([-2, 2.5, -1, 1, -1, 1]);
  });
});

describe("an op saved before is rebuilt on its body as drawn", () => {
  // A cube made twice as tall, then drafted 12 degrees at +X about its top by
  // the old code: its step has no scale (the item kept 1, 2, 1), and its
  // position is the centre of the UNSCALED result, whose foot went out 2 tan
  // 12.  Recalculated, it is built on the tall cube -- the foot goes out 4
  // tan 12, so its centre is twice as far over -- drawn at scale 1, and placed
  // from scratch: the -X face stays at -1.  Kept at its old position, the
  // body sat 0.21 too far to -X.
  it("comes out the drawn size, at scale 1, with its fixed face in place", async () => {
    const tall = { x: 1, y: 2, z: 1 };
    const neutral = { nx: 0, ny: 1, nz: 0, cx: 0, cy: 1, cz: 0 };
    const draft = {
      neutral,
      faces: [plusX],
      angleDeg: 12,
      flip: false,
      allItems: [],
      printPrecision: 0.01,
    };
    // Where the old code put it: the centre of the draft on the unscaled cube.
    const old = await draftItem({ ...draft, source: cube(O1) });
    const { cx, cy, cz } = old.centerOffset;
    expect(cx, "the old centre is off the cube's").toBeGreaterThan(0.1);
    storeState = {
      ...storeState,
      items: [],
      activeHistoryId: null,
      setRegenProgress: () => {},
      history: [
        {
          id: "a",
          instruction: { type: "create", item: cube(O1) },
        },
        {
          id: "b",
          instruction: { type: "transform", itemId: 1, scale: tall },
        },
        {
          id: "c",
          instruction: {
            type: "modify",
            itemId: 1,
            patches: {
              type: "csg",
              position: { x: cx, y: cy, z: cz },
              regenerator: {
                kind: "draft",
                source: cube(tall),
                neutral,
                faces: [plusX],
                angleDeg: 12,
                flip: false,
                centerOffset: old.centerOffset,
                basePosition: O,
                regeneratedAt: null,
              },
              geometryData: old.geometryData,
            },
          },
        },
      ],
    };
    await recalculateTimeline();
    const item = storeState.items.find((i) => i.id === 1);
    expect(item.scale).toEqual(O1);
    expect(item.regenerator.drawnScale).toBe(true);
    const [lo, hi] = extent(item.geometryData.positions, 0);
    const world = [item.position.x + lo, item.position.x + hi];
    const foot = 4 * Math.tan((12 * Math.PI) / 180);
    expect(
      world.map((v) => Math.round(v * 1e6) / 1e6),
      `world x ${world}`,
    ).toEqual([-1, Math.round((1 + foot) * 1e6) / 1e6]);
    // The step now says so, or a replay would draw it stretched again.
    const step = storeState.history.find((h) => h.id === "c");
    expect(step.instruction.patches.scale).toEqual(O1);
  });
});

describe("a pick on a drawn op's result is carried into its source's frame", () => {
  // The result mesh is the stretched body less its centre offset; the step's
  // selection is in the unscaled frame it was first picked in.  Merged without
  // undoing the stretch, the second edge sat at x -2 on a body whose recipe
  // puts it at -1, matched nothing, and the append bevelled one edge only.
  it("an appended chamfer bevels the new edge too", async () => {
    const { buildChamferSourceAndSubGeo } =
      await import("../cameraControls/chamferCommit.js");
    const source = cube(STRETCH);
    const subGeo = { edges: [topRightEdge], faces: [] };
    const first = await chamferOrFilletItem({
      source,
      subGeo,
      amount: 0.2,
      segments: 1,
      allItems: [],
      printPrecision: 0.01,
    });
    const { cx, cy, cz } = first.centerOffset;
    const chamfered = {
      id: 1,
      type: "csg",
      position: O,
      rotation: O,
      scale: O1,
      geometryData: first.geometryData,
      regenerator: {
        kind: "chamfer",
        drawnScale: true,
        source,
        subGeo: first.resolvedSubGeo,
        amount: 0.2,
        segments: 1,
        centerOffset: first.centerOffset,
      },
    };
    // The top-left edge up Z, picked on the chamfered body's mesh.
    const picked = {
      edges: [
        {
          ax: -2 - cx,
          ay: 1 - cy,
          az: -1 - cz,
          bx: -2 - cx,
          by: 1 - cy,
          bz: 1 - cz,
        },
      ],
      faces: [],
    };
    const merged = buildChamferSourceAndSubGeo({
      item: chamfered,
      items: [chamfered],
      selectedSubGeometry: picked,
      amount: 0.2,
      segments: 1,
      printPrecision: 0.01,
    });
    const e = merged.subGeo.edges[1];
    expect([e.ax, e.ay, e.az].map((v) => Math.round(v * 1e9) / 1e9)).toEqual([
      -1, 1, -1,
    ]);
    const both = await chamferOrFilletItem({
      source: merged.source,
      subGeo: merged.subGeo,
      amount: 0.2,
      segments: 1,
      allItems: [],
      printPrecision: 0.01,
    });
    const v = meshVolume(both.geometryData);
    const want = 16 - 0.02 * 2 * 2;
    expect(Math.abs(v - want), `volume ${v}, want ${want}`).toBeLessThan(1e-6);
  });

  // The other direction: a retarget pre-selects the step's faces on the
  // result mesh, which is drawn stretched.  Unstretched, the +X face's centre
  // landed inside the body and the overlay opened with nothing picked.
  it("a push/pull retarget pre-selects the face on the drawn mesh", async () => {
    const { beginPushPullRetarget } =
      await import("../cameraControls/pushPull.js");
    const source = cube(STRETCH);
    const subGeo = { faces: [plusX] };
    const r = await pushPullFaces({
      source,
      subGeo,
      distance: 0.5,
      allItems: [],
      printPrecision: 0.01,
    });
    let selected = null;
    storeState = {
      ...storeState,
      items: [
        {
          id: 1,
          type: "csg",
          position: O,
          rotation: O,
          scale: O1,
          geometryData: r.geometryData,
          regenerator: {
            kind: "pushpull",
            drawnScale: true,
            source,
            subGeo,
            distance: 0.5,
            centerOffset: r.centerOffset,
          },
        },
      ],
      setSelectedSubGeometry: (s) => {
        selected = s;
      },
      setPushPullSelectMode: () => {},
      setPushPullRetargetTarget: () => {},
    };
    beginPushPullRetarget(1, "e");
    const [, hi] = extent(r.geometryData.positions, 0);
    const f = selected.faces[0];
    // Before the pull the +X face sat at x 2 drawn, which the mesh, pulled
    // 0.5 and centred, has at its far side less 0.5.
    expect(f.cx, `face at x ${f.cx}, mesh +X side at ${hi}`).toBeCloseTo(
      hi - 0.5,
      9,
    );
    expect([f.nx, f.ny, f.nz]).toEqual([1, 0, 0]);
  });
});
