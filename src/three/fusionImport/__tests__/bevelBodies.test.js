// Which body each of a Fusion bevel's edges is rounded on, where bodies touch,
// overlap or move between components.

import { beforeEach, describe, expect, it } from "vitest";
import { createRequire } from "node:module";
import { useStore } from "../../../store";
import { buildItemShapeLocal } from "../../occOps.js";
import { activePrecision } from "../../resolution.js";
import { bodyBox } from "../bevelSets.js";
import { executeFusionPlan } from "../execute.js";
import { planFromProbe } from "../plan.js";

const occAddon = createRequire(import.meta.url)(
  "../../../../native/occ-addon/build/Release/occ_addon.node",
);

const still = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const body = (...names) => ({
  items: names.map((name) => ({ type: "adsk::fusion::BRepBody", name })),
});

// A block from (x0, 0, 0) to (x1, 1, high) in Fusion's cm, as a sketch and an
// extrude of its own, so that blocks can touch and overlap.
function block(name, x0, x1, high) {
  const at = (x, y) => ({ token: `${name}${x},${y}`, xyz: [x, y, 0] });
  const corners = [at(x0, 0), at(x1, 0), at(x1, 1), at(x0, 1)];
  return [
    {
      name: `Sketch ${name}`,
      entityType: "adsk::fusion::Sketch",
      entity: {
        name: `Sketch ${name}`,
        transform: still,
        curves: corners.map((start, k) => ({
          type: "adsk::fusion::SketchLine",
          token: `${name} side ${k}`,
          construction: false,
          start,
          end: corners[(k + 1) % 4],
        })),
        constraints: [],
        dimensions: [],
      },
    },
    {
      name: `Extrude ${name}`,
      entityType: "adsk::fusion::ExtrudeFeature",
      entity: {
        operation: 3,
        hasTwoExtents: false,
        isThinExtrude: false,
        extentOne: {
          type: "adsk::fusion::DistanceExtentDefinition",
          distance: { expression: `${high * 10} mm`, value: high },
        },
        taperAngleOne: { value: 0 },
        profile: {
          items: [
            {
              type: "adsk::fusion::Profile",
              sketch: `Sketch ${name}`,
              area: x1 - x0,
              centroid: [(x0 + x1) / 2, 0.5, 0],
            },
          ],
        },
        bodies: body(name),
      },
      inputs: {},
    },
  ];
}

const plane = (point, normal) => ({
  type: "adsk::fusion::BRepFace",
  surface: "Plane",
  point,
  normal,
});
// The upright edge at (x, 1) of a block, between its far side and the end that
// faces `way` along x; and the edge along y at the top of the end at x = 0.
const upright = (x, way, high) => ({
  type: "adsk::fusion::BRepEdge",
  curve: "Line3D",
  start: [x, 1, 0],
  end: [x, 1, high],
  faces: [
    plane([x - way * 0.4, 1, high / 2], [0, 1, 0]),
    plane([x, 0.5, high / 2], [way, 0, 0]),
  ],
});
const topEdge = (high) => ({
  type: "adsk::fusion::BRepEdge",
  curve: "Line3D",
  start: [0, 0, high],
  end: [0, 1, high],
  faces: [
    plane([0, 0.5, high / 2], [-1, 0, 0]),
    plane([0.4, 0.5, high], [0, 0, 1]),
  ],
});

// A 2 mm fillet of `edges` that Fusion says changed the bodies `names`.
const fillet = (names, edges) => ({
  name: "Fillet1",
  entityType: "adsk::fusion::FilletFeature",
  entity: { bodies: body(...names) },
  inputs: {
    edgeSets: {
      items: [
        {
          type: "adsk::fusion::ConstantRadiusFilletEdgeSet",
          radius: { expression: "2 mm", value: 0.2 },
          edges: { items: edges },
        },
      ],
    },
  },
});
// What a 2 mm round takes off each cm of a square edge.
const round = 0.04 - Math.PI * 0.01;

const probeOf = (timeline) => ({
  format: "purplecad-fusion-probe",
  version: 12,
  document: "Design",
  userParameters: [],
  timeline,
  bodies: [],
});

async function imported(probe) {
  const result = await executeFusionPlan(planFromProbe(probe));
  const { items } = useStore.getState();
  const volumes = Object.fromEntries(
    items
      .filter((i) => i.type !== "sketch" && i.visible !== false)
      .map((i) => [
        i.name,
        Math.abs(
          occAddon.shapeVolume(
            buildItemShapeLocal(i, items, activePrecision()),
            1e-9,
          ),
        ),
      ]),
  );
  const said = `${JSON.stringify(volumes)} ${result.notes.join("\n")}`;
  return { result, volumes, said };
}

