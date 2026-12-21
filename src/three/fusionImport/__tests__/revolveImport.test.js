// Fusion revolves, built with PurpleCAD's Revolve tool.  The tool turns a
// region right-handed about a sketch line from its start to its end; Fusion
// sets off towards the sketch's normal whichever way its axis runs, so the
// planner draws the axis as a construction line running with the profile on
// its left.  A half turn shows which way it went: the wrong way puts the
// body under the sketch instead of over it, at the same volume.
import { describe, it, expect, beforeAll } from "vitest";
import { ensureOcc } from "../../occ/init.js";
import { useStore } from "../../../store";
import { planFromProbe } from "../plan.js";
import { executeFusionPlan } from "../execute.js";
import { recalculateTimeline } from "../../regenerateOrchestrator.js";
import { buildItemShapeLocal } from "../../occOps.js";
import { worldBox } from "../../cameraControls/extrudeBoolean.js";
import { createRequire } from "module";

const occ = createRequire(import.meta.url)(
  "../../../../native/occ-addon/build/Release/occ_addon.node",
);

beforeAll(async () => {
  await ensureOcc();
}, 60000);

const line = (x1, y1, x2, y2) => ({
  type: "adsk::fusion::SketchLine",
  token: `${x1},${y1}-${x2},${y2}`,
  construction: false,
  start: { token: `${x1},${y1}`, xyz: [x1, y1, 0] },
  end: { token: `${x2},${y2}`, xyz: [x2, y2, 0] },
});
const square = (x, y) => [
  line(x, y, x + 1, y),
  line(x + 1, y, x + 1, y + 1),
  line(x + 1, y + 1, x, y + 1),
  line(x, y + 1, x, y),
];
const body = (name) => ({ type: "adsk::fusion::BRepBody", name });
const angle = (deg) => ({
  type: "adsk::fusion::AngleExtentDefinition",
  isSymmetric: false,
  angle: { expression: `${deg} deg`, value: (deg * Math.PI) / 180 },
});

// In cm, on the XY plane, Z up.  A unit square from x = -11 to -10 and an
// axis line at x = -9.5 drawn DOWN the sketch, along -Y, as the Drill Dust
// Catcher's Revolve2 is: turned right-handed about it, the square would go
// to -Z.  The first revolve is a join with nothing to join, which makes the
// body in Fusion.  The second turns a square at x = -4 a full turn about
// the Y construction axis and joins it on.
function revolveProbe(first = {}) {
  const axisLine = line(-9.5, -1.25, -9.5, -1.75);
  return {
    format: "purplecad-fusion-probe",
    version: 12,
    upPreference: "Z",
    userParameters: [],
    timeline: [
      {
        name: "Sketch1",
        entityType: "adsk::fusion::Sketch",
        entity: {
          name: "Sketch1",
          transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
          curves: [...square(-11, -2), axisLine, ...square(-4, 0)],
          constraints: [],
          dimensions: [],
        },
      },
      {
        name: "Revolve1",
        entityType: "adsk::fusion::RevolveFeature",
        entity: {
          operation: 0,
          isSolid: true,
          axis: {
            type: "adsk::fusion::SketchLine",
            entityToken: axisLine.token,
            worldGeometry: {
              startPoint: { array: [-9.5, -1.25, 0] },
              endPoint: { array: [-9.5, -1.75, 0] },
            },
          },
          extentDefinition: angle(180),
          profile: {
            type: "adsk::fusion::Profile",
            sketch: "Sketch1",
            area: 1,
            centroid: [-10.5, -1.5, 0],
          },
          participantBodies: [],
          bodies: { items: [body("Body1")] },
          ...first,
        },
      },
      {
        name: "Revolve2",
        entityType: "adsk::fusion::RevolveFeature",
        entity: {
          operation: 0,
          isSolid: true,
          axis: {
            type: "adsk::fusion::ConstructionAxis",
            name: "Y",
            geometry: {
              origin: { array: [0, 0, 0] },
              direction: { array: [0, 1, 0] },
            },
          },
          extentDefinition: angle(360),
          profile: {
            type: "adsk::fusion::Profile",
            sketch: "Sketch1",
            area: 1,
            centroid: [-3.5, 0.5, 0],
          },
          participantBodies: [body("Body1")],
          bodies: { items: [body("Body1")] },
        },
      },
    ],
  };
}

