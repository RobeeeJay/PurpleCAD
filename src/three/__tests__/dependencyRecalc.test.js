// The recalc rebuilds only the steps an edit reaches (store/timelineDeps.js);
// every other step keeps its cache.  If the rule ever misses a dependency, the
// step it missed shows geometry from before the edit, with no error.  So each
// kind of change is made on real documents, and every step the recalc that
// follows did NOT rebuild must come out the same from a forced recalc of every
// step.  The documents are the fast ones where the rule skips steps: several
// bodies built separately (the Pi 3 case's base and lid) and a boolean chain.
//
// Only the skipped steps are compared.  A rebuilt step can already differ from
// a forced rebuild, under the old every-later-step rule too, which shows the
// same differences on these documents: a push/pull edited in
// circle-sketch-move lands 0.03 units off, and deleting the Pi 3 lid's first
// fillet leaves the shell on it 2.3 units from where Recalculate puts it.
// Those are the incremental recalc's own, not the rule's.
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

// What a step built: an order-free checksum of each mesh (OCC's face order
// for some ops varies from run to run), its position, and whether it failed.
const partSig = (p) => {
  const P = p.geometryData?.positions ?? [];
  let s = 0;
  let q = 0;
  for (const v of P) {
    s += v;
    q += v * v;
  }
  const o = p.position ?? {};
  const xyz = [o.x, o.y, o.z].map((v) => (v ?? 0).toFixed(5)).join(",");
  const failed = (p.regenerator ?? {}).regenFailed ? " failed" : "";
  return `${P.length}:${s.toFixed(4)}:${q.toFixed(3)}@${xyz}${failed}`;
};
const stepSig = (e) => {
  const inst = e.instruction;
  if (inst.type === "createGroup") return inst.items.map(partSig).join("|");
  if (inst.type === "create") return partSig(inst.item);
  if (inst.type === "modify") return partSig(inst.patches);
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

// Make `change` and recalc the steps it flags.  Returns the steps that recalc
// kept whose result a full rebuild changes, and how many steps each rebuilt.
async function compare(raw, change) {
  await load(raw);
  change();
  useStore.setState({ activeHistoryId: null });
  const rebuilt = new Set(await recalc());
  const kept = st()
    .history.filter((e) => !rebuilt.has(e.id))
    .map((e) => [e, stepSig(e)]);
  const all = await recalc(true);
  const forced = new Map(st().history.map((e) => [e.id, stepSig(e)]));
  const missed = kept
    .filter(([e, sig]) => forced.get(e.id) !== sig)
    .map(
      ([e, sig]) =>
        `${e.label} ${e.id} kept ${sig}, a full rebuild gives ${forced.get(e.id)}`,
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
