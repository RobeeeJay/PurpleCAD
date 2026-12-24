// Tapered Fusion extrudes: a plain extrude, a draft on the faces round it,
// then the join or cut.  Checked against the volumes worked out by hand.
import { describe, it, expect, beforeAll } from "vitest";
import { createRequire } from "module";
import { ensureOcc } from "../../occ/init.js";
import { useStore } from "../../../store";
import { planFromProbe } from "../plan.js";
import { executeFusionPlan } from "../execute.js";
import { recalculateTimeline } from "../../regenerateOrchestrator.js";
import { buildItemShapeLocal } from "../../occOps.js";

const occ = createRequire(import.meta.url)(
  "../../../../native/occ-addon/build/Release/occ_addon.node",
);

beforeAll(async () => {
  await ensureOcc();
}, 60000);

const RAD = Math.PI / 180;
const line = (x1, y1, x2, y2) => ({
  type: "adsk::fusion::SketchLine",
  token: `${x1},${y1}-${x2},${y2}`,
  construction: false,
  start: { token: `${x1},${y1}`, xyz: [x1, y1, 0] },
  end: { token: `${x2},${y2}`, xyz: [x2, y2, 0] },
});
const body = (name) => ({ type: "adsk::fusion::BRepBody", name });
const profile = (area, x, y) => ({
  type: "adsk::fusion::Profile",
  sketch: "Sketch1",
  area,
  centroid: [x, y, 0],
});
const holeArea = Math.PI / 4;

const extrude = (name, over) => ({
  name,
  entityType: "adsk::fusion::ExtrudeFeature",
  entity: {
    startExtent: { type: "adsk::fusion::ProfilePlaneStartDefinition" },
    participantBodies: [],
    bodies: { items: [body("Body1")] },
    ...over,
  },
});
const distance = (cm) => ({
  type: "adsk::fusion::DistanceExtentDefinition",
  distance: { expression: `${cm * 10} mm`, value: cm },
});

// In cm: a 4 x 2 plate drawn as two squares sharing a side, with a hole of
// radius 0.5 in the left one, tapered 10 degrees over 1 cm; then the right
// square cut 0.5 deep, tapered inwards by 20.
function probe(taper = {}) {
  return {
    format: "purplecad-fusion-probe",
    version: 19,
    upPreference: "Z",
    userParameters: [],
    timeline: [
      {
        name: "Sketch1",
        entityType: "adsk::fusion::Sketch",
        entity: {
          name: "Sketch1",
          transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
          curves: [
            line(0, 0, 2, 0),
            line(2, 0, 4, 0),
            line(4, 0, 4, 2),
            line(4, 2, 2, 2),
            line(2, 2, 0, 2),
            line(0, 2, 0, 0),
            line(2, 0, 2, 2),
            {
              type: "adsk::fusion::SketchCircle",
              token: "hole",
              construction: false,
              center: { token: "c", xyz: [1, 1, 0] },
              radius: 0.5,
            },
          ],
          constraints: [],
          dimensions: [],
        },
      },
      extrude("Extrude1", {
        operation: 3,
        extentOne: distance(1),
        taperAngleOne: { value: 10 * RAD },
        profile: {
          items: [profile(4 - holeArea, 1, 1), profile(4, 3, 1)],
        },
        ...taper,
      }),
      extrude("Extrude2", {
        operation: 1,
        extentOne: distance(0.5),
        taperAngleOne: { value: -20 * RAD },
        profile: { items: [profile(4, 3, 1)] },
      }),
    ],
  };
}

const shown = () =>
  useStore
    .getState()
    .items.filter((i) => i.type !== "sketch" && i.visible !== false);
const volume = (item) =>
  occ.shapeVolume(
    buildItemShapeLocal(item, useStore.getState().items, 0.1),
    1e-9,
  );

describe("a tapered Fusion extrude", () => {
  it("leans every face round it outwards for a positive angle, and joins or cuts", async () => {
    useStore.getState().newDocument();
    const result = await executeFusionPlan(planFromProbe(probe()));
    expect(result.failed, result.notes.join("\n")).toEqual([]);
    // Outwards from the material, so the plate grows and its hole shrinks;
    // the side the two squares share is inside it and makes no face.
    const t = Math.tan(10 * RAD);
    const plate = 8 + 6 * t + (4 * t * t) / 3;
    const hole = Math.PI * (0.25 - t / 2 + (t * t) / 3);
    const c = Math.tan(20 * RAD);
    const cut = 2 - c + (c * c) / 6;
    const [only, ...rest] = shown();
    expect(rest.map((i) => i.name)).toEqual([]);
    expect(only.name).toBe("Body1");
    expect(volume(only)).toBeCloseTo(plate - hole - cut, 6);

    // The draft is a step of its own, so it rebuilds with the rest.
    await recalculateTimeline({ force: true });
    expect(shown().some((i) => i.regenFailed)).toBe(false);
    expect(volume(shown()[0])).toBeCloseTo(plate - hole - cut, 6);
  }, 60000);

  it("is refused whole when a side can't lean that far", async () => {
    useStore.getState().newDocument();
    const steep = probe({ taperAngleOne: { value: -70 * RAD } });
    const result = await executeFusionPlan(planFromProbe(steep));
    expect(result.failed).toEqual(["Extrude1"]);
  }, 60000);

  it("is left out, saying so, when it runs both ways", () => {
    const plan = planFromProbe(probe({ hasTwoExtents: true }));
    expect(plan.report.join("\n")).toContain(
      "Extrude1: not imported yet, because it is tapered and runs both ways",
    );
  });
});
