// Machine-enforced lockstep between the TWO OCC implementations: every op
// runs through src/three/occOps.js (what vitest normally exercises) AND
// electron/occ-bridge.cjs (what the shipped Electron app actually runs), and
// the results must agree.  A change to op/transform/CSG logic made in one
// file but not the other passes every other unit test while silently doing
// nothing (or the wrong thing) in the app — the most expensive recurring bug
// class in this codebase (see the ⚠️ lockstep rule in CLAUDE.md).
//
// Both implementations load the SAME native addon module (node's require
// cache resolves them to one instance), so any result drift is JS-side
// recipe/transform drift — exactly what this suite exists to catch.

import { describe, it, expect, beforeAll } from "vitest";
import { createRequire } from "module";
import { ensureOcc } from "../init.js";
import { ops } from "../../occOps.js";
import { buildEmbossStamp } from "../../embossGeometry.js";
import { regionsWithShapes } from "../../sceneObjects/closedLoops.js";
import { applyEulerXYZ, buildBrushTransform } from "../../csgUtils.js";
import { meshVolume } from "../../fusionImport/meshes.js";
import { budget } from "../../../testBudget.js";
import { flushWedgeMesh } from "./fixtures/flushWedge.js";

const bridge = createRequire(import.meta.url)(
  "../../../../electron/occ-bridge.cjs",
);

beforeAll(async () => {
  await ensureOcc();
}, 60000);

const O = { x: 0, y: 0, z: 0 };
const S = { x: 1, y: 1, z: 1 };
const cube = (id, over = {}) => ({
  id,
  type: "cube",
  position: O,
  rotation: O,
  scale: S,
  ...over,
});

const summarize = (g) => {
  const p = g.positions;
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < p.length; i += 3)
    for (let k = 0; k < 3; k++) {
      min[k] = Math.min(min[k], p[i + k]);
      max[k] = Math.max(max[k], p[i + k]);
    }
  return {
    vertCount: p.length / 3,
    triCount: (g.indices?.length ?? p.length / 3) / 3,
    bbox: [...min, ...max].map((v) => Number(v.toFixed(6))),
  };
};

// Run the op through both implementations and require identical geometry
// summaries and centerOffsets.  Args are JSON-cloned per run so neither
// implementation can leak mutations into the other.
async function parity(op, args) {
  const a = await ops[op](JSON.parse(JSON.stringify(args)));
  const b = await bridge[op](JSON.parse(JSON.stringify(args)));
  expect(b).toBeTruthy();
  expect(a).toBeTruthy();
  expect(summarize(b.geometryData)).toEqual(summarize(a.geometryData));
  if (a.centerOffset || b.centerOffset) {
    for (const k of ["cx", "cy", "cz"])
      expect(b.centerOffset[k]).toBeCloseTo(a.centerOffset[k], 6);
  }
  return a;
}

// Width along X of the vertices at the body's highest Y.
function topWidth(p) {
  let top = -Infinity;
  for (let i = 1; i < p.length; i += 3) top = Math.max(top, p[i]);
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = 0; i < p.length; i += 3)
    if (Math.abs(p[i + 1] - top) < 1e-6) {
      lo = Math.min(lo, p[i]);
      hi = Math.max(hi, p[i]);
    }
  return hi - lo;
}

const edgeYZ = {
  edges: [{ ax: -1, ay: 1, az: 1, bx: 1, by: 1, bz: 1 }],
  faces: [],
};
const topFaceSel = { faces: [{ nx: 0, ny: 1, nz: 0, cx: 0, cy: 1, cz: 0 }] };

