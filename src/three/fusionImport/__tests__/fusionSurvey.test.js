// One Fusion probe dump imported headless, and what came of it written to a
// JSON file: what the plan left out, where the import stopped, and each
// body's exact volume against the one Fusion recorded.  Run by
// scripts/fusion-survey.mjs, one process per dump, so a native call that
// never returns costs one design and not the survey; skipped otherwise.

import { it, beforeAll } from "vitest";
import fs from "fs";
import { createRequire } from "module";
import { ensureOcc } from "../../occ/init.js";
import { useStore } from "../../../store";
import { planFromProbe } from "../plan.js";
import { executeFusionPlan } from "../execute.js";
import { buildItemShapeLocal } from "../../occOps.js";
import { activePrecision } from "../../resolution.js";

const dump = process.env.FUSION_DUMP;
const out = process.env.FUSION_SURVEY_OUT;
const occAddon = createRequire(import.meta.url)(
  "../../../../native/occ-addon/build/Release/occ_addon.node",
);

beforeAll(async () => {
  if (dump) await ensureOcc();
}, 60000);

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
      result = await executeFusionPlan(plan);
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
        volume = Math.abs(
          occAddon.shapeVolume(
            buildItemShapeLocal(item, items, activePrecision()),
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
