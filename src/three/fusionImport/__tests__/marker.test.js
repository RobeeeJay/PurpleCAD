// Two Raspberry Pi cases, a cable mount and a light diffuser were each saved
// with Fusion's timeline marker before their last step.  The import built that
// step too, and the diffuser came out a quarter too big.
import { describe, it, expect } from "vitest";
import { entriesPastMarker } from "../marker.js";
import { planFromProbe, PROBE_VERSION } from "../plan.js";

const step = (name, ...volumes) => ({
  name,
  entityType: "adsk::fusion::Snapshot",
  volumes: volumes.map(([body, volume]) => ({ name: body, volume })),
});
const design = (timeline, ...bodies) => ({
  timeline,
  bodies: bodies.map(([name, volume]) => ({ name, volume })),
});
const left = (probe) => entriesPastMarker(probe).map((e) => e.name);

const steps = [
  step("Extrude1", ["Lid", 4]),
  step("Extrude2", ["Lid", 4], ["Base", 7]),
  step("Sketch2"),
  step("OffsetFaces1", ["Lid", 5]),
];

describe("a design saved with Fusion's timeline marker rolled back", () => {
  it("leaves out the steps after the state its bodies are in", () => {
    expect(left(design(steps, ["Lid", 4], ["Base", 7]))).toEqual([
      "OffsetFaces1",
    ]);
  });

  it("keeps every step when the bodies are what the last one left", () => {
    expect(left(design(steps, ["Lid", 5], ["Base", 7]))).toEqual([]);
  });

  it("keeps every step when no state of the timeline fits the bodies", () => {
    // A figure Fusion rounded another way is no sign of a marker, nor is a
    // match from before one of the design's bodies was made.
    expect(left(design(steps, ["Lid", 4.5], ["Base", 7]))).toEqual([]);
    expect(left(design(steps, ["Lid", 4], ["Base", 7.5]))).toEqual([]);
  });

  it("keeps every step when the dump has no volumes to go by", () => {
    const bare = steps.map(({ volumes, ...s }) => s);
    expect(left(design(bare, ["Lid", 4]))).toEqual([]);
  });

  it("is said in the import's report", () => {
    const { report } = planFromProbe({
      format: "purplecad-fusion-probe",
      version: PROBE_VERSION,
      userParameters: [],
      ...design(steps, ["Lid", 4], ["Base", 7]),
    });
    expect(report.join("\n")).toContain(
      "OffsetFaces1: left out, because the design was saved with Fusion's timeline marker before it",
    );
  });
});
