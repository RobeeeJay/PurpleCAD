// Fusion lofts, built with PurpleCAD's Loft tool.  The Glow Worm holder's two
// ramps are lofts joined onto the holder, and the importer left them out: the
// body came across 4742 mm3 short, which read as a missing extrusion.  Each of
// its sections is several Fusion profiles, and one sits in a sketch too dense
// for the region finder to list their union, so both are exercised here.
import { describe, it, expect, beforeAll } from "vitest";
import { ensureOcc } from "../../occ/init.js";
import { useStore } from "../../../store";
import { planFromProbe } from "../plan.js";
import { executeFusionPlan } from "../execute.js";
import { recalculateTimeline } from "../../regenerateOrchestrator.js";
import { buildItemShapeLocal } from "../../occOps.js";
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
const sketch = (name, z, curves) => ({
  name,
  entityType: "adsk::fusion::Sketch",
  entity: {
    name,
    transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, z, 0, 0, 0, 1],
    curves,
    constraints: [],
    dimensions: [],
  },
});
const profile = (sketchName, area, x, y) => ({
  type: "adsk::fusion::Profile",
  sketch: sketchName,
  area,
  centroid: [x, y, 0],
});
const body = (name) => ({ type: "adsk::fusion::BRepBody", name });

// In cm, Z up.  "Base" is a 2 x 1 rectangle at z = 0 halved by a line at
// x = 1; "Top" is a 3 x 3 grid of unit squares at z = 1, whose 213 cycles
// are past what the region finder lists, so only the squares are regions.
// A 1 cm block is extruded down from both halves of Base, and the loft joins
// both halves of Base to the two bottom-left squares of Top: a 2 x 1 x 1
// prism on the block, 4000 mm3 in all.
function loftProbe(loft = {}) {
  const grid = [0, 1, 2, 3].flatMap((k) => [
    line(0, k, 3, k),
    line(k, 0, k, 3),
  ]);
  const base = [
    line(0, 0, 2, 0),
    line(2, 0, 2, 1),
    line(2, 1, 0, 1),
    line(0, 1, 0, 0),
    line(1, 0, 1, 1),
  ];
  const halves = [profile("Base", 1, 0.5, 0.5), profile("Base", 1, 1.5, 0.5)];
  return {
    format: "purplecad-fusion-probe",
    version: 5,
    upPreference: "Z",
    userParameters: [],
    timeline: [
      sketch("Base", 0, base),
      sketch("Top", 1, grid),
      {
        name: "Extrude1",
        entityType: "adsk::fusion::ExtrudeFeature",
        entity: {
          operation: 3,
          hasTwoExtents: false,
          isThinExtrude: false,
          extentOne: {
            type: "adsk::fusion::DistanceExtentDefinition",
            distance: { expression: "-10 mm", value: -1 },
          },
          taperAngleOne: { value: 0 },
          profile: { items: halves },
          bodies: { items: [body("Block")] },
          startExtent: { type: "adsk::fusion::ProfilePlaneStartDefinition" },
        },
      },
      {
        name: "Loft1",
        entityType: "adsk::fusion::LoftFeature",
        entity: {
          operation: 0,
          isSolid: true,
          isClosed: false,
          centerLineOrRails: { count: 0, items: [] },
          loftSections: {
            items: [
              { entity: { items: halves } },
              {
                entity: {
                  items: [
                    profile("Top", 1, 0.5, 0.5),
                    profile("Top", 1, 1.5, 0.5),
                  ],
                },
              },
            ].map((s) => ({
              type: "adsk::fusion::LoftSection",
              endCondition: { type: "adsk::fusion::LoftFreeEndCondition" },
              ...s,
            })),
          },
          bodies: { items: [body("Block")] },
          ...loft,
        },
      },
    ],
  };
}

const loftNote = (probe) =>
  planFromProbe(probe).report.find((n) => n.startsWith("Loft1"));

