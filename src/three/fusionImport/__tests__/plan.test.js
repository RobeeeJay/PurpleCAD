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

  // The constraints must keep the sketch where Fusion solved it.  One that
  // would move it (here a width formula that disagrees with the geometry)
  // drops them all, rather than import a sketch that isn't Fusion's.
  it("leaves out constraints that would move the sketch", () => {
    const probe = read("fusion-block-probe.json");
    probe.userParameters.push({ name: "Width", expression: "25 mm" });
    const sk = probe.timeline[0].entity;
    const point = (p) => ({
      type: "adsk::fusion::SketchPoint",
      entityToken: p.token,
    });
    sk.dimensions = [
      {
        type: "adsk::fusion::SketchLinearDimension",
        isDriving: true,
        orientation: 0,
        entityOne: point(sk.curves[0].start),
        entityTwo: point(sk.curves[0].end),
        parameter: { expression: "Width", value: 2.5 },
      },
    ];
    const plan = planFromProbe(probe);
    expect(plan.steps[0].constraints).toEqual([]);
    expect(plan.report.join("\n")).toMatch(
      /Sketch1: its constraints were left out, because they moved the sketch/,
    );
    // At the geometry's own 20 mm, the same dimension is kept.
    probe.userParameters.at(-1).expression = "20 mm";
    expect(planFromProbe(probe).steps[0].constraints).toContainEqual(
      expect.objectContaining({ type: "distance", distance: "Width" }),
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