const revolveNote = (probe) =>
  planFromProbe(probe).report.find((n) => n.startsWith("Revolve1"));

describe("planning a Fusion revolve", () => {
  it("draws its axis as a construction line with the profile on its left, tied to the line it copies", () => {
    const plan = planFromProbe(revolveProbe());
    const [first, second] = plan.steps.filter((s) => s.kind === "revolve");
    expect(first, plan.report.join("\n")).toMatchObject({
      op: "new",
      bodyNames: ["Body1"],
      sketch: "Sketch1",
      angle: Math.PI,
      // Up the sketch, along +Y: the square at x < -9.5 is on its left.
      axis: { x1: -9.5, y1: -1.75, x2: -9.5, y2: -1.25 },
    });
    expect(second).toMatchObject({ op: "join", targets: ["Body1"] });
    const sketch = plan.steps.find((s) => s.kind === "sketch");
    const axis = sketch.shapes[first.axisIdx];
    expect(axis).toMatchObject({ type: "line", dashed: true });
    // Fusion's own axis line is shape 4; the copy runs the other way, so its
    // start sits on the line's end.
    expect(
      sketch.constraints.filter((c) => c.shapeAIdx === first.axisIdx),
    ).toEqual([
      {
        type: "coincident",
        shapeAIdx: first.axisIdx,
        pointA: "start",
        shapeBIdx: 4,
        pointB: "end",
      },
      {
        type: "coincident",
        shapeAIdx: first.axisIdx,
        pointA: "end",
        shapeBIdx: 4,
        pointB: "start",
      },
    ]);
    // The construction axis is endless; its line is drawn across the
    // profile, up the Y axis, the square at x = -4 on its left.
    const yAxis = sketch.shapes[second.axisIdx];
    expect(yAxis.x1).toBeCloseTo(0, 9);
    expect(yAxis.x2).toBeCloseTo(0, 9);
    expect(yAxis.y2).toBeGreaterThan(yAxis.y1);
  });

  it("leaves out a revolve it can't build, saying why", () => {
    expect(revolveNote(revolveProbe({ isSolid: false }))).toMatch(
      /makes a surface/,
    );
    expect(
      revolveNote(
        revolveProbe({
          extentDefinition: { ...angle(90), isSymmetric: true },
        }),
      ),
    ).toMatch(/turns both ways/);
    expect(
      revolveNote(revolveProbe({ axis: { type: "adsk::fusion::BRepEdge" } })),
    ).toMatch(/its axis is a BRepEdge/);
    expect(
      revolveNote(
        revolveProbe({
          extentDefinition: {
            type: "adsk::fusion::ToEntityExtentDefinition",
          },
        }),
      ),
    ).toMatch(/turns to a ToEntityExtentDefinition/);
  });
});

describe("building a Fusion revolve", () => {
  it("turns a half turn towards the sketch's normal, joins a full turn on, and keeps both on a rebuild", async () => {
    useStore.getState().newDocument();
    const result = await executeFusionPlan(planFromProbe(revolveProbe()));
    expect(result.ok, result.notes.join("\n")).toBe(true);
    const items = () => useStore.getState().items;
    const body1 = () =>
      items()
        .filter((i) => i.name === "Body1")
        .at(-1);
    const volume = () =>
      occ.shapeVolume(buildItemShapeLocal(body1(), items(), null), 1e-7) * 1000;
    // Pappus: area x the distance its centre travels.  The half turn's
    // centre is 1 cm from its axis, the full turn's 3.5 cm: pi + 7 pi cm3.
    expect(volume(), "both revolves, mm3").toBeCloseTo(8000 * Math.PI, 2);
    // Fusion's +Z is the scene's +Y.  The half turn sits over the sketch
    // (0 to 1.5 cm up), the full turn 1 cm either side of it.
    const half = worldBox(
      items().find((i) => i.regenerator?.kind === "revolve"),
    );
    expect(half.min.y, "half turn's bottom").toBeCloseTo(0, 6);
    expect(half.max.y, "half turn's top").toBeCloseTo(1.5, 6);
    await recalculateTimeline(true);
    expect(volume(), "after a full recalculation, mm3").toBeCloseTo(
      8000 * Math.PI,
      2,
    );
  }, 300000);
});
