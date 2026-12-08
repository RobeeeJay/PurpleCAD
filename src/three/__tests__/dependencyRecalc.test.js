// The recalc rebuilds only the steps an edit reaches (store/timelineDeps.js);
// every other step keeps its cache.  If the rule ever misses a dependency, the
// step it missed shows geometry from before the edit, with no error.  So each
// kind of change is made on real documents, and every step must come out of
// the recalc that follows the same as from a forced recalc of every step.  The
// documents are the fast ones where the rule skips steps: several bodies built
// separately (the Pi 3 case's base and lid) and a boolean chain.
//
// The rebuilt steps are compared too, by where they are rather than by their
// whole mesh.  They used to differ, under the old every-later-step rule as
// well: a push/pull edited in circle-sketch-move landed 0.03 units off, and
// deleting the Pi 3 lid's first fillet left the shell on it 2.3 units below
// where Recalculate put it.  Both kept a position that no longer placed the
// step (`reanchor` in regenerateOrchestrator.js).  Their meshes can't be
// compared: with the counterbore lid's first fillet made smaller, repeated
// forced recalcs of the SAME state in one process build its last fillet as
// 3975 or 3978 floats, and the union after it three ways, with identical
// bounds.  A kept step isn't rebuilt by the recalc, so its mesh must match.
import { describe, it, expect, beforeAll } from "vitest";
import fs from "fs";
import { ensureOcc } from "../occ/init.js";
import { useStore } from "../../store";
import { recalculateTimeline } from "../regenerateOrchestrator.js";
import { clearSolids } from "../solidCache.js";
import { entryReads, entryWrites } from "../../store/timelineDeps.js";

beforeAll(async () => {
  await ensureOcc();
}, 60000);

const st = () => useStore.getState();

// A recalc, quiet, returning the steps it rebuilt (from its own log line).
async function recalc(force = false) {
  const rebuilt = [];
  const log = console.log;
  console.log = (...a) => {
    const m = /recalc: (?:rebuilding|re-cutting) entry (\d+)/.exec(
      String(a[0]),
    );
    if (m) rebuilt.push(Number(m[1]));
  };
  try {
    await recalculateTimeline(force);
  } finally {
    console.log = log;
  }
  return rebuilt;
}

// What a step built: its position, whether it failed, and either an
// order-free checksum of its mesh (OCC's face order for some ops varies from
// run to run) or, for `placed` only, the mesh's bounds.
const partSig = (p, placed) => {
  const P = p.geometryData?.positions ?? [];
  let mesh;
  if (placed) {
    const lo = [Infinity, Infinity, Infinity];
    const hi = [-Infinity, -Infinity, -Infinity];
    for (let k = 0; k < P.length; k += 3)
      for (let a = 0; a < 3; a++) {
        lo[a] = Math.min(lo[a], P[k + a]);
        hi[a] = Math.max(hi[a], P[k + a]);
      }
    mesh = P.length ? [...lo, ...hi].map((v) => v.toFixed(4)).join(",") : "";
  } else {
    let s = 0;
    let q = 0;
    for (const v of P) {
      s += v;
      q += v * v;
    }
    mesh = `${P.length}:${s.toFixed(4)}:${q.toFixed(3)}`;
  }
  const o = p.position ?? {};
  const xyz = [o.x, o.y, o.z].map((v) => (v ?? 0).toFixed(5)).join(",");
  const failed = (p.regenerator ?? {}).regenFailed ? " failed" : "";
  return `${mesh}@${xyz}${failed}`;
};
const stepSig = (e, placed = false) => {
  const inst = e.instruction;
  if (inst.type === "createGroup")
    return inst.items.map((i) => partSig(i, placed)).join("|");
  if (inst.type === "create") return partSig(inst.item, placed);
  if (inst.type === "modify") return partSig(inst.patches, placed);
  return inst.type;
};

// Load `raw` as it was last saved, settled by a full recalc with an empty
// solid cache (entry ids repeat from one load to the next), viewing the tip.
async function load(raw) {
  st().loadDocument(structuredClone(raw));
  clearSolids();
  useStore.setState({ activeHistoryId: null });
  await recalc(true);
}

