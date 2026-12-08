// vitest runs the OCC operations in occOps.js; the app runs the separate
// implementation in electron/occ-bridge.cjs.  Where they place a step
// differently, every placement this suite measures is one the app never
// makes: a "fillet 0.136 units off the Pi 3 lid" was written up that way.  So
// each document is recalculated through both, and every step must land in the
// same place with the same mesh.  The meshes used to differ in most steps,
// though both made the same OCC calls: the paths placed an extrude by its
// rotated centroid, csgUtils through THREE's quaternion and the bridge by
// matrix, 3e-14 apart, and OCC's mesher settled ties on that.  A difference
// here is a real one.
import { describe, it, expect, vi } from "vitest";
import fs from "fs";
import crypto from "crypto";

const DOCS = [
  "circle-sketch-move",
  "pi3-lid-shell",
  "pi3-base-fillet",
  "pi3-lid-counterbore",
  "var-change-fail",
];

const placed = (o) => {
  const P = o?.geometryData?.positions;
  if (!P?.length || !o.position) return null;
  const p = [o.position.x, o.position.y, o.position.z];
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  for (let k = 0; k < P.length; k += 3)
    for (let a = 0; a < 3; a++) {
      lo[a] = Math.min(lo[a], P[k + a] + p[a]);
      hi[a] = Math.max(hi[a], P[k + a] + p[a]);
    }
  return [...lo, ...hi];
};
// A part's mesh, exactly: every coordinate and every index, in order.
const meshOf = (o) => {
  const g = o?.geometryData;
  if (!g?.positions?.length) return null;
  return crypto
    .createHash("md5")
    .update(`${Array.from(g.positions)}|${Array.from(g.indices ?? [])}`)
    .digest("hex");
};
const partsOf = (e) => {
  const i = e.instruction;
  if (i.type === "create") return [i.item];
  if (i.type === "createGroup") return i.items;
  if (i.type === "modify") return [i.patches];
  return [];
};

// Every step's placement in each document, recalculated from scratch through
// a fresh copy of the store, whichever OCC path occClient picked as it loaded.
async function placements() {
  const { useStore } = await import("../../store");
  const { recalculateTimeline } = await import("../regenerateOrchestrator.js");
  const { clearSolids } = await import("../solidCache.js");
  const out = {};
  const log = console.log;
  console.log = () => {};
  try {
    for (const name of DOCS) {
      const raw = fs.readFileSync(`test-files/${name}.pcad`, "utf8");
      useStore.getState().loadDocument(JSON.parse(raw));
      clearSolids();
      useStore.setState({ activeHistoryId: null });
      await recalculateTimeline(true);
      out[name] = useStore
        .getState()
        .history.map((e) => [
          `${e.label} ${e.id}`,
          partsOf(e).map((p) => [placed(p), meshOf(p)]),
        ]);
    }
  } finally {
    console.log = log;
  }
  return out;
}

describe("occOps and the app's bridge build every step alike", () => {
  it("on every document", async () => {
    const { ensureOcc } = await import("../occ/init.js");
    await ensureOcc();
    const inProcess = await placements();
    vi.resetModules();
    await import("./bridgeShim.js");
    const bridge = await placements();
    delete globalThis.window;
    const report = [];
    for (const name of DOCS)
      inProcess[name].forEach(([step, boxes], k) =>
        boxes.forEach(([a, meshA], j) => {
          const [b, meshB] = bridge[name][k][1][j];
          if (!a && !b) return;
          if (!a || !b || a.some((v, i) => Math.abs(v - b[i]) > 1e-4))
            report.push(
              `${name} ${step}: occOps ${a?.map((v) => v.toFixed(4))}, bridge ${b?.map((v) => v.toFixed(4))}`,
            );
          else if (meshA !== meshB)
            report.push(`${name} ${step}: the same place, another mesh`);
        }),
      );
    expect(report, report.join("\n")).toEqual([]);
  }, 600000);
});
