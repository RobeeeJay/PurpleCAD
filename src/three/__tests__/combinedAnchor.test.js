// A combined body (a Boolean, a fused or cut extrude) is rebuilt in world
// space and brought back to its own frame by its anchor, `originalCenter`: the
// point its mesh was made at.  The app's OCC code (occ-bridge.cjs) used the
// body's POSITION, which is the anchor plus any move, so the first op after a
// move built on the body where it had been and put it back.  occOps always
// used the anchor, which is why these run through the bridge.
import "./bridgeShim.js";
import { describe, it, expect } from "vitest";
import fs from "fs";
import { useStore } from "../../store";
import { recalculateTimeline } from "../regenerateOrchestrator.js";
import { clearSolids } from "../solidCache.js";

const st = () => useStore.getState();
const read = (name) =>
  JSON.parse(fs.readFileSync(`test-files/${name}.pcad`, "utf8"));

async function recalc(force = false) {
  const log = console.log;
  console.log = () => {};
  try {
    await recalculateTimeline(force);
  } finally {
    console.log = log;
  }
}

// `raw` loaded and settled by a full recalc with an empty solid cache (entry
// ids repeat from one load to the next), viewing the tip.
async function load(raw) {
  st().loadDocument(structuredClone(raw));
  clearSolids();
  useStore.setState({ activeHistoryId: null });
  await recalc(true);
}

// Where a step's result sits in the world: its mesh's bounds, placed.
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
const stepBox = (e) => {
  const i = e.instruction;
  if (i.type === "create") return placed(i.item);
  if (i.type === "modify") return placed(i.patches);
  return null;
};

// Move `itemId` by `dx` just before step `entryId`, as a drag made while
// viewing the step before it does, then view the tip again.
function moveBefore(entryId, itemId, dx) {
  const h = st().history;
  st().restoreToHistory(h[h.findIndex((e) => e.id === entryId) - 1].id);
  useStore.setState({
    items: st().items.map((i) =>
      i.id === itemId
        ? { ...i, position: { ...i.position, x: i.position.x + dx } }
        : i,
    ),
  });
  st().recordTransformHistory(itemId, "Moved");
  st().restoreToHistory(st().history.at(-1).id);
}

describe("a body moved partway along the timeline stays moved in the app", () => {
  for (const name of ["circle-sketch-move", "pi3-lid-shell"])
    it(
      name,
      async () => {
        const raw = read(name);
        const report = [];
        const ops = raw.history.filter(
          (e) => e.instruction.patches?.regenerator?.source,
        );
        for (const e of ops) {
          const { itemId } = e.instruction;
          await load(raw);
          const still = stepBox(st().history.find((h) => h.id === e.id));
          moveBefore(e.id, itemId, 0.37);
          for (const force of [false, true]) {
            await recalc(force);
            const box = stepBox(st().history.find((h) => h.id === e.id));
            const d = box.map((v, k) => v - still[k]);
            if (d.some((v, k) => Math.abs(v - (k % 3 === 0 ? 0.37 : 0)) > 1e-4))
              report.push(
                `move ${itemId} by 0.37 before ${e.label} ${e.id}: after ${force ? "a full" : "the"} recalc it moved by ${d.map((v) => v.toFixed(4))}`,
              );
          }
        }
        expect(report, report.join("\n")).toEqual([]);
      },
      600000,
    );
});

const withoutAnchors = (node) => {
  if (Array.isArray(node)) return node.map(withoutAnchors);
  if (!node || typeof node !== "object") return node;
  const out = {};
  for (const [k, v] of Object.entries(node))
    if (k !== "originalCenter")
      out[k] = k === "geometryData" ? v : withoutAnchors(v);
  return out;
};

// These files were saved while the recalc moved a combined body's position
// and left its originalCenter behind, 0.136 units on the lids.  Nothing showed
// while the bridge ignored it; now it is honoured, loading must put every
// step where the position alone did -- the file with no anchors at all.
describe("a file whose anchors were left behind loads where the app put it", () => {
  for (const name of [
    "pi3-lid-shell",
    "pi3-base-fillet",
    "pi3-lid-counterbore",
  ])
    it(
      name,
      async () => {
        const raw = read(name);
        await load(withoutAnchors(raw));
        const before = new Map(st().history.map((e) => [e.id, stepBox(e)]));
        await load(raw);
        const report = [];
        for (const e of st().history) {
          const a = before.get(e.id);
          const b = stepBox(e);
          if (!a && !b) continue;
          if (!a || !b || a.some((v, k) => Math.abs(v - b[k]) > 1e-4))
            report.push(
              `${e.label} ${e.id}: ${b?.map((v) => v.toFixed(4))}, by its position ${a?.map((v) => v.toFixed(4))}`,
            );
        }
        expect(report, report.join("\n")).toEqual([]);
      },
      600000,
    );
});
