import { useStore } from "../../store";
import { ApiError, defineCommand } from "../registry.js";
import { waitForSettled } from "../settle.js";
import { bodySummary, NON_BODY_TYPES } from "../bodies.js";
import {
  planFromProbe,
  fusionDesignName,
} from "../../three/fusionImport/plan.js";
import { executeFusionPlan } from "../../three/fusionImport/execute.js";

defineCommand({
  name: "document.new",
  description:
    "Start a new, empty document. This DISCARDS the current one -- its timeline, bodies and variables -- so it has to be asked for explicitly with discardCurrent: true.",
  input: {
    properties: {
      discardCurrent: {
        type: "boolean",
        description:
          "Must be true: confirms the current document may be thrown away.",
      },
    },
    required: ["discardCurrent"],
  },
  run: async ({ discardCurrent }) => {
    if (discardCurrent !== true)
      throw new ApiError(
        "CONFIRMATION_REQUIRED",
        "document.new discards the current document; pass discardCurrent: true to confirm.",
      );
    useStore.getState().newDocument();
    await waitForSettled();
    return { items: useStore.getState().items.length };
  },
});

defineCommand({
  name: "document.importFusion",
  description:
    'Rebuild a Fusion design in the current document from a dump written by the PurpleCAD probe script (tools/fusion-probe/PurpleCADProbe): its user parameters become variables, and its sketches, new-body extrudes and constant-radius fillets are rebuilt in timeline order. up is the axis Fusion treats as up, "Z" or "Y"; when left out, the preference a version 3 probe recorded, else "Z". With newProject true it first opens a new project named after the design, as the Projects dialog does; otherwise it builds into the current document. Returns the items built, a note for everything that was left out or approximated, the names of the steps that failed (the import goes on past them, leaving out only the steps built on what they made), and the bodies with their bounding boxes and volumes.',
  input: {
    properties: {
      probe: { type: "object" },
      up: { type: "string", enum: ["Y", "Z"] },
      newProject: { type: "boolean" },
    },
    required: ["probe"],
  },
  run: async ({ probe, up, newProject }) => {
    let plan;
    try {
      plan = planFromProbe(probe, { up });
    } catch (err) {
      throw new ApiError("BAD_ARGS", err.message);
    }
    if (newProject)
      await useStore.getState().createProject(fusionDesignName(probe));
    const result = await executeFusionPlan(plan);
    const ids = [...new Set(result.built.map((b) => b.id))];
    return {
      ...result,
      bodies: ids
        .map(bodySummary)
        .filter((b) => b && !NON_BODY_TYPES.has(b.type)),
    };
  },
});