describe("occOps.js ↔ occ-bridge.cjs parity", () => {
  it("chamfer (plain, off-centre, rotated, non-uniform scale)", async () => {
    const variants = [
      cube(1),
      cube(1, { position: { x: 2, y: 1, z: -0.5 } }),
      cube(1, { rotation: { x: 0, y: Math.PI / 5, z: 0 } }),
      cube(1, { scale: { x: 1, y: 2, z: 1 } }),
    ];
    for (const c of variants) {
      await parity("chamferOrFilletItem", {
        source: c,
        subGeo: edgeYZ,
        amount: 0.25,
        segments: 1,
        allItems: [c],
        printPrecision: 0.1,
      });
    }
  }, 60000);

  // A 65-degree chamfer 0.15 along the front of a 110-degree corner would
  // need 1.56 of a side 1.06 long; Fusion's rule (`fusionAngle`) takes 0.15
  // and 0.15 tan(65) instead.  The flag has to reach the addon through both.
  it("chamfer at an angle that doesn't fit, by Fusion's rule", async () => {
    const t = Math.tan(Math.PI / 9);
    const poly = [
      { x: 0, y: 0 },
      { x: 2, y: 0 },
      { x: 2 + t, y: 1 },
      { x: 0, y: 1 },
    ];
    // Area centroid, which the extrude is built about.
    let a = 0;
    let cx = 0;
    let cy = 0;
    poly.forEach((p, i) => {
      const q = poly[(i + 1) % poly.length];
      const w = p.x * q.y - q.x * p.y;
      a += w / 2;
      cx += ((p.x + q.x) * w) / 6;
      cy += ((p.y + q.y) * w) / 6;
    });
    cx /= a;
    cy /= a;
    const wedge = cube(8, {
      type: "extrude",
      depth: 0.5,
      profile: { type: "face", polygon2D: poly, holes: [] },
    });
    const x = 2 - cx;
    const y = -cy;
    const args = (fusionAngle) => ({
      source: wedge,
      subGeo: {
        edges: [{ ax: x, ay: y, az: 0, bx: x, by: y, bz: 0.5, dir: [0, 0, 1] }],
        faces: [],
      },
      amount: 0.15,
      angleRad: (65 * Math.PI) / 180,
      fusionAngle,
      segments: 1,
      allItems: [wedge],
      printPrecision: 0.1,
    });
    // The bridge's op throws where occOps' rejects.
    for (const impl of [ops, bridge])
      await expect(
        (async () => impl.chamferOrFilletItem(args(false)))(),
      ).rejects.toThrow(/Chamfer failed/);
    const made = await parity("chamferOrFilletItem", args(true));
    // A later step rebuilds the chamfered body from its recipe, which has to
    // keep the rule too or the rebuild is refused.
    const { source, subGeo, amount, angleRad } = args(true);
    const chamfered = {
      ...wedge,
      type: "csg",
      geometryData: made.geometryData,
      regenerator: {
        kind: "chamfer",
        source,
        subGeo,
        amount,
        angleRad,
        fusionAngle: true,
        segments: 1,
        centerOffset: made.centerOffset,
      },
    };
    await parity("shellItem", {
      source: chamfered,
      thickness: 0.05,
      allItems: [chamfered],
      printPrecision: 0.1,
    });
  }, 60000);

  // A chamfer of two distances: the first on the face the edge's direction
  // names, the second on the other.  Each implementation's result is
  // measured, since the summaries `parity` compares are the same for an
  // equal chamfer: a path that dropped the second distance would agree.
  it("chamfer of two distances", async () => {
    // How far the bevel reaches across the top (y max) and the front (z max).
    const reaches = ({ geometryData: { positions: p } }) => {
      let maxY = -Infinity;
      let maxZ = -Infinity;
      for (let i = 0; i < p.length; i += 3) {
        maxY = Math.max(maxY, p[i + 1]);
        maxZ = Math.max(maxZ, p[i + 2]);
      }
      let topZ = -Infinity;
      let frontY = -Infinity;
      for (let i = 0; i < p.length; i += 3) {
        if (Math.abs(p[i + 1] - maxY) < 1e-6) topZ = Math.max(topZ, p[i + 2]);
        if (Math.abs(p[i + 2] - maxZ) < 1e-6)
          frontY = Math.max(frontY, p[i + 1]);
      }
      return { top: maxZ - topZ, front: maxY - frontY };
    };
    const c = cube(1);
    const args = (dir) => ({
      source: c,
      subGeo: { edges: [{ ...edgeYZ.edges[0], dir }], faces: [] },
      amount: 0.2,
      amount2: 0.5,
      segments: 1,
      allItems: [c],
      printPrecision: 0.1,
    });
    const along = await parity("chamferOrFilletItem", args([1, 0, 0]));
    await parity("chamferOrFilletItem", args([-1, 0, 0]));
    const one = reaches(along);
    expect(
      [one.top, one.front].sort(),
      `reaches ${JSON.stringify(one)}`,
    ).toEqual([expect.closeTo(0.2, 6), expect.closeTo(0.5, 6)]);
    // A later step rebuilds the chamfered body from its recipe.
    const { source, subGeo, amount, amount2 } = args([1, 0, 0]);
    const chamfered = {
      ...c,
      type: "csg",
      geometryData: along.geometryData,
      regenerator: {
        kind: "chamfer",
        source,
        subGeo,
        amount,
        amount2,
        segments: 1,
        centerOffset: along.centerOffset,
      },
    };
    const shell = {
      source: chamfered,
      thickness: 0.05,
      allItems: [chamfered],
      printPrecision: 0.1,
    };
    await parity("shellItem", shell);
    const clone = (v) => JSON.parse(JSON.stringify(v));
    for (const [name, impl] of [
      ["occOps", ops],
      ["bridge", bridge],
    ]) {
      const made = reaches(
        await impl.chamferOrFilletItem(clone(args([1, 0, 0]))),
      );
      expect(made.top, `${name}: across the top`).toBeCloseTo(one.top, 6);
      expect(made.front, `${name}: down the front`).toBeCloseTo(one.front, 6);
      const turned = reaches(
        await impl.chamferOrFilletItem(clone(args([-1, 0, 0]))),
      );
      expect(turned.top, `${name}: edge turned round`).toBeCloseTo(
        one.front,
        6,
      );
      expect(turned.front, `${name}: edge turned round`).toBeCloseTo(
        one.top,
        6,
      );
      const rebuilt = reaches(await impl.shellItem(clone(shell)));
      expect(rebuilt.top, `${name}: rebuilt, across the top`).toBeCloseTo(
        one.top,
        6,
      );
      expect(rebuilt.front, `${name}: rebuilt, down the front`).toBeCloseTo(
        one.front,
        6,
      );
    }
  }, 60000);

  it("fillet", async () => {
    const c = cube(2);
    await parity("chamferOrFilletItem", {
      source: c,
      subGeo: edgeYZ,
      amount: 0.3,
      segments: 3,
      allItems: [c],
      printPrecision: 0.1,
    });
  }, 30000);

  // A fillet of two radii, crossing at a corner.  Dropped anywhere, the second
  // leaves its edge sharp and nothing says so, so each result is measured: on
  // a body stretched along x, and rebuilt by a later step.
  it("fillet of two radii", async () => {
    const c = cube(2, { scale: { x: 1.5, y: 1, z: 1 } });
    const args = {
      source: c,
      subGeo: edgeYZ,
      amount: 0.3,
      more: [
        {
          amount: 0.5,
          subGeo: {
            edges: [{ ax: -1, ay: 1, az: -1, bx: -1, by: 1, bz: 1 }],
            faces: [],
          },
        },
      ],
      segments: 3,
      allItems: [c],
      printPrecision: 0.05,
    };
    const made = await parity("chamferOrFilletItem", args);
    expect(made.resolvedMore.map((m) => m.amount)).toEqual([0.5]);
    const filleted = {
      ...c,
      scale: S,
      type: "csg",
      geometryData: made.geometryData,
      regenerator: {
        kind: "chamfer",
        source: c,
        drawnScale: c.scale,
        subGeo: args.subGeo,
        amount: 0.3,
        more: args.more,
        segments: 3,
        centerOffset: made.centerOffset,
      },
    };
    // How far the top (y max) is from the sides both rounds take it off.
    const inset = ({ geometryData: { positions: p } }) => {
      const at = [0, 1, 2].map((k) => p.filter((_, i) => i % 3 === k));
      const top = Math.max(...at[1]);
      const flat = at[1].map((y, i) => Math.abs(y - top) < 1e-6 && i);
      const on = flat.filter((i) => i !== false);
      return {
        x: Math.min(...on.map((i) => at[0][i])) - Math.min(...at[0]),
        z: Math.max(...at[2]) - Math.max(...on.map((i) => at[2][i])),
      };
    };
    const hole = {
      source: filleted,
      thickness: 0.05,
      allItems: [filleted],
      printPrecision: 0.05,
    };
    const clone = (v) => JSON.parse(JSON.stringify(v));
    for (const [name, impl] of [
      ["occOps", ops],
      ["bridge", bridge],
    ])
      for (const [when, result] of [
        ["made", await impl.chamferOrFilletItem(clone(args))],
        ["rebuilt", await impl.shellItem(clone(hole))],
      ]) {
        const { x, z } = inset(result);
        expect(x, `${name}, ${when}: the 0.5 round`).toBeCloseTo(0.5, 5);
        expect(z, `${name}, ${when}: the 0.3 round`).toBeCloseTo(0.3, 5);
      }
  }, 60000);

  // A cup's wall top, rounded off: a Boolean source, and the round routed
  // through `fullRound` in both implementations.
  it("full-round fillet", async () => {
    const outer = cube(5, {
      type: "cylinder",
      scale: { x: 0.9, y: 0.9, z: 0.9 },
    });
    const inner = cube(6, {
      type: "cylinder",
      position: { x: 0, y: 0.5, z: 0 },
      scale: { x: 0.7, y: 0.7, z: 0.7 },
    });
    const r = await ops.performCsg({
      selectedItems: [outer, inner],
      allItems: [outer, inner],
      operation: "difference",
      printPrecision: 0.1,
    });
    const c = {
      id: 7,
      type: "csg",
      position: r.position,
      rotation: O,
      scale: S,
      geometryData: r.geometryData,
      regenerator: {
        kind: "boolean",
        op: "difference",
        inputIds: [5, 6],
        originalCenter: r.position,
        regeneratedAt: 0.1,
      },
    };
    const round = {
      source: c,
      subGeo: {
        edges: [],
        faces: [{ nx: 0, ny: 1, nz: 0, cx: 0, cy: 0.9, cz: 0 }],
      },
      amount: 0,
      segments: 3,
      fullRound: true,
      allItems: [outer, inner, c],
      printPrecision: 0.1,
    };
    await parity("chamferOrFilletItem", round);
    // And rebuilt from its recipe, as a later step or a recalculation does.
    const step = {
      id: 8,
      type: "csg",
      position: r.position,
      rotation: O,
      scale: S,
      regenerator: { kind: "chamfer", ...round, allItems: undefined },
    };
    const args = {
      source: step,
      allItems: [outer, inner, c, step],
      printPrecision: 0.1,
    };
    const a = await ops.tessellateItem(JSON.parse(JSON.stringify(args)));
    const b = bridge.tessellateItem(JSON.parse(JSON.stringify(args)));
    expect(summarize(b.geometryData)).toEqual(summarize(a.geometryData));
  }, 60000);

  it("boolean union / difference / intersection, incl. scaled + rotated inputs", async () => {
    for (const operation of ["union", "difference", "intersection"]) {
      const a = cube(3, { scale: { x: 1, y: 2, z: 1 } });
      const b = cube(4, {
        position: { x: 1, y: 0.5, z: 0.25 },
        rotation: { x: 0, y: Math.PI / 7, z: 0 },
      });
      await parity("performCsg", {
        selectedItems: [a, b],
        allItems: [a, b],
        operation,
        printPrecision: 0.1,
      });
    }
  }, 60000);

  it("an item's volume, as it is drawn", async () => {
    const oval = cube(5, {
      type: "cylinder",
      scale: { x: 2, y: 3, z: 1 },
    });
    const args = { source: oval, allItems: [oval], printPrecision: 0.1 };
    const volume = await ops.itemVolume(args);
    // Two across and two high before the stretch.
    expect(volume).toBeCloseTo(2 * Math.PI * 6, 5);
    expect(bridge.itemVolume(args)).toBe(volume);
  });

  // The limit is the kernel's, so each implementation reads and lifts it.
  it("time limit, passed and lifted", async () => {
    const box = cube(22);
    const bore = cube(23, {
      type: "cylinder",
      scale: { x: 0.5, y: 2, z: 0.5 },
    });
    for (const run of [ops, bridge]) {
      expect(await run.limitTime({ seconds: 0.001 })).toBe(false);
      await new Promise((r) => setTimeout(r, 5));
      const cut = {
        selectedItems: [box, bore],
        allItems: [box, bore],
        operation: "difference",
        printPrecision: 0.1,
      };
      const given = await Promise.resolve()
        .then(() => run.performCsg(cut))
        .catch(() => null);
      expect(given?.geometryData?.positions?.length ?? 0).toBe(0);
      expect(await run.limitTime({ seconds: 0 })).toBe(true);
      expect(
        (await run.performCsg(cut)).geometryData.positions.length,
      ).toBeGreaterThan(0);
      expect(await run.limitTime({ seconds: 0 })).toBe(false);
    }
  });

  // A stretched box, and a cylinder stretched alike across its section, are
  // built at their size; an oval cylinder is still stretched.  One
  // implementation doing the other's would mesh the plate differently.
  it("boolean of stretched primitives, built at size or stretched alike", async () => {
    const box = cube(30, { scale: { x: 2, y: 0.5, z: 2 } });
    for (const scale of [
      { x: 0.5, y: 1, z: 0.5 },
      { x: 0.5, y: 1, z: 0.25 },
    ]) {
      const bore = cube(31, { type: "cylinder", scale });
      await parity("performCsg", {
        selectedItems: [box, bore],
        allItems: [box, bore],
        operation: "difference",
        printPrecision: 0.1,
      });
    }
  }, 60000);

  // A stretched extrusion is built at its size: its profile stretched about
  // its centroid, a circle made an ellipse where the stretch is uneven.  Off
  // centre, so a stretch about the wrong point shows.
  it("boolean with a stretched extrusion built at its size", async () => {
    const box = cube(32, { scale: { x: 2, y: 0.5, z: 2 } });
    const N = 24;
    for (const scale of [
      { x: 0.5, y: 0.5, z: 2 },
      { x: 0.5, y: 0.25, z: 2 },
    ]) {
      const bore = cube(33, {
        type: "extrude",
        depth: 1,
        position: { x: 0.4, y: -1, z: 0.2 },
        rotation: { x: -Math.PI / 2, y: 0, z: 0 },
        scale,
        profile: {
          type: "face",
          polygon2D: Array.from({ length: N }, (_, k) => ({
            x: 1 + Math.cos((2 * Math.PI * k) / N),
            y: 2 + Math.sin((2 * Math.PI * k) / N),
          })),
          holes: [],
          curves2D: {
            outer: [{ start: 0, count: N, type: "arc", cx: 1, cy: 2, r: 1 }],
            holes: [],
          },
        },
      });
      await parity("performCsg", {
        selectedItems: [box, bore],
        allItems: [box, bore],
        operation: "difference",
        printPrecision: 0.1,
      });
    }
  }, 60000);

  it("push/pull", async () => {
    const c = cube(5);
    await parity("pushPullFaces", {
      source: c,
      subGeo: topFaceSel,
      distance: 0.5,
      allItems: [c],
      printPrecision: 0.1,
    });
  }, 30000);

  // Offset Faces on a trapezoid prism, where it differs from the prism a
  // plain pull makes; then the result as the SOURCE of a later push/pull,
  // which rebuilds it through each implementation's own recipe path.
  it("push/pull as Offset Faces, and rebuilt as a later step's source", async () => {
    const trapezoid = cube(7, {
      type: "extrude",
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
    });
    const up = { faces: [{ nx: 0, ny: 1, nz: 0 }] };
    const made = await parity("pushPullFaces", {
      source: trapezoid,
      subGeo: up,
      distance: 0.5,
      offset: true,
      allItems: [trapezoid],
      printPrecision: 0.1,
    });
    const offsetBody = {
      ...trapezoid,
      type: "csg",
      geometryData: made.geometryData,
      regenerator: {
        kind: "pushpull",
        distance: 0.5,
        offset: true,
        source: trapezoid,
        subGeo: up,
        centerOffset: made.centerOffset,
      },
    };
    const againArgs = {
      source: offsetBody,
      subGeo: up,
      distance: 0.25,
      offset: true,
      allItems: [offsetBody],
      printPrecision: 0.1,
    };
    await parity("pushPullFaces", againArgs);
    // Rebuilt without its offset, the source would be 1 wide at the top and
    // the next offset would leave it 0.75 wide, not 0.25.
    for (const impl of [ops, bridge]) {
      const r = await impl.pushPullFaces(JSON.parse(JSON.stringify(againArgs)));
      const w = topWidth(r.geometryData.positions);
      expect(w, `top width ${w}`).toBeCloseTo(0.25, 5);
    }
  }, 30000);

  it("shell", async () => {
    const c = cube(6);
    await parity("shellItem", {
      source: c,
      thickness: 0.2,
      allItems: [c],
      printPrecision: 0.1,
    });
  }, 30000);

  it("shell open at a picked face", async () => {
    const c = cube(6);
    await parity("shellItem", {
      source: c,
      thickness: 0.2,
      openFaces: topFaceSel.faces,
      allItems: [c],
      printPrecision: 0.1,
    });
  }, 30000);

  it(
    "hole (plain and threaded)",
    async () => {
      const c = cube(7);
      for (const threaded of [false, true]) {
        await parity("holeItem", {
          source: c,
          hole: {
            point: { x: 0, y: 1, z: 0 },
            dir: { x: 0, y: -1, z: 0 },
            length: 12,
            diameter: 6,
            pitch: 1,
            tolerance: 0,
            threaded,
          },
          allItems: [c],
          printPrecision: 0.1,
        });
      }
    },
    budget(60000),
  );

  it("emboss (raised pad on the top face)", async () => {
    const c = cube(8);
    const profile = {
      polygon2D: [
        { x: -0.3, y: -0.3 },
        { x: 0.3, y: -0.3 },
        { x: 0.3, y: 0.3 },
        { x: -0.3, y: 0.3 },
      ],
      holes: [],
      position: O,
      rotation: O,
      normalWorld: { x: 0, y: 0, z: 1 },
    };
    const topFace = { nx: 0, ny: 1, nz: 0, cx: 0, cy: 1, cz: 0 };
    const stamp = buildEmbossStamp(
      [profile],
      topFace,
      { deboss: false, angleDeg: 0, offsetMm: 0, scale: 1, distanceMm: 4 },
      [],
      null,
    );
    expect(stamp).toBeTruthy();
    await parity("embossItem", {
      source: c,
      stamp,
      allItems: [c],
      printPrecision: 0.1,
    });
  }, 60000);

  // The relief is built exactly from the stamp's wrapped recipe; a bridge
  // that sewed the stamp's mesh instead draws hundreds more triangles.
  it("conform emboss wrapped round a cylinder", async () => {
    const cyl = { ...cube(9), type: "cylinder" };
    const half = Math.PI / 2;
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
        end(0.25, -half),
        end(-0.25, half),
      ],
      32,
      0.05,
    );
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
      { projection: "conform", distanceMm: 0.5, scale: 1 },
      [],
      null,
      { cylinder: { ax: 0, ay: 1, az: 0, cx: 0, cy: 0, cz: 0, radius: 1 } },
    );
    expect(stamp?.wrapped).toBeTruthy();
    await parity("embossItem", {
      source: cyl,
      stamp,
      allItems: [cyl],
      printPrecision: 0.1,
    });
  }, 60000);

  it("weldMesh welds identically in both implementations", async () => {
    // An STL-style triangle soup: a cube with three private vertices per
    // triangle.  Both impls must return the same welded mesh and topology.
    const soup = [];
    const g = { positions: [], indices: null };
    const box = [
      [0, 0, 0],
      [1, 0, 0],
      [1, 1, 0],
      [0, 1, 0],
      [0, 0, 1],
      [1, 0, 1],
      [1, 1, 1],
      [0, 1, 1],
    ];
    const faces = [
      [0, 2, 1],
      [0, 3, 2],
      [4, 5, 6],
      [4, 6, 7],
      [0, 1, 5],
      [0, 5, 4],
      [2, 3, 7],
      [2, 7, 6],
      [1, 2, 6],
      [1, 6, 5],
      [3, 0, 4],
      [3, 4, 7],
    ];
    for (const f of faces) for (const v of f) soup.push(...box[v]);
    g.positions = soup;
    const a = await ops.weldMesh(JSON.parse(JSON.stringify(g)));
    const b = bridge.weldMesh(JSON.parse(JSON.stringify(g)));
    expect(a).toEqual(b);
    expect(a.verticesAfter).toBe(8);
    expect(a.openEdges).toBe(0);
  });

  it("recognizeSurfaces reports identically in both implementations", async () => {
    // A box's soup: six planes, the same regions and labels from both.
    const box = [
      [0, 0, 0],
      [1, 0, 0],
      [1, 1, 0],
      [0, 1, 0],
      [0, 0, 1],
      [1, 0, 1],
      [1, 1, 1],
      [0, 1, 1],
    ];
    const faces = [
      [0, 2, 1],
      [0, 3, 2],
      [4, 5, 6],
      [4, 6, 7],
      [0, 1, 5],
      [0, 5, 4],
      [2, 3, 7],
      [2, 7, 6],
      [1, 2, 6],
      [1, 6, 5],
      [3, 0, 4],
      [3, 4, 7],
    ];
    const g = {
      positions: faces.flat().flatMap((v) => box[v]),
      tolerance: 0.001,
    };
    const a = await ops.recognizeSurfaces(JSON.parse(JSON.stringify(g)));
    const b = bridge.recognizeSurfaces(JSON.parse(JSON.stringify(g)));
    expect(a).toEqual(b);
    expect(a.counts.plane).toBe(6);
  });

  it("rebuildSurfaces rebuilds identically in both implementations", async () => {
    const box = [
      [0, 0, 0],
      [1, 0, 0],
      [1, 1, 0],
      [0, 1, 0],
      [0, 0, 1],
      [1, 0, 1],
      [1, 1, 1],
      [0, 1, 1],
    ];
    const faces = [
      [0, 2, 1],
      [0, 3, 2],
      [4, 5, 6],
      [4, 6, 7],
      [0, 1, 5],
      [0, 5, 4],
      [2, 3, 7],
      [2, 7, 6],
      [1, 2, 6],
      [1, 6, 5],
      [3, 0, 4],
      [3, 4, 7],
    ];
    const g = {
      positions: faces.flat().flatMap((v) => box[v]),
      tolerance: 0.001,
      printPrecision: 0.1,
    };
    const a = await ops.rebuildSurfaces(JSON.parse(JSON.stringify(g)));
    const b = bridge.rebuildSurfaces(JSON.parse(JSON.stringify(g)));
    expect({ ...a, brep: null }).toEqual({ ...b, brep: null });
    expect(a.faceTypes.plane).toBe(6);
    expect(a.volume).toBeCloseTo(1, 9);
  });

  it("a converted body builds from its BREP in both implementations", async () => {
    const g = {
      positions: [],
      tolerance: 0.001,
      printPrecision: 0.1,
    };
    const box = [
      [0, 0, 0],
      [1, 0, 0],
      [1, 1, 0],
      [0, 1, 0],
      [0, 0, 1],
      [1, 0, 1],
      [1, 1, 1],
      [0, 1, 1],
    ];
    const faces = [
      [0, 2, 1],
      [0, 3, 2],
      [4, 5, 6],
      [4, 6, 7],
      [0, 1, 5],
      [0, 5, 4],
      [2, 3, 7],
      [2, 7, 6],
      [1, 2, 6],
      [1, 6, 5],
      [3, 0, 4],
      [3, 4, 7],
    ];
    g.positions = faces.flat().flatMap((v) => box[v]);
    const r = await ops.rebuildSurfaces(g);
    const item = {
      id: 1,
      type: "csg",
      position: { x: 0, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0 },
      scale: { x: 1, y: 1, z: 1 },
      geometryData: r.geometryData,
      regenerator: { kind: "meshToSurfaces", brep: r.brep, source: null },
    };
    const args = () => ({
      source: JSON.parse(JSON.stringify(item)),
      allItems: [],
      printPrecision: 0.1,
    });
    const a = await ops.tessellateItem(args());
    const b = bridge.tessellateItem(args());
    expect(Array.from(a.geometryData.positions)).toEqual(
      Array.from(b.geometryData.positions),
    );
  });

  it("simplifyMesh simplifies identically in both implementations", async () => {
    // A flat 24x24 grid: detail both impls must collapse the same way, to the
    // same bound.
    const positions = [];
    const indices = [];
    const n = 24;
    const at = (i, j) => i * (n + 1) + j;
    for (let i = 0; i <= n; i++)
      for (let j = 0; j <= n; j++) positions.push(i / n, 1, j / n);
    for (let i = 0; i < n; i++)
      for (let j = 0; j < n; j++)
        indices.push(
          at(i, j),
          at(i, j + 1),
          at(i + 1, j + 1),
          at(i, j),
          at(i + 1, j + 1),
          at(i + 1, j),
        );
    const g = { positions, indices, mode: "deviation", value: 0.001 };
    const a = await ops.simplifyMesh(JSON.parse(JSON.stringify(g)));
    const b = bridge.simplifyMesh(JSON.parse(JSON.stringify(g)));
    expect(a).toEqual(b);
    expect(a.trianglesAfter).toBeLessThan(a.trianglesBefore);
  });

  it("solidFromMesh retains identical solids", async () => {
    // Baked-mesh sew: both impls must produce the same solid from the same
    // mesh.  Compare via tessellation of the retained shapes.
    const base = await ops.chamferOrFilletItem({
      source: cube(9),
      subGeo: edgeYZ,
      amount: 0.2,
      segments: 1,
      allItems: [cube(9)],
      printPrecision: 0.1,
    });
    const gd = base.geometryData;
    const a = await ops.solidFromMesh(JSON.parse(JSON.stringify(gd)));
    const b = bridge.solidFromMesh(JSON.parse(JSON.stringify(gd)));
    expect(a?.shapeId).toBeTruthy();
    expect(b?.shapeId).toBeTruthy();
    const occ = createRequire(import.meta.url)(
      "../../../../native/occ-addon/build/Release/occ_addon.node",
    );
    const ta = occ.tessellate(a.shapeId, 0.1);
    const tb = occ.tessellate(b.shapeId, 0.1);
    expect(summarize(tb)).toEqual(summarize(ta));
    occ.releaseShape(a.shapeId);
    occ.releaseShape(b.shapeId);
  }, 30000);

  // A union is rebuilt from its inputs as they were when it was made: a later
  // step that changed an input (here cube 1 scaled to 3) must not reach it.
  // occClient attaches those earlier states as `inputsAt`.
  it("a union and an extrude's host rebuild from inputsAt, not the changed input", async () => {
    const grown = cube(1, { scale: { x: 3, y: 3, z: 3 } });
    const before = cube(1);
    const other = cube(2, { position: { x: 1.5, y: 0, z: 0 } });
    const union = {
      id: 3,
      type: "csg",
      position: O,
      rotation: O,
      scale: S,
      regenerator: {
        kind: "boolean",
        op: "union",
        inputIds: [1, 2],
        originalCenter: O,
        inputsAt: { 1: before },
      },
    };
    const a = await parity("tessellateItem", {
      source: union,
      allItems: [grown, other, union],
      printPrecision: 0.1,
    });
    expect(
      summarize(a.geometryData).bbox,
      "union of the 2-unit cubes, not the grown one",
    ).toEqual([-1, -1, -1, 2.5, 1, 1]);

    const host = {
      ...union,
      regenerator: {
        kind: "extrudeUnion",
        extrudeDefs: [],
        inputIds: [1],
        originalCenter: O,
        inputsAt: { 1: before },
      },
    };
    const b = await parity("tessellateItem", {
      source: host,
      allItems: [grown, host],
      printPrecision: 0.1,
    });
    expect(summarize(b.geometryData).bbox, "the host as it was").toEqual([
      -1, -1, -1, 1, 1, 1,
    ]);
  }, 30000);

  // Combine fuses a new extrusion into the bodies it actually meets: a body
  // sharing a face, or one it overlaps or sits inside -- not one merely near.
  it("touchingItems finds the bodies a shape touches, in both implementations", async () => {
    const prism = cube(1);
    const sharesFace = cube(2, { position: { x: 2, y: 0, z: 0 } });
    const apart = cube(3, { position: { x: 5, y: 0, z: 0 } });
    const around = cube(4, { scale: { x: 3, y: 3, z: 3 } });
    const args = {
      items: [prism],
      candidates: [sharesFace, apart, around],
      allItems: [prism, sharesFace, apart, around],
      printPrecision: 0.1,
    };
    const a = await ops.touchingItems(JSON.parse(JSON.stringify(args)));
    const b = await bridge.touchingItems(JSON.parse(JSON.stringify(args)));
    expect(a, "occOps").toEqual([2, 4]);
    expect(b, "bridge").toEqual(a);
  }, 30000);

  it("tessellateItem", async () => {
    const c = cube(11, {
      position: { x: 1, y: 0.5, z: 0 },
      scale: { x: 1, y: 2, z: 1 },
    });
    const args = { source: c, allItems: [c], printPrecision: 0.1 };
    const a = await ops.tessellateItem(JSON.parse(JSON.stringify(args)));
    const b = bridge.tessellateItem(JSON.parse(JSON.stringify(args)));
    expect(summarize(b.geometryData)).toEqual(summarize(a.geometryData));
  }, 30000);

  it("draft", async () => {
    const c = cube(12);
    await parity("draftItem", {
      source: c,
      neutral: { nx: 0, ny: 1, nz: 0, cx: 0, cy: 1, cz: 0 },
      faces: [{ nx: 1, ny: 0, nz: 0, cx: 1, cy: 0, cz: 0 }],
      angleDeg: 12,
      flip: false,
      allItems: [c],
      printPrecision: 0.1,
    });
  }, 30000);

  // A Fusion Delete Face on a faceted body: the mesh body is sewn with the
  // deleted triangles kept apart in both implementations (without it the
  // wedge's flush wall merges into the block's side and the op is refused),
  // and the result rebuilds through its recipe in both.
  it("deleteFaces on a mesh body that keeps its triangles apart", async () => {
    const clone = (v) => JSON.parse(JSON.stringify(v));
    const m = flushWedgeMesh();
    const mesh = {
      id: 50,
      type: "csg",
      children: [],
      position: { x: 0.7, y: -0.3, z: 0.4 },
      rotation: O,
      scale: S,
      geometryData: {
        positions: Array.from(m.pos),
        indices: Array.from(m.idx),
      },
      keepTriangles: Array.from(m.picks),
    };
    const args = {
      source: mesh,
      faces: m.faces,
      allItems: [mesh],
      printPrecision: 0.1,
    };
    const a = await parity("deleteFacesItem", args);
    const height = (g) => summarize(g).bbox[5] - summarize(g).bbox[2];
    expect(height(a.geometryData), "the wedge is gone").toBeCloseTo(1, 6);
    const merged = { ...mesh, keepTriangles: undefined };
    for (const [name, impl] of [
      ["occOps", ops],
      ["bridge", bridge],
    ]) {
      let threw = null;
      try {
        await impl.deleteFacesItem({ ...clone(args), source: clone(merged) });
      } catch (err) {
        threw = err.message;
      }
      expect(threw, `${name} without keepTriangles`).toMatch(
        /can't be extended/,
      );
    }
    const deleted = {
      id: 50,
      type: "csg",
      children: [],
      position: mesh.position,
      rotation: O,
      scale: S,
      geometryData: a.geometryData,
      regenerator: {
        kind: "deleteFaces",
        drawnScale: true,
        source: mesh,
        faces: m.faces,
        centerOffset: a.centerOffset,
      },
    };
    const rebuild = {
      source: deleted,
      allItems: [deleted],
      printPrecision: 0.1,
    };
    const ra = await ops.tessellateItem(clone(rebuild));
    const rb = bridge.tessellateItem(clone(rebuild));
    expect(summarize(rb.geometryData)).toEqual(summarize(ra.geometryData));
    expect(summarize(ra.geometryData).bbox).toEqual(
      summarize(a.geometryData).bbox,
    );
  }, 30000);

  // Each op builds a scaled body as it is drawn and carries its picks onto
  // it; both implementations must stretch the same picks the same way, and a
  // drawn op's body, used as a later op's input, must rebuild through the
  // drawn source in both.  Off centre, so a stretch about the wrong point shows.
  it("ops on a stretched body build on it as drawn", async () => {
    const at = { x: 0.7, y: -0.3, z: 0.4 };
    const wide = cube(40, { position: at, scale: { x: 2, y: 1, z: 1 } });
    const tall = cube(41, { position: at, scale: { x: 1, y: 2, z: 1 } });
    const plusX = { nx: 1, ny: 0, nz: 0, cx: 1, cy: 0, cz: 0 };
    const chamfer = await parity("chamferOrFilletItem", {
      source: wide,
      subGeo: edgeYZ,
      amount: 0.25,
      segments: 1,
      allItems: [wide],
      printPrecision: 0.1,
    });
    const viaBridge = await bridge.chamferOrFilletItem({
      source: wide,
      subGeo: edgeYZ,
      amount: 0.25,
      segments: 1,
      allItems: [wide],
      printPrecision: 0.1,
    });
    expect(viaBridge.resolvedSubGeo).toEqual(chamfer.resolvedSubGeo);
    const pulled = await parity("pushPullFaces", {
      source: wide,
      subGeo: { faces: [plusX] },
      distance: 0.5,
      allItems: [wide],
      printPrecision: 0.1,
    });
    await parity("shellItem", {
      source: wide,
      thickness: 0.1,
      openFaces: topFaceSel.faces,
      allItems: [wide],
      printPrecision: 0.1,
    });
    await parity("draftItem", {
      source: tall,
      neutral: topFaceSel.faces[0],
      faces: [plusX],
      angleDeg: 12,
      flip: false,
      allItems: [tall],
      printPrecision: 0.1,
    });
    await parity("holeItem", {
      source: wide,
      hole: {
        point: { x: 0.5, y: 1, z: 0 },
        dir: { x: 0, y: -1, z: 0 },
        length: 12,
        diameter: 5,
        pitch: 1,
        tolerance: 0,
        threaded: false,
      },
      allItems: [wide],
      printPrecision: 0.1,
    });
    // A stretched extrusion goes through extrudeLocal, not primitiveAtScale.
    const prism = cube(42, {
      type: "extrude",
      depth: 1,
      position: at,
      scale: { x: 2, y: 1, z: 0.5 },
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
    });
    await parity("pushPullFaces", {
      source: prism,
      subGeo: { faces: [{ nx: 0, ny: 0, nz: 1 }] },
      distance: 0.25,
      allItems: [prism],
      printPrecision: 0.1,
    });
    const { cx, cy, cz } = pulled.centerOffset;
    const drawn = {
      ...wide,
      type: "csg",
      position: { x: at.x + cx, y: at.y + cy, z: at.z + cz },
      scale: S,
      geometryData: pulled.geometryData,
      regenerator: {
        kind: "pushpull",
        drawnScale: true,
        source: wide,
        subGeo: { faces: [plusX] },
        distance: 0.5,
        centerOffset: pulled.centerOffset,
      },
    };
    const far = cube(43, { position: { x: 50, y: 50, z: 50 } });
    await parity("performCsg", {
      selectedItems: [drawn, far],
      allItems: [drawn, far],
      operation: "difference",
      printPrecision: 0.1,
    });
    await parity("pushPullFaces", {
      source: drawn,
      subGeo: topFaceSel,
      distance: 0.25,
      allItems: [drawn],
      printPrecision: 0.1,
    });
  }, 60000);

  // An op's body is drawn centred on its own bounds, and its regenerator's
  // centerOffset says how far that is from the op's result.  Bodies made
  // before the field was stored (May 2026) don't have it: occOps works it out
  // from where the body sits against its source, and the app's bridge rebuilt
  // them shifted by the whole offset, so the next op on one missed it.
  it("a body saved without its centerOffset rebuilds where it is drawn", async () => {
    const turned = { x: 0.3, y: Math.PI / 5, z: 0.1 };
    const box = cube(41, {
      position: { x: 2, y: 1, z: -0.5 },
      rotation: turned,
    });
    const prism = {
      id: 42,
      type: "extrude",
      depth: 1.5,
      position: { x: -1, y: 0.5, z: 2 },
      rotation: turned,
      scale: S,
      profile: {
        polygon2D: [
          { x: 0, y: 0 },
          { x: 2, y: 0 },
          { x: 2, y: 1 },
          { x: 0, y: 1 },
        ],
        holes: [],
      },
    };
    // Each grows or shrinks its body unevenly, so its offset isn't zero.
    const cases = [
      ["pushpull", "pushPullFaces", box, { subGeo: topFaceSel, distance: 0.5 }],
      [
        "draft",
        "draftItem",
        box,
        {
          neutral: { nx: 0, ny: 1, nz: 0, cx: 0, cy: 1, cz: 0 },
          faces: [{ nx: 1, ny: 0, nz: 0, cx: 1, cy: 0, cz: 0 }],
          angleDeg: 12,
          flip: false,
        },
      ],
      [
        "chamfer",
        "chamferOrFilletItem",
        prism,
        {
          subGeo: {
            edges: [],
            faces: [{ nx: 0, ny: 0, nz: 1, cx: 0, cy: 0, cz: 1.5 }],
          },
          amount: 0.2,
          segments: 1,
        },
      ],
    ];
    const report = [];
    for (const [kind, op, source, params] of cases) {
      const made = await ops[op]({
        source,
        ...params,
        allItems: [source],
        printPrecision: 0.1,
      });
      const c = made.centerOffset;
      expect(Math.hypot(c.cx, c.cy, c.cz), `${kind}'s offset`).toBeGreaterThan(
        0.1,
      );
      // Placed as the app places it: at the source's brush position plus the
      // offset turned into the source's frame.
      const brush = buildBrushTransform(source).position;
      const t = applyEulerXYZ(c.cx, c.cy, c.cz, turned.x, turned.y, turned.z);
      const body = {
        id: 50,
        type: "csg",
        position: { x: brush.x + t.x, y: brush.y + t.y, z: brush.z + t.z },
        rotation: turned,
        scale: S,
        geometryData: made.geometryData,
        regenerator: {
          kind,
          source,
          ...params,
          ...(made.resolvedSubGeo && { subGeo: made.resolvedSubGeo }),
        },
      };
      const drawn = summarize(made.geometryData).bbox;
      for (const [path, impl] of [
        ["occOps", ops],
        ["the bridge", bridge],
      ]) {
        const args = { source: body, allItems: [source, body] };
        const got = await impl.tessellateItem(
          JSON.parse(JSON.stringify({ ...args, printPrecision: 0.1 })),
        );
        const built = summarize(got.geometryData).bbox;
        // 1e-5: summarize rounds to six places.
        if (built.some((v, k) => Math.abs(v - drawn[k]) > 1e-5))
          report.push(
            `${kind} through ${path}: rebuilt over ${built}, drawn over ${drawn}`,
          );
      }
    }
    expect(report, report.join("\n")).toEqual([]);
  }, 60000);

  it("split (both halves)", async () => {
    const c = cube(13);
    const args = {
      target: c,
      plane: { position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0 } },
      allItems: [c],
      printPrecision: 0.1,
    };
    const a = await ops.splitItem(JSON.parse(JSON.stringify(args)));
    const b = await bridge.splitItem(JSON.parse(JSON.stringify(args)));
    expect(summarize(b.partA.geometryData)).toEqual(
      summarize(a.partA.geometryData),
    );
    expect(summarize(b.partB.geometryData)).toEqual(
      summarize(a.partB.geometryData),
    );
  }, 30000);

  // Three lumps of a slotted bar, found again after one end grew.
  it("a body separated into its lumps, and a later op on one", async () => {
    const bar = (w) =>
      cube(16, { dimensions: { width: w, height: 1, depth: 1 } });
    const slots = {
      ...cube(17, { dimensions: { width: 0.5, height: 2, depth: 2 } }),
      position: { x: -1, y: 0, z: 0 },
    };
    const other = { ...slots, id: 18, position: { x: 1.2, y: 0, z: 0 } };
    const cut = async (w) => {
      const made = await ops.performCsg({
        selectedItems: [bar(w), slots, other],
        operation: "difference",
        printPrecision: 0.1,
        allItems: [],
      });
      return {
        id: 19,
        type: "csg",
        position: made.position ?? O,
        rotation: O,
        scale: S,
        geometryData: made.geometryData,
        regenerator: {
          kind: "boolean",
          operation: "difference",
          inputIds: [16, 17, 18],
          inputsAt: { 16: bar(w), 17: slots, 18: other },
          originalCenter: made.position ?? O,
          regeneratedAt: 0.1,
        },
      };
    };
    const both = async (target, lumps) => {
      const args = { target, lumps, allItems: [target], printPrecision: 0.1 };
      const a = await ops.separateItem(JSON.parse(JSON.stringify(args)));
      const b = await bridge.separateItem(JSON.parse(JSON.stringify(args)));
      expect(b).toEqual(a);
      return a;
    };
    const first = await both(await cut(5));
    expect(first.parts.length).toBe(3);
    const grown = await cut(5.4);
    const again = await both(grown, first.lumps);
    const at = (r) => r.parts.map((p) => Math.round(p.position.x));
    expect(at(again), "the same lumps in the same order").toEqual(at(first));

    const { position, geometryData } = again.parts[0];
    const piece = {
      id: 20,
      type: "csg",
      position,
      rotation: O,
      scale: S,
      geometryData,
      regenerator: {
        kind: "split",
        sourceId: 19,
        lumps: again.lumps,
        lump: 0,
        center: position,
        regeneratedAt: 0.1,
      },
    };
    await parity("chamferOrFilletItem", {
      source: piece,
      subGeo: {
        edges: [{ ax: -0.1, ay: 0.5, az: 0.5, bx: 0.1, by: 0.5, bz: 0.5 }],
        faces: [],
      },
      amount: 0.2,
      segments: 1,
      allItems: [grown, piece],
      printPrecision: 0.1,
    });
  }, 30000);

  it("chamfer on a Split piece, re-cut from its recipe", async () => {
    const c = cube(14);
    const plane = { position: O, rotation: O };
    const halves = await ops.splitItem({
      target: c,
      plane,
      allItems: [c],
      printPrecision: 0.1,
    });
    const piece = {
      id: 15,
      type: "csg",
      position: halves.partA.position,
      rotation: O,
      scale: S,
      geometryData: halves.partA.geometryData,
      regenerator: {
        kind: "split",
        sourceId: 14,
        plane,
        side: "a",
        center: halves.partA.position,
        regeneratedAt: 0.1,
      },
    };
    // The piece's top edge along X, in its own (centred) frame.
    const z = 1 - halves.partA.position.z;
    await parity("chamferOrFilletItem", {
      source: piece,
      subGeo: {
        edges: [{ ax: -1, ay: 1, az: z, bx: 1, by: 1, bz: z }],
        faces: [],
      },
      amount: 0.2,
      segments: 1,
      allItems: [c, piece],
      printPrecision: 0.1,
    });
  }, 30000);

  it("revolve", async () => {
    const sketch = {
      id: 21,
      type: "sketch",
      shapes: [
        { type: "line", x1: 2, y1: 0, x2: 3, y2: 0 },
        { type: "line", x1: 3, y1: 0, x2: 3, y2: 1 },
        { type: "line", x1: 3, y1: 1, x2: 2, y2: 1 },
        { type: "line", x1: 2, y1: 1, x2: 2, y2: 0 },
        { type: "line", x1: 0, y1: 0, x2: 0, y2: 1 },
      ],
    };
    const source = {
      type: "extrude",
      depth: 0,
      position: O,
      rotation: O,
      profile: {
        sketchId: 21,
        profileCentroid: { x: 2.5, y: 0.5 },
        polygon2D: [
          { x: 2, y: 0 },
          { x: 3, y: 0 },
          { x: 3, y: 1 },
          { x: 2, y: 1 },
        ],
        holes: [],
        position: O,
        rotation: O,
        normalWorld: { x: 0, y: 0, z: 1 },
      },
    };
    await parity("revolveItem", {
      source,
      axis: { sketchId: 21, shapeIdx: 4 },
      angleRad: 2 * Math.PI,
      prismSides: 0,
      allItems: [sketch],
      printPrecision: 0.05,
    });
  }, 60000);

  it("pipe", async () => {
    const profileSketch = {
      id: 22,
      type: "sketch",
      position: O,
      rotation: O,
      shapes: [
        { type: "line", x1: -0.3, y1: -0.3, x2: 0.3, y2: -0.3 },
        { type: "line", x1: 0.3, y1: -0.3, x2: 0.3, y2: 0.3 },
        { type: "line", x1: 0.3, y1: 0.3, x2: -0.3, y2: 0.3 },
        { type: "line", x1: -0.3, y1: 0.3, x2: -0.3, y2: -0.3 },
      ],
    };
    const pathSketch = {
      id: 23,
      type: "sketch",
      position: O,
      rotation: O,
      shapes: [{ type: "line", x1: 0, y1: 0, x2: 0, y2: 5 }],
    };
    await parity("pipeItem", {
      profileSource: {
        type: "extrude",
        depth: 0,
        position: O,
        rotation: O,
        profile: {
          sketchId: 22,
          profileCentroid: { x: 0, y: 0 },
          polygon2D: [
            { x: -0.3, y: -0.3 },
            { x: 0.3, y: -0.3 },
            { x: 0.3, y: 0.3 },
            { x: -0.3, y: 0.3 },
          ],
          holes: [],
          position: O,
          rotation: O,
          normalWorld: { x: 0, y: 0, z: 1 },
        },
      },
      pathRef: { sketchId: 23, shapeIdx: 0 },
      allItems: [profileSketch, pathSketch],
      printPrecision: 0.05,
    });
  }, 60000);

  // A sweep in place keeps its profile where its sketch has it, 1 beside a
  // path up Z, in the op and when a later step rebuilds it from its recipe.
  it("pipe in place, and rebuilt from its recipe", async () => {
    const beside = { x: 1, y: 0, z: 0 };
    const profileSketch = {
      id: 24,
      type: "sketch",
      position: beside,
      rotation: O,
      shapes: [
        { type: "line", x1: -0.3, y1: -0.3, x2: 0.3, y2: -0.3 },
        { type: "line", x1: 0.3, y1: -0.3, x2: 0.3, y2: 0.3 },
        { type: "line", x1: 0.3, y1: 0.3, x2: -0.3, y2: 0.3 },
        { type: "line", x1: -0.3, y1: 0.3, x2: -0.3, y2: -0.3 },
      ],
    };
    const pathSketch = {
      id: 25,
      type: "sketch",
      position: O,
      rotation: { x: Math.PI / 2, y: 0, z: 0 },
      shapes: [{ type: "line", x1: 0, y1: 5, x2: 0, y2: 0 }],
    };
    const profileSource = {
      type: "extrude",
      depth: 0,
      position: beside,
      rotation: O,
      profile: {
        sketchId: 24,
        profileCentroid: { x: 0, y: 0 },
        polygon2D: [
          { x: -0.3, y: -0.3 },
          { x: 0.3, y: -0.3 },
          { x: 0.3, y: 0.3 },
          { x: -0.3, y: 0.3 },
        ],
        holes: [],
        position: beside,
        rotation: O,
        normalWorld: { x: 0, y: 0, z: 1 },
        curves2D: { outer: [], holes: [] },
      },
    };
    const pathRef = { sketchId: 25, shapeIdx: 0 };
    const allItems = [profileSketch, pathSketch];
    const made = await parity("pipeItem", {
      profileSource,
      pathRef,
      inPlace: true,
      allItems,
      printPrecision: 0.05,
    });
    // The mesh is float32.
    expect(made.position.x).toBeCloseTo(1, 6);
    const item = {
      id: 26,
      type: "csg",
      position: made.position,
      rotation: O,
      scale: S,
      geometryData: made.geometryData,
      regenerator: {
        kind: "pipe",
        profileSource,
        pathRef,
        inPlace: true,
        centerOffset: made.centerOffset,
      },
    };
    const args = {
      source: item,
      allItems: [...allItems, item],
      printPrecision: 0.05,
    };
    const a = await ops.tessellateItem(JSON.parse(JSON.stringify(args)));
    const b = bridge.tessellateItem(JSON.parse(JSON.stringify(args)));
    expect(summarize(b.geometryData)).toEqual(summarize(a.geometryData));
    // Rebuilt centred on the body, as the op made it: x -0.3 to 0.3.
    expect(summarize(a.geometryData).bbox).toEqual(
      summarize(made.geometryData).bbox,
    );
  }, 60000);

  it("loft", async () => {
    const sk = (id, half, z) => ({
      id,
      type: "sketch",
      position: { x: 0, y: 0, z },
      rotation: O,
      shapes: [
        { type: "line", x1: -half, y1: -half, x2: half, y2: -half },
        { type: "line", x1: half, y1: -half, x2: half, y2: half },
        { type: "line", x1: half, y1: half, x2: -half, y2: half },
        { type: "line", x1: -half, y1: half, x2: -half, y2: -half },
      ],
    });
    const src = (sketchId, half, z) => ({
      type: "extrude",
      depth: 0,
      position: { x: 0, y: 0, z },
      rotation: O,
      profile: {
        sketchId,
        profileCentroid: { x: 0, y: 0 },
        polygon2D: [
          { x: -half, y: -half },
          { x: half, y: -half },
          { x: half, y: half },
          { x: -half, y: half },
        ],
        holes: [],
        position: { x: 0, y: 0, z },
        rotation: O,
        normalWorld: { x: 0, y: 0, z: 1 },
      },
    });
    await parity("loftItem", {
      profileSource: src(31, 1, 0),
      secondProfileSource: src(32, 0.5, 4),
      allItems: [sk(31, 1, 0), sk(32, 0.5, 4)],
      printPrecision: 0.05,
    });
    // Holed sections, with no sketch to re-derive them, so both
    // implementations must pair the holes the same way.
    const holed = (z, holes) => {
      const s = src(33, 2, z);
      s.profile.holes = holes;
      return s;
    };
    const hole = (cx) => [
      { x: cx - 0.5, y: -0.5 },
      { x: cx + 0.5, y: -0.5 },
      { x: cx + 0.5, y: 0.5 },
      { x: cx - 0.5, y: 0.5 },
    ];
    await parity("loftItem", {
      profileSource: holed(0, [hole(-1), hole(1)]),
      secondProfileSource: holed(3, [hole(1), hole(-1)]),
      allItems: [],
      printPrecision: 0.05,
    });
  }, 60000);

  it("pattern3d circular + rectangular", async () => {
    const c = cube(16, { position: { x: 3, y: 0, z: 0 } });
    await parity("pattern3dItem", {
      patternType: "circular",
      sourceId: 16,
      params: {
        origin: O,
        axis: { x: 0, y: 0, z: 1 },
        count: 4,
        angleRad: 2 * Math.PI,
      },
      allItems: [c],
      printPrecision: 0.1,
    });
    await parity("pattern3dItem", {
      patternType: "rectangular",
      sourceId: 16,
      params: { countX: 3, countY: 1, dx: 5, dy: 0 },
      allItems: [c],
      printPrecision: 0.1,
    });
  }, 60000);

  it("pattern3d mirror", async () => {
    const c = cube(14, { position: { x: 3, y: 0, z: 0 } });
    await parity("pattern3dItem", {
      patternType: "mirror",
      sourceId: 14,
      params: { origin: O, normal: { x: 1, y: 0, z: 0 } },
      allItems: [c],
      printPrecision: 0.1,
    });
  }, 30000);

  // The Mirror tool keeps the Plane it mirrored in, not a normal, and so does
  // a circular pattern about a Plane.  The next step on such a body builds it
  // again from that, and used to throw on the missing normal.
  it.each([
    ["mirror", { patternType: "mirror" }, 16],
    [
      "circular",
      { patternType: "circular", count: 4, angleRad: 2 * Math.PI },
      32,
    ],
  ])(
    "a union with a %s pattern defined by a Plane",
    async (_, recipe, volume) => {
      const c = cube(21, { position: { x: 3, y: 1.5, z: 0 } });
      // Its normal is along x for the mirror; about it, the copies turn clear
      // of each other.
      const plane = {
        id: 22,
        type: "plane",
        position: O,
        rotation:
          recipe.patternType === "mirror" ? { x: 0, y: Math.PI / 2, z: 0 } : O,
        scale: { x: 1, y: 1, z: 1 },
      };
      const made = {
        id: 23,
        type: "csg",
        position: O,
        rotation: O,
        scale: { x: 1, y: 1, z: 1 },
        regenerator: {
          kind: "pattern3d",
          sourceId: 21,
          planeId: 22,
          centerOffset: { cx: 0, cy: 0, cz: 0 },
          ...recipe,
        },
      };
      const items = [c, plane, made];
      const union = await parity("performCsg", {
        selectedItems: [c, made],
        operation: "union",
        printPrecision: 0.1,
        allItems: items,
      });
      expect(meshVolume(union.geometryData)).toBeCloseTo(volume, 6);
    },
    60000,
  );

  // A duplicate copies a solid through OCC and a body with a baked mesh by
  // its mesh; the mesh one stretched and turned, so both scales count.
  it("pattern3d copy, of a solid and of a stretched mesh body", async () => {
    const c = cube(17, { position: { x: 3, y: 0, z: 0 } });
    const solid = await parity("pattern3dItem", {
      patternType: "copy",
      sourceId: 17,
      params: {},
      allItems: [c],
      printPrecision: 0.1,
    });
    const body = {
      id: 18,
      type: "csg",
      position: { x: 1, y: 2, z: 3 },
      rotation: { x: 0.3, y: 0, z: 0 },
      scale: { x: 2, y: 1, z: 0.5 },
      geometryData: solid.geometryData,
    };
    await parity("pattern3dItem", {
      patternType: "copy",
      sourceId: 18,
      params: {},
      allItems: [body],
      printPrecision: 0.1,
    });
  }, 30000);

  it("STEP export is identical apart from timestamps", async () => {
    const item = cube(15, { position: { x: 0, y: 1, z: 0 } });
    const args = { items: [item], allItems: [item], precision: 0.1 };
    const a = await ops.exportSTEP(JSON.parse(JSON.stringify(args)));
    const b = await bridge.exportSTEP(JSON.parse(JSON.stringify(args)));
    const scrub = (t) =>
      t
        .replace(/^.*DATE_TIME.*$/gm, "")
        .replace(/'[0-9-]+T[0-9:+]+'/g, "''")
        // The shared addon's STEP writer numbers each in-process export
        // ('translator 8.0 1', '... 2'); the counter isn't drift.
        .replace(/STEP translator [\d.]+ \d+/g, "STEP translator N");
    expect(scrub(b)).toBe(scrub(a));
  }, 30000);

  it("STL export is byte-identical", async () => {
    const item = cube(10, { position: { x: 0, y: 1, z: 0 } });
    const args = { items: [item], allItems: [item], precision: 0.1 };
    const a = await ops.exportSTL(JSON.parse(JSON.stringify(args)));
    const b = await bridge.exportSTL(JSON.parse(JSON.stringify(args)));
    expect(Buffer.from(b).equals(Buffer.from(a))).toBe(true);
  }, 30000);

  it("importStep round-trips an exported solid identically", async () => {
    // No STEP fixture is needed: export one, then read it back through both
    // implementations.  importStep returns a raw {positions, indices} rather
    // than a geometryData wrapper, so it can't use the parity() helper.
    const item = cube(16, { position: { x: 0, y: 1, z: 0 } });
    const stepText = await ops.exportSTEP({
      items: [item],
      allItems: [item],
      precision: 0.1,
    });
    const args = { stepText, printPrecision: 0.1 };
    const a = await ops.importStep(JSON.parse(JSON.stringify(args)));
    const b = await bridge.importStep(JSON.parse(JSON.stringify(args)));
    expect(summarize(b)).toEqual(summarize(a));
  }, 30000);

  it("importStepSolids gives each solid of a STEP file, where the file has it", async () => {
    // Two boxes in one file, the second moved: one solid each, in place.
    const items = [
      cube(16, { position: { x: 0, y: 1, z: 0 } }),
      cube(17, {
        position: { x: 5, y: 1, z: 0 },
        scale: { x: 1, y: 2, z: 1 },
      }),
    ];
    const stepText = await ops.exportSTEP({
      items,
      allItems: items,
      precision: 0.1,
    });
    const args = { stepText, printPrecision: 0.1 };
    const a = await ops.importStepSolids(JSON.parse(JSON.stringify(args)));
    const b = await bridge.importStepSolids(JSON.parse(JSON.stringify(args)));
    expect(a.map((s) => s.volume / 1000).map((v) => +v.toFixed(6))).toEqual([
      8, 16,
    ]);
    const midX = (s) => {
      const xs = s.positions.filter((_, i) => i % 3 === 0);
      return (Math.min(...xs) + Math.max(...xs)) / 2;
    };
    expect(a.map((s) => +midX(s).toFixed(4))).toEqual([0, 50]);
    expect(b).toEqual(a);
    // The two asked for together are one shape, as a Fusion body of two lumps.
    const both = { ...args, groups: [[0, 1]] };
    const [one, ...rest] = await ops.importStepSolids(both);
    expect(rest).toEqual([]);
    expect(one.volume / 1000).toBeCloseTo(24, 6);
    expect(await bridge.importStepSolids(both)).toEqual([one]);
  }, 30000);

  // Fusion wrote an embossed cylinder whose 85 faces OCC read as a bare shell,
  // and its body was reported missing from the file.
  it("importStepSolids gives a solid OCC reads as a bare shell", async () => {
    const box = cube(16);
    const stepText = await ops.exportSTEP({
      items: [box],
      allItems: [box],
      precision: 0.1,
    });
    const [shell, list] = /CLOSED_SHELL\('',\(([^)]*)\)\)/.exec(stepText);
    const faces = list.split(",");
    for (const f of faces) {
      const args = {
        stepText: stepText.replace(
          shell,
          `CLOSED_SHELL('',(${faces.filter((x) => x !== f).join(",")}))`,
        ),
        printPrecision: 0.1,
      };
      const a = await ops.importStepSolids(args);
      expect(a, `without ${f}`).toHaveLength(1);
      expect(await bridge.importStepSolids(args)).toEqual(a);
      expect(a[0].volume).toBeGreaterThan(0);
    }
  }, 30000);

  it("releaseShape frees a retained id and tolerates an unknown one", async () => {
    const occ = createRequire(import.meta.url)(
      "../../../../native/occ-addon/build/Release/occ_addon.node",
    );
    // A chamfered cube's baked mesh -- a raw cube tessellation won't sew.
    const gd = (
      await ops.chamferOrFilletItem({
        source: cube(17),
        subGeo: edgeYZ,
        amount: 0.2,
        segments: 1,
        allItems: [cube(17)],
        printPrecision: 0.1,
      })
    ).geometryData;
    // One retained shape per implementation, each released by its own impl.
    const a = await ops.solidFromMesh(JSON.parse(JSON.stringify(gd)));
    const b = bridge.solidFromMesh(JSON.parse(JSON.stringify(gd)));
    expect(await ops.releaseShape({ id: a.shapeId })).toBeNull();
    expect(bridge.releaseShape({ id: b.shapeId })).toBeNull();
    // The id is gone afterwards, identically on both sides.
    expect(() => occ.tessellate(a.shapeId, 0.1)).toThrow();
    expect(() => occ.tessellate(b.shapeId, 0.1)).toThrow();
    // Releasing an unknown / null id is a no-op, never a throw.
    for (const id of [987654321, null]) {
      expect(await ops.releaseShape({ id })).toBeNull();
      expect(bridge.releaseShape({ id })).toBeNull();
    }
  }, 30000);

  // Guards a future split of occOps.js: if an op is dropped, renamed or added
  // on one side only, the two surfaces diverge and every parity test above
  // would still pass while the app lost an operation.
  it("both implementations expose the same op surface", () => {
    const bridgeOps = Object.keys(bridge)
      .filter((k) => typeof bridge[k] === "function")
      // Cancellation plumbing is native-only and has no occOps counterpart.
      .filter((k) => k !== "setCancelBuffer")
      .sort();
    expect(bridgeOps).toEqual(Object.keys(ops).sort());
  });
});