describe("planning a Fusion loft", () => {
  it("takes each section's profiles together, as one area about one centre", () => {
    const plan = planFromProbe(loftProbe());
    const loft = plan.steps.find((s) => s.kind === "loft");
    expect(loft, plan.report.join("\n")).toMatchObject({
      op: "join",
      targets: ["Block"],
      sections: [
        { sketch: "Base", area: 2, centroid: [1, 0.5] },
        { sketch: "Top", area: 2, centroid: [1, 0.5] },
      ],
    });
  });

  // Each of these changes the shape in a way PurpleCAD's two-section loft
  // can't follow; building it anyway would be a different part.
  it("leaves out a loft it can't build, saying why", () => {
    const sections = loftProbe().timeline[3].entity.loftSections.items;
    expect(
      loftNote(
        loftProbe({ loftSections: { items: [...sections, sections[1]] } }),
      ),
    ).toMatch(/it has 3 sections, and PurpleCAD lofts between two/);
    expect(
      loftNote(
        loftProbe({ centerLineOrRails: { count: 1, items: [{ type: "x" }] } }),
      ),
    ).toMatch(/it follows a centre line or rails/);
    const held = sections.map((s, i) =>
      i
        ? s
        : {
            ...s,
            endCondition: { type: "adsk::fusion::LoftTangentEndCondition" },
          },
    );
    expect(loftNote(loftProbe({ loftSections: { items: held } }))).toMatch(
      /a section's end is held \(LoftTangentEndCondition\)/,
    );
    expect(loftNote(loftProbe({ isSolid: false }))).toMatch(/makes a surface/);
  });
});

describe("building a Fusion loft", () => {
  it("joins it onto its body, and a rebuild keeps both sections", async () => {
    useStore.getState().newDocument();
    const result = await executeFusionPlan(planFromProbe(loftProbe()));
    expect(result.ok, result.notes.join("\n")).toBe(true);
    const volume = () => {
      const items = useStore.getState().items;
      const block = items.filter((i) => i.name === "Block").at(-1);
      return (
        occ.shapeVolume(buildItemShapeLocal(block, items, null), 1e-7) * 1000
      );
    };
    // Every build re-derives each section from its sketch, this one too.
    // Top's is found among the lines that bound it; looked for in the whole
    // grid, its anchor takes one square and the loft tapers to it: 3500 mm3,
    // measured with that lookup taken out.
    expect(volume(), "block and loft, mm3").toBeCloseTo(4000, 3);
    await recalculateTimeline(true);
    expect(volume(), "after a full recalculation, mm3").toBeCloseTo(4000, 3);
  }, 300000);
});

// In cm.  Each section is a 3 x 3 square round a 2 x 2 one, tied together
// by two short lines from the inner square's bottom corners, as the
// Enclosure's square duct top is: Fusion's profiles are the strip between
// the ties and the frame round the rest, and the loft takes both, the ring
// between the squares.  Among every shape bounding those two, the ties keep
// the inner square from being the ring's hole, and no region is the ring.
function ringLoftProbe() {
  const ring = [
    line(0, 0, 3, 0),
    line(3, 0, 3, 3),
    line(3, 3, 0, 3),
    line(0, 3, 0, 0),
    line(0.5, 0.5, 2.5, 0.5),
    line(2.5, 0.5, 2.5, 2.5),
    line(2.5, 2.5, 0.5, 2.5),
    line(0.5, 2.5, 0.5, 0.5),
    line(0.5, 0.5, 0.5, 0),
    line(2.5, 0.5, 2.5, 0),
  ];
  const section = (name) => ({
    type: "adsk::fusion::LoftSection",
    endCondition: { type: "adsk::fusion::LoftFreeEndCondition" },
    entity: {
      items: [profile(name, 1, 1.5, 0.25), profile(name, 4, 1.5, 1.8125)],
    },
  });
  return {
    format: "purplecad-fusion-probe",
    version: 5,
    upPreference: "Z",
    userParameters: [],
    timeline: [
      sketch("Bottom", 0, ring),
      sketch("Top", 1, ring),
      {
        name: "Loft1",
        entityType: "adsk::fusion::LoftFeature",
        entity: {
          operation: 3,
          isSolid: true,
          isClosed: false,
          centerLineOrRails: { count: 0, items: [] },
          loftSections: { items: [section("Bottom"), section("Top")] },
          bodies: { items: [body("Duct")] },
        },
      },
    ],
  };
}

describe("building a loft through a ring tied across", () => {
  it("takes the ring, its inner square a hole, and keeps it on a rebuild", async () => {
    useStore.getState().newDocument();
    const result = await executeFusionPlan(planFromProbe(ringLoftProbe()));
    expect(result.ok, result.notes.join("\n")).toBe(true);
    const volume = () => {
      const items = useStore.getState().items;
      const duct = items.filter((i) => i.name === "Duct").at(-1);
      return (
        occ.shapeVolume(buildItemShapeLocal(duct, items, null), 1e-7) * 1000
      );
    };
    // 5 cm2 of ring, 1 cm tall.
    expect(volume(), "duct, mm3").toBeCloseTo(5000, 3);
    await recalculateTimeline(true);
    expect(volume(), "after a full recalculation, mm3").toBeCloseTo(5000, 3);
  }, 300000);
});
