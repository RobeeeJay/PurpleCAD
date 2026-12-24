// One Fusion probe dump imported headless, and what came of it written to a
// JSON file: what the plan left out, where the import stopped, and each
// body's exact volume against the one Fusion recorded.  Run by
// scripts/fusion-survey.mjs, one process per dump, so a native call that
// never returns costs one design and not the survey; skipped otherwise.

import { it, beforeAll } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { createRequire } from "module";
import opentype from "opentype.js";
import { setLocalFontSource } from "../../sketchText.js";
import { ensureOcc } from "../../occ/init.js";
import { useStore } from "../../../store";
import { planFromProbe } from "../plan.js";
import { executeFusionPlan } from "../execute.js";
import { buildItemShapeLocal } from "../../occOps.js";
import { attachInputsAt } from "../../occClient.js";
import { activePrecision } from "../../resolution.js";

const dump = process.env.FUSION_DUMP;
const out = process.env.FUSION_SURVEY_OUT;
const occAddon = createRequire(import.meta.url)(
  "../../../../native/occ-addon/build/Release/occ_addon.node",
);

beforeAll(async () => {
  if (dump) await ensureOcc();
}, 60000);

// The app finds installed fonts through the browser, which hands back each
// font file; this lists the same files from the OS's font folders (macOS's;
// elsewhere none are found and texts are left out as before).  A collection
// (.ttc) is left out: the app's font loader can't read one either.  Read only
// when a design has text, about 0.6 s for this Mac's 266 fonts.
setLocalFontSource(async () => {
  const dirs = [
    "/System/Library/Fonts",
    "/System/Library/Fonts/Supplemental",
    "/Library/Fonts",
    path.join(os.homedir(), "Library/Fonts"),
  ];
  const fonts = [];
  for (const dir of dirs.filter((d) => fs.existsSync(d)))
    for (const name of fs.readdirSync(dir)) {
      if (!/\.(ttf|otf)$/i.test(name)) continue;
      const bytes = fs.readFileSync(path.join(dir, name));
      const buffer = bytes.buffer.slice(
        bytes.byteOffset,
        bytes.byteOffset + bytes.length,
      );
      try {
        const font = opentype.parse(buffer, { lowMemory: true });
        // getEnglishName misses a name kept only per platform (Kefa III's).
        const name = (key) =>
          ["windows", "macintosh", "unicode"]
            .map((p) => font.names[p]?.[key]?.en)
            .find(Boolean);
        if (name("fontFamily"))
          fonts.push({
            family: name("fontFamily"),
            style: name("fontSubfamily") ?? "",
            blob: async () => new Blob([buffer]),
          });
      } catch {
        // A font opentype.js can't read, which the app can't load either.
      }
    }
  return fonts;
});

const kindOf = (t) =>
  String(t ?? "")
    .split("::")
    .pop();

it.skipIf(!dump)(
  "imports one Fusion dump and records the outcome",
  async () => {
    const started = Date.now();
    const probe = JSON.parse(fs.readFileSync(dump, "utf8"));
    const record = {
      file: dump,
      version: probe.version,
      designType: probe.designType,
      timeline: {},
    };
    const write = () =>
      fs.writeFileSync(
        out,
        JSON.stringify({ ...record, ms: Date.now() - started }, null, 1),
      );
    for (const e of probe.timeline ?? []) {
      const k = e.isGroup ? "Group" : kindOf(e.entityType) || "unknown";
      record.timeline[k] = (record.timeline[k] ?? 0) + 1;
    }
    record.fusionBodies = (probe.bodies ?? [])
      .filter((b) => b.isSolid !== false && b.volume > 0)
      .map((b) => ({ name: b.name, volume: b.volume }));
    // Written before the slow part, so a run killed mid-import still says
    // which design it was and what it held.
    record.phase = "plan";
    write();
    let plan;
    try {
      plan = planFromProbe(probe);
    } catch (err) {
      record.planError = err.message;
      record.planStack = String(err.stack).split("\n").slice(0, 6);
      write();
      return;
    }
    record.planReport = plan.report;
    record.steps = plan.steps.map((s) => s.kind);
    record.phase = "execute";
    write();
    useStore.getState().newDocument();
    let result;
    try {
      // The mesh files the probe wrote beside the dump, as the app is handed
      // them when they're chosen with it.
      const meshFiles = new Map();
      for (const st of [...plan.steps, ...[...plan.fallbacks.values()].flat()])
        if (st.file && !meshFiles.has(st.file)) {
          const at = path.join(path.dirname(fs.realpathSync(dump)), st.file);
          if (fs.existsSync(at)) meshFiles.set(st.file, fs.readFileSync(at));
        }
      result = await executeFusionPlan(plan, { meshFiles, patience: 240 });
    } catch (err) {
      result = {
        ok: false,
        built: [],
        notes: [`Threw: ${err.message}`],
        failed: [],
      };
      record.executeStack = String(err.stack).split("\n").slice(0, 6);
    }
    record.ok = result.ok;
    record.failed = result.failed;
    // By place in the timeline and Fusion's name, for scripts/fusion-wanted.mjs.
    const raw = JSON.parse(fs.readFileSync(dump, "utf8")).timeline ?? [];
    record.unbuilt = (result.unbuilt ?? []).map((index) => ({
      index,
      name: raw[index].name,
    }));
    record.notes = result.notes.slice(plan.report.length);
    record.built = result.built.length;
    record.phase = "measure";
    write();
    const items = useStore.getState().items;
    record.ours = [];
    for (const item of items) {
      if (item.type === "sketch" || item.visible === false) continue;
      if (!item.geometryData && !item.regenerator && item.type !== "extrude")
        continue;
      let volume = null;
      let error;
      try {
        // As every op in the app sees it: a union or cut's inputs as they
        // were when it was built.  Read from the items as they are now, a
        // combine measured its kept tool's later steps too -- a tape
        // dispenser's Lower moved when a fillet on its Upper did.
        const { item: placed } = attachInputsAt({
          item,
          allItems: items,
          printPrecision: activePrecision(),
        });
        volume = Math.abs(
          occAddon.shapeVolume(
            buildItemShapeLocal(placed, items, activePrecision()),
            1e-6,
          ),
        );
      } catch (err) {
        error = err.message;
      }
      record.ours.push({ name: item.name, type: item.type, volume, error });
    }
    record.phase = "done";
    write();
  },
  20 * 60 * 1000,
);