// Make `change` and recalc the steps it flags.  Returns the steps whose result
// a full rebuild changes, and how many steps each recalc rebuilt.
async function compare(raw, change) {
  await load(raw);
  change();
  useStore.setState({ activeHistoryId: null });
  const rebuilt = new Set(await recalc());
  const placed = (e) => rebuilt.has(e.id);
  const incremental = st().history.map((e) => [e, stepSig(e, placed(e))]);
  const all = await recalc(true);
  const forced = new Map(
    st().history.map((e) => [e.id, stepSig(e, placed(e))]),
  );
  const missed = incremental
    .filter(([e, sig]) => forced.get(e.id) !== sig)
    .map(
      ([e, sig]) =>
        `${e.label} ${e.id} ${placed(e) ? "rebuilt" : "kept"} ${sig}, a full rebuild gives ${forced.get(e.id)}`,
    );
  return { missed, rebuilt: rebuilt.size, all: all.length };
}

const shifted = (shape) => {
  const out = { ...shape };
  for (const k of ["x", "x1", "x2", "cx"])
    if (typeof out[k] === "number") out[k] += 0.37;
  return out;
};

// The changes a user can make to `raw`, each as [what, () => apply it].
function changesOf(raw) {
  const h = raw.history;
  const out = [];
  for (const e of h) {
    const inst = e.instruction;
    if (inst.type === "create" && inst.item?.type === "sketch")
      out.push([
        `move sketch ${inst.item.id}`,
        () => {
          const sk = st().items.find((i) => i.id === inst.item.id);
          st().updateSketchShapes(
            sk.id,
            new Map((sk.shapes ?? []).map((s, i) => [i, shifted(s)])),
          );
        },
      ]);
    const r = inst.patches?.regenerator;
    if (r?.kind === "chamfer")
      out.push([
        `change ${e.label} ${e.id}`,
        () => st().updateChamferParams(e.id, { amount: r.amount * 0.8 }),
      ]);
    if (r?.kind === "shell")
      out.push([
        `change ${e.label} ${e.id}`,
        () => st().updateShellParams(e.id, { thickness: r.thickness * 0.8 }),
      ]);
    if (r?.kind === "pushpull")
      out.push([
        `change ${e.label} ${e.id}`,
        () => st().updatePushPullParams(e.id, { distance: r.distance * 0.8 }),
      ]);
    if (inst.type === "modify")
      out.push([
        `delete ${e.label} ${e.id}`,
        () => st().deleteHistoryEntry(e.id),
      ]);
  }
  // Each variable a tenth larger: the steps naming it, and what builds on
  // them, rebuild.
  for (const v of raw.variables ?? [])
    if (Number.isFinite(Number(v.formula)))
      out.push([
        `set ${v.name}`,
        () =>
          st().setVariables(
            raw.variables.map((w) =>
              w === v ? { ...w, formula: String(Number(v.formula) * 1.1) } : w,
            ),
          ),
      ]);
  // Every adjacent swap a user could make: not a step before what it builds
  // on, and not a body's deletion before a step that reads it.
  for (let k = 1; k + 1 < h.length; k++) {
    const [a, b] = [h[k].instruction, h[k + 1].instruction];
    const created =
      a.type === "create" || a.type === "createGroup" ? entryWrites(a) : [];
    if (created.some((id) => entryReads(b).has(id))) continue;
    if (b.type === "delete" && entryReads(a).has(b.itemId)) continue;
    out.push([
      `swap ${h[k].label} ${h[k].id} and ${h[k + 1].label} ${h[k + 1].id}`,
      () => st().reorderHistory(h[k + 1].id, h[k].id),
    ]);
  }
  return out;
}

describe("rebuilding only what an edit reaches matches rebuilding everything", () => {
  for (const name of [
    "circle-sketch-move",
    "pi3-lid-shell",
    "pi3-base-fillet",
    "pi3-lid-counterbore",
    "var-change-fail",
  ])
    it(
      name,
      async () => {
        const raw = JSON.parse(
          fs.readFileSync(`test-files/${name}.pcad`, "utf8"),
        );
        const report = [];
        let rebuilt = 0;
        let all = 0;
        const changes = changesOf(raw);
        for (const [what, change] of changes) {
          const r = await compare(raw, change);
          rebuilt += r.rebuilt;
          all += r.all;
          for (const m of r.missed) report.push(`${what}: ${m}`);
        }
        console.log(
          `${name}: ${changes.length} changes rebuilt ${rebuilt} steps where a full rebuild is ${all}`,
        );
        expect(report, report.join("\n")).toEqual([]);
      },
      600000,
    );
});
