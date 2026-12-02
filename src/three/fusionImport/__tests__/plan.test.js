import { describe, it, expect } from "vitest";
import fs from "fs";
import { planFromProbe } from "../plan.js";

const read = (name) =>
  JSON.parse(fs.readFileSync(`test-files/${name}`, "utf8"));

describe("planFromProbe", () => {
  // Fusion's up axis is a preference the design doesn't carry; a version 3
  // probe records it, and getting it wrong lays the part on its side.
  it("takes the up axis from the probe unless told", () => {
    const probe = read("fusion-block-probe.json");
    const sketchRot = (p, opts) =>
      planFromProbe(p, opts).steps.find((s) => s.kind === "sketch").rotation;
    const zUp = sketchRot(probe);
    expect(zUp.x).toBeCloseTo(-Math.PI / 2, 12);
    expect(sketchRot({ ...probe, upPreference: "Y" }).x).toBeCloseTo(0, 12);
    expect(sketchRot({ ...probe, upPreference: "Y" }, { up: "Z" })).toEqual(
      zUp,
    );
  });

  // participantBodies (probe version 3) names the bodies a cut works on;
  // the bodies reported afterwards are only the fallback.
  it("cuts the bodies Fusion was told to cut", () => {
    const probe = read("fusion-plate-probe.json");
    const cut = probe.timeline.find((e) => e.name === "Extrude2");
    cut.inputs = {
      participantBodies: [{ type: "adsk::fusion::BRepBody", name: "Other" }],
    };
    const plan = planFromProbe(probe);
    expect(plan.steps.find((s) => s.name === "Extrude2")).toBeUndefined();
    expect(plan.report).toContain(
      "Extrude2: not imported yet, because its body Other was not imported",
    );
    cut.inputs = { participantBodies: [] };
    expect(
      planFromProbe(probe).steps.find((s) => s.name === "Extrude2").targets,
    ).toEqual(["Plate"]);
  });
});