describe("a bevel on several bodies", () => {
  beforeEach(() => useStore.getState().newDocument());

  // Two blocks side by side have one edge between them, and either block could
  // be the one it was picked on.  Not knowing, the import gave every edge of
  // the step to the first block, and an enclosure's outlets lost the rounds of
  // four bodies out of five.
  it("rounds an edge two touching bodies share on the one whose faces meet there", async () => {
    const { result, volumes, said } = await imported(
      probeOf([
        ...block("Left", 0, 1, 0.5),
        ...block("Right", 1, 3, 0.5),
        fillet(
          ["Left", "Right"],
          [upright(0, -1, 0.5), upright(1, -1, 0.5), upright(3, 1, 0.5)],
        ),
      ]),
    );
    expect(result.ok, said).toBe(true);
    expect(volumes.Left, said).toBeCloseTo(0.5 - 0.5 * round, 9);
    expect(volumes.Right, said).toBeCloseTo(1 - 2 * 0.5 * round, 9);
  }, 60000);

  // Overlapping bodies can have the very same edge.  Fusion names only bodies
  // the step changed, so the one with no other edge picked must have this one:
  // a scanner's two plates have the same row of holes, eight rounded on one
  // and six on the other, and all fourteen came out on one plate.
  it("rounds an edge two bodies both have on the one with no other edge picked", async () => {
    const { result, volumes, said } = await imported(
      probeOf([
        ...block("Long", 0, 2, 0.5),
        ...block("Short", 0, 1, 0.5),
        fillet(["Long", "Short"], [upright(2, 1, 0.5), upright(0, -1, 0.5)]),
      ]),
    );
    expect(result.ok, said).toBe(true);
    expect(volumes.Long, said).toBeCloseTo(1 - 0.5 * round, 9);
    expect(volumes.Short, said).toBeCloseTo(0.5 - 0.5 * round, 9);
  }, 60000);

  // Bodies 0.03 mm apart are nearer than a curved face is drawn, but a flat
  // one is drawn exactly.  Taken for a tie, the shorter block's end edge went
  // to the longer one, which had its own beside it.
  it("tells apart flat ends 0.03 mm from each other", async () => {
    const { result, volumes, said } = await imported(
      probeOf([
        ...block("Long", 0, 2, 0.6),
        ...block("Short", 0, 1.997, 0.5),
        fillet(
          ["Long", "Short"],
          [upright(2, 1, 0.6), topEdge(0.5), upright(1.997, 1, 0.5)],
        ),
      ]),
    );
    expect(result.ok, said).toBe(true);
    expect(volumes.Long, said).toBeCloseTo(1.2 - 0.6 * round, 9);
    expect(volumes.Short, said).toBeCloseTo(0.9985 - 1.5 * round, 9);
  }, 60000);
});

describe("a body pasted into another component", () => {
  beforeEach(() => useStore.getState().newDocument());

  // Everything in a component is built where Fusion's finished design has it.
  // A hinge pasted into a component that a joint later turned kept its old
  // place until the end, so the edges of the fillet made on it there lay 500
  // mm away, and the fillet was refused.
  it("is moved there at once, so a fillet made on it there finds its edges", async () => {
    const [sketch, extrude] = block("Hinge", 0, 2, 0.5);
    const probe = probeOf([
      { ...sketch, component: "Old" },
      { ...extrude, component: "Old" },
      {
        name: "CutPasteBodies1",
        component: "New",
        entityType: "adsk::fusion::CutPasteBody",
        inputs: { sourceBody: body("Hinge") },
        entity: { bodies: body("Hinge") },
      },
      { ...fillet(["Hinge"], [upright(2, 1, 0.5)]), component: "New" },
    ]);
    // Turned a quarter turn about Z and put 5 cm along X and 7 along Y.
    const turned = [0, -1, 0, 5, 1, 0, 0, 7, 0, 0, 1, 0, 0, 0, 0, 1];
    probe.components = ["Design", "Old", "New"];
    probe.occurrences = [
      { name: "Old:1", component: "Old", transform: still },
      { name: "New:1", component: "New", transform: turned },
    ];
    probe.bodies = [
      { name: "Hinge", component: "New", min: [0, 0, 0], max: [2, 1, 0.5] },
    ];
    const { result, volumes, said } = await imported(probe);
    expect(result.ok, said).toBe(true);
    expect(volumes.Hinge, said).toBeCloseTo(1 - 0.5 * round, 9);
    // Fusion's (5 - y, 7 + x, z) is the scene's (5 - y, z, -7 - x).
    const hinge = useStore.getState().items.find((i) => i.name === "Hinge");
    const { min, max } = await bodyBox(hinge.id);
    const box = [min, max].map((p) =>
      p.toArray().map((v) => +v.toFixed(6) + 0),
    );
    expect(box, said).toEqual([
      [4, 0, -9],
      [5, 0.5, -7],
    ]);
  }, 60000);
});
