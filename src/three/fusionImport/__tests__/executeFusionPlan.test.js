// The whole import, headless: a probe dump through planFromProbe and
// executeFusionPlan into the real store, with the fillet built by OCC, and
// the result measured against the volume and size Fusion would report.

import { describe, it, expect, beforeAll } from "vitest";
import fs from "fs";
import { ensureOcc } from "../../occ/init.js";
import { useStore } from "../../../store";
import { planFromProbe } from "../plan.js";
import { executeFusionPlan } from "../execute.js";
import {
  edgeChains,
  localSelection,
  partialBevel,
  withFarEnds,
} from "../bodyEdits.js";
import { bevelOrders } from "../bevelSets.js";
import { recalculateTimeline } from "../../regenerateOrchestrator.js";
import { textRegions } from "../texts.js";
import {
  averageCharWidth,
  glyphAdvance,
  textToLoops,
} from "../../sketchText.js";
import { polyArea } from "../../sceneObjects/polygonUtil.js";
import * as THREE from "three";
import { buildBrushTransform } from "../../csgUtils.js";
import { polyAreaCentroid } from "../../sceneObjects/polygonUtil.js";
import { createRequire } from "module";
import { buildItemShapeLocal, ops } from "../../occOps.js";
import { activePrecision } from "../../resolution.js";

const occAddon = createRequire(import.meta.url)(
  "../../../../native/occ-addon/build/Release/occ_addon.node",
);

beforeAll(async () => {
  await ensureOcc();
}, 60000);

// A sample dump by file name, wherever in fusion-exports it is: the batch
// probe files them by Fusion project, and a fixed path at the top silently
// skipped these tests once they moved.
function sampleDump(name) {
  if (!fs.existsSync("fusion-exports")) return "";
  const hit = fs
    .readdirSync("fusion-exports", { recursive: true })
    .find((f) => f.split("/").pop() === name);
  return hit ? `fusion-exports/${hit}` : "";
}

// Signed volume and world bounding box of an item's mesh, in mm, in the
// user's Z-up frame (internal x, -z, y); `then` moves each point after.
function measure(item, then = (p) => p) {
  const { positions, indices } = item.geometryData;
  const e = item.rotation;
  const [cx, sx, cy, sy, cz, sz] = [e.x, e.y, e.z].flatMap((a) => [
    Math.cos(a),
    Math.sin(a),
  ]);
  const world = (i) => {
    let [x, y, z] = [positions[i], positions[i + 1], positions[i + 2]];
    [y, z] = [y * cx - z * sx, y * sx + z * cx];
    [x, z] = [x * cy + z * sy, -x * sy + z * cy];
    [x, y] = [x * cz - y * sz, x * sz + y * cz];
    const p = item.position;
    return then([(x + p.x) * 10, -(z + p.z) * 10, (y + p.y) * 10]);
  };
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < positions.length; i += 3)
    world(i).forEach((v, k) => {
      lo[k] = Math.min(lo[k], v);
      hi[k] = Math.max(hi[k], v);
    });
  let vol = 0;
  for (let t = 0; t < indices.length; t += 3) {
    const [a, b, c] = [0, 1, 2].map((k) => world(indices[t + k] * 3));
    vol +=
      (a[0] * (b[1] * c[2] - b[2] * c[1]) -
        a[1] * (b[0] * c[2] - b[2] * c[0]) +
        a[2] * (b[0] * c[1] - b[1] * c[0])) /
      6;
  }
  return { volume: Math.abs(vol), lo, hi };
}

// The same off an item's OCC rebuild, placed where the recalculation places
// it: a lone extrude has no baked mesh to measure.
function measureRebuilt(item) {
  const id = buildItemShapeLocal(
    item,
    useStore.getState().items,
    activePrecision(),
  );
  const geometryData = occAddon.tessellate(id, 0.01);
  occAddon.releaseShape(id);
  const { position, rotation } = buildBrushTransform(item);
  return measure({ geometryData, position, rotation });
}

// A Fusion design in the probe's shape: a 20 x 10 mm rectangle sketched on
// XY (Z up), extruded 5 mm by a variable, and its vertical edge at (20, 10)
// filleted 2 mm.  Fusion's units are cm.  Shared with the e2e suite.
const blockProbe = () =>
  JSON.parse(fs.readFileSync("test-files/fusion-block-probe.json", "utf8"));

// A disc and the ring round it from one extrude, then a join of the disc
// 5 mm tall onto `joinOnto` -- the shape of the medal's spindle and ring.
function ringsProbe(joinOnto = ["Spindle"]) {
  const circle = (r) => ({
    type: "adsk::fusion::SketchCircle",
    token: `c${r}`,
    construction: false,
    center: { token: "p0,0", xyz: [0, 0, 0] },
    radius: r,
  });
  const profile = (area) => ({
    type: "adsk::fusion::Profile",
    sketch: "Rings",
    area,
    centroid: [0, 0, 0],
  });
  const extrude = (operation, cm, profiles, bodies) => ({
    operation,
    hasTwoExtents: false,
    isThinExtrude: false,
    extentOne: {
      type: "adsk::fusion::DistanceExtentDefinition",
      distance: { expression: `${cm * 10} mm`, value: cm },
    },
    taperAngleOne: { value: 0 },
    profile: { items: profiles },
    bodies: {
      items: bodies.map((name) => ({ type: "adsk::fusion::BRepBody", name })),
    },
    startExtent: { type: "adsk::fusion::ProfilePlaneStartDefinition" },
  });
  const disc = Math.PI * 0.5 ** 2;
  const ring = Math.PI * (1 - 0.5 ** 2);
  return {
    format: "purplecad-fusion-probe",
    version: 5,
    userParameters: [],
    timeline: [
      {
        name: "Rings",
        entityType: "adsk::fusion::Sketch",
        entity: {
          name: "Rings",
          transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
          curves: [circle(0.5), circle(1)],
          constraints: [],
          dimensions: [],
        },
      },
      {
        name: "Extrude1",
        entityType: "adsk::fusion::ExtrudeFeature",
        entity: extrude(
          3,
          0.36,
          [profile(disc), profile(ring)],
          ["Spindle", "Ring"],
        ),
      },
      {
        name: "Extrude2",
        entityType: "adsk::fusion::ExtrudeFeature",
        entity: extrude(0, 0.5, [profile(disc)], [joinOnto[0]]),
        inputs: {
          participantBodies: joinOnto.map((name) => ({
            type: "adsk::fusion::BRepBody",
            name,
          })),
        },
      },
    ],
    bodies: [
      {
        name: "Spindle",
        volume: disc * 0.5,
        min: [-0.5, -0.5, 0],
        max: [0.5, 0.5, 0.5],
      },
      {
        name: "Ring",
        volume: ring * 0.36,
        min: [-1, -1, 0],
        max: [1, 1, 0.36],
      },
    ],
  };
}

// One sketch on XY and one 5 mm extrude of one profile of it into a body
// named Plate, in the probe's shape.
const line = (a, b) => ({
  type: "adsk::fusion::SketchLine",
  token: `l${a}-${b}`,
  construction: false,
  start: { token: `p${a}`, xyz: [...a.split(",").map(Number), 0] },
  end: { token: `p${b}`, xyz: [...b.split(",").map(Number), 0] },
});

function plateProbe(curves, area, centroid) {
  return {
    format: "purplecad-fusion-probe",
    version: 5,
    userParameters: [],
    timeline: [
      {
        name: "Plate",
        entityType: "adsk::fusion::Sketch",
        entity: {
          name: "Plate",
          transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
          curves,
          constraints: [],
          dimensions: [],
        },
      },
      {
        name: "Extrude1",
        entityType: "adsk::fusion::ExtrudeFeature",
        entity: {
          operation: 3,
          hasTwoExtents: false,
          isThinExtrude: false,
          extentOne: {
            type: "adsk::fusion::DistanceExtentDefinition",
            distance: { expression: "5 mm", value: 0.5 },
          },
          taperAngleOne: { value: 0 },
          profile: {
            items: [
              {
                type: "adsk::fusion::Profile",
                sketch: "Plate",
                area,
                centroid,
              },
            ],
          },
          bodies: {
            items: [{ type: "adsk::fusion::BRepBody", name: "Plate" }],
          },
          startExtent: { type: "adsk::fusion::ProfilePlaneStartDefinition" },
        },
      },
    ],
    bodies: [{ name: "Plate", volume: area * 0.5 }],
  };
}

// The exact volume of the body Plate, off its rebuilt solid, in cm3.
function plateVolume() {
  const items = useStore.getState().items;
  // A join or cut hides the body it took in and makes one of the same name.
  const plate = items.find(
    (i) => i.name === "Plate" && i.type !== "sketch" && i.visible !== false,
  );
  return Math.abs(
    occAddon.shapeVolume(
      buildItemShapeLocal(plate, items, activePrecision()),
      1e-6,
    ),
  );
}

describe("executeFusionPlan", () => {
  it("rebuilds a filleted block at Fusion's size and volume", async () => {
    useStore.getState().newDocument();
    const result = await executeFusionPlan(planFromProbe(blockProbe()));
    expect(result.ok, result.notes.join("\n")).toBe(true);
    const s = useStore.getState();
    expect(s.variables).toContainEqual({ name: "Thick", formula: "5" });
    const block = s.items.find((i) => i.name === "Block");
    expect(block.depth).toBe("Thick");
    const { volume, lo, hi } = measure(block);
    // The fillet takes (r^2 - pi r^2 / 4) of the cross-section, along 5 mm.
    const expected = 20 * 10 * 5 - (4 - Math.PI) * 5;
    expect(volume, `volume ${volume}`).toBeCloseTo(expected, 0);
    // + 0 turns a -0 into 0, which toEqual tells apart.
    expect(lo.map((v) => +v.toFixed(3) + 0)).toEqual([0, 0, 0]);
    expect(hi.map((v) => +v.toFixed(3) + 0)).toEqual([20, 10, 5]);
  }, 60000);

  // Two fillets of the same radius are two steps, the second on the first's
  // result, as in Fusion's timeline.  The commit path's append used to merge
  // the second into the first and re-run both on the body before either: the
  // medal's Fillet4 re-filleted Fillet3's edges along with its own.
  it("keeps a second fillet of the same radius as its own step", async () => {
    useStore.getState().newDocument();
    const probe = blockProbe();
    const second = structuredClone(probe.timeline[2]);
    second.name = "Fillet2";
    second.inputs.edgeSets.items[0].edges.items[0] = {
      type: "adsk::fusion::BRepEdge",
      curve: "Line3D",
      start: [0, 0, 0],
      end: [0, 0, 0.5],
    };
    probe.timeline.push(second);
    const result = await executeFusionPlan(planFromProbe(probe));
    expect(result.ok, result.notes.join("\n")).toBe(true);
    const block = useStore.getState().items.find((i) => i.name === "Block");
    const r = block.regenerator;
    expect(r.subGeo.edges, "the second fillet's own edge").toHaveLength(1);
    expect(r.source.regenerator?.kind, "built on the first fillet").toBe(
      "chamfer",
    );
    // Two 2 mm fillets down the 5 mm block.
    const { volume } = measure(block);
    expect(volume, `volume ${volume}`).toBeCloseTo(
      20 * 10 * 5 - 2 * (4 - Math.PI) * 5,
      0,
    );
  }, 60000);

  // The rectangle's width as Fusion had it: a dimension driven by a user
  // parameter, with the sides held horizontal and vertical.  Carried over,
  // changing the variable must resize the block and keep its fillet.
  it("keeps a dimension driven by a variable, so the variable still resizes the part", async () => {
    useStore.getState().newDocument();
    const probe = blockProbe();
    probe.userParameters.push({
      name: "Width",
      expression: "20 mm",
      value: 2,
      unit: "mm",
    });
    const sk = probe.timeline[0].entity;
    const ref = (type, token) => ({
      type: `adsk::fusion::${type}`,
      entityToken: token,
    });
    sk.constraints = [
      {
        type: "adsk::fusion::HorizontalConstraint",
        line: ref("SketchLine", sk.curves[0].token),
      },
      {
        type: "adsk::fusion::VerticalConstraint",
        line: ref("SketchLine", sk.curves[1].token),
      },
      {
        type: "adsk::fusion::HorizontalConstraint",
        line: ref("SketchLine", sk.curves[2].token),
      },
      {
        type: "adsk::fusion::VerticalConstraint",
        line: ref("SketchLine", sk.curves[3].token),
      },
    ];
    sk.dimensions = [
      {
        type: "adsk::fusion::SketchLinearDimension",
        isDriving: true,
        orientation: 0,
        entityOne: ref("SketchPoint", sk.curves[0].start.token),
        entityTwo: ref("SketchPoint", sk.curves[0].end.token),
        parameter: { expression: "Width", value: 2 },
      },
    ];
    const result = await executeFusionPlan(planFromProbe(probe));
    expect(result.ok, result.notes.join("\n")).toBe(true);
    const sketch = useStore.getState().items.find((i) => i.name === "Sketch1");
    expect(sketch.constraints).toContainEqual(
      expect.objectContaining({ type: "distance", distance: "Width" }),
    );

    const vars = useStore.getState().variables;
    useStore
      .getState()
      .setVariables(
        vars.map((v) => (v.name === "Width" ? { ...v, formula: "30" } : v)),
      );
    await recalculateTimeline();
    const block = useStore.getState().items.find((i) => i.name === "Block");
    const { volume, lo, hi } = measure(block);
    expect(+(hi[0] - lo[0]).toFixed(3), "width").toBe(30);
    expect(+(hi[1] - lo[1]).toFixed(3), "depth").toBe(10);
    const expected = 30 * 10 * 5 - (4 - Math.PI) * 5;
    expect(volume, `volume ${volume}, expected ${expected}`).toBeCloseTo(
      expected,
      0,
    );
  }, 60000);

  // A plate with a corner rounded by a sketch ARC, a hole CUT through it and
  // a boss JOINED on top, started from the plate's top FACE.  A wrong arc
  // direction sweeps 270 degrees instead of 90 and changes the plate's area;
  // a cut or join that missed changes the volume by a whole cylinder.
  it("cuts, joins from a face and follows a sketch arc", async () => {
    useStore.getState().newDocument();
    const probe = JSON.parse(
      fs.readFileSync("test-files/fusion-plate-probe.json", "utf8"),
    );
    const result = await executeFusionPlan(planFromProbe(probe));
    expect(result.ok, result.notes.join("\n")).toBe(true);
    const plates = useStore
      .getState()
      .items.filter((i) => i.name === "Plate" && i.visible !== false);
    const plate = plates.at(-1);
    expect(plate.regenerator?.kind).toBe("extrudeUnion");
    const { volume, lo, hi } = measure(plate);
    const expected =
      (200 - 4 + Math.PI) * 5 - Math.PI * 4 * 5 + Math.PI * 2.25 * 3;
    expect(volume, `volume ${volume}, expected ${expected}`).toBeCloseTo(
      expected,
      0,
    );
    expect(lo.map((v) => +v.toFixed(3) + 0)).toEqual([0, 0, 0]);
    expect(hi.map((v) => +v.toFixed(3) + 0)).toEqual([20, 10, 8]);
  }, 60000);

  // A region with the right area in the wrong place is not Fusion's profile.
  // The medal's hook band had no region, and the hole inside it was within
  // 2% of its area, so the hole was extruded as a disc and the import only
  // failed two steps later.  Moving the plate's hole profile 1 mm sideways
  // in the dump must fail that extrude, saying why.  (This used to expect the
  // import to stop there; a failed step now taints only what it writes, so
  // the boss joined onto the cut plate after it is skipped, not built.)
  it("fails an extrude whose profile matches no region in place, and what is built on it", async () => {
    useStore.getState().newDocument();
    const plan = planFromProbe(
      JSON.parse(fs.readFileSync("test-files/fusion-plate-probe.json", "utf8")),
    );
    const cut = plan.steps.find((s) => s.name === "Extrude2");
    cut.profiles[0].centroid = [
      cut.profiles[0].centroid[0] + 0.1,
      cut.profiles[0].centroid[1],
    ];
    const result = await executeFusionPlan(plan);
    expect(result.ok).toBe(false);
    expect(result.failed).toEqual(["Extrude2"]);
    expect(result.notes.slice(-3)).toEqual([
      "Failed: Extrude2: no sketch region matches Fusion's profile of 12.6 mm2; the nearest in area is 12.6 mm2 with its centre 1.00 mm away",
      "Extrude3: not built, because Plate failed at Extrude2",
      "Not finished, left as they were before the step that failed: Plate (Extrude2)",
    ]);
    const steps = result.built.map((b) => b.step);
    expect(steps).not.toContain("Extrude2");
    expect(steps).not.toContain("Extrude3");
  }, 60000);

  // Fusion's profile centroid is the centre of the area that is there, so a
  // bore off to one side pulls it the other way.  Measured on the outline
  // alone, a 20 x 10 mm plate with an 8 mm bore 5 mm right of centre has its
  // centroid 1.68 mm from Fusion's, three times the 0.61 mm a match allows,
  // and the import stopped at the extrude.
  it("matches a profile with a hole by the centroid of what is left", async () => {
    useStore.getState().newDocument();
    const bore = { r: 0.4, x: 1.5, y: 0.5 };
    const boreArea = Math.PI * bore.r ** 2;
    const area = 2 - boreArea;
    const centroid = [(2 * 1 - boreArea * bore.x) / area, 0.5, 0];
    const probe = plateProbe(
      [
        line("0,0", "2,0"),
        line("2,0", "2,1"),
        line("2,1", "0,1"),
        line("0,1", "0,0"),
        {
          type: "adsk::fusion::SketchCircle",
          token: "bore",
          construction: false,
          center: { token: "pc", xyz: [bore.x, bore.y, 0] },
          radius: bore.r,
        },
      ],
      area,
      centroid,
    );
    const result = await executeFusionPlan(planFromProbe(probe));
    expect(result.ok, result.notes.join("\n")).toBe(true);
    // Exact, off the solid: the bore must be a hole, not filled or extruded
    // on its own.
    const volume = plateVolume();
    expect(volume, `volume ${volume} cm3, Fusion's ${area * 0.5}`).toBeCloseTo(
      area * 0.5,
      6,
    );
  }, 60000);

  // A Fusion SketchEllipse used to be left out, and a surfboard whose
  // outline is one had no profile at all.  Turned 30 degrees and off the
  // origin, its width and depth say whether the turn came across: an
  // ellipse of radii a and b turned by t is 2 sqrt(a^2 cos^2 t + b^2
  // sin^2 t) wide.
  it("extrudes a turned ellipse", async () => {
    useStore.getState().newDocument();
    const t = Math.PI / 6;
    const [a, b] = [1, 0.5];
    const probe = plateProbe(
      [
        {
          type: "adsk::fusion::SketchEllipse",
          token: "oval",
          construction: false,
          center: { token: "pc", xyz: [0.3, 0.2, 0] },
          majorRadius: a,
          minorRadius: b,
          majorAxis: [a * Math.cos(t), a * Math.sin(t), 0],
        },
      ],
      Math.PI * a * b,
      [0.3, 0.2, 0],
    );
    const result = await executeFusionPlan(planFromProbe(probe));
    expect(result.ok, result.notes.join("\n")).toBe(true);
    const items = useStore.getState().items;
    const plate = items.find((i) => i.name === "Plate" && i.type !== "sketch");
    // Read at 1e-9: the adaptive volume reads an elliptic wall 2e-5 high at
    // plateVolume's 1e-6 (a circle drawn as an ellipse too), 4e-7 here.
    const volume = Math.abs(
      occAddon.shapeVolume(
        buildItemShapeLocal(plate, items, activePrecision()),
        1e-9,
      ),
    );
    expect(volume, `volume ${volume} cm3`).toBeCloseTo(
      Math.PI * a * b * 0.5,
      6,
    );
    const { lo, hi } = measureRebuilt(plate);
    const half = [
      Math.hypot(a * Math.cos(t), b * Math.sin(t)),
      Math.hypot(a * Math.sin(t), b * Math.cos(t)),
    ].map((v) => v * 10);
    const got = [0, 1].map((k) => (hi[k] - lo[k]) / 2);
    const mid = [0, 1].map((k) => (hi[k] + lo[k]) / 2);
    expect(
      Math.max(...got.map((g, k) => Math.abs(g - half[k]))),
      `half-sizes ${got} mm, ${half} expected`,
    ).toBeLessThan(0.02);
    expect(
      Math.hypot(mid[0] - 3, mid[1] - 2),
      `centre ${mid} mm, (3, 2) expected`,
    ).toBeLessThan(0.02);
  }, 60000);

  // A disc touching a band's outline at one point leaves the band one
  // piece, pinched there -- Fusion's profile -- so the region has the disc
  // as a hole that meets its outline, and OCC has to extrude that face.
  it("extrudes a band with a disc touching its edge as a hole", async () => {
    useStore.getState().newDocument();
    const t = (36 * Math.PI) / 180;
    const disc = { x: 1.1 * Math.cos(t), y: 1.1 * Math.sin(t), r: 0.1 };
    const arc = (r) => ({
      type: "adsk::fusion::SketchArc",
      token: `a${r}`,
      construction: false,
      center: { token: "o", xyz: [0, 0, 0] },
      start: { token: `p${r},0`, xyz: [r, 0, 0] },
      end: { token: `p${-r},0`, xyz: [-r, 0, 0] },
      radius: r,
    });
    const band = 0.4 * Math.PI;
    const hole = Math.PI * disc.r ** 2;
    const bandY = ((4 / (3 * Math.PI)) * (1.2 ** 3 - 0.8 ** 3)) / 0.8;
    const area = band - hole;
    const probe = plateProbe(
      [
        arc(0.8),
        arc(1.2),
        line("0.8,0", "1.2,0"),
        line("-1.2,0", "-0.8,0"),
        {
          type: "adsk::fusion::SketchCircle",
          token: "disc",
          construction: false,
          center: { token: "pd", xyz: [disc.x, disc.y, 0] },
          radius: disc.r,
        },
      ],
      area,
      [-(hole * disc.x) / area, (band * bandY - hole * disc.y) / area, 0],
    );
    const result = await executeFusionPlan(planFromProbe(probe));
    expect(result.ok, result.notes.join("\n")).toBe(true);
    const volume = plateVolume();
    expect(volume, `volume ${volume} cm3, Fusion's ${area * 0.5}`).toBeCloseTo(
      area * 0.5,
      6,
    );
  }, 60000);

  // Regions are matched off outlines sampled within 0.001 mm of the curves,
  // and for a small profile that is no small error: a 0.01 mm2 hole is 17
  // sides and 2.3% short of the circle, past the 2% allowed for Fusion's
  // rounding, so a 3D scanner's five pin holes matched nothing.  The match
  // allows what sampling can change as well.
  it("matches a profile too small for its sampled outline to come within 2%", async () => {
    useStore.getState().newDocument();
    const r = Math.sqrt(1e-4 / Math.PI);
    const area = Math.PI * r * r;
    const probe = plateProbe(
      [
        {
          type: "adsk::fusion::SketchCircle",
          token: "pin",
          construction: false,
          center: { token: "pc", xyz: [0.3, 0.2, 0] },
          radius: r,
        },
      ],
      area,
      [0.3, 0.2, 0],
    );
    const result = await executeFusionPlan(planFromProbe(probe));
    expect(result.ok, result.notes.join("\n")).toBe(true);
    const volume = plateVolume();
    expect(
      Math.abs(volume / (area * 0.5) - 1),
      `volume ${volume} cm3, Fusion's ${area * 0.5}`,
    ).toBeLessThan(1e-6);
  }, 60000);

  // A circle that a line dips 62 nm into makes a lens Fusion offers as a
  // profile.  Extruded with the square beside it, its prism is thinner than
  // the union's fuzzy value, and the fuse came back with NOTHING: a filament
  // clip's whole join of 28 profiles added 0.3 mm3 of its 72.
  it("leaves out a profile too thin to build and keeps the rest", async () => {
    useStore.getState().newDocument();
    const r = 0.25;
    const dip = 6.2e-6;
    const half = Math.acos((r - dip) / r);
    const lens = r * r * (half - Math.sin(half) * Math.cos(half));
    const probe = plateProbe(
      [
        line("0,0", "1,0"),
        line("1,0", "1,1"),
        line("1,1", "0,1"),
        line("0,1", "0,0"),
        {
          type: "adsk::fusion::SketchCircle",
          token: "dipping",
          construction: false,
          center: { token: "pc", xyz: [1 + r - dip, 0.5, 0] },
          radius: r,
        },
      ],
      1 - lens,
      [0.5, 0.5, 0],
    );
    probe.timeline[1].entity.profile.items.push({
      type: "adsk::fusion::Profile",
      sketch: "Plate",
      area: lens,
      centroid: [1 - dip / 2.5, 0.5, 0],
    });
    const result = await executeFusionPlan(planFromProbe(probe));
    expect(result.ok, result.notes.join("\n")).toBe(true);
    expect(result.notes).toContainEqual(
      "Extrude1: left out 1 of its 2 profiles, slivers thinner than 0.1 um that hold no volume",
    );
    const volume = plateVolume();
    expect(volume, `volume ${volume} cm3, the square's 0.5`).toBeCloseTo(
      0.5,
      6,
    );
  }, 60000);

  // Fusion writes a closed spline in a periodic form whose knots, read as a
  // clamped curve's, ran off the end, and planning threw on seven of the
  // sample designs.  Its fit points don't repeat the start at the end either,
  // so ending the chain on the last fit point would tear the loop open.  A
  // whole 10 mm circle written that way must extrude as a disc.
  it("extrudes a closed spline all the way round", async () => {
    useStore.getState().newDocument();
    const w = Math.SQRT1_2;
    const spline = {
      type: "adsk::fusion::SketchFittedSpline",
      token: "loop",
      construction: false,
      fitPoints: [
        [1, 0],
        [0, 1],
        [-1, 0],
        [0, -1],
      ].map(([x, y]) => ({ token: `f${x},${y}`, xyz: [x, y, 0] })),
      nurbs: {
        degree: 2,
        controlPoints: [
          [1, 0, 0],
          [1, 1, 0],
          [0, 1, 0],
          [-1, 1, 0],
          [-1, 0, 0],
          [-1, -1, 0],
          [0, -1, 0],
          [1, -1, 0],
          [1, 0, 0],
        ],
        knots: [0, 0, 0.25, 0.25, 0.5, 0.5, 0.75, 0.75, 1],
        weights: [1, w, 1, w, 1, w, 1, w, 1],
        rational: true,
        periodic: true,
      },
    };
    const plan = planFromProbe(plateProbe([spline], Math.PI, [0, 0, 0]));
    const result = await executeFusionPlan(plan);
    expect(result.ok, result.notes.join("\n")).toBe(true);
    // The spline is fitted to 1 um, which moves the area by at most its
    // length times that: 6.3e-4 cm2 of 3.14.
    const volume = plateVolume();
    expect(
      Math.abs(volume - Math.PI * 0.5),
      `volume ${volume} cm3, a disc's ${Math.PI * 0.5}`,
    ).toBeLessThan(2 * Math.PI * 1e-4 * 0.5);
  }, 60000);

  // Fusion extrudes a body's flat face as the Extrude tool does a clicked
  // face -- the face's own outline, along its outward normal, joined, cut or
  // a new body -- and Offset Faces is push/pull's Offset mode.  They were all
  // skipped before ("it extrudes a BRepFace rather than profiles"), and with
  // them every later step on the body.  The plate is 2 by 1 cm and 5 mm
  // thick: its top joined 2 mm up, its bottom cut 1 mm in and its end offset
  // 0.5 mm in leave 19.5 by 10 by 6 mm; its front, 19.5 by 6 mm, extruded 3
  // mm out is a new body.  A face that isn't on any body (Fusion's on one the
  // import didn't build) must fail its step, not extrude some other face.
  it("extrudes bodies' faces and offsets them as the Extrude and Push/Pull tools do", async () => {
    useStore.getState().newDocument();
    const probe = plateProbe(
      [
        line("0,0", "2,0"),
        line("2,0", "2,1"),
        line("2,1", "0,1"),
        line("0,1", "0,0"),
      ],
      2,
      [1, 0.5, 0],
    );
    const body = (name) => ({ type: "adsk::fusion::BRepBody", name });
    const faceExtrude = (
      name,
      operation,
      point,
      normal,
      value,
      made = "Plate",
    ) => ({
      name,
      entityType: "adsk::fusion::ExtrudeFeature",
      entity: {
        operation,
        hasTwoExtents: false,
        isThinExtrude: false,
        extentOne: {
          type: "adsk::fusion::DistanceExtentDefinition",
          distance: { expression: `${value * 10} mm`, value },
        },
        taperAngleOne: { value: 0 },
        startExtent: { type: "adsk::fusion::ProfilePlaneStartDefinition" },
        bodies: { items: [body(made)] },
        participantBodies: operation === 3 ? [] : [body("Plate")],
      },
      // Read with the timeline rolled back: afterwards the face is gone.
      inputs: {
        profile: {
          items: [
            {
              type: "adsk::fusion::BRepFace",
              surface: "Plane",
              area: 2,
              point,
              normal,
            },
          ],
        },
      },
    });
    probe.timeline.push(
      faceExtrude("Extrude2", 0, [1, 0.5, 0.5], [0, 0, 1], 0.2),
      faceExtrude("Extrude3", 1, [1, 0.5, 0], [0, 0, -1], -0.1),
      {
        name: "OffsetFaces1",
        entityType: "adsk::fusion::OffsetFacesFeature",
        entity: {
          distance: { expression: "-0.5 mm", value: -0.05 },
          bodies: { items: [body("Plate")] },
        },
        inputs: {
          inputFaces: [
            {
              type: "adsk::fusion::BRepFace",
              surface: "Plane",
              point: [2, 0.5, 0.3],
              normal: [1, 0, 0],
            },
          ],
        },
      },
      faceExtrude("Extrude5", 3, [1, 0, 0.4], [0, -1, 0], 0.3, "Tab"),
      faceExtrude("Extrude4", 0, [1, 0.5, 0.9], [0, 0, 1], 0.1),
    );
    const plan = planFromProbe(probe);
    expect(
      plan.steps
        .filter((s) => s.faces)
        .map(({ name, kind, op, depth }) => ({ name, kind, op, depth })),
    ).toEqual([
      { name: "Extrude2", kind: "extrude", op: "join", depth: "2" },
      { name: "Extrude3", kind: "extrude", op: "cut", depth: "-1" },
      {
        name: "OffsetFaces1",
        kind: "pushpull",
        op: undefined,
        depth: undefined,
      },
      { name: "Extrude5", kind: "extrude", op: "new", depth: "3" },
      { name: "Extrude4", kind: "extrude", op: "join", depth: "1" },
    ]);
    const result = await executeFusionPlan(plan);
    expect(result.failed, result.notes.join("\n")).toEqual(["Extrude4"]);
    expect(result.notes).toContainEqual(
      "Failed: Extrude4: no body here has a flat face where Fusion's face 1 of 1 is",
    );
    const volume = plateVolume();
    expect(volume, `volume ${volume} cm3, 1.95 x 1 x 0.6`).toBeCloseTo(1.17, 6);
    const items = useStore.getState().items;
    const tab = items.find((i) => i.name === "Tab");
    const tabVolume = Math.abs(
      occAddon.shapeVolume(
        buildItemShapeLocal(tab, items, activePrecision()),
        1e-6,
      ),
    );
    expect(tabVolume, `Tab ${tabVolume} cm3, 1.95 x 0.6 x 0.3`).toBeCloseTo(
      0.351,
      6,
    );
    // Offset Faces is saved as an offset, so an Edit reopens it as one.
    const offset = useStore
      .getState()
      .history.find((h) => h.label === "Offset");
    expect(offset?.instruction.patches.regenerator.offset).toBe(true);
  }, 60000);

  // Two bodies can have a flat face where Fusion's is.  The tab stands against
  // the plate's front, their tops level, and the point is on the line between
  // them: only the area says it is the tab's 2 x 0.3 cm that was extruded.
  it("extrudes the face of Fusion's area where two bodies have one there", async () => {
    useStore.getState().newDocument();
    const probe = plateProbe(
      [
        line("0,0", "2,0"),
        line("2,0", "2,1"),
        line("2,1", "0,1"),
        line("0,1", "0,0"),
      ],
      2,
      [1, 0.5, 0],
    );
    const pull = (name, made, face, value) => ({
      name,
      entityType: "adsk::fusion::ExtrudeFeature",
      entity: {
        operation: 3,
        hasTwoExtents: false,
        isThinExtrude: false,
        extentOne: {
          type: "adsk::fusion::DistanceExtentDefinition",
          distance: { expression: `${value * 10} mm`, value },
        },
        taperAngleOne: { value: 0 },
        startExtent: { type: "adsk::fusion::ProfilePlaneStartDefinition" },
        bodies: { items: [{ type: "adsk::fusion::BRepBody", name: made }] },
        participantBodies: [],
        profile: {
          items: [
            { type: "adsk::fusion::BRepFace", surface: "Plane", ...face },
          ],
        },
      },
    });
    const front = { area: 1, point: [1, 0, 0.25], normal: [0, -1, 0] };
    const top = { area: 0.6, point: [1, 0, 0.5], normal: [0, 0, 1] };
    probe.timeline.push(
      pull("Extrude2", "Tab", front, 0.3),
      pull("Extrude3", "Cap", top, 0.2),
    );
    const result = await executeFusionPlan(planFromProbe(probe));
    expect(result.failed, result.notes.join("\n")).toEqual([]);
    const items = useStore.getState().items;
    const cap = items.find((i) => i.name === "Cap");
    const volume = Math.abs(
      occAddon.shapeVolume(
        buildItemShapeLocal(cap, items, activePrecision()),
        1e-6,
      ),
    );
    expect(volume, `Cap ${volume} cm3, 2 x 0.3 x 0.2`).toBeCloseTo(0.12, 6);
  }, 60000);

  // Fusion extrudes a body's face picked with sketch profiles the profiles'
  // way.  The plate's bottom, in the sketch's plane but facing down, goes 2
  // mm down with the boss profile beside it: 2 x 1 x 0.5 cm, plus 2 x 1 x
  // 0.2 under it and 1 x 1 x 0.2 beside, 1.6 cm3.  Run along its own normal
  // by the profiles' -2 mm, the face would extrude up into the plate and
  // join nothing (1.2 cm3).
  it("extrudes a face picked with profiles the way the profiles go", async () => {
    useStore.getState().newDocument();
    const probe = plateProbe(
      [
        line("0,0", "2,0"),
        line("2,0", "2,1"),
        line("2,1", "0,1"),
        line("0,1", "0,0"),
        line("2,0", "3,0"),
        line("3,0", "3,1"),
        line("3,1", "2,1"),
      ],
      2,
      [1, 0.5, 0],
    );
    probe.timeline.push({
      name: "Extrude2",
      entityType: "adsk::fusion::ExtrudeFeature",
      entity: {
        operation: 0,
        hasTwoExtents: false,
        isThinExtrude: false,
        extentOne: {
          type: "adsk::fusion::DistanceExtentDefinition",
          distance: { expression: "-2 mm", value: -0.2 },
        },
        taperAngleOne: { value: 0 },
        startExtent: { type: "adsk::fusion::ProfilePlaneStartDefinition" },
        profile: {
          items: [
            {
              type: "adsk::fusion::Profile",
              sketch: "Plate",
              area: 1,
              centroid: [2.5, 0.5, 0],
            },
            {
              type: "adsk::fusion::BRepFace",
              surface: "Plane",
              area: 2,
              point: [1, 0.5, 0],
              normal: [0, 0, -1],
            },
          ],
        },
        bodies: { items: [{ type: "adsk::fusion::BRepBody", name: "Plate" }] },
        participantBodies: [{ type: "adsk::fusion::BRepBody", name: "Plate" }],
      },
    });
    const plan = planFromProbe(probe);
    const step = plan.steps.find((s) => s.name === "Extrude2");
    expect(step?.faceSides, plan.report.join("\n")).toEqual([
      { sign: -1, startOffset: 0 },
    ]);
    const result = await executeFusionPlan(plan);
    expect(result.failed, result.notes.join("\n")).toEqual([]);
    const volume = plateVolume();
    expect(volume, `volume ${volume} cm3`).toBeCloseTo(1.6, 6);
  }, 60000);

  // Fusion's Sweep carries its profile along the path from where it is
  // drawn, square to the path: a 0.6 square 1 beside a 5-long path up Z
  // stays 1 beside it (x 0.7 to 1.3), 1.8 cm3.  PurpleCAD's Pipe tool,
  // which moves a profile onto the path's start, does the same in place.
  describe("sweeps", () => {
    // The path's sketch on Fusion's XZ plane: its y runs up world Z.
    const xz = [1, 0, 0, 0, 0, 0, -1, 0, 0, 1, 0, 0, 0, 0, 0, 1];
    const sketchEntry = (name, transform, curves) => ({
      name,
      entityType: "adsk::fusion::Sketch",
      entity: { name, transform, curves, constraints: [], dimensions: [] },
    });
    const sweepProbe = (pathCurves, over = {}) => ({
      format: "purplecad-fusion-probe",
      version: 5,
      userParameters: [],
      timeline: [
        sketchEntry(
          "Profile",
          [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
          [
            line("0.7,-0.3", "1.3,-0.3"),
            line("1.3,-0.3", "1.3,0.3"),
            line("1.3,0.3", "0.7,0.3"),
            line("0.7,0.3", "0.7,-0.3"),
          ],
        ),
        sketchEntry("Path", xz, pathCurves),
        {
          name: "Sweep1",
          entityType: "adsk::fusion::SweepFeature",
          entity: {
            operation: 3,
            orientation: 1,
            isSolid: true,
            taperAngle: { value: 0 },
            twistAngle: { value: 0 },
            profile: {
              items: [
                {
                  type: "adsk::fusion::Profile",
                  sketch: "Profile",
                  area: 0.36,
                  centroid: [1, 0, 0],
                },
              ],
            },
            bodies: {
              items: [{ type: "adsk::fusion::BRepBody", name: "Bar" }],
            },
            ...over,
          },
          inputs: {
            distanceOne: { value: 1 },
            path: {
              count: 1,
              items: [{ entity: { entityToken: pathCurves[0].token } }],
            },
          },
        },
      ],
      bodies: [{ name: "Bar", volume: 1.8 }],
    });

    it("plans a sweep along a sketch's curves as a pipe in place", () => {
      const plan = planFromProbe(sweepProbe([line("0,0", "0,5")]));
      const step = plan.steps.find((s) => s.name === "Sweep1");
      expect(step, plan.report.join("\n")).toMatchObject({
        kind: "sweep",
        op: "new",
        sketch: "Profile",
        pathSketch: "Path",
        pathIdx: 0,
      });
    });

    // The Pipe tool follows every curve joined end to end with the one it
    // is given, so a path Fusion stops short of its sketch's next curve
    // can't be swept the same; nor can one that only crosses the profile's
    // plane partway, or a sweep that keeps its profile parallel.
    it("leaves out a sweep the Pipe tool can't make the same", () => {
      const skipped = (probe) => {
        const plan = planFromProbe(probe);
        expect(plan.steps.find((s) => s.name === "Sweep1")).toBeUndefined();
        return plan.report.find((r) => r.startsWith("Sweep1:"));
      };
      expect(
        skipped(sweepProbe([line("0,0", "0,5"), line("0,5", "2,5")])),
      ).toBe(
        "Sweep1: not imported yet, because its path runs on into other curves of its sketch, which PurpleCAD's sweep would follow too",
      );
      expect(skipped(sweepProbe([line("0,1", "0,5")]))).toBe(
        "Sweep1: not imported yet, because neither end of its path is on its profile's plane",
      );
      expect(
        skipped(sweepProbe([line("0,0", "0,5")], { orientation: 0 })),
      ).toBe(
        "Sweep1: not imported yet, because it keeps its profile parallel rather than square to the path",
      );
    });

    it("builds the sweep with its profile where it is drawn", async () => {
      useStore.getState().newDocument();
      const plan = planFromProbe(sweepProbe([line("0,0", "0,5")]));
      const result = await executeFusionPlan(plan);
      expect(result.failed, result.notes.join("\n")).toEqual([]);
      const items = useStore.getState().items;
      const bar = items.find((i) => i.name === "Bar");
      expect(bar.regenerator).toMatchObject({ kind: "pipe", inPlace: true });
      const volume = Math.abs(
        occAddon.shapeVolume(
          buildItemShapeLocal(bar, items, activePrecision()),
          1e-6,
        ),
      );
      expect(volume, `volume ${volume} cm3`).toBeCloseTo(1.8, 6);
      const p = bar.geometryData.positions;
      let lo = Infinity;
      let hi = -Infinity;
      for (let i = 0; i < p.length; i += 3) {
        lo = Math.min(lo, p[i] + bar.position.x);
        hi = Math.max(hi, p[i] + bar.position.x);
      }
      expect([lo, hi].map((v) => +v.toFixed(5))).toEqual([0.7, 1.3]);
    }, 60000);
  });

  describe("pipes", () => {
    // A quarter circle of radius 2 on Fusion's XZ plane, from (2, 0, 0) up
    // to (0, 0, 2): pi long.
    const quarter = {
      type: "adsk::fusion::SketchArc",
      token: "quarter",
      construction: false,
      center: { token: "o", xyz: [0, 0, 0] },
      start: { token: "s", xyz: [2, 0, 0] },
      end: { token: "e", xyz: [0, 2, 0] },
      radius: 2,
    };
    const pipeProbe = (over = {}, inputs = {}) => ({
      format: "purplecad-fusion-probe",
      version: 5,
      userParameters: [],
      timeline: [
        {
          name: "Path",
          entityType: "adsk::fusion::Sketch",
          entity: {
            name: "Path",
            transform: [1, 0, 0, 0, 0, 0, -1, 0, 0, 1, 0, 0, 0, 0, 0, 1],
            curves: [quarter],
            constraints: [],
            dimensions: [],
          },
        },
        {
          name: "Pipe1",
          entityType: "adsk::fusion::PipeFeature",
          entity: {
            operation: 3,
            sectionType: 0,
            isHollow: false,
            sectionSize: { value: 0.4 },
            sectionThickness: { value: 0.1 },
            bodies: {
              items: [{ type: "adsk::fusion::BRepBody", name: "Tube" }],
            },
            ...over,
          },
          inputs: {
            distanceOne: { value: 1 },
            path: { count: 1, items: [{ entity: { entityToken: "quarter" } }] },
            ...inputs,
          },
        },
      ],
      bodies: [{ name: "Tube", volume: 0.04 * Math.PI ** 2 }],
    });

    // Fusion makes no sketch for a pipe's section, and the Pipe tool needs
    // a region to carry, so the plan draws one where Fusion's section is:
    // at the path's start, square to it.
    it("plans a pipe as its section drawn square to the path's start", () => {
      const plan = planFromProbe(pipeProbe());
      const section = plan.steps.find((s) => s.name === "Pipe1 section");
      expect(section, plan.report.join("\n")).toMatchObject({
        kind: "sketch",
        shapes: [{ type: "circle", cx: 0, cy: 0, r: 0.2 }],
      });
      expect(plan.steps.find((s) => s.name === "Pipe1")).toMatchObject({
        kind: "pipe",
        sketch: "Pipe1 section",
        pathSketch: "Path",
        pathIdx: 0,
      });
      const { x, y, z } = section.rotation;
      const normal = new THREE.Vector3(0, 0, 1).applyEuler(
        new THREE.Euler(x, y, z),
      );
      // Scene Y is Fusion's Z, the way the arc leaves (2, 0, 0).
      expect(
        [section.position, normal].map((v) =>
          [v.x, v.y, v.z].map((c) => +c.toFixed(9) + 0),
        ),
      ).toEqual([
        [2, 0, 0],
        [0, 1, 0],
      ]);
      const hollow = planFromProbe(pipeProbe({ isHollow: true }));
      expect(
        hollow.steps.find((s) => s.name === "Pipe1 section").shapes,
      ).toMatchObject([{ r: 0.2 }, { r: 0.1 }]);
    });

    it("leaves out a pipe the Pipe tool can't make the same", () => {
      const skipped = (probe) => {
        const plan = planFromProbe(probe);
        expect(plan.steps.find((s) => s.kind === "pipe")).toBeUndefined();
        return plan.report.find((r) => r.startsWith("Pipe1:"));
      };
      expect(skipped(pipeProbe({ sectionType: 1 }))).toBe(
        "Pipe1: not imported yet, because its section is not a circle, which turns with the path",
      );
      expect(skipped(pipeProbe({}, { distanceOne: { value: 0.5 } }))).toBe(
        "Pipe1: not imported yet, because it runs only part of the way along its path",
      );
      expect(
        skipped(
          pipeProbe({ isHollow: true, sectionThickness: { value: 0.2 } }),
        ),
      ).toBe(
        "Pipe1: not imported yet, because its wall is as thick as the pipe, or the dump doesn't say",
      );
    });

    // Fusion's section size is the pipe's diameter: a cup's handle, piped
    // 3 mm, is 3 mm thick across its path's plane.
    it("builds a pipe of its section's diameter, solid or hollow", async () => {
      for (const [over, area] of [
        [{}, 0.04 * Math.PI],
        [{ isHollow: true }, 0.03 * Math.PI],
      ]) {
        useStore.getState().newDocument();
        const result = await executeFusionPlan(planFromProbe(pipeProbe(over)));
        expect(result.failed, result.notes.join("\n")).toEqual([]);
        const items = useStore.getState().items;
        const tube = items.find((i) => i.name === "Tube");
        expect(tube.regenerator.kind).toBe("pipe");
        expect(tube.regenerator.inPlace).toBeUndefined();
        const volume = Math.abs(
          occAddon.shapeVolume(
            buildItemShapeLocal(tube, items, activePrecision()),
            1e-6,
          ),
        );
        // The section times the path's length, pi.
        expect(volume, `volume ${volume} cm3`).toBeCloseTo(area * Math.PI, 5);
      }
    }, 60000);
  });

  // A step that fails used to stop the whole import, so a fillet OCC refused
  // on one body lost every later step on every other body.  Now only what
  // the failed step writes is tainted: a later step reading it is skipped
  // and says why, and the rest are built.  Ring's fillet names an edge Ring
  // doesn't have; Ring's move is skipped, Spindle's is built.
  it("goes on past a failed step, skipping only the steps built on it", async () => {
    useStore.getState().newDocument();
    const probe = ringsProbe();
    const body = (name) => ({
      items: [{ type: "adsk::fusion::BRepBody", name }],
    });
    const lift = (name, bodyName) => ({
      name,
      entityType: "adsk::fusion::MoveFeature",
      entity: { bodies: body(bodyName) },
      inputs: {
        inputEntities: body(bodyName),
        definition: {
          type: "adsk::fusion::MoveFeatureFreeMoveDefinition",
          transform: {
            array: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0.1, 0, 0, 0, 1],
          },
        },
      },
    });
    probe.timeline.push(
      {
        name: "Fillet1",
        entityType: "adsk::fusion::FilletFeature",
        entity: { bodies: body("Ring") },
        inputs: {
          edgeSets: {
            items: [
              {
                type: "adsk::fusion::ConstantRadiusFilletEdgeSet",
                radius: { expression: "0.5 mm", value: 0.05 },
                edges: {
                  items: [
                    {
                      type: "adsk::fusion::BRepEdge",
                      curve: "Line3D",
                      start: [5, 5, 0],
                      end: [5, 5, 0.36],
                    },
                  ],
                },
              },
            ],
          },
        },
      },
      lift("Lift ring", "Ring"),
      lift("Lift spindle", "Spindle"),
    );
    const result = await executeFusionPlan(planFromProbe(probe));
    const notes = result.notes.join("\n");
    expect(result.ok, notes).toBe(false);
    expect(result.failed, notes).toEqual(["Fillet1"]);
    expect(notes).toMatch(/^Failed: Fillet1: /m);
    expect(notes).toContain(
      "Lift ring: not built, because Ring failed at Fillet1",
    );
    expect(notes).toContain(
      "Not finished, left as they were before the step that failed: Ring (Fillet1)",
    );
    // Only Spindle was moved.
    const { items, history } = useStore.getState();
    const moved = history
      .filter((h) => h.instruction.type === "transform")
      .map((h) => items.find((i) => i.id === h.instruction.itemId)?.name);
    expect(moved, notes).toEqual(["Spindle"]);
  }, 60000);

  // A join can work on several bodies at once (participantBodies), and they
  // all end up one body -- the medal's lettering extrude joins the 10k
  // Middle Ring into the spindle that way.  Joining the disc onto both the
  // spindle and the ring must leave one body with the ring inside it.
  it("joins onto every body Fusion names, merging them", async () => {
    useStore.getState().newDocument();
    const result = await executeFusionPlan(
      planFromProbe(ringsProbe(["Spindle", "Ring"])),
    );
    expect(result.ok, result.notes.join("\n")).toBe(true);
    const shown = useStore
      .getState()
      .items.filter((i) => i.type !== "sketch" && i.visible !== false);
    expect(shown.map((i) => i.name)).toEqual(["Spindle"]);
    const { volume, lo, hi } = measure(shown[0]);
    expect(hi[0] - lo[0], "width").toBeCloseTo(20, 1);
    expect(hi[2] - lo[2], "height").toBeCloseTo(5, 2);
    const expected = Math.PI * 0.25 * 500 + Math.PI * 0.75 * 360;
    expect(Math.abs(volume - expected) / expected).toBeLessThan(0.01);
  }, 60000);

  // Two blocks side by side from one sketch: Left 10 x 10 mm and Right
  // 20 x 10 mm, 5 mm tall, then `more` steps.  `finished` is Fusion's
  // volume of each at the end, in cm3.
  const twoBlocksProbe = (more, finished) => {
    const rect = (x0, x1) => [
      line(`${x0},0`, `${x1},0`),
      line(`${x1},0`, `${x1},1`),
      line(`${x1},1`, `${x0},1`),
      line(`${x0},1`, `${x0},0`),
    ];
    return {
      format: "purplecad-fusion-probe",
      version: 5,
      userParameters: [],
      timeline: [
        {
          name: "Blocks",
          entityType: "adsk::fusion::Sketch",
          entity: {
            name: "Blocks",
            transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
            curves: [...rect(0, 1), ...rect(2, 4)],
            constraints: [],
            dimensions: [],
          },
        },
        {
          name: "Extrude1",
          entityType: "adsk::fusion::ExtrudeFeature",
          entity: blocksExtrude(3, 0.5, 0, ["Left", "Right"]),
        },
        ...more,
      ],
      bodies: [
        { name: "Left", volume: finished[0], min: [0, 0, 0], max: [1, 1, 1] },
        { name: "Right", volume: finished[1], min: [2, 0, 0], max: [4, 1, 1] },
      ],
    };
  };
  const blocksExtrude = (operation, cm, offset, bodies) => ({
    operation,
    hasTwoExtents: false,
    isThinExtrude: false,
    extentOne: {
      type: "adsk::fusion::DistanceExtentDefinition",
      distance: { expression: `${cm * 10} mm`, value: cm },
    },
    taperAngleOne: { value: 0 },
    profile: {
      items: [
        [1, [0.5, 0.5, 0]],
        [2, [3, 0.5, 0]],
      ].map(([area, centroid]) => ({
        type: "adsk::fusion::Profile",
        sketch: "Blocks",
        area,
        centroid,
      })),
    },
    bodies: {
      items: bodies.map((name) => ({ type: "adsk::fusion::BRepBody", name })),
    },
    startExtent: {
      type: "adsk::fusion::OffsetStartDefinition",
      offset: { value: offset },
    },
  });
  const blockVolumes = () => {
    const items = useStore.getState().items;
    const shown = items.filter(
      (i) => i.type !== "sketch" && i.visible !== false,
    );
    return Object.fromEntries(
      shown.map((i) => [
        i.name,
        Math.abs(
          occAddon.shapeVolume(
            buildItemShapeLocal(i, items, activePrecision()),
            1e-9,
          ),
        ),
      ]),
    );
  };

  // A join Fusion says leaves its bodies apart joined each piece only to the
  // body it touches.  Fused as one, every body but the first vanished into
  // it: a jig's blade guard, and the second of each pair of mirrored parts.
  it("joins each piece only to the body it touches when Fusion keeps the bodies apart", async () => {
    useStore.getState().newDocument();
    const join = {
      name: "Extrude2",
      entityType: "adsk::fusion::ExtrudeFeature",
      entity: blocksExtrude(0, 0.2, 0.5, ["Left", "Right"]),
      inputs: {
        participantBodies: ["Left", "Right"].map((name) => ({
          type: "adsk::fusion::BRepBody",
          name,
        })),
      },
    };
    const result = await executeFusionPlan(
      planFromProbe(twoBlocksProbe([join], [0.7, 1.4])),
    );
    expect(result.ok, result.notes.join("\n")).toBe(true);
    const v = blockVolumes();
    expect(Object.keys(v).sort(), JSON.stringify(v)).toEqual(["Left", "Right"]);
    expect(v.Left).toBeCloseTo(0.7, 9);
    expect(v.Right).toBeCloseTo(1.4, 9);
  }, 60000);

  // Two equal prisms made as new bodies both have the volume of the one a
  // later step leaves alone, and the first in Fusion's profile order took
  // its name: a drum stick holder's two sticks swapped, so a later Offset
  // Faces looked for its face on the other stick.  The unchanged body is
  // where its prism is.
  it("names the unchanged one of two equal new bodies by where it is", async () => {
    useStore.getState().newDocument();
    const square = (x0) => [
      line(`${x0},0`, `${x0 + 1},0`),
      line(`${x0 + 1},0`, `${x0 + 1},1`),
      line(`${x0 + 1},1`, `${x0},1`),
      line(`${x0},1`, `${x0},0`),
    ];
    const profile = (x) => ({
      type: "adsk::fusion::Profile",
      sketch: "Squares",
      area: 1,
      centroid: [x, 0.5, 0],
    });
    const extrude = (operation, cm, profiles, bodies) => ({
      operation,
      hasTwoExtents: false,
      isThinExtrude: false,
      extentOne: {
        type: "adsk::fusion::DistanceExtentDefinition",
        distance: { expression: `${cm * 10} mm`, value: cm },
      },
      taperAngleOne: { value: 0 },
      profile: { items: profiles },
      bodies: {
        items: bodies.map((name) => ({ type: "adsk::fusion::BRepBody", name })),
      },
      startExtent: { type: "adsk::fusion::ProfilePlaneStartDefinition" },
    });
    const probe = {
      format: "purplecad-fusion-probe",
      version: 5,
      userParameters: [],
      timeline: [
        {
          name: "Squares",
          entityType: "adsk::fusion::Sketch",
          entity: {
            name: "Squares",
            transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
            curves: [...square(-2), ...square(1)],
            constraints: [],
            dimensions: [],
          },
        },
        {
          name: "Extrude1",
          entityType: "adsk::fusion::ExtrudeFeature",
          // The right square first, and the body that changes first.
          entity: extrude(
            3,
            0.5,
            [profile(1.5), profile(-1.5)],
            ["Changed", "Kept"],
          ),
        },
        {
          name: "Extrude2",
          entityType: "adsk::fusion::ExtrudeFeature",
          entity: extrude(0, 1, [profile(1.5)], ["Changed"]),
          inputs: {
            participantBodies: [
              { type: "adsk::fusion::BRepBody", name: "Changed" },
            ],
          },
        },
      ],
      bodies: [
        { name: "Changed", volume: 1, min: [1, 0, 0], max: [2, 1, 1] },
        { name: "Kept", volume: 0.5, min: [-2, 0, 0], max: [-1, 1, 0.5] },
      ],
    };
    const result = await executeFusionPlan(planFromProbe(probe));
    expect(result.ok, result.notes.join("\n")).toBe(true);
    const v = blockVolumes();
    expect(v.Kept, JSON.stringify(v)).toBeCloseTo(0.5, 9);
    expect(v.Changed, JSON.stringify(v)).toBeCloseTo(1, 9);
  }, 60000);

  // An extrude can make fewer bodies than it has profiles: Fusion fuses the
  // profiles that meet.  Skipped until now, it was the commonest extrude
  // left out of the sample dumps (a Pi case's 15 profiles make 4 bodies).
  describe("an extrude making fewer bodies than profiles", () => {
    const rect = (x0, y0, x1, y1) => [
      line(`${x0},${y0}`, `${x1},${y0}`),
      line(`${x1},${y0}`, `${x1},${y1}`),
      line(`${x1},${y1}`, `${x0},${y1}`),
      line(`${x0},${y1}`, `${x0},${y0}`),
    ];
    const profile = (area, x, y) => ({
      type: "adsk::fusion::Profile",
      sketch: "Parts",
      area,
      centroid: [x, y, 0],
    });
    // Everything 5 mm tall, so a body's volume is half its area.
    const probe = (curves, profiles, bodies) => ({
      format: "purplecad-fusion-probe",
      version: 5,
      userParameters: [],
      timeline: [
        {
          name: "Parts",
          entityType: "adsk::fusion::Sketch",
          entity: {
            name: "Parts",
            transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
            curves,
            constraints: [],
            dimensions: [],
          },
        },
        {
          name: "Extrude1",
          entityType: "adsk::fusion::ExtrudeFeature",
          entity: {
            operation: 3,
            hasTwoExtents: false,
            isThinExtrude: false,
            extentOne: {
              type: "adsk::fusion::DistanceExtentDefinition",
              distance: { expression: "5 mm", value: 0.5 },
            },
            taperAngleOne: { value: 0 },
            profile: { items: profiles },
            bodies: {
              items: bodies.map(({ name }) => ({
                type: "adsk::fusion::BRepBody",
                name,
              })),
            },
            startExtent: { type: "adsk::fusion::ProfilePlaneStartDefinition" },
          },
        },
      ],
      bodies,
    });

    // Two squares sharing a side are one body; a third that only touches
    // them at a corner is a body of its own when Fusion says it is.
    it("fuses profiles that share an edge, and keeps apart one meeting them at a corner when Fusion did", async () => {
      useStore.getState().newDocument();
      const result = await executeFusionPlan(
        planFromProbe(
          probe(
            [...rect(0, 0, 1, 1), ...rect(1, 0, 2, 1), ...rect(2, 1, 3, 2)],
            [profile(1, 2.5, 1.5), profile(1, 0.5, 0.5), profile(1, 1.5, 0.5)],
            [
              { name: "Pair", volume: 1, min: [0, 0, 0], max: [2, 1, 0.5] },
              { name: "Corner", volume: 0.5, min: [2, 1, 0], max: [3, 2, 0.5] },
            ],
          ),
        ),
      );
      expect(result.ok, result.notes.join("\n")).toBe(true);
      const v = blockVolumes();
      expect(Object.keys(v).sort(), JSON.stringify(v)).toEqual([
        "Corner",
        "Pair",
      ]);
      expect(v.Pair, JSON.stringify(v)).toBeCloseTo(1, 9);
      expect(v.Corner, JSON.stringify(v)).toBeCloseTo(0.5, 9);
    }, 60000);

    // Fusion fused a Pac-Man earring's eye pieces with its face, though
    // they meet only at points.  Where its count of bodies says so, profiles
    // touching at a corner are one body too.
    it("fuses profiles that meet only at a corner when Fusion made them one body", async () => {
      useStore.getState().newDocument();
      const result = await executeFusionPlan(
        planFromProbe(
          probe(
            [...rect(0, 0, 1, 1), ...rect(1, 1, 2, 2), ...rect(3, 0, 4, 1)],
            [profile(1, 0.5, 0.5), profile(1, 1.5, 1.5), profile(1, 3.5, 0.5)],
            [
              { name: "Steps", volume: 1, min: [0, 0, 0], max: [2, 2, 0.5] },
              { name: "Apart", volume: 0.5, min: [3, 0, 0], max: [4, 1, 0.5] },
            ],
          ),
        ),
      );
      expect(result.ok, result.notes.join("\n")).toBe(true);
      const v = blockVolumes();
      expect(Object.keys(v).sort(), JSON.stringify(v)).toEqual([
        "Apart",
        "Steps",
      ]);
      expect(v.Steps, JSON.stringify(v)).toBeCloseTo(1, 9);
      expect(v.Apart, JSON.stringify(v)).toBeCloseTo(0.5, 9);
    }, 60000);

    // A ring and the square in its hole share the hole's outline: one solid
    // plate, with no hole left, beside a tab of its own.
    it("fills a ring with the profile in its hole", async () => {
      useStore.getState().newDocument();
      const result = await executeFusionPlan(
        planFromProbe(
          probe(
            [...rect(0, 0, 3, 3), ...rect(1, 1, 2, 2), ...rect(5, 0, 6, 1)],
            [profile(8, 1.5, 1.5), profile(1, 5.5, 0.5), profile(1, 1.5, 1.5)],
            [
              { name: "Plate", volume: 4.5, min: [0, 0, 0], max: [3, 3, 0.5] },
              { name: "Tab", volume: 0.5, min: [5, 0, 0], max: [6, 1, 0.5] },
            ],
          ),
        ),
      );
      expect(result.ok, result.notes.join("\n")).toBe(true);
      const v = blockVolumes();
      expect(v.Plate, JSON.stringify(v)).toBeCloseTo(4.5, 9);
      expect(v.Tab, JSON.stringify(v)).toBeCloseTo(0.5, 9);
    }, 60000);

    // When the profiles don't meet the way Fusion's bodies say, guessing
    // which to fuse would build something Fusion didn't.
    it("refuses when the profiles don't meet in as many groups as Fusion made bodies", async () => {
      useStore.getState().newDocument();
      const result = await executeFusionPlan(
        planFromProbe(
          probe(
            [...rect(0, 0, 1, 1), ...rect(2, 0, 3, 1), ...rect(4, 0, 5, 1)],
            [profile(1, 0.5, 0.5), profile(1, 2.5, 0.5), profile(1, 4.5, 0.5)],
            [
              { name: "A", volume: 1, min: [0, 0, 0], max: [3, 1, 0.5] },
              { name: "B", volume: 0.5, min: [4, 0, 0], max: [5, 1, 0.5] },
            ],
          ),
        ),
      );
      expect(result.ok).toBe(false);
      expect(result.notes.join("\n")).toContain(
        "Failed: Extrude1: its 3 profiles meet in 3 groups here (3 counting those that touch at a point), and Fusion made 2 bodies of them",
      );
    }, 60000);
  });

  // One Fusion fillet can round edges of several bodies.  Run on the first
  // body alone, the second's edges weren't on it and stayed sharp.
  it("fillets the edges of two bodies in one Fusion fillet, each on its own body", async () => {
    useStore.getState().newDocument();
    const edge = (x) => ({
      type: "adsk::fusion::BRepEdge",
      curve: "Line3D",
      start: [x, 1, 0],
      end: [x, 1, 0.5],
    });
    const fillet = {
      name: "Fillet1",
      entityType: "adsk::fusion::FilletFeature",
      entity: {
        bodies: {
          items: ["Left", "Right"].map((name) => ({
            type: "adsk::fusion::BRepBody",
            name,
          })),
        },
      },
      inputs: {
        edgeSets: {
          items: [
            {
              type: "adsk::fusion::ConstantRadiusFilletEdgeSet",
              radius: { expression: "2 mm", value: 0.2 },
              edges: { items: [edge(1), edge(4)] },
            },
          ],
        },
      },
    };
    // A 2 mm round off a 5 mm edge takes (r^2 - pi r^2 / 4) * 5 mm.
    const round = (0.04 - Math.PI * 0.01) * 0.5;
    const result = await executeFusionPlan(
      planFromProbe(twoBlocksProbe([fillet], [0.5 - round, 1 - round])),
    );
    expect(result.ok, result.notes.join("\n")).toBe(true);
    const v = blockVolumes();
    expect(v.Left, JSON.stringify(v)).toBeCloseTo(0.5 - round, 9);
    expect(v.Right, JSON.stringify(v)).toBeCloseTo(1 - round, 9);
  }, 60000);

  // A spline is one edge in Fusion and several beziers here.  Its start and
  // middle can both lie on the first of them, and the rest then stayed sharp;
  // its end and middle span whatever those two leave.
  it("picks a spline from both of its ends, and any other edge once", () => {
    const edge = (curve, mid) => ({
      type: "adsk::fusion::BRepEdge",
      curve,
      start: [0, 1, 0],
      mid,
      end: [3, 1, 0],
    });
    const fillet = {
      name: "Fillet1",
      entityType: "adsk::fusion::FilletFeature",
      entity: {
        bodies: { items: [{ type: "adsk::fusion::BRepBody", name: "Left" }] },
      },
      inputs: {
        edgeSets: {
          items: [
            {
              type: "adsk::fusion::ConstantRadiusFilletEdgeSet",
              radius: { expression: "2 mm", value: 0.2 },
              edges: {
                items: [
                  edge("NurbsCurve3D", [1, 2, 0]),
                  edge("Arc3D", [1.5, 2, 0]),
                  edge("Line3D", [1.5, 1, 0]),
                ],
              },
            },
          ],
        },
      },
    };
    const step = planFromProbe(twoBlocksProbe([fillet], [0.5, 1])).steps.find(
      (s) => s.kind === "fillet",
    );
    const item = { id: 1, type: "csg", position: { x: 0, y: 0, z: 0 } };
    const local = localSelection(item, step);
    expect(local.edges.length, "one pick an edge, for counting").toBe(3);
    const { edges } = withFarEnds(local);
    const ends = edges.map((e) => [
      [e.ax, e.ay, e.az],
      [e.bx, e.by, e.bz],
    ]);
    const [spline, arc, straight] = step.edges;
    expect(ends).toEqual([
      [spline.a, spline.mid],
      [spline.ends[1], spline.mid],
      [arc.a, arc.mid],
      [straight.a, straight.ends[1]],
    ]);
  });

  // One more edge, on a body this import never made, used to send the whole
  // fillet to the first body, and the second stayed sharp without a word.
  it("fillets two bodies' edges when a third edge is on no body here", async () => {
    useStore.getState().newDocument();
    const edge = (x) => ({
      type: "adsk::fusion::BRepEdge",
      curve: "Line3D",
      start: [x, 1, 0],
      end: [x, 1, 0.5],
    });
    const fillet = {
      name: "Fillet1",
      entityType: "adsk::fusion::FilletFeature",
      entity: {
        bodies: {
          items: ["Left", "Right", "Elsewhere"].map((name) => ({
            type: "adsk::fusion::BRepBody",
            name,
          })),
        },
      },
      inputs: {
        edgeSets: {
          items: [
            {
              type: "adsk::fusion::ConstantRadiusFilletEdgeSet",
              radius: { expression: "2 mm", value: 0.2 },
              edges: { items: [edge(1), edge(4), edge(8)] },
            },
          ],
        },
      },
    };
    const round = (0.04 - Math.PI * 0.01) * 0.5;
    const result = await executeFusionPlan(
      planFromProbe(twoBlocksProbe([fillet], [0.5 - round, 1 - round])),
    );
    const v = blockVolumes();
    const said = `${JSON.stringify(v)} ${result.notes.join("\n")}`;
    expect(v.Left, said).toBeCloseTo(0.5 - round, 9);
    expect(v.Right, said).toBeCloseTo(1 - round, 9);
  }, 60000);

  // A small block in the notch of an L sits inside the L's bounds.  Both held
  // its edge, and the whole fillet then went to the first body, which rounded
  // its own edge and left the block's sharp without a word.
  it("fillets each of two interlocking bodies' edges on the body it is on", async () => {
    useStore.getState().newDocument();
    const outline = (pts) =>
      pts.map((p, k) => line(p.join(), pts[(k + 1) % pts.length].join()));
    const probe = twoBlocksProbe([], [2.5, 0.125]);
    probe.timeline[0].entity.curves = [
      ...outline([
        [0, 0],
        [3, 0],
        [3, 1],
        [1, 1],
        [1, 3],
        [0, 3],
      ]),
      ...outline([
        [2, 2],
        [2.5, 2],
        [2.5, 2.5],
        [2, 2.5],
      ]),
    ];
    const extrude = probe.timeline[1].entity;
    extrude.profile.items = [
      [5, [1.1, 1.1, 0]],
      [0.25, [2.25, 2.25, 0]],
    ].map(([area, centroid]) => ({
      type: "adsk::fusion::Profile",
      sketch: "Blocks",
      area,
      centroid,
    }));
    const edge = (x, y) => ({
      type: "adsk::fusion::BRepEdge",
      curve: "Line3D",
      start: [x, y, 0],
      end: [x, y, 0.5],
    });
    probe.timeline.push({
      name: "Fillet1",
      entityType: "adsk::fusion::FilletFeature",
      entity: {
        bodies: {
          items: ["Left", "Right"].map((name) => ({
            type: "adsk::fusion::BRepBody",
            name,
          })),
        },
      },
      inputs: {
        edgeSets: {
          items: [
            {
              type: "adsk::fusion::ConstantRadiusFilletEdgeSet",
              radius: { expression: "2 mm", value: 0.2 },
              edges: { items: [edge(0, 0), edge(2.5, 2.5)] },
            },
          ],
        },
      },
    });
    const round = (0.04 - Math.PI * 0.01) * 0.5;
    probe.bodies = [
      { name: "Left", volume: 2.5 - round, min: [0, 0, 0], max: [3, 3, 0.5] },
      {
        name: "Right",
        volume: 0.125 - round,
        min: [2, 2, 0],
        max: [2.5, 2.5, 0.5],
      },
    ];
    const result = await executeFusionPlan(planFromProbe(probe));
    expect(result.ok, result.notes.join("\n")).toBe(true);
    const v = blockVolumes();
    expect(v.Left, JSON.stringify(v)).toBeCloseTo(2.5 - round, 9);
    expect(v.Right, JSON.stringify(v)).toBeCloseTo(0.125 - round, 9);
  }, 60000);

  // Fusion rounds a fillet's edge sets all at once.  One after the other in
  // Fusion's order, a frame's rim went first, and OCC refused its uprights'
  // larger round where the two meet.
  it("rounds a block's uprights before its rim when the rim is listed first", async () => {
    useStore.getState().newDocument();
    const set = (radius, picks) => ({
      type: "adsk::fusion::ConstantRadiusFilletEdgeSet",
      radius: { expression: `${radius * 10} mm`, value: radius },
      edges: { items: picks },
    });
    const upright = ([x, y]) => ({
      type: "adsk::fusion::BRepEdge",
      curve: "Line3D",
      start: [x, y, 0],
      end: [x, y, 0.5],
    });
    const top = {
      type: "adsk::fusion::BRepFace",
      point: [0.5, 0.5, 0.5],
      normal: [0, 0, 1],
    };
    const corners = [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 1],
    ];
    const fillet = {
      name: "Fillet1",
      entityType: "adsk::fusion::FilletFeature",
      entity: {
        bodies: { items: [{ type: "adsk::fusion::BRepBody", name: "Left" }] },
      },
      inputs: {
        edgeSets: { items: [set(0.1, [top]), set(0.2, corners.map(upright))] },
      },
    };
    // Up the rim's round every section is the rounded square moved in by
    // `inset`, its corners' radius less by as much.
    const section = (inset) =>
      (1 - 2 * inset) ** 2 - (4 - Math.PI) * (0.2 - inset) ** 2;
    const steps = 2000;
    let want = 0.4 * section(0);
    for (let k = 0; k < steps; k++) {
      const turn = ((k + 0.5) / steps) * (Math.PI / 2);
      want +=
        section(0.1 * (1 - Math.cos(turn))) *
        (0.1 * Math.cos(turn) * (Math.PI / 2 / steps));
    }
    const result = await executeFusionPlan(
      planFromProbe(twoBlocksProbe([fillet], [want, 1])),
    );
    expect(result.ok, result.notes.join("\n")).toBe(true);
    expect(result.unbuilt, result.notes.join("\n")).toEqual([]);
    const v = blockVolumes();
    expect(v.Left, JSON.stringify(v)).toBeCloseTo(want, 6);
    // The order that was refused leaves no step behind.
    const labels = useStore.getState().history.map((h) => h.label);
    expect(
      labels.filter((l) => l === "Filleted").length,
      labels.join(", "),
    ).toBe(2);
  }, 60000);

  // Fusion text is a box: a corner, an angle and a size.  It comes across as
  // text laid on a dashed line, its ink centred in Fusion's box, and an
  // extrude of the text object takes every letter, counters left open.  The
  // medal's spindle lettering is two such texts, turned half a turn.
  // `lines` writes the text as a dump of version 12 has it: Fusion gives no
  // corner or angle, and the extrude's item names the four construction lines
  // of its box instead, line 0 along the text, traced either way round.
  const textProbe = (fontName, lines = null) => {
    const box = { w: 2.0, h: 0.7 };
    const position = [1.5, 1.0, 0];
    // Turned half a turn: the box runs back along -x and down -y.
    const bbox = {
      minPoint: { array: [position[0] - box.w, position[1] - box.h, 0] },
      maxPoint: { array: [position[0], position[1], 0] },
    };
    const unreadable = { error: "2 : InternalValidationError : fusionText" };
    // Its corners in the box's frame (along the text, up it) and as drawn.
    const corner = ([a, b]) => [
      position[0] - a * box.w,
      position[1] - b * box.h,
    ];
    const order = {
      // Along the text from the corner, then up, back and down.
      anticlockwise: [
        [0, 0],
        [1, 0],
        [1, 1],
        [0, 1],
      ],
      // Along the text's top, then down, back and up.
      clockwise: [
        [0, 1],
        [1, 1],
        [1, 0],
        [0, 0],
      ],
    }[lines];
    const boxCurves = (order ?? []).map((ab, k) => ({
      type: "adsk::fusion::SketchLine",
      token: `side${k}`,
      construction: true,
      start: { token: `corner${k}`, xyz: [...corner(ab), 0] },
      end: {
        token: `corner${(k + 1) % 4}`,
        xyz: [...corner(order[(k + 1) % 4]), 0],
      },
    }));
    const text = {
      type: "adsk::fusion::SketchText",
      entityToken: "words",
      text: "OK",
      fontName,
      height: 0.6,
      boundingBox: bbox,
      isHorizontalFlip: false,
      isVerticalFlip: false,
      ...(lines
        ? {
            angle: unreadable,
            position: unreadable,
            definition: {
              type: "adsk::fusion::MultiLineTextDefinition",
              rectangleLines: boxCurves.map((c) => ({
                type: "adsk::fusion::SketchLine",
                entityToken: c.token,
              })),
            },
          }
        : { angle: Math.PI, position: { array: position } }),
    };
    return {
      box,
      position,
      probe: {
        format: "purplecad-fusion-probe",
        version: 5,
        userParameters: [],
        timeline: [
          {
            name: "Words",
            entityType: "adsk::fusion::Sketch",
            entity: {
              name: "Words",
              transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
              // A disc round the text, as the medal's boss is round its
              // lettering.
              curves: [
                {
                  type: "adsk::fusion::SketchCircle",
                  token: "disc",
                  construction: false,
                  center: { token: "c", xyz: [0.5, 0.65, 0] },
                  radius: 1.2,
                },
                ...boxCurves,
              ],
              constraints: [],
              dimensions: [],
              // As the probe writes a sketch's texts: no box corners.  The
              // extrude's item below carries them.
              texts: [
                { ...text, boundingBox: { type: "adsk::core::BoundingBox3D" } },
              ],
            },
          },
          {
            // Fusion's profile of the disc is the whole disc: its text
            // doesn't divide it.
            name: "Boss",
            entityType: "adsk::fusion::ExtrudeFeature",
            entity: {
              operation: 3,
              hasTwoExtents: false,
              isThinExtrude: false,
              extentOne: {
                type: "adsk::fusion::DistanceExtentDefinition",
                distance: { expression: "1 mm", value: 0.1 },
              },
              taperAngleOne: { value: 0 },
              profile: {
                items: [
                  {
                    type: "adsk::fusion::Profile",
                    sketch: "Words",
                    area: Math.PI * 1.44,
                    centroid: [0.5, 0.65, 0],
                  },
                ],
              },
              bodies: {
                items: [{ type: "adsk::fusion::BRepBody", name: "Boss" }],
              },
              startExtent: {
                type: "adsk::fusion::ProfilePlaneStartDefinition",
              },
            },
          },
          {
            name: "Raised",
            entityType: "adsk::fusion::ExtrudeFeature",
            entity: {
              operation: 3,
              hasTwoExtents: false,
              isThinExtrude: false,
              extentOne: {
                type: "adsk::fusion::DistanceExtentDefinition",
                distance: { expression: "2 mm", value: 0.2 },
              },
              taperAngleOne: { value: 0 },
              profile: { items: [text] },
              bodies: {
                items: [{ type: "adsk::fusion::BRepBody", name: "Letters" }],
              },
              startExtent: {
                type: "adsk::fusion::ProfilePlaneStartDefinition",
              },
            },
          },
        ],
        bodies: [],
      },
    };
  };

  // A text Fusion gives a corner and an angle for (the medal's) is as tall as
  // its em; one it gives a definition for (a box text) has its capital H
  // that tall, and the two are 1.4 apart in Arial.
  it.each([
    ["its corner and angle", null],
    ["its four lines traced anticlockwise", "anticlockwise"],
    ["its four lines traced clockwise", "clockwise"],
  ])(
    "brings Fusion text across on a line, sized and centred in its box read from %s, and extrudes it",
    async (_, lines) => {
      useStore.getState().newDocument();
      const { box, position, probe } = textProbe("Helvetiker", lines);
      const result = await executeFusionPlan(planFromProbe(probe));
      expect(result.ok, result.notes.join("\n")).toBe(true);
      expect(result.built.map((b) => b.step)).toContain("Boss");
      expect(result.built.map((b) => b.step)).toContain("Raised");
      // The texts are in a sketch of their own, beside the one Fusion drew.
      const sketch = useStore
        .getState()
        .items.find((i) => i.name === "Words text");
      const textIdx = sketch.shapes.findIndex((s) => s.type === "text");
      const text = sketch.shapes[textIdx];
      expect(sketch.shapes[textIdx - 1].dashed, "its line").toBe(true);
      expect(sketch.constraints).toContainEqual({
        type: "textPath",
        shapeIdx: textIdx,
        pathIdx: textIdx - 1,
      });
      // Ink centred in Fusion's box: the box's middle is half its size back
      // from the corner, along -x and -y.
      const pts = text.contours.flat().map((p) => ({
        x: p.x + text.x,
        y: p.y + text.y,
      }));
      const mid = (vs) => (Math.min(...vs) + Math.max(...vs)) / 2;
      expect(mid(pts.map((p) => p.x))).toBeCloseTo(position[0] - box.w / 2, 9);
      expect(mid(pts.map((p) => p.y))).toBeCloseTo(position[1] - box.h / 2, 9);
      if (lines) {
        const h = textToLoops("H", text.height, text.font).flatMap((l) =>
          l.pts.map((p) => p.y),
        );
        expect(
          Math.max(...h) - Math.min(...h),
          `an H at the text's height ${text.height}`,
        ).toBeCloseTo(0.6, 9);
      } else expect(text.height, "an em of 0.6").toBeCloseTo(0.6 * 0.72, 12);
      // Upside down: the O comes first along the line, at the larger x.
      expect(sketch.shapes[textIdx - 1].x2).toBeLessThan(
        sketch.shapes[textIdx - 1].x1,
      );
      // Every letter extruded 2 mm, counters open.
      const regions = textRegions(sketch, textIdx);
      expect(regions).toHaveLength(2);
      const area = regions.reduce(
        (a, r) =>
          a +
          polyArea(r.polygon) -
          r.holes.reduce((h, p) => h + polyArea(p), 0),
        0,
      );
      const body = useStore
        .getState()
        .items.find((i) => i.name === "Letters" && i.visible !== false);
      const expected = area * 100 * 2;
      const { volume } = measure(body);
      expect(
        Math.abs(volume - expected) / expected,
        `${volume} mm3, expected ${expected}`,
      ).toBeLessThan(0.01);
      expect(result.notes.join("\n")).toMatch(
        /text "OK" in Helvetiker, centred in Fusion's 20\.00 x 7\.00 mm box/,
      );
    },
    60000,
  );

  // Character Spacing adds the same gap between every pair of letters, a
  // percentage of the font's average letter width (measured on a blind's card
  // suits at 40%); the spaced text is centred in Fusion's box as a whole.
  it("spaces a box text's letters as Fusion does, centred in its box", async () => {
    useStore.getState().newDocument();
    const { box, position, probe } = textProbe("Helvetiker", "anticlockwise");
    // The sketch's copy of the text shares its definition.
    probe.timeline[2].entity.profile.items[0].definition.characterSpacing = 40;
    const result = await executeFusionPlan(planFromProbe(probe));
    expect(result.ok, result.notes.join("\n")).toBe(true);
    const sketch = useStore
      .getState()
      .items.find((i) => i.name === "Words text");
    const textIdx = sketch.shapes.findIndex((s) => s.type === "text");
    const text = sketch.shapes[textIdx];
    const line = sketch.shapes[textIdx - 1];
    expect(text.path.spacing).toBe(40);
    const gap = 0.4 * averageCharWidth(text.height, text.font);
    const advances =
      glyphAdvance("O", text.height, text.font) +
      glyphAdvance("K", text.height, text.font);
    expect(
      Math.hypot(line.x2 - line.x1, line.y2 - line.y1),
      "the line runs the spaced text's length",
    ).toBeCloseTo(advances + gap, 9);
    const pts = text.contours.flat().map((p) => ({
      x: p.x + text.x,
      y: p.y + text.y,
    }));
    const xs = pts.map((p) => p.x);
    const plain = textToLoops("OK", text.height, text.font)
      .flatMap((l) => l.pts)
      .map((p) => p.x);
    expect(
      Math.max(...xs) - Math.min(...xs),
      "one gap wider than the unspaced letters",
    ).toBeCloseTo(Math.max(...plain) - Math.min(...plain) + gap, 9);
    const mid = (vs) => (Math.min(...vs) + Math.max(...vs)) / 2;
    expect(mid(xs)).toBeCloseTo(position[0] - box.w / 2, 9);
    expect(mid(pts.map((p) => p.y))).toBeCloseTo(position[1] - box.h / 2, 9);
  }, 60000);

  // Fusion text along a sketch curve (probe version 14 names the curve).
  // Measured against Fusion's own lettering in two medals' STEP exports and
  // a bin latch's: above a circle the letters stand outside it, read
  // clockwise from its leftmost point, and Fit on Path spreads them round the
  // whole circle; above an arc they stand inside it, read from its start.
  const pathTextProbe = (path, definition) => ({
    format: "purplecad-fusion-probe",
    version: 14,
    userParameters: [],
    timeline: [
      {
        name: "Rim",
        entityType: "adsk::fusion::Sketch",
        entity: {
          name: "Rim",
          transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
          curves: [{ token: "path", construction: true, ...path }],
          constraints: [],
          dimensions: [],
          texts: [
            {
              type: "adsk::fusion::SketchText",
              entityToken: "words",
              text: "OK",
              fontName: "Helvetiker",
              height: 0.6,
              isHorizontalFlip: false,
              isVerticalFlip: false,
              definition: { type: definition.type },
              ...(definition.path && {
                pathDefinition: {
                  ...definition,
                  path: { type: path.type, entityToken: "path" },
                },
              }),
            },
          ],
        },
      },
    ],
    bodies: [],
  });
  const rimText = async (path, definition) => {
    useStore.getState().newDocument();
    const result = await executeFusionPlan(
      planFromProbe(pathTextProbe(path, definition)),
    );
    const sketch = useStore.getState().items.find((i) => i.name === "Rim text");
    const textIdx = sketch?.shapes.findIndex((s) => s.type === "text");
    const text = sketch?.shapes[textIdx];
    const glyphs = (text?.contours ?? []).map((c) =>
      c.map((p) => ({ x: p.x + text.x, y: p.y + text.y })),
    );
    return { result, sketch, textIdx, text, glyphs };
  };
  const centroid = (pts) => ({
    x: pts.reduce((a, p) => a + p.x, 0) / pts.length,
    y: pts.reduce((a, p) => a + p.y, 0) / pts.length,
  });

  it("lays a Fit on Path text round the outside of a circle, from its leftmost point clockwise", async () => {
    const r = 3;
    const { result, sketch, textIdx, text, glyphs } = await rimText(
      {
        type: "adsk::fusion::SketchCircle",
        center: { token: "c", xyz: [0, 0, 0] },
        radius: r,
      },
      {
        type: "adsk::fusion::FitOnPathTextDefintion",
        path: true,
        isAbovePath: true,
      },
    );
    expect(result.notes.join("\n")).toMatch(
      /text "OK" in Helvetiker, laid along its circle and spread to fill it/,
    );
    expect(sketch.shapes[textIdx - 1]).toMatchObject({
      type: "circle",
      r,
      dashed: true,
    });
    expect(sketch.constraints).toContainEqual({
      type: "textPath",
      shapeIdx: textIdx,
      pathIdx: textIdx - 1,
    });
    expect(text.path.align).toBe("fit");
    // Every letter outside the circle.
    for (const g of glyphs) {
      const c = centroid(g);
      expect(Math.hypot(c.x, c.y), "a letter's distance out").toBeGreaterThan(
        r,
      );
    }
    // The O (its outline is the first contour) just past the leftmost point
    // going clockwise, over the top; the K half the circle on, at the right.
    const angle = (g) => {
      const c = centroid(g);
      return (Math.atan2(c.y, c.x) * 180) / Math.PI;
    };
    const o = angle(glyphs[0]);
    const k = angle(glyphs.at(-1));
    expect(o, "the O's angle").toBeGreaterThan(90);
    expect(o, "the O's angle").toBeLessThan(180);
    expect(k, "the K's angle").toBeLessThan(0);
    expect(k, "the K's angle").toBeGreaterThan(-90);
    // Sized as Fusion's newer texts are: a capital H as tall as its height.
    const h = textToLoops("H", text.height, text.font).flatMap((l) =>
      l.pts.map((p) => p.y),
    );
    expect(Math.max(...h) - Math.min(...h)).toBeCloseTo(0.6, 9);
  }, 60000);

  it("centres a text along an arc, its letters standing inside it", async () => {
    // A smile under the centre: from -120 to -60 degrees.
    const r = 3;
    const at = (deg) => [
      r * Math.cos((deg * Math.PI) / 180),
      r * Math.sin((deg * Math.PI) / 180),
      0,
    ];
    const { result, glyphs } = await rimText(
      {
        type: "adsk::fusion::SketchArc",
        center: { token: "c", xyz: [0, 0, 0] },
        start: { token: "s", xyz: at(-120) },
        end: { token: "e", xyz: at(-60) },
        mid: at(-90),
        radius: r,
      },
      {
        type: "adsk::fusion::AlongPathTextDefinition",
        path: true,
        isAbovePath: true,
        horizontalAlignment: 1,
        characterSpacing: 0,
      },
    );
    expect(result.notes.join("\n")).toMatch(
      /text "OK" in Helvetiker, laid along its arc$/m,
    );
    const pts = glyphs.flat();
    for (const g of glyphs) {
      const c = centroid(g);
      expect(Math.hypot(c.x, c.y), "a letter's distance out").toBeLessThan(r);
    }
    // Read left to right, upright: the O to the left of the K.
    expect(centroid(glyphs[0]).x).toBeLessThan(centroid(glyphs.at(-1)).x);
    const xs = pts.map((p) => p.x);
    const mid = (Math.min(...xs) + Math.max(...xs)) / 2;
    const width = Math.max(...xs) - Math.min(...xs);
    expect(Math.abs(mid), `ink centred on x = 0 (width ${width})`).toBeLessThan(
      0.1 * width,
    );
  }, 60000);

  // No sample dump has a text below its curve; below is taken to hang the
  // same letters from the curve's other side, reading the same way.
  it("hangs a spaced text below an arc, outside it", async () => {
    const r = 3;
    const at = (deg) => [
      r * Math.cos((deg * Math.PI) / 180),
      r * Math.sin((deg * Math.PI) / 180),
      0,
    ];
    const { result, text, glyphs } = await rimText(
      {
        type: "adsk::fusion::SketchArc",
        center: { token: "c", xyz: [0, 0, 0] },
        start: { token: "s", xyz: at(-120) },
        end: { token: "e", xyz: at(-60) },
        mid: at(-90),
        radius: r,
      },
      {
        type: "adsk::fusion::AlongPathTextDefinition",
        path: true,
        isAbovePath: false,
        horizontalAlignment: 0,
        characterSpacing: 30,
      },
    );
    expect(result.notes.join("\n")).toMatch(
      /text "OK" in Helvetiker, laid below its arc$/m,
    );
    expect(text.path).toMatchObject({ below: true, spacing: 30 });
    for (const g of glyphs) {
      const c = centroid(g);
      expect(Math.hypot(c.x, c.y), "a letter's distance out").toBeGreaterThan(
        r,
      );
    }
    // Still read left to right along the arc: the O before the K.
    expect(centroid(glyphs[0]).x).toBeLessThan(centroid(glyphs.at(-1)).x);
  }, 60000);

  it("leaves out a text along a curve the dump doesn't name", async () => {
    const { result, sketch } = await rimText(
      {
        type: "adsk::fusion::SketchCircle",
        center: { token: "c", xyz: [0, 0, 0] },
        radius: 3,
      },
      { type: "adsk::fusion::FitOnPathTextDefintion" },
    );
    expect(sketch).toBeUndefined();
    expect(result.notes.join("\n")).toMatch(
      /text "OK" left out, because the dump doesn't say which curve it follows/,
    );
  }, 60000);

  // A later step on the body the text would have made has nothing to work
  // on, so it is left out too and says why, rather than throwing.
  it("leaves out text in a font that isn't installed, the extrude of it, and steps on its body", async () => {
    useStore.getState().newDocument();
    const { probe } = textProbe("No Such Font");
    const boss = probe.timeline[1].entity;
    probe.timeline.push({
      name: "Grow",
      entityType: "adsk::fusion::ExtrudeFeature",
      entity: {
        ...boss,
        operation: 0,
        bodies: {
          items: [{ type: "adsk::fusion::BRepBody", name: "Letters" }],
        },
      },
    });
    const result = await executeFusionPlan(planFromProbe(probe));
    expect(result.ok, result.notes.join("\n")).toBe(true);
    expect(result.notes).toContain(
      'Words: text "OK" left out, because the font No Such Font isn\'t installed here',
    );
    expect(result.notes).toContain(
      "Raised: not built, because its text wasn't placed",
    );
    expect(result.notes).toContain(
      "Grow: not built, because Letters failed at Raised",
    );
    expect(result.built.map((b) => b.step)).not.toContain("Raised");
  }, 60000);

  // A text that can't be placed costs the extrude its letters, not the body
  // its other profiles make: here the disc.
  it("builds an extrude of profiles and text without the text it couldn't place", async () => {
    useStore.getState().newDocument();
    const { probe } = textProbe("No Such Font");
    const [, boss, raised] = probe.timeline;
    raised.entity.profile.items.push(boss.entity.profile.items[0]);
    const result = await executeFusionPlan(planFromProbe(probe));
    expect(result.ok, result.notes.join("\n")).toBe(true);
    expect(result.notes).toContain(
      "Raised: built without the text that couldn't be placed",
    );
    expect(result.built.map((b) => b.step)).toContain("Raised");
    const letters = useStore
      .getState()
      .items.find((i) => i.name === "Letters" && i.visible !== false);
    const { volume } = measureRebuilt(letters);
    const disc = Math.PI * 12 * 12 * 2;
    expect(
      Math.abs(volume - disc) / disc,
      `${volume} mm3, a 12 mm disc 2 mm thick is ${disc}`,
    ).toBeLessThan(0.01);
  }, 60000);

  // A Fusion chamfer by a face bevels all of that face's edges by its one
  // distance -- the coaster's Chamfer1 picks its bottom face this way.  The
  // block's bottom chamfered 1 mm loses (a + b) d^2 - 4 d^3 / 3, exactly:
  // each height slice below d is the rectangle shrunk by (d - z) all round.
  it("chamfers every edge of a face Fusion picked by its distance", async () => {
    useStore.getState().newDocument();
    const probe = blockProbe();
    const fillet = probe.timeline.findIndex((e) => e.name === "Fillet1");
    probe.timeline[fillet] = {
      name: "Chamfer1",
      entityType: "adsk::fusion::ChamferFeature",
      entity: {
        bodies: { items: [{ type: "adsk::fusion::BRepBody", name: "Block" }] },
      },
      inputs: {
        edgeSets: {
          items: [
            {
              type: "adsk::fusion::EqualDistanceChamferEdgeSet",
              distance: { expression: "1 mm", value: 0.1 },
              edges: {
                items: [
                  {
                    type: "adsk::fusion::BRepFace",
                    surface: "Plane",
                    point: [1, 0.5, 0],
                    normal: [0, 0, -1],
                  },
                ],
              },
            },
          ],
        },
      },
    };
    const result = await executeFusionPlan(planFromProbe(probe));
    expect(result.ok, result.notes.join("\n")).toBe(true);
    expect(result.built.map((b) => b.step)).toContain("Chamfer1");
    const block = useStore
      .getState()
      .items.filter((i) => i.name === "Block" && i.visible !== false)
      .at(-1);
    expect(block.regenerator.segments, "a chamfer, not a fillet").toBe(1);
    const { volume, lo, hi } = measure(block);
    const expected = 20 * 10 * 5 - (30 * 1 - (4 / 3) * 1);
    expect(volume, `volume ${volume}, expected ${expected}`).toBeCloseTo(
      expected,
      1,
    );
    expect(lo.map((v) => +v.toFixed(3) + 0)).toEqual([0, 0, 0]);
    expect(hi.map((v) => +v.toFixed(3) + 0)).toEqual([20, 10, 5]);
  }, 60000);

  // The block's top front edge, chamfered 1 mm at `deg` by a Fusion
  // distance-and-angle set.  It runs along +x, so the top's boundary runs
  // with it: Fusion puts the distance on the top and the angle's long side,
  // d tan(a), down the front -- unless the set is flipped.
  const angledChamfer = (deg, isFlipped = false, edges = null) => {
    const probe = blockProbe();
    const fillet = probe.timeline.findIndex((e) => e.name === "Fillet1");
    const plane = (normal, point) => ({
      type: "adsk::fusion::BRepFace",
      surface: "Plane",
      normal,
      point,
    });
    probe.timeline[fillet] = {
      name: "Chamfer1",
      entityType: "adsk::fusion::ChamferFeature",
      entity: {
        bodies: { items: [{ type: "adsk::fusion::BRepBody", name: "Block" }] },
      },
      inputs: {
        edgeSets: {
          items: [
            {
              type: "adsk::fusion::DistanceAndAngleChamferEdgeSet",
              distance: { expression: "1 mm", value: 0.1 },
              angle: { expression: `${deg} deg`, value: (deg * Math.PI) / 180 },
              isFlipped,
              edges: {
                items: edges ?? [
                  {
                    type: "adsk::fusion::BRepEdge",
                    curve: "Line3D",
                    start: [0, 0, 0.5],
                    end: [2, 0, 0.5],
                    mid: [1, 0, 0.5],
                    length: 2,
                    faces: [
                      plane([0, -1, 0], [1, 0, 0.25]),
                      plane([0, 0, 1], [1, 0.5, 0.5]),
                    ],
                  },
                ],
              },
            },
          ],
        },
      },
    };
    return probe;
  };
  // How far the chamfer reaches across the top (from the front, y = 0) and
  // down the front (from the top, z = 5), in mm, off the block's mesh.
  const legs = () => {
    const block = useStore
      .getState()
      .items.filter((i) => i.name === "Block" && i.visible !== false)
      .at(-1);
    const pts = [];
    const { volume } = measure(block, (p) => (pts.push(p), p));
    const near = (a, b) => Math.abs(a - b) < 1e-6;
    const top = Math.min(...pts.filter((p) => near(p[2], 5)).map((p) => p[1]));
    const front =
      5 - Math.max(...pts.filter((p) => near(p[1], 0)).map((p) => p[2]));
    return { top, front, volume, block };
  };

  // Fusion's face order puts the front first here, so taking the first face
  // as the distance face, as the chamfer tool does, would put it down the
  // front.  The recalculation rebuilds it from the stored picks, which carry
  // the edge's direction.
  it("chamfers at an angle with the distance on the face the edge runs along", async () => {
    useStore.getState().newDocument();
    const result = await executeFusionPlan(planFromProbe(angledChamfer(60)));
    expect(result.ok, result.notes.join("\n")).toBe(true);
    expect(result.built.map((b) => b.step)).toContain("Chamfer1");
    const long = Math.tan(Math.PI / 3);
    const check = (when) => {
      const { top, front, volume, block } = legs();
      expect(block.regenerator.angleRad, when).toBeCloseTo(Math.PI / 3, 12);
      expect(top, `${when}: across the top`).toBeCloseTo(1, 6);
      expect(front, `${when}: down the front`).toBeCloseTo(long, 6);
      expect(volume, `${when}: volume`).toBeCloseTo(1000 - (20 * long) / 2, 4);
    };
    check("imported");
    await recalculateTimeline(true);
    check("after a full recalculation");
  }, 60000);

  // Fusion's isFlipped puts the distance on the other face.  No sample dump
  // sets it, so this pins what the import does with it, not what Fusion was
  // seen to do.
  it("puts a flipped angle chamfer's distance on the other face", async () => {
    useStore.getState().newDocument();
    const result = await executeFusionPlan(
      planFromProbe(angledChamfer(60, true)),
    );
    expect(result.ok, result.notes.join("\n")).toBe(true);
    const { top, front } = legs();
    expect(top, "across the top").toBeCloseTo(Math.tan(Math.PI / 3), 6);
    expect(front, "down the front").toBeCloseTo(1, 6);
  }, 60000);

  // At 45 degrees the distance goes both ways: the chamfer tool's own equal
  // chamfer, whichever face Fusion measured it on.
  it("imports a 45-degree angle chamfer as an equal one", () => {
    const plan = planFromProbe(angledChamfer(45));
    const step = plan.steps.find((s) => s.kind === "chamfer");
    expect(step, plan.report.join("\n")).toBeDefined();
    expect(step.angle).toBeUndefined();
    expect(step.size).toBeCloseTo(0.1, 12);
  });

  // The block with its right side leaned out 20 degrees, so the front meets
  // it at 110 degrees, and the front's vertical edge there chamfered `mm`
  // along the front at `deg`.  The edge runs up, with the front's boundary.
  const t20 = Math.tan(Math.PI / 9);
  const wedgeChamfer = (deg, mm) => {
    const probe = angledChamfer(deg, false, [
      {
        type: "adsk::fusion::BRepEdge",
        curve: "Line3D",
        start: [2, 0, 0],
        end: [2, 0, 0.5],
        mid: [2, 0, 0.25],
        length: 0.5,
        faces: [
          { surface: "Plane", normal: [0, -1, 0], point: [1, 0, 0.25] },
          {
            surface: "Plane",
            normal: [Math.cos(Math.PI / 9), -Math.sin(Math.PI / 9), 0],
            point: [2 + t20 / 2, 0.5, 0.25],
          },
        ],
      },
    ]);
    const [sketch, extrude, chamfer] = probe.timeline;
    sketch.entity.curves[1].end.xyz = [2 + t20, 1, 0];
    sketch.entity.curves[2].start.xyz = [2 + t20, 1, 0];
    // The trapezoid's area and centroid, which pick its profile.
    const area = 2 + t20 / 2;
    const cx = (1 * 2 + (2 + t20 / 3) * (t20 / 2)) / area;
    const cy = (0.5 * 2 + (2 / 3) * (t20 / 2)) / area;
    extrude.entity.profile.items[0].area = area;
    extrude.entity.profile.items[0].centroid = [cx, cy, 0];
    chamfer.inputs.edgeSets.items[0].distance = {
      expression: `${mm} mm`,
      value: mm / 10,
    };
    return probe;
  };
  // The chamfer's two legs, in mm: along the front from the corner (20, 0),
  // and along the leaning side; and the volume it took off the 5 mm block.
  const wedgeLegs = () => {
    const block = useStore
      .getState()
      .items.filter((i) => i.name === "Block" && i.visible !== false)
      .at(-1);
    const pts = [];
    const { volume } = measure(block, (p) => (pts.push(p), p));
    const [s, c] = [Math.sin(Math.PI / 9), Math.cos(Math.PI / 9)];
    const front =
      20 -
      Math.max(...pts.filter((p) => Math.abs(p[1]) < 1e-6).map((p) => p[0]));
    const side = Math.min(
      ...pts
        .filter((p) => Math.abs((p[0] - 20) * c - p[1] * s) < 1e-6)
        .map((p) => (p[0] - 20) * s + p[1] * c)
        .filter((along) => along > 1e-6),
    );
    return { front, side, taken: (200 + 50 * t20) * 5 - volume, block };
  };
  const sin110 = Math.sin((110 * Math.PI) / 180);

  // Where the angle fits, Fusion builds it (the rule and the designs it was
  // read off are in fusionImport/README.md).  Across a 110-degree corner the
  // side takes d sin(a) / sin(180 - 110 - a), the triangle's.
  it("chamfers at its angle on a corner that isn't square, where it fits", async () => {
    useStore.getState().newDocument();
    const result = await executeFusionPlan(
      planFromProbe(wedgeChamfer(65, 0.5)),
    );
    expect(result.ok, result.notes.join("\n")).toBe(true);
    const side =
      (0.5 * Math.sin((65 * Math.PI) / 180)) / Math.sin(Math.PI / 36);
    const { front, side: got, taken } = wedgeLegs();
    expect(front, "along the front").toBeCloseTo(0.5, 6);
    expect(got, "along the side").toBeCloseTo(side, 6);
    expect(taken, "volume taken off").toBeCloseTo(
      0.5 * 0.5 * side * sin110 * 5,
      4,
    );
  }, 60000);

  // Where it doesn't, Fusion takes d and d tan(a).  Here the side is 10.6 mm
  // and the angle would need 15.6; the recalculation must keep the rule, or
  // it refuses the step.
  it("chamfers d and d tan(a) where the angle doesn't fit, as Fusion does", async () => {
    useStore.getState().newDocument();
    const result = await executeFusionPlan(
      planFromProbe(wedgeChamfer(65, 1.5)),
    );
    expect(result.ok, result.notes.join("\n")).toBe(true);
    const side = 1.5 * Math.tan((65 * Math.PI) / 180);
    const check = (when) => {
      const { front, side: got, taken, block } = wedgeLegs();
      expect(block.regenerator.fusionAngle, when).toBe(true);
      expect(block.regenerator.regenFailed, `${when}: refused`).toBeFalsy();
      expect(front, `${when}: along the front`).toBeCloseTo(1.5, 6);
      expect(got, `${when}: along the side`).toBeCloseTo(side, 6);
      expect(taken, `${when}: volume taken off`).toBeCloseTo(
        0.5 * 1.5 * side * sin110 * 5,
        4,
      );
    };
    check("imported");
    await recalculateTimeline(true);
    check("after a full recalculation");
  }, 60000);

  // Chamfered by a face, the distance side would be decided edge by edge.
  it("leaves out an angle chamfer of a face's edges", () => {
    const probe = angledChamfer(60, false, [
      {
        type: "adsk::fusion::BRepFace",
        surface: "Plane",
        point: [1, 0.5, 0],
        normal: [0, 0, -1],
      },
    ]);
    const plan = planFromProbe(probe);
    expect(plan.steps.some((s) => s.kind === "chamfer")).toBe(false);
    expect(plan.report.join("\n")).toMatch(
      /Chamfer1: edge set 1 not imported, because it chamfers a face's edges at an angle/,
    );
  });

  // The block's top front edge chamfered by a Fusion two-distance set, `one`
  // and `two` mm.  The first goes on the face whose boundary runs with the
  // edge (the top here), unless the set is flipped: measured in Fusion on a
  // design made for it, as fusionImport/README.md describes.
  const twoDistanceChamfer = (one, two, isFlipped = false, edges = null) => {
    const probe = angledChamfer(60, isFlipped, edges);
    const chamfer = probe.timeline.find((e) => e.name === "Chamfer1");
    const { angle, distance, ...set } = chamfer.inputs.edgeSets.items[0];
    chamfer.inputs.edgeSets.items[0] = {
      ...set,
      type: "adsk::fusion::TwoDistancesChamferEdgeSet",
      distanceOne: { expression: `${one} mm`, value: one / 10 },
      distanceTwo: { expression: `${two} mm`, value: two / 10 },
    };
    return probe;
  };

  // One Fusion fillet of two radii, 1 mm along the block's top front edge and
  // 2 mm along its top left one.  Made together, each runs the whole of its
  // edge; made in turn, the second carries on round the first.  Which of them
  // Fusion makes depends on the corner, so the import keeps the one nearer to
  // Fusion's volume for the step.
  it("builds a fillet of two radii the way that gives Fusion's volume", async () => {
    const plane = (normal, point) => ({
      type: "adsk::fusion::BRepFace",
      surface: "Plane",
      normal,
      point,
    });
    const top = plane([0, 0, 1], [1, 0.5, 0.5]);
    const set = (mm, start, end, side) => ({
      type: "adsk::fusion::ConstantRadiusFilletEdgeSet",
      radius: { expression: `${mm} mm`, value: mm / 10 },
      edges: {
        items: [
          {
            type: "adsk::fusion::BRepEdge",
            curve: "Line3D",
            start,
            end,
            mid: start.map((v, k) => (v + end[k]) / 2),
            length: Math.hypot(...start.map((v, k) => v - end[k])),
            faces: [side, top],
          },
        ],
      },
    });
    const sets = [
      set(1, [0, 0, 0.5], [2, 0, 0.5], plane([0, -1, 0], [1, 0, 0.25])),
      set(2, [0, 0, 0.5], [0, 1, 0.5], plane([-1, 0, 0], [0, 0.5, 0.25])),
    ];
    const build = async (volume) => {
      useStore.getState().newDocument();
      const probe = angledChamfer(60);
      const at = probe.timeline.findIndex((e) => e.name === "Chamfer1");
      probe.timeline[at] = {
        ...probe.timeline[at],
        name: "Fillet1",
        entityType: "adsk::fusion::FilletFeature",
        inputs: { edgeSets: { items: sets } },
        ...(volume && { volumes: [{ name: "Block", volume }] }),
      };
      const result = await executeFusionPlan(planFromProbe(probe));
      const { items, history } = useStore.getState();
      const block = items
        .filter((i) => i.name === "Block" && i.visible !== false)
        .at(-1);
      const id = buildItemShapeLocal(block, items, activePrecision());
      return {
        volume: occAddon.shapeVolume(id, 1e-9),
        more: block.regenerator.more?.map((m) => m.amount),
        steps: history.length,
        notes: result.notes.join("\n"),
      };
    };
    // With nothing to go by they are built in turn, as before.
    const inTurn = await build(null);
    expect(inTurn.more, inTurn.notes).toBeUndefined();

    // Each alone, less what both take at the corner.
    const bite = (r, y) =>
      y >= r ? 0 : r - Math.sqrt(r * r - (r - y) * (r - y));
    let shared = 0;
    for (let k = 0; k < 20000; k++) {
      const t = (k + 0.5) / 20000;
      const y = 0.1 * t * t;
      shared += bite(0.1, y) * bite(0.2, y) * ((0.2 * t) / 20000);
    }
    const together =
      1 - (1 - Math.PI / 4) * (0.1 ** 2 * 2 + 0.2 ** 2 * 1) + shared;
    expect(
      Math.abs(inTurn.volume - together),
      "the two ways differ here",
    ).toBeGreaterThan(1e-5);

    const one = await build(together);
    expect(one.volume, one.notes).toBeCloseTo(together, 8);
    expect(one.more).toEqual([0.2]);
    expect(one.steps, "one step for the one fillet").toBe(inTurn.steps - 1);
    await recalculateTimeline(true);
    const again = useStore
      .getState()
      .items.filter((i) => i.name === "Block" && i.visible !== false)
      .at(-1);
    expect(again.regenerator.regenFailed).toBeFalsy();
    expect(measure(again).volume, "recalculated, in mm3").toBeCloseTo(
      together * 1000,
      0,
    );

    const two = await build(inTurn.volume);
    expect(two.more, two.notes).toBeUndefined();
    expect(two.volume).toBeCloseTo(inTurn.volume, 10);
    expect(two.steps).toBe(inTurn.steps);
  }, 120000);

  it("chamfers two distances, the first on the face the edge runs along", async () => {
    useStore.getState().newDocument();
    const result = await executeFusionPlan(
      planFromProbe(twoDistanceChamfer(1, 2)),
    );
    expect(result.ok, result.notes.join("\n")).toBe(true);
    expect(result.built.map((b) => b.step)).toContain("Chamfer1");
    const check = (when) => {
      const { top, front, volume, block } = legs();
      expect(block.regenerator.amount2, when).toBeCloseTo(0.2, 12);
      expect(block.regenerator.regenFailed, `${when}: refused`).toBeFalsy();
      expect(top, `${when}: across the top`).toBeCloseTo(1, 6);
      expect(front, `${when}: down the front`).toBeCloseTo(2, 6);
      expect(volume, `${when}: volume`).toBeCloseTo(1000 - (20 * 2) / 2, 4);
    };
    check("imported");
    await recalculateTimeline(true);
    check("after a full recalculation");
  }, 60000);

  it("puts a flipped two-distance chamfer's first distance on the other face", async () => {
    useStore.getState().newDocument();
    const result = await executeFusionPlan(
      planFromProbe(twoDistanceChamfer(1, 2, true)),
    );
    expect(result.ok, result.notes.join("\n")).toBe(true);
    const { top, front } = legs();
    expect(top, "across the top").toBeCloseTo(2, 6);
    expect(front, "down the front").toBeCloseTo(1, 6);
  }, 60000);

  // Five down the front takes the whole 5 mm front face, which OCC's chamfer
  // refuses; the bevel is then built as a piece cut away, and that has to
  // take the two distances too, not an equal one.
  it("chamfers two distances that take a whole face", async () => {
    useStore.getState().newDocument();
    const result = await executeFusionPlan(
      planFromProbe(twoDistanceChamfer(1, 5)),
    );
    expect(result.ok, result.notes.join("\n")).toBe(true);
    const { top, front, volume } = legs();
    expect(top, "across the top").toBeCloseTo(1, 6);
    expect(front, "down the front").toBeCloseTo(5, 6);
    expect(volume, "volume").toBeCloseTo(1000 - (20 * 5) / 2, 4);
  }, 60000);

  // Along the bottom, running the same way, the face that runs with the edge
  // is the front: Fusion put 1 mm up the front and 2 mm across the bottom
  // there, so it is the edge's direction that decides, not which face is on
  // top.
  it("puts the first distance up the front on the bottom front edge", async () => {
    useStore.getState().newDocument();
    const plane = (normal, point) => ({
      type: "adsk::fusion::BRepFace",
      surface: "Plane",
      normal,
      point,
    });
    const probe = twoDistanceChamfer(1, 2, false, [
      {
        type: "adsk::fusion::BRepEdge",
        curve: "Line3D",
        start: [0, 0, 0],
        end: [2, 0, 0],
        mid: [1, 0, 0],
        length: 2,
        faces: [
          plane([0, -1, 0], [1, 0, 0.25]),
          plane([0, 0, -1], [1, 0.5, 0]),
        ],
      },
    ]);
    const result = await executeFusionPlan(planFromProbe(probe));
    expect(result.ok, result.notes.join("\n")).toBe(true);
    const block = useStore
      .getState()
      .items.filter((i) => i.name === "Block" && i.visible !== false)
      .at(-1);
    const pts = [];
    measure(block, (p) => (pts.push(p), p));
    const near = (a, b) => Math.abs(a - b) < 1e-6;
    const bottom = Math.min(
      ...pts.filter((p) => near(p[2], 0)).map((p) => p[1]),
    );
    const front = Math.min(
      ...pts.filter((p) => near(p[1], 0)).map((p) => p[2]),
    );
    expect(front, "up the front").toBeCloseTo(1, 6);
    expect(bottom, "across the bottom").toBeCloseTo(2, 6);
  }, 60000);

  // Equal distances are the chamfer tool's own equal chamfer.
  it("imports a two-distance chamfer with equal distances as an equal one", () => {
    const plan = planFromProbe(twoDistanceChamfer(1, 1));
    const step = plan.steps.find((s) => s.kind === "chamfer");
    expect(step, plan.report.join("\n")).toBeDefined();
    expect(step.size2).toBeUndefined();
    expect(step.size).toBeCloseTo(0.1, 12);
  });

  it("leaves out a two-distance chamfer of a face's edges", () => {
    const probe = twoDistanceChamfer(1, 2, false, [
      {
        type: "adsk::fusion::BRepFace",
        surface: "Plane",
        point: [1, 0.5, 0],
        normal: [0, 0, -1],
      },
    ]);
    const plan = planFromProbe(probe);
    expect(plan.steps.some((s) => s.kind === "chamfer")).toBe(false);
    expect(plan.report.join("\n")).toMatch(
      /Chamfer1: edge set 1 not imported, because it chamfers a face's edges by two distances/,
    );
  });

  // The probe writes a property it couldn't read as an error object, which
  // is truthy: taken as "flipped" it would swap the distances unannounced.
  it("leaves out a chamfer whose flip the dump couldn't read", () => {
    const probe = twoDistanceChamfer(1, 2);
    probe.timeline.find(
      (e) => e.name === "Chamfer1",
    ).inputs.edgeSets.items[0].isFlipped = { error: "RuntimeError: 2" };
    const plan = planFromProbe(probe);
    expect(plan.steps.some((s) => s.kind === "chamfer")).toBe(false);
    expect(plan.report.join("\n")).toMatch(
      /Chamfer1: edge set 1 not imported, because the dump doesn't say whether it is flipped/,
    );
  });

  // Fusion's Move turns or shifts whole bodies.  The plate is turned a
  // quarter about an upright axis through (5, 0) mm, then lifted and shifted
  // by a free move; each becomes a transform step on the body, and a full
  // recalculation replays them to the same place.
  it("moves a body by a rotation and by a free move", async () => {
    useStore.getState().newDocument();
    const probe = JSON.parse(
      fs.readFileSync("test-files/fusion-plate-probe.json", "utf8"),
    );
    const plate = [{ type: "adsk::fusion::BRepBody", name: "Plate" }];
    const move = (name, definition) => ({
      name,
      entityType: "adsk::fusion::MoveFeature",
      entity: { bodies: { items: plate } },
      inputs: { inputEntities: { items: plate }, definition },
    });
    probe.timeline.push(
      move("Turn", {
        type: "adsk::fusion::MoveFeatureRotateDefinition",
        angle: { value: Math.PI / 2 },
        axisEntity: {
          geometry: {
            origin: { array: [0.5, 0, 0] },
            direction: { array: [0, 0, 1] },
          },
        },
      }),
      move("Shift", {
        type: "adsk::fusion::MoveFeatureFreeMoveDefinition",
        transform: {
          array: [1, 0, 0, 0.3, 0, 1, 0, 0, 0, 0, 1, 0.1, 0, 0, 0, 1],
        },
      }),
    );
    const result = await executeFusionPlan(planFromProbe(probe));
    expect(result.ok, result.notes.join("\n")).toBe(true);
    const box = () => {
      const p = useStore
        .getState()
        .items.filter((i) => i.name === "Plate" && i.visible !== false)
        .at(-1);
      const { lo, hi } = measure(p);
      return [...lo, ...hi].map((v) => +v.toFixed(3) + 0);
    };
    // 20 x 10 x 8 mm from the origin; turned about (5, 0): x from 5 - 10 to
    // 5, y from -5 to 15; then +3 mm in x and +1 mm up.
    const expected = [-2, -5, 1, 8, 15, 9];
    expect(box(), "after the moves").toEqual(expected);
    const steps = useStore
      .getState()
      .history.filter((h) => h.instruction.type === "transform");
    expect(steps.map((h) => h.label)).toEqual(["Moved and turned", "Moved"]);
    await recalculateTimeline(true);
    expect(box(), "after a full recalculation").toEqual(expected);
  }, 60000);

  // An Align gives Fusion's API no definition, and a point-to-point move gives
  // its two points as they are after it, one on the other.  Both used to be
  // left out, and every later step was built on a body in the wrong place.
  it("moves a body by the feature's own matrix when its kind says nothing", async () => {
    useStore.getState().newDocument();
    const probe = JSON.parse(
      fs.readFileSync("test-files/fusion-plate-probe.json", "utf8"),
    );
    const plate = [{ type: "adsk::fusion::BRepBody", name: "Plate" }];
    const at = { geometry: { array: [1, 1, 1] } };
    const move = (name, definition, array) => ({
      name,
      entityType: "adsk::fusion::MoveFeature",
      entity: { bodies: { items: plate }, definition, transform: { array } },
      inputs: { inputEntities: { items: plate } },
    });
    probe.timeline.push(
      move(
        "Align1",
        { error: "2 : InternalValidationError : false" },
        // A quarter turn about Z.
        [0, -1, 0, 0, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
      ),
      move(
        "Move1",
        {
          type: "adsk::fusion::MoveFeaturePointToPointDefinition",
          originPoint: at,
          targetPoint: at,
        },
        [1, 0, 0, 0.3, 0, 1, 0, 0, 0, 0, 1, 0.1, 0, 0, 0, 1],
      ),
    );
    const result = await executeFusionPlan(planFromProbe(probe));
    expect(result.ok, result.notes.join("\n")).toBe(true);
    const p = useStore
      .getState()
      .items.filter((i) => i.name === "Plate" && i.visible !== false)
      .at(-1);
    const { lo, hi } = measure(p);
    // 20 x 10 x 8 mm from the origin, turned to x -10..0 and y 0..20, then
    // +3 mm in x and +1 mm up.
    expect(
      [...lo, ...hi].map((v) => +v.toFixed(3) + 0),
      result.notes.join("\n"),
    ).toEqual([-7, 0, 1, 3, 20, 9]);
  }, 60000);

  // A mirror used to come in as Fusion's finished body, which no variable
  // changes.  The plate is 20 x 10 x 8 mm from the origin.
  describe("a mirrored body", () => {
    const mirrored = async (plane, isCombine, made, ...before) => {
      useStore.getState().newDocument();
      const probe = JSON.parse(
        fs.readFileSync("test-files/fusion-plate-probe.json", "utf8"),
      );
      const body = (name) => ({ type: "adsk::fusion::BRepBody", name });
      probe.timeline.push(...before, {
        name: "Mirror1",
        entityType: "adsk::fusion::MirrorFeature",
        entity: {
          isCombine,
          bodies: { items: [...made, "Plate"].map(body) },
          mirrorPlane: plane,
        },
        inputs: { inputEntities: { items: [body("Plate")] } },
      });
      const result = await executeFusionPlan(planFromProbe(probe));
      expect(result.failed, result.notes.join("\n")).toEqual([]);
      const { items } = useStore.getState();
      const boxes = Object.fromEntries(
        items
          .filter((i) => i.geometryData && i.visible !== false)
          .map((i) => {
            const { lo, hi } = measure(i);
            return [i.name, [...lo, ...hi].map((v) => +v.toFixed(3) + 0)];
          }),
      );
      return { boxes, planes: items.filter((i) => i.type === "plane") };
    };
    const face = {
      type: "adsk::fusion::BRepFace",
      centroid: [2, 0.5, 0.4],
      normal: [1, 0, 0],
    };

    it("follows its Plane, a hidden one where Fusion mirrored in a face", async () => {
      const { boxes, planes } = await mirrored(face, false, ["Other"]);
      expect(boxes.Other).toEqual([20, 0, 0, 40, 10, 8]);
      expect(planes.map((p) => [p.name, p.visible])).toEqual([
        ["Mirror1 plane", false],
      ]);
      const other = useStore
        .getState()
        .items.find((i) => i.name === "Other").regenerator;
      expect(other).toMatchObject({
        patternType: "mirror",
        planeId: planes[0].id,
      });
    }, 60000);

    it("is joined to its source where Fusion joined them", async () => {
      const { boxes } = await mirrored(face, true, []);
      expect(boxes).toEqual({ Plate: [0, 0, 0, 40, 10, 8] });
    }, 60000);

    it("uses the design's own construction plane", async () => {
      const at = {
        type: "adsk::fusion::ConstructionPlane",
        name: "Middle",
        entityToken: "middle",
        geometry: {
          origin: { array: [0, -1, 0] },
          normal: { array: [0, 1, 0] },
          uDirection: { array: [1, 0, 0] },
          vDirection: { array: [0, 0, -1] },
        },
      };
      const { boxes, planes } = await mirrored(at, false, ["Other"], {
        name: "Middle",
        entityType: "adsk::fusion::ConstructionPlane",
        entity: at,
      });
      expect(boxes.Other).toEqual([0, -30, 0, 20, -20, 8]);
      expect(planes.map((p) => p.name)).toEqual(["Middle"]);
    }, 60000);
  });

  // An arm cuff's plate, cut from one component and pasted into another: the
  // step was skipped, so the body kept its old name and every later step on
  // the new one was refused.
  it("carries a cut and pasted body on under its new name", async () => {
    useStore.getState().newDocument();
    const probe = JSON.parse(
      fs.readFileSync("test-files/fusion-plate-probe.json", "utf8"),
    );
    const body = (name) => ({
      items: [{ type: "adsk::fusion::BRepBody", name }],
    });
    probe.timeline.push(
      {
        name: "CutPasteBodies1",
        entityType: "adsk::fusion::CutPasteBody",
        entity: { bodies: body("Lid") },
        inputs: { sourceBody: body("Plate") },
      },
      {
        name: "CopyPasteBodies1",
        entityType: "adsk::fusion::CopyPasteBody",
        entity: { sourceBody: body("Lid"), bodies: body("Lid (1)") },
      },
    );
    const result = await executeFusionPlan(planFromProbe(probe));
    const notes = result.notes.join("\n");
    expect(result.ok, notes).toBe(true);
    expect(notes).not.toContain("not imported");
    const names = useStore
      .getState()
      .items.filter((i) => i.type !== "sketch" && i.visible !== false)
      .map((i) => i.name);
    expect(names.sort()).toEqual(["Lid", "Lid (1)"]);
  }, 60000);

  // The coaster's pattern: copy a body, then turn only the copy.  The copy
  // must start exactly on the original and keep its own place after a full
  // recalculation, while the original doesn't move.
  it("copies a body under Fusion's name, and moves the copy alone", async () => {
    useStore.getState().newDocument();
    const probe = JSON.parse(
      fs.readFileSync("test-files/fusion-plate-probe.json", "utf8"),
    );
    const body = (name) => ({
      items: [{ type: "adsk::fusion::BRepBody", name }],
    });
    probe.timeline.push(
      {
        name: "CopyPasteBodies1",
        entityType: "adsk::fusion::CopyPasteBody",
        entity: { sourceBody: body("Plate"), bodies: body("Plate (1)") },
      },
      {
        name: "Turn",
        entityType: "adsk::fusion::MoveFeature",
        entity: { bodies: body("Plate (1)") },
        inputs: {
          inputEntities: body("Plate (1)"),
          definition: {
            type: "adsk::fusion::MoveFeatureRotateDefinition",
            angle: { value: Math.PI / 2 },
            axisEntity: {
              geometry: {
                origin: { array: [0.5, 0, 0] },
                direction: { array: [0, 0, 1] },
              },
            },
          },
        },
      },
    );
    const result = await executeFusionPlan(planFromProbe(probe));
    expect(result.ok, result.notes.join("\n")).toBe(true);
    const measured = (name) => {
      const it = useStore
        .getState()
        .items.find((i) => i.name === name && i.visible !== false);
      expect(it, `no visible body ${name}`).toBeDefined();
      const { lo, hi, volume } = measure(it);
      return { box: [...lo, ...hi].map((v) => +v.toFixed(3) + 0), volume };
    };
    const check = (when) => {
      const plate = measured("Plate");
      const copy = measured("Plate (1)");
      // The plate where it was built: 20 x 10 x 8 mm from the origin.  The
      // copy turned about (5, 0): x from -5 to 5, y from -5 to 15.
      expect(plate.box, `Plate ${when}`).toEqual([0, 0, 0, 20, 10, 8]);
      expect(copy.box, `Plate (1) ${when}`).toEqual([-5, -5, 0, 5, 15, 8]);
      expect(
        Math.abs(copy.volume - plate.volume),
        `volumes ${copy.volume} and ${plate.volume} ${when}`,
      ).toBeLessThan(1e-6 * plate.volume);
    };
    check("after the import");
    await recalculateTimeline(true);
    check("after a full recalculation");
  }, 60000);

  // A Combine into a new component leaves its target as it was and makes the
  // result a body of its own.  Without the copy the plate itself would be cut
  // and the new body missing.
  it("cuts a copy of the target when a Combine makes a new component", async () => {
    useStore.getState().newDocument();
    const probe = JSON.parse(
      fs.readFileSync("test-files/fusion-plate-probe.json", "utf8"),
    );
    const body = (...names) => ({
      count: names.length,
      items: names.map((name) => ({ type: "adsk::fusion::BRepBody", name })),
    });
    probe.timeline.push(
      {
        name: "Copy",
        entityType: "adsk::fusion::CopyPasteBody",
        entity: { sourceBody: body("Plate"), bodies: body("Tool") },
      },
      {
        name: "Turn",
        entityType: "adsk::fusion::MoveFeature",
        entity: { bodies: body("Tool") },
        inputs: {
          inputEntities: body("Tool"),
          definition: {
            type: "adsk::fusion::MoveFeatureRotateDefinition",
            angle: { value: Math.PI / 2 },
            axisEntity: {
              geometry: {
                origin: { array: [0.5, 0, 0] },
                direction: { array: [0, 0, 1] },
              },
            },
          },
        },
      },
      {
        name: "Cut",
        component: "Component1",
        entityType: "adsk::fusion::CombineFeature",
        entity: {
          operation: 1,
          isNewComponent: true,
          isKeepToolBodies: true,
          bodies: body("Plate", "Result", "Tool"),
        },
        inputs: {
          targetBody: { type: "adsk::fusion::BRepBody", name: "Plate" },
          toolBodies: body("Tool"),
        },
      },
    );
    const result = await executeFusionPlan(planFromProbe(probe));
    expect(result.ok, result.notes.join("\n")).toBe(true);
    // The tool takes the plate's 5 x 10 x 5 mm end, less the half of the
    // plate's own 4 mm hole that lies in it, and less the quarter of the
    // tool's hole that turned onto the plate's corner.
    const taken = 250 - Math.PI * 4 * 5 * (1 / 2 + 1 / 4);
    const check = (when) => {
      const volume = (name) => {
        const all = useStore
          .getState()
          .items.filter((i) => i.name === name && i.visible !== false);
        expect(all.length, `visible bodies called ${name} ${when}`).toBe(1);
        return measure(all[0]).volume;
      };
      const [plate, tool, made] = ["Plate", "Tool", "Result"].map(volume);
      const said = `Plate ${plate}, Tool ${tool}, Result ${made} ${when}`;
      expect(Math.abs(plate - tool), said).toBeLessThan(1e-3);
      expect(Math.abs(plate - made - taken), said).toBeLessThan(0.5);
    };
    check("after the import");
    await recalculateTimeline(true);
    check("after a full recalculation");
  }, 60000);

  // A circular pattern of the plate, as Fusion's probe writes one (see
  // plan.test.js): its copies are one body, beside the plate.  Four over a
  // full turn about the Z axis put the 20 x 10 mm plate's copies at 90, 180
  // and 270 degrees; three over 90 degrees, turning the way Fusion's
  // instances say (clockwise here), put them at -45 and -90.
  const platePattern = (name, copies, count, degrees, at) => {
    const turn = (deg) =>
      new THREE.Matrix4().makeRotationZ((deg * Math.PI) / 180).transpose()
        .elements;
    const body = (n) => ({ type: "adsk::fusion::BRepBody", name: n });
    return {
      name,
      entityType: "adsk::fusion::CircularPatternFeature",
      entity: {
        quantity: { value: count },
        totalAngle: { value: (degrees * Math.PI) / 180 },
        suppressedElementsIds: [],
        bodies: { items: [...copies, "Plate"].map(body) },
      },
      inputs: {
        inputEntities: { items: [body("Plate")] },
        axis: {
          geometry: {
            origin: { array: [0, 0, 0] },
            direction: { array: [0, 0, 1] },
          },
        },
        patternElements: {
          items: at.map((deg, id) => ({ id, transform: { array: turn(deg) } })),
        },
      },
    };
  };
  const visible = (name) => {
    const it = useStore
      .getState()
      .items.find((i) => i.name === name && i.visible !== false);
    expect(it, `no visible body ${name}`).toBeDefined();
    const { lo, hi, volume } = measure(it);
    return { box: [...lo, ...hi].map((v) => +v.toFixed(3) + 0), volume };
  };

  it("patterns a body round an axis as one body holding its copies", async () => {
    useStore.getState().newDocument();
    const probe = JSON.parse(
      fs.readFileSync("test-files/fusion-plate-probe.json", "utf8"),
    );
    probe.timeline.push(
      platePattern("Ring", ["P2", "P3", "P4"], 4, 360, [0, 90, 180, 270]),
    );
    const result = await executeFusionPlan(planFromProbe(probe));
    expect(result.ok, result.notes.join("\n")).toBe(true);
    const check = (when) => {
      const plate = visible("Plate");
      const ring = visible("Ring");
      expect(plate.box, `Plate ${when}`).toEqual([0, 0, 0, 20, 10, 8]);
      // Copies at 90 (x -10..0, y 0..20), 180 (x -20..0, y -10..0) and 270
      // degrees (x 0..10, y -20..0).
      expect(ring.box, `Ring ${when}`).toEqual([-20, -20, 0, 10, 20, 8]);
      expect(
        Math.abs(ring.volume - 3 * plate.volume),
        `Ring ${ring.volume} mm3, plate ${plate.volume} ${when}`,
      ).toBeLessThan(1e-6 * plate.volume);
    };
    check("after the import");
    await recalculateTimeline(true);
    check("after a full recalculation");
  }, 60000);

  it("turns a part-turn pattern the way Fusion's instances go", async () => {
    useStore.getState().newDocument();
    const probe = JSON.parse(
      fs.readFileSync("test-files/fusion-plate-probe.json", "utf8"),
    );
    probe.timeline.push(
      platePattern("Fan", ["P2", "P3"], 3, 90, [0, -45, -90]),
    );
    const result = await executeFusionPlan(planFromProbe(probe));
    expect(result.ok, result.notes.join("\n")).toBe(true);
    // The plate's own mesh turned -45 and -90 degrees about Z.  (Its corner
    // at (20, 10) is an arc, so the box isn't the rectangle's.)  Turned the
    // other way it would sit at negative x.
    const plate = useStore
      .getState()
      .items.find((i) => i.name === "Plate" && i.visible !== false);
    const turned = (deg) => {
      const [c, s] = [Math.cos, Math.sin].map((f) => f((deg * Math.PI) / 180));
      return measure(plate, ([x, y, z]) => [x * c - y * s, x * s + y * c, z]);
    };
    const [a, b] = [turned(-45), turned(-90)];
    const want = [
      ...a.lo.map((v, k) => Math.min(v, b.lo[k])),
      ...a.hi.map((v, k) => Math.max(v, b.hi[k])),
    ];
    expect(want[0], "the copies sit at positive x").toBeGreaterThan(-1e-9);
    visible("Fan").box.forEach((v, k) =>
      expect(v, `box ${k}`).toBeCloseTo(want[k], 3),
    );
  }, 60000);

  // A rectangular pattern of the plate, as the chess board's R-Pattern1 is
  // written: two along Fusion's Y, 30 mm apart, and three along -X over 50
  // mm, so 25 mm apart.  The five copies are one body beside the plate.
  it("lays a body out in a grid along Fusion's directions as one body holding its copies", async () => {
    useStore.getState().newDocument();
    const probe = JSON.parse(
      fs.readFileSync("test-files/fusion-plate-probe.json", "utf8"),
    );
    const body = (n) => ({ type: "adsk::fusion::BRepBody", name: n });
    const copies = [1, 2, 3, 4, 5].map((k) => `Plate (${k})`);
    probe.timeline.push({
      name: "R-Pattern1",
      entityType: "adsk::fusion::RectangularPatternFeature",
      entity: {
        quantityOne: { value: 2 },
        distanceOne: { value: 3 },
        directionOne: { array: [0, 1, 0] },
        quantityTwo: { value: 3 },
        distanceTwo: { value: 5 },
        directionTwo: { array: [-1, 0, 0] },
        patternDistanceType: 0,
        suppressedElementsIds: [],
        bodies: { items: [...copies, "Plate"].map(body) },
      },
      inputs: { inputEntities: { items: [body("Plate")] } },
    });
    const result = await executeFusionPlan(planFromProbe(probe));
    expect(result.ok, result.notes.join("\n")).toBe(true);
    const check = (when) => {
      const plate = visible("Plate");
      const grid = visible("R-Pattern1");
      expect(plate.box, `Plate ${when}`).toEqual([0, 0, 0, 20, 10, 8]);
      // Copies at (0, 30), (-25, 0), (-25, 30), (-50, 0) and (-50, 30).
      expect(grid.box, `R-Pattern1 ${when}`).toEqual([-50, 0, 0, 20, 40, 8]);
      expect(
        Math.abs(grid.volume - 5 * plate.volume),
        `R-Pattern1 ${grid.volume} mm3, plate ${plate.volume} ${when}`,
      ).toBeLessThan(1e-6 * plate.volume);
    };
    check("after the import");
    await recalculateTimeline(true);
    check("after a full recalculation");
  }, 60000);

  // The plate built in a component Fusion places twice: turned 90 degrees
  // about Z and 50 mm along X, and moved 30 mm down Y and 10 mm up.  Each
  // placing is a component of the tree; the second holds a copy.
  it("puts a component's bodies in a component of their own, where Fusion places them", async () => {
    useStore.getState().newDocument();
    const probe = JSON.parse(
      fs.readFileSync("test-files/fusion-plate-probe.json", "utf8"),
    );
    probe.components = ["Design", "Part"];
    probe.bodies = [{ component: "Part", name: "Plate" }];
    probe.occurrences = [
      {
        name: "Part:1",
        component: "Part",
        transform: [0, -1, 0, 5, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
      },
      {
        name: "Part:2",
        component: "Part",
        transform: [1, 0, 0, 0, 0, 1, 0, -3, 0, 0, 1, 1, 0, 0, 0, 1],
      },
    ];
    const result = await executeFusionPlan(planFromProbe(probe));
    expect(result.ok, result.notes.join("\n")).toBe(true);
    const check = (when) => {
      const { folders, items } = useStore.getState();
      const inside = (name) => {
        const folder = folders.find((f) => f.name === name);
        expect(folder, `no component ${name} ${when}`).toBeDefined();
        const held = items.filter(
          (i) => i.parentId === folder.id && i.visible !== false,
        );
        expect(
          held.map((i) => i.name),
          `${name} ${when}`,
        ).toEqual(["Plate"]);
        const { lo, hi, volume } = measure(held[0]);
        return { box: [...lo, ...hi].map((v) => +v.toFixed(3) + 0), volume };
      };
      const [one, two] = [inside("Part:1"), inside("Part:2")];
      // 20 x 10 mm turned a quarter about Z: x -10..0, y 0..20, then 50 on.
      expect(one.box, `Part:1 ${when}`).toEqual([40, 0, 0, 50, 20, 8]);
      expect(two.box, `Part:2 ${when}`).toEqual([0, -30, 10, 20, -20, 18]);
      expect(Math.abs(one.volume - two.volume), when).toBeLessThan(
        1e-6 * one.volume,
      );
    };
    check("after the import");
    await recalculateTimeline(true);
    check("after a full recalculation");
  }, 60000);

  // Two components each with a sketch and a body named Plate, both sketches
  // drawn before either is extruded, and a join in B of A's sketch.  Known
  // by name, the two were one: A's extrude found B's sketch, B's built over
  // A's body, and neither went in its component, as a name both use.
  it("builds bodies and sketches of the same name in two components as their own", async () => {
    useStore.getState().newDocument();
    const probe = JSON.parse(
      fs.readFileSync("test-files/fusion-two-plates-probe.json", "utf8"),
    );
    const result = await executeFusionPlan(planFromProbe(probe));
    expect(result.ok, result.notes.join("\n")).toBe(true);
    const check = (when) => {
      const { folders, items } = useStore.getState();
      const sketches = items.filter((i) => i.type === "sketch");
      expect(
        sketches.map((i) => i.name),
        `sketches ${when}`,
      ).toEqual(["Plate", "Plate"]);
      // A: 20 x 10 x 5 mm.  B: 10 x 30 x 5 mm, joined to A's rectangle.
      for (const [name, volume, box] of [
        ["A", 1000, [0, 0, 0, 20, 10, 5]],
        ["B", 2500, [0, 0, 0, 40, 30, 5]],
      ]) {
        const folder = folders.find((f) => f.name === name);
        const held = items.filter(
          (i) => i.parentId === folder?.id && i.visible !== false,
        );
        expect(
          held.map((i) => i.name),
          `${name} ${when}`,
        ).toEqual(["Plate"]);
        const m = measureRebuilt(held[0]);
        expect(
          Math.abs(m.volume - volume),
          `${name}: ${m.volume} mm3 ${when}`,
        ).toBeLessThan(1e-6 * volume);
        expect(
          [...m.lo, ...m.hi].map((v) => +v.toFixed(3) + 0),
          `${name} box ${when}`,
        ).toEqual(box);
      }
    };
    check("after the import");
    await recalculateTimeline(true);
    check("after a full recalculation");
  }, 60000);

  // The plate drawn in a component placed turned a quarter about Z and 50
  // mm along X, and its holes and boss drawn in the root, where Fusion's
  // root sketch sits in world coordinates over the placed plate.  A version
  // 12 dump says which component each feature is in, so the plate is built
  // where its placing puts it and the root's cut and join land on it: the
  // same solid as the plate drawn in place, turned and moved.  Moved only at
  // the end, as an older dump has to be, the cut would miss.
  it("builds a component's body in place, so a step in the root lands on it", async () => {
    const plate = () =>
      JSON.parse(fs.readFileSync("test-files/fusion-plate-probe.json", "utf8"));
    useStore.getState().newDocument();
    expect((await executeFusionPlan(planFromProbe(plate()))).ok).toBe(true);
    const flat = measure(
      useStore
        .getState()
        .items.find((i) => i.name === "Plate" && i.visible !== false),
    );

    useStore.getState().newDocument();
    const placed = [0, -1, 0, 5, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    const probe = plate();
    probe.version = 12;
    probe.components = ["Design", "Part"];
    probe.bodies = [{ component: "Part", name: "Plate" }];
    probe.occurrences = [
      { name: "Part:1", component: "Part", transform: placed },
    ];
    for (const e of probe.timeline) {
      e.component = ["Outline", "Extrude1"].includes(e.name)
        ? "Part"
        : "Design";
      if (e.name === "Features") e.entity.transform = placed;
    }
    const result = await executeFusionPlan(planFromProbe(probe));
    expect(result.ok, result.notes.join("\n")).toBe(true);
    const check = (when) => {
      const { folders, items } = useStore.getState();
      const part = folders.find((f) => f.name === "Part");
      const body = items.find(
        (i) => i.parentId === part?.id && i.visible !== false,
      );
      expect(body?.name, `the plate in Part ${when}`).toBe("Plate");
      const { lo, hi, volume } = measure(body);
      expect(
        [...lo, ...hi].map((v) => +v.toFixed(3) + 0),
        `box ${when}`,
      ).toEqual([40, 0, 0, 50, 20, 8]);
      expect(
        Math.abs(volume - flat.volume),
        `${volume} mm3 against ${flat.volume} drawn in place, ${when}`,
      ).toBeLessThan(1e-6 * flat.volume);
    };
    check("after the import");
    await recalculateTimeline(true);
    check("after a full recalculation");
  }, 60000);

  // A Combine whose tools are every copy of a pattern takes the one body
  // they are here, once.
  it("combines a pattern's copies as the one body they are", async () => {
    useStore.getState().newDocument();
    const probe = JSON.parse(
      fs.readFileSync("test-files/fusion-plate-probe.json", "utf8"),
    );
    const body = (n) => ({ type: "adsk::fusion::BRepBody", name: n });
    probe.timeline.push(
      platePattern("Ring", ["P2", "P3", "P4"], 4, 360, [0, 90, 180, 270]),
      {
        name: "Combine1",
        entityType: "adsk::fusion::CombineFeature",
        entity: {
          operation: 0,
          isKeepToolBodies: false,
          isNewComponent: false,
        },
        inputs: {
          targetBody: body("Plate"),
          toolBodies: { items: ["P2", "P3", "P4"].map(body) },
        },
      },
    );
    const result = await executeFusionPlan(planFromProbe(probe));
    expect(result.ok, result.notes.join("\n")).toBe(true);
    const bodies = useStore
      .getState()
      .items.filter((i) => i.type !== "sketch" && i.visible !== false);
    expect(bodies.map((i) => i.name)).toEqual(["Plate"]);
    expect(visible("Plate").box).toEqual([-20, -20, 0, 20, 20, 8]);
    // Each body once: three copies' names are one body, and a Boolean of it
    // with itself would be rebuilt at every recalculation for nothing.
    const ids = bodies[0].regenerator.inputIds;
    expect(new Set(ids).size, `inputs ${ids}`).toBe(ids.length);
  }, 60000);

  // A Combine of copies with each other only: Fusion merges them into one
  // body, which here they already are.
  it("joins a pattern's copies to each other as the body they already are", async () => {
    useStore.getState().newDocument();
    const probe = JSON.parse(
      fs.readFileSync("test-files/fusion-plate-probe.json", "utf8"),
    );
    const body = (n) => ({ type: "adsk::fusion::BRepBody", name: n });
    probe.timeline.push(
      platePattern("Ring", ["P2", "P3", "P4"], 4, 360, [0, 90, 180, 270]),
      {
        name: "Combine1",
        entityType: "adsk::fusion::CombineFeature",
        entity: {
          operation: 0,
          isKeepToolBodies: false,
          isNewComponent: false,
        },
        inputs: {
          targetBody: body("P2"),
          toolBodies: { items: ["P3", "P4"].map(body) },
        },
      },
    );
    const result = await executeFusionPlan(planFromProbe(probe));
    expect(result.ok, result.notes.join("\n")).toBe(true);
    const names = useStore
      .getState()
      .items.filter((i) => i.type !== "sketch" && i.visible !== false)
      .map((i) => i.name);
    expect(names).toEqual(["Plate", "Ring"]);
    expect(visible("Ring").box).toEqual([-20, -20, 0, 10, 20, 8]);
    await recalculateTimeline(true);
    expect(visible("Ring").box, "after a full recalculation").toEqual([
      -20, -20, 0, 10, 20, 8,
    ]);
  }, 60000);

  // A Move of every copy moves the one body once.  (moveBody moves from
  // where a body is, so once per copy would lift it three times as far.)
  it("moves a pattern's copies once, as the one body they are", async () => {
    useStore.getState().newDocument();
    const probe = JSON.parse(
      fs.readFileSync("test-files/fusion-plate-probe.json", "utf8"),
    );
    const copies = ["P2", "P3", "P4"].map((n) => ({
      type: "adsk::fusion::BRepBody",
      name: n,
    }));
    probe.timeline.push(
      platePattern("Ring", ["P2", "P3", "P4"], 4, 360, [0, 90, 180, 270]),
      {
        name: "Lift",
        entityType: "adsk::fusion::MoveFeature",
        entity: { bodies: { items: copies } },
        inputs: {
          inputEntities: { items: copies },
          definition: {
            type: "adsk::fusion::MoveFeatureFreeMoveDefinition",
            transform: {
              array: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0.5, 0, 0, 0, 1],
            },
          },
        },
      },
    );
    const result = await executeFusionPlan(planFromProbe(probe));
    expect(result.ok, result.notes.join("\n")).toBe(true);
    expect(visible("Ring").box, "lifted 5 mm").toEqual([
      -20, -20, 5, 10, 20, 13,
    ]);
    await recalculateTimeline(true);
    expect(visible("Ring").box, "after a full recalculation").toEqual([
      -20, -20, 5, 10, 20, 13,
    ]);
  }, 60000);

  // An extrude joined to the source and every copy fuses each body once.
  it("extrudes onto a pattern's copies, fusing each body once", async () => {
    useStore.getState().newDocument();
    const probe = JSON.parse(
      fs.readFileSync("test-files/fusion-plate-probe.json", "utf8"),
    );
    const merge = structuredClone(
      probe.timeline.find((e) => e.name === "Extrude3"),
    );
    merge.name = "Merge";
    merge.inputs = {
      participantBodies: ["Plate", "P2", "P3", "P4"].map((n) => ({
        type: "adsk::fusion::BRepBody",
        name: n,
      })),
    };
    probe.timeline.push(
      platePattern("Ring", ["P2", "P3", "P4"], 4, 360, [0, 90, 180, 270]),
      merge,
    );
    const result = await executeFusionPlan(planFromProbe(probe));
    expect(result.ok, result.notes.join("\n")).toBe(true);
    const bodies = useStore
      .getState()
      .items.filter((i) => i.type !== "sketch" && i.visible !== false);
    expect(bodies.map((i) => i.name)).toEqual(["Plate"]);
    expect(visible("Plate").box).toEqual([-20, -20, 0, 20, 20, 8]);
    const ids = bodies[0].regenerator.inputIds;
    expect(ids.length, `inputs ${ids}`).toBe(2);
  }, 60000);

  // Fusion lists an extrude's bodies at the end of its timeline, so a join
  // can name a lump split off its body (the Enclosure's Extrude10 lists Body11
  // beside Body4).  The lump is that body here, and a cut of it cuts that
  // body.  Taken for a body that was never made, the cut had no host and cut
  // every body in the document, the copy beside it included.
  it("cuts a lump Fusion lists beside a join's body as that body", async () => {
    useStore.getState().newDocument();
    const probe = JSON.parse(
      fs.readFileSync("test-files/fusion-plate-probe.json", "utf8"),
    );
    const body = (name) => ({ type: "adsk::fusion::BRepBody", name });
    const step = (from, name, participants, bodies) => {
      const s = structuredClone(probe.timeline.find((e) => e.name === from));
      s.name = name;
      s.inputs = { participantBodies: participants.map(body) };
      s.entity.bodies.items = bodies.map(body);
      return s;
    };
    probe.timeline.push(
      {
        name: "CopyPasteBodies1",
        entityType: "adsk::fusion::CopyPasteBody",
        entity: {
          sourceBody: { items: [body("Plate")] },
          bodies: { items: [body("Lid")] },
        },
      },
      step("Extrude3", "Boss", ["Plate"], ["Plate", "Split"]),
      step("Extrude2", "Hole", ["Split"], ["Split"]),
    );
    const result = await executeFusionPlan(planFromProbe(probe));
    expect(result.ok, result.notes.join("\n")).toBe(true);
    const { items } = useStore.getState();
    const shown = items
      .filter((i) => i.type !== "sketch" && i.visible !== false)
      .map((i) => i.name)
      .sort();
    expect(shown).toEqual(["Lid", "Plate"]);
    // Cut, the copy would be a second item of its name.
    const lids = items.filter((i) => i.name === "Lid").map((i) => i.id);
    expect(lids.length, `items named Lid: ${lids}`).toBe(1);
  }, 60000);

  // Fusion also lists a body the cut only met.  Taken for a lump of the cut
  // body, it went with that body: a display holder's board and case
  // vanished when the holder was next replaced.
  it("keeps a body of its own apart from the one a cut lists it beside", async () => {
    useStore.getState().newDocument();
    const probe = ringsProbe();
    const body = (name) => ({ type: "adsk::fusion::BRepBody", name });
    const cut = (name, target, lists) => {
      const s = structuredClone(probe.timeline[2]);
      Object.assign(s.entity, { operation: 1, bodies: { items: lists } });
      // The ring's profile for the ring, the disc's for the spindle.
      s.entity.profile.items = [
        probe.timeline[1].entity.profile.items[target === "Ring" ? 1 : 0],
      ];
      s.entity.extentOne.distance = { expression: "1 mm", value: 0.1 };
      return {
        ...s,
        name,
        inputs: { participantBodies: [body(target)] },
      };
    };
    probe.timeline.splice(
      2,
      1,
      cut("Cut1", "Ring", [body("Ring"), body("Spindle")]),
      cut("Cut2", "Spindle", [body("Spindle")]),
    );
    const result = await executeFusionPlan(planFromProbe(probe));
    expect(result.ok, result.notes.join("\n")).toBe(true);
    const volumes = Object.fromEntries(
      useStore
        .getState()
        .items.filter((i) => i.type !== "sketch" && i.visible !== false)
        .map((i) => [i.name, measureRebuilt(i).volume]),
    );
    expect(Object.keys(volumes).sort()).toEqual(["Ring", "Spindle"]);
    // 1 mm off each: the ring once, not once more by the spindle's cut.
    // In mm3, off a mesh within 0.1%.
    expect(volumes.Ring / (Math.PI * 75 * 2.6)).toBeCloseTo(1, 2);
    expect(volumes.Spindle / (Math.PI * 25 * 2.6)).toBeCloseTo(1, 2);
  }, 60000);

  // The coaster's Combine1: cut a copy out of a body and keep the copy.  The
  // cut body keeps its name, and the tool is still there, unchanged.
  it("cuts with a Combine and keeps its tool body", async () => {
    useStore.getState().newDocument();
    const probe = JSON.parse(
      fs.readFileSync("test-files/fusion-plate-probe.json", "utf8"),
    );
    probe.timeline = probe.timeline.slice(0, 2);
    const body = (name) => ({
      items: [{ type: "adsk::fusion::BRepBody", name }],
    });
    probe.timeline.push(
      {
        name: "CopyPasteBodies1",
        entityType: "adsk::fusion::CopyPasteBody",
        entity: { sourceBody: body("Plate"), bodies: body("Plate (1)") },
      },
      {
        name: "Shift",
        entityType: "adsk::fusion::MoveFeature",
        entity: { bodies: body("Plate (1)") },
        inputs: {
          inputEntities: body("Plate (1)"),
          // 10 mm along X; Fusion's matrices are in centimetres.
          definition: {
            type: "adsk::fusion::MoveFeatureFreeMoveDefinition",
            transform: {
              array: [1, 0, 0, 1, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
            },
          },
        },
      },
      {
        name: "Combine1",
        entityType: "adsk::fusion::CombineFeature",
        entity: { operation: 1, isKeepToolBodies: true, isNewComponent: false },
        inputs: {
          targetBody: body("Plate").items[0],
          toolBodies: body("Plate (1)"),
        },
      },
    );
    const result = await executeFusionPlan(planFromProbe(probe));
    expect(result.ok, result.notes.join("\n")).toBe(true);
    const visible = (name) =>
      useStore
        .getState()
        .items.filter((i) => i.name === name && i.visible !== false);
    const check = (when) => {
      const [plate] = visible("Plate");
      const [tool] = visible("Plate (1)");
      expect(visible("Plate").length, `visible Plates ${when}`).toBe(1);
      expect(tool, `the kept tool ${when}`).toBeDefined();
      const cut = measure(plate);
      const kept = measure(tool);
      const box = (m) => [...m.lo, ...m.hi].map((v) => +v.toFixed(3) + 0);
      // The 20 x 10 x 5 mm plate less the half the copy overlaps.
      expect(box(cut), `Plate ${when}`).toEqual([0, 0, 0, 10, 10, 5]);
      expect(cut.volume, `Plate ${when}`).toBeCloseTo(500, 3);
      expect(box(kept), `Plate (1) ${when}`).toEqual([10, 0, 0, 30, 10, 5]);
      // The tool is the whole plate, its one 2 mm rounded corner included:
      // 20 x 10 x 5 less 5 (4 - pi).  The mesh's chords read a little under.
      const plateVolume = 1000 - 5 * (4 - Math.PI);
      expect(
        Math.abs(kept.volume - plateVolume),
        `Plate (1) ${when}: ${kept.volume} against ${plateVolume}`,
      ).toBeLessThan(0.1);
    };
    check("after the import");
    await recalculateTimeline(true);
    check("after a full recalculation");
  }, 60000);

  // A plain extrude places its profile centroid inside its transform, so a
  // turn about an axis away from it must still land the whole outline: the
  // same moves on the plate before its hole and boss.
  it("moves a plain extrude to the same place", async () => {
    useStore.getState().newDocument();
    const probe = JSON.parse(
      fs.readFileSync("test-files/fusion-plate-probe.json", "utf8"),
    );
    probe.timeline = probe.timeline.slice(0, 2);
    const plate = [{ type: "adsk::fusion::BRepBody", name: "Plate" }];
    probe.timeline.push({
      name: "Turn",
      entityType: "adsk::fusion::MoveFeature",
      entity: { bodies: { items: plate } },
      inputs: {
        inputEntities: { items: plate },
        definition: {
          type: "adsk::fusion::MoveFeatureRotateDefinition",
          angle: { value: Math.PI / 2 },
          axisEntity: {
            geometry: {
              origin: { array: [0.5, 0, 0] },
              direction: { array: [0, 0, 1] },
            },
          },
        },
      },
    });
    const result = await executeFusionPlan(planFromProbe(probe));
    expect(result.ok, result.notes.join("\n")).toBe(true);
    const item = useStore.getState().items.find((i) => i.name === "Plate");
    expect(item.type).toBe("extrude");
    const { position, rotation } = buildBrushTransform(item);
    const c = polyAreaCentroid(item.profile.polygon2D);
    const place = new THREE.Matrix4().compose(
      new THREE.Vector3(position.x, position.y, position.z),
      new THREE.Quaternion().setFromEuler(
        new THREE.Euler(rotation.x, rotation.y, rotation.z),
      ),
      new THREE.Vector3(1, 1, 1),
    );
    // Corners of the outline, in mm in the user's Z-up frame.
    const corners = item.profile.polygon2D.map((v) => {
      const w = new THREE.Vector3(v.x - c.x, v.y - c.y, 0).applyMatrix4(place);
      return [w.x * 10, -w.z * 10];
    });
    const xs = corners.map((p) => p[0]);
    const ys = corners.map((p) => p[1]);
    expect(Math.min(...xs)).toBeCloseTo(-5, 3);
    expect(Math.max(...xs)).toBeCloseTo(5, 3);
    expect(Math.min(...ys)).toBeCloseTo(-5, 3);
    expect(Math.max(...ys)).toBeCloseTo(15, 3);
  }, 60000);

  // A ring wall 2 mm thick whose top Fusion fillets 1 mm, so its two rounds
  // meet along the middle.  The wall loses exactly r^2 (2 - pi/2) per mm of
  // its middle line.
  async function roundOffWall() {
    useStore.getState().newDocument();
    const probe = ringsProbe();
    const sketch = probe.timeline[0].entity;
    sketch.name = probe.timeline[0].name = "Outline";
    sketch.curves = [0.7, 0.9].map((r) => ({
      type: "adsk::fusion::SketchCircle",
      token: `c${r}`,
      construction: false,
      center: { token: "p0,0", xyz: [0, 0, 0] },
      radius: r,
    }));
    const extrude = probe.timeline[1].entity;
    extrude.extentOne.distance = { expression: "10 mm", value: 1 };
    extrude.profile.items = [
      {
        type: "adsk::fusion::Profile",
        sketch: "Outline",
        area: Math.PI * (0.81 - 0.49),
        centroid: [0, 0, 0],
      },
    ];
    extrude.bodies.items = [{ type: "adsk::fusion::BRepBody", name: "Wall" }];
    probe.timeline[2] = {
      name: "Fillet1",
      entityType: "adsk::fusion::FilletFeature",
      entity: {
        bodies: { items: [{ type: "adsk::fusion::BRepBody", name: "Wall" }] },
      },
      inputs: {
        edgeSets: {
          items: [
            {
              type: "adsk::fusion::ConstantRadiusFilletEdgeSet",
              radius: { expression: "1 mm", value: 0.1 },
              edges: {
                items: [
                  {
                    type: "adsk::fusion::BRepFace",
                    point: [0.8, 0, 1],
                    normal: [0, 0, 1],
                  },
                ],
              },
            },
          ],
        },
      },
    };
    probe.bodies = [];
    const result = await executeFusionPlan(planFromProbe(probe));
    expect(result.ok, result.notes.join("\n")).toBe(true);
    expect(result.built.map((b) => b.step)).toContain("Fillet1");
    const items = useStore.getState().items;
    const wall = items.find((i) => i.name === "Wall" && i.visible !== false);
    const mm3 =
      occAddon.shapeVolume(
        buildItemShapeLocal(wall, items, activePrecision()),
      ) * 1000;
    const want =
      (Math.PI * (0.81 - 0.49) - 0.01 * (2 - Math.PI / 2) * 2 * Math.PI * 0.8) *
      1000;
    expect(Math.abs(mm3 - want), `${mm3} mm3 against ${want}`).toBeLessThan(
      0.001,
    );
    return wall;
  }

  // OCC's fillet used to refuse it and the import made a full round instead.
  // The fillet builds it now, and keeps the radius Fusion gave.
  it("fillets a wall's top right off when the rounds meet in the middle", async () => {
    const wall = await roundOffWall();
    expect(wall.regenerator?.fullRound, "a full-round step").toBeUndefined();
  }, 60000);

  // The coaster holder's wall top dips, and the fillet still refuses that; it
  // is made to refuse here.
  it("rounds a wall's top off in one when the fillet of it is refused", async () => {
    const real = ops.chamferOrFilletItem;
    ops.chamferOrFilletItem = (args) => {
      if (!args.fullRound) throw new Error("Fillet failed");
      return real(args);
    };
    try {
      const wall = await roundOffWall();
      expect(wall.regenerator?.fullRound, "a full-round step").toBe(true);
    } finally {
      ops.chamferOrFilletItem = real;
    }
  }, 60000);

  // The same fillet on a face 0.375 mm above the wall's top: the top of an
  // emboss the import never built, as on a tape dispenser's halves.  It used
  // to round the nearest face's rim, the wall top's, and say nothing.
  it("fails a fillet on a face the import never built, and leaves the body alone", async () => {
    useStore.getState().newDocument();
    const probe = ringsProbe();
    const sketch = probe.timeline[0].entity;
    sketch.name = probe.timeline[0].name = "Outline";
    sketch.curves = [0.7, 0.9].map((r) => ({
      type: "adsk::fusion::SketchCircle",
      token: `c${r}`,
      construction: false,
      center: { token: "p0,0", xyz: [0, 0, 0] },
      radius: r,
    }));
    const extrude = probe.timeline[1].entity;
    extrude.extentOne.distance = { expression: "10 mm", value: 1 };
    extrude.profile.items = [
      {
        type: "adsk::fusion::Profile",
        sketch: "Outline",
        area: Math.PI * (0.81 - 0.49),
        centroid: [0, 0, 0],
      },
    ];
    extrude.bodies.items = [{ type: "adsk::fusion::BRepBody", name: "Wall" }];
    probe.timeline[2] = {
      name: "Fillet1",
      entityType: "adsk::fusion::FilletFeature",
      entity: {
        bodies: { items: [{ type: "adsk::fusion::BRepBody", name: "Wall" }] },
      },
      inputs: {
        edgeSets: {
          items: [
            {
              type: "adsk::fusion::ConstantRadiusFilletEdgeSet",
              radius: { expression: "0.4 mm", value: 0.04 },
              edges: {
                items: [
                  {
                    type: "adsk::fusion::BRepFace",
                    point: [0.8, 0, 1.0375],
                    normal: [0, 0, 1],
                  },
                ],
              },
            },
          ],
        },
      },
    };
    probe.bodies = [];
    const result = await executeFusionPlan(planFromProbe(probe));
    expect(result.failed, result.notes.join("\n")).toEqual(["Fillet1"]);
    const items = useStore.getState().items;
    const wall = items.find((i) => i.name === "Wall" && i.visible !== false);
    const mm3 =
      occAddon.shapeVolume(
        buildItemShapeLocal(wall, items, activePrecision()),
      ) * 1000;
    const want = Math.PI * (0.81 - 0.49) * 1000;
    expect(Math.abs(mm3 - want), `${mm3} mm3 against ${want}`).toBeLessThan(
      0.001,
    );
  }, 60000);

  // One extrude makes a disc and the ring round it as two bodies, and a later
  // join makes the disc taller -- the shape of the medal's spindle and ring.
  // Fusion doesn't say which prism is which body.  Both prisms are centred
  // where the finished ring is, so naming by the nearest finished body called
  // the disc the ring, and the join then grew the ring.  The ring keeps its
  // prism's volume to the end, which names it.
  it("names an extrude's bodies by volume before position", async () => {
    useStore.getState().newDocument();
    const probe = ringsProbe();
    const disc = Math.PI * 0.5 ** 2;
    const result = await executeFusionPlan(planFromProbe(probe));
    expect(result.ok, result.notes.join("\n")).toBe(true);
    const spindle = useStore
      .getState()
      .items.find((i) => i.name === "Spindle" && i.visible !== false);
    const { volume, lo, hi } = measure(spindle);
    const width = hi[0] - lo[0];
    expect(width, `Spindle is ${width.toFixed(2)} mm wide`).toBeCloseTo(10, 1);
    expect(hi[2] - lo[2], "Spindle height").toBeCloseTo(5, 2);
    // 392.7 mm3 exactly; the mesh's chords cut a little off the curve.
    expect(Math.abs(volume - disc * 500) / (disc * 500)).toBeLessThan(0.01);
  }, 60000);

  // The designs this was built for sit in fusion-exports/, which is ignored:
  // they are the owner's own models.  Where one is present, its rebuild is
  // checked against the volume and bounding box Fusion measured.
  const stand = sampleDump("Box Set Vertical Stand v4-probe.json");
  it.skipIf(!fs.existsSync(stand))(
    "rebuilds the box set stand within 0.1% of Fusion's volume",
    async () => {
      useStore.getState().newDocument();
      const probe = JSON.parse(fs.readFileSync(stand, "utf8"));
      const result = await executeFusionPlan(planFromProbe(probe));
      expect(result.ok, result.notes.join("\n")).toBe(true);
      const fusion = probe.bodies[0];
      const item = useStore.getState().items.find((i) => i.name === "Stand");
      const { volume, lo, hi } = measure(item);
      // Both edge sets of Fusion's one fillet arrive as fillet steps.
      const fillets = useStore
        .getState()
        .history.filter(
          (h) =>
            h.instruction?.patches?.regenerator?.kind === "chamfer" &&
            h.instruction.patches.regenerator.segments > 1,
        );
      expect(fillets.length).toBe(2);
      const fusionMm3 = fusion.volume * 1000;
      expect(
        Math.abs(volume - fusionMm3) / fusionMm3,
        `ours ${volume.toFixed(3)} mm3, Fusion ${fusionMm3.toFixed(3)} mm3`,
      ).toBeLessThan(1e-3);
      // Fusion's box is in its own Z-up world, cm.
      const fl = fusion.min.map((v) => v * 10);
      const fh = fusion.max.map((v) => v * 10);
      lo.forEach((v, k) => expect(v, `min ${k}`).toBeCloseTo(fl[k], 1));
      hi.forEach((v, k) => expect(v, `max ${k}`).toBeCloseTo(fh[k], 1));
    },
    120000,
  );

  // The cookie cutter is one segment patterned round Z, then cut and joined
  // across every copy; before patterns were imported only the segment came
  // across.  Measured against what Fusion reported for its one
  // body, read from the dump.
  const cookie = sampleDump("Cookie Cutter v4-probe.json");
  it.skipIf(!fs.existsSync(cookie))(
    "rebuilds the cookie cutter's pattern to Fusion's volume",
    async () => {
      useStore.getState().newDocument();
      const probe = JSON.parse(fs.readFileSync(cookie, "utf8"));
      const result = await executeFusionPlan(planFromProbe(probe));
      expect(result.ok, result.notes.join("\n")).toBe(true);
      expect(result.notes.join("\n")).not.toMatch(/not imported yet/);
      const fusion = probe.bodies[0];
      const shown = useStore
        .getState()
        .items.filter((i) => i.type !== "sketch" && i.visible !== false);
      expect(shown.map((i) => i.name)).toEqual([fusion.name]);
      const exact =
        Math.abs(
          occAddon.shapeVolume(
            buildItemShapeLocal(
              shown[0],
              useStore.getState().items,
              activePrecision(),
            ),
            1e-6,
          ),
        ) * 1000;
      const fusionMm3 = fusion.volume * 1000;
      expect(
        Math.abs(exact - fusionMm3) / fusionMm3,
        `ours ${exact.toFixed(3)} mm3, Fusion ${fusionMm3.toFixed(3)} mm3`,
      ).toBeLessThan(1e-6);
      // Off the mesh, whose chords stop short of the outer circle.
      const { lo, hi } = measure(shown[0]);
      lo.forEach((v, k) =>
        expect(v, `min ${k}`).toBeCloseTo(fusion.min[k] * 10, 1),
      );
      hi.forEach((v, k) =>
        expect(v, `max ${k}`).toBeCloseTo(fusion.max[k] * 10, 1),
      );
    },
    120000,
  );

  // The medal's rim fillet failed in OCC with a walking failure along an
  // edge of a periodic face spanning more than a full turn; the fillet now
  // retries on a copy with its closed faces split.  Every step the importer
  // supports builds, to the end (the lettering needs a version 5 dump).
  const medal = sampleDump("Batchelor Commodore Medal v5-probe.json");
  it.skipIf(!fs.existsSync(medal))(
    "rebuilds the medal through all of its fillets",
    async () => {
      useStore.getState().newDocument();
      const probe = JSON.parse(fs.readFileSync(medal, "utf8"));
      const result = await executeFusionPlan(planFromProbe(probe));
      expect(result.ok, result.notes.join("\n")).toBe(true);
      const steps = new Set(result.built.map((b) => b.step));
      for (const name of ["Fillet1", "Fillet3", "Fillet4"])
        expect(steps.has(name), `built: ${[...steps]}`).toBe(true);
      // Extrude4 makes the spindle and the middle ring; the ring is never
      // changed again, so it keeps Fusion's volume under its own name.
      const fusionRing = probe.bodies.find((b) => b.name === "Middle Ring");
      const ring = useStore
        .getState()
        .items.find((i) => i.name === "Middle Ring" && i.visible !== false);
      const ringMm3 =
        Math.abs(
          occAddon.shapeVolume(
            buildItemShapeLocal(
              ring,
              useStore.getState().items,
              activePrecision(),
            ),
          ),
        ) * 1000;
      expect(ringMm3, "Middle Ring, mm3").toBeCloseTo(
        fusionRing.volume * 1000,
        1,
      );
      // The outer ring carries all three fillets.  It was 5.6 mm3 too heavy:
      // Fillet3's rim, the edge it was for, came out sharp.  The union had
      // left the rim's face going more than a full turn round its cylinder,
      // the fillet failed, and a retry built the hook's edges without the
      // rim -- passed off as the whole fillet.  Now everything but one short
      // arc in the hook's hole is built (OCC can't join its fillet to the
      // hole arc's), and the alert says so.
      const items = useStore.getState().items;
      const outer = items.find(
        (i) => i.name === "Outer Ring" && i.visible !== false,
      );
      const outerMm3 =
        occAddon.shapeVolume(
          buildItemShapeLocal(outer, items, activePrecision()),
          1e-7,
        ) * 1000;
      const fusionOuter =
        probe.bodies.find((b) => b.name === "Outer Ring").volume * 1000;
      expect(
        Math.abs(outerMm3 - fusionOuter),
        `Outer Ring ${outerMm3} mm3, Fusion ${fusionOuter}`,
      ).toBeLessThan(1);
      expect(result.notes).toContainEqual(
        expect.stringMatching(/^Fillet3: 5 of its 6 edges have the fillet/),
      );
    },
    300000,
  );

  // The stand's right half is held symmetric to its left in Fusion, and
  // `d5` sets the left half of the slot from ItemWidth.  With the right half
  // a mirror copy, a wider item widens the slot on both sides of the centre
  // line; before, the left half stretched over the right and nothing widened.
  it.skipIf(!fs.existsSync(stand))(
    "widens the stand's slot on both sides when ItemWidth grows",
    async () => {
      useStore.getState().newDocument();
      const probe = JSON.parse(fs.readFileSync(stand, "utf8"));
      const result = await executeFusionPlan(planFromProbe(probe));
      expect(result.ok, result.notes.join("\n")).toBe(true);
      const before = measure(
        useStore.getState().items.find((i) => i.name === "Stand"),
      );
      const vars = useStore.getState().variables;
      useStore
        .getState()
        .setVariables(
          vars.map((v) =>
            v.name === "ItemWidth" ? { ...v, formula: "31.1" } : v,
          ),
        );
      await recalculateTimeline();
      const sketch = useStore
        .getState()
        .items.find((i) => i.name === "Sketch1");
      const mirrors = sketch.constraints.filter((c) => c.type === "mirror");
      expect(mirrors.length, "mirror copies").toBeGreaterThan(0);
      // Every copy is still its original's reflection, and the slot walls
      // (the two vertical lines below the top) are 10 mm further apart.
      const walls = sketch.shapes
        .filter(
          (s) =>
            s.type === "line" &&
            !s.dashed &&
            Math.abs(s.x1 - s.x2) < 1e-5 && // solver noise, ~1e-6 once mirrored
            Math.min(s.y1, s.y2) < -1,
        )
        .map((s) => s.x1)
        .sort((a, b) => a - b);
      expect(walls.length, `walls ${walls}`).toBe(2);
      expect((walls[1] - walls[0]) * 10, "slot width").toBeCloseTo(
        21.7 + 10,
        3,
      );
      const after = measure(
        useStore.getState().items.find((i) => i.name === "Stand"),
      );
      const width = (m) => m.hi[0] - m.lo[0];
      expect(width(after) - width(before), "stand width").toBeCloseTo(10, 2);
    },
    120000,
  );
});

describe("the orders a fillet's edge sets are tried in", () => {
  const set = (name, size) => ({ name, size, edges: [name], faces: [] });
  const names = (sets) =>
    bevelOrders(sets).map((o) => o.map((s) => s.edges.join("+")).join(" "));

  it("tries Fusion's, then one fillet per radius from the largest, then Fusion's backwards", () => {
    expect(names([set("a", 1), set("b", 2), set("c", 1)])).toEqual([
      "a b c",
      "b a+c",
      "c b a",
    ]);
  });

  it("tries no order twice", () => {
    expect(names([set("a", 2), set("b", 1)])).toEqual(["a b", "b a"]);
  });
});

describe("bevel chains", () => {
  // A slot's end -- two lines running smoothly into a half circle -- and a
  // straight edge meeting both lines at right angles: OCC builds the slot's
  // edges as one contour and has to make a corner where the straight edge
  // meets it, which is where it can fail.
  const edges = [
    {
      curve: "Line3D",
      ends: [
        [-1, 0, 0],
        [1, 0, 0],
      ],
    },
    {
      curve: "Line3D",
      ends: [
        [1, 0, 0],
        [1, 2, 0],
      ],
    },
    {
      curve: "Arc3D",
      ends: [
        [1, 2, 0],
        [-1, 2, 0],
      ],
      mid: [0, 3, 0],
    },
    {
      curve: "Line3D",
      ends: [
        [-1, 2, 0],
        [-1, 0, 0],
      ],
    },
  ];

  it("chains edges that run on into each other, not ones meeting at an angle", () => {
    expect(edgeChains(edges)).toEqual([[0], [1, 2, 3]]);
  });

  // OCC builds each chain alone but not two that meet at a corner: the
  // fallback keeps every chain it can add, in order, and names the rest.
  it("keeps every chain OCC will build alongside the others", async () => {
    const step = {
      edges: [
        ...edges,
        {
          curve: "Line3D",
          ends: [
            [5, 5, 0],
            [6, 5, 0],
          ],
        },
        {
          curve: "Line3D",
          ends: [
            [8, 8, 0],
            [9, 8, 0],
          ],
        },
      ],
    };
    const subGeo = { edges: step.edges.map((_, k) => ({ k })), faces: [] };
    const run = async (_fullRound, picked) => {
      const ks = new Set(picked.edges.map((e) => e.k));
      if (ks.has(0) && ks.has(1)) throw new Error("corner");
      return { built: [...ks] };
    };
    const got = await partialBevel(step, subGeo, run);
    expect(got.picked.edges.map((e) => e.k)).toEqual([0, 4, 5]);
    expect(got.left).toEqual([1, 2, 3]);
  });
});

// A body and a sketch of rectangles embossed onto one of its faces, in the
// probe's shape.  `rects` are [x0, y0, x1, y1] in the sketch's own frame
// (cm); `transform` places the sketch.
function embossProbe({
  body,
  transform,
  rects,
  face,
  faces = [face],
  depth = 0.1,
  moved,
}) {
  const rectLines = ([x0, y0, x1, y1]) => [
    line(`${x0},${y0}`, `${x1},${y0}`),
    line(`${x1},${y0}`, `${x1},${y1}`),
    line(`${x1},${y1}`, `${x0},${y1}`),
    line(`${x0},${y1}`, `${x0},${y0}`),
  ];
  const probe = body();
  probe.version = 16;
  probe.timeline.push(
    {
      name: "Marks",
      entityType: "adsk::fusion::Sketch",
      entity: {
        name: "Marks",
        transform,
        curves: rects.flatMap(rectLines),
        constraints: [],
        dimensions: [],
      },
    },
    {
      name: "Emboss1",
      entityType: "adsk::fusion::EmbossFeature",
      entity: {
        name: "Emboss1",
        bodies: {
          items: [{ type: "adsk::fusion::BRepBody", name: "Plate" }],
        },
        depth: { expression: `${depth * 10} mm`, value: depth },
        horizontalDistance: { value: moved ?? 0 },
        verticalDistance: { value: 0 },
        rotationAngle: { value: 0 },
        profiles: rects.map(([x0, y0, x1, y1]) => ({
          type: "adsk::fusion::Profile",
          sketch: "Marks",
          area: (x1 - x0) * (y1 - y0),
          centroid: [(x0 + x1) / 2, (y0 + y1) / 2, 0],
          loops: 1,
        })),
      },
      inputs: {
        inputFaces: faces.map((f) => ({
          type: "adsk::fusion::BRepFace",
          ...f,
        })),
      },
    },
  );
  return probe;
}

// The tops of the reliefs: every point of the body's mesh further out than
// `out` says, in mm in the user's frame.
function reliefTops(out) {
  const plate = useStore
    .getState()
    .items.find(
      (i) => i.name === "Plate" && i.type !== "sketch" && i.visible !== false,
    );
  const tops = [];
  const { volume } = measure(plate, (p) => {
    if (out(p)) tops.push(p);
    return p;
  });
  return { volume, tops };
}

describe("a Fusion emboss", () => {
  // A 20 x 20 x 5 mm plate, its top at z = 5 mm.
  const square = () =>
    plateProbe(
      [
        line("0,0", "2,0"),
        line("2,0", "2,2"),
        line("2,2", "0,2"),
        line("0,2", "0,0"),
      ],
      4,
      [1, 1, 0],
    );

  it("raises its profiles where they project onto a flat face, from a sketch facing into the body", async () => {
    // The sketch lies on the plate's bottom facing down, its y axis turned
    // over: drawn from below, a profile seen on the top is mirrored, and an
    // emboss that took the sketch's frame as the face's would put the two
    // rectangles in each other's places.
    const plan = planFromProbe(
      embossProbe({
        body: square,
        transform: [1, 0, 0, 0, 0, -1, 0, 0, 0, 0, -1, 0, 0, 0, 0, 1],
        rects: [
          [0.2, -0.4, 0.6, -0.2],
          [1.0, -1.6, 1.8, -1.2],
        ],
        face: { surface: "Plane", point: [1, 1, 0.5], normal: [0, 0, 1] },
      }),
    );
    expect(plan.steps.map((s) => s.kind)).toEqual([
      "sketch",
      "extrude",
      "sketch",
      "emboss",
    ]);
    useStore.getState().newDocument();
    const result = await executeFusionPlan(plan);
    expect(result.failed, result.notes.join("\n")).toEqual([]);
    const { volume, tops } = reliefTops((p) => p[2] > 5.5);
    // 8 and 32 mm2 raised 1 mm.
    expect(volume).toBeCloseTo(2040, 1);
    const inRect = ([x0, y0, x1, y1]) =>
      tops.filter(
        (p) =>
          p[0] > x0 - 1e-3 &&
          p[0] < x1 + 1e-3 &&
          p[1] > y0 - 1e-3 &&
          p[1] < y1 + 1e-3,
      );
    const a = inRect([2, 2, 6, 4]);
    const b = inRect([10, 12, 18, 16]);
    expect(
      a.length + b.length,
      `relief tops outside the two rectangles: ${JSON.stringify(tops.filter((p) => !a.includes(p) && !b.includes(p)).slice(0, 4))}`,
    ).toBe(tops.length);
    const span = (pts, k) => [
      Math.min(...pts.map((p) => p[k])),
      Math.max(...pts.map((p) => p[k])),
    ];
    expect([...span(a, 0), ...span(a, 1)].map((v) => +v.toFixed(3))).toEqual([
      2, 6, 2, 4,
    ]);
    expect([...span(b, 0), ...span(b, 1)].map((v) => +v.toFixed(3))).toEqual([
      10, 18, 12, 16,
    ]);
  });

  it("wraps its profiles round a cylinder, keeping their distance apart along it", async () => {
    // A drum of radius 10 mm, 10 mm tall, and two 2 x 2 mm squares 6 mm
    // apart on a plane 5 mm off its side.  Wrapped, their centres are
    // 6 / 10 rad apart round the drum (34.38 degrees); projected straight
    // across onto it they would be 36.87 degrees apart.
    const drum = () => {
      const probe = plateProbe(
        [
          {
            type: "adsk::fusion::SketchCircle",
            token: "c1",
            construction: false,
            center: { token: "p0", xyz: [0, 0, 0] },
            radius: 1,
          },
        ],
        Math.PI,
        [0, 0, 0],
      );
      probe.timeline[1].entity.extentOne.distance = {
        expression: "10 mm",
        value: 1,
      };
      return probe;
    };
    const plan = planFromProbe(
      embossProbe({
        body: drum,
        transform: [1, 0, 0, 0, 0, 0, -1, -1.5, 0, 1, 0, 0, 0, 0, 0, 1],
        rects: [
          [-0.1, 0.4, 0.1, 0.6],
          [0.5, 0.4, 0.7, 0.6],
        ],
        face: { surface: "Cylinder", point: [0, -1, 0.5], normal: [0, -1, 0] },
        depth: 0.05,
      }),
    );
    useStore.getState().newDocument();
    const result = await executeFusionPlan(plan);
    expect(result.failed, result.notes.join("\n")).toEqual([]);
    const { tops } = reliefTops((p) => Math.hypot(p[0], p[1]) > 10.25);
    const deg = (p) => (Math.atan2(p[1], p[0]) * 180) / Math.PI;
    const angles = tops.map(deg);
    const mid = (lo, hi) => {
      const a = angles.filter((x) => x > lo && x < hi);
      return (Math.min(...a) + Math.max(...a)) / 2;
    };
    // Split either side of where the squares' middle projects: x = 3 mm.
    const split = deg([3, -Math.sqrt(100 - 9)]);
    const a = mid(-180, split);
    const b = mid(split, 0);
    expect(
      b - a,
      `centres at ${a.toFixed(2)} and ${b.toFixed(2)} degrees`,
    ).toBeCloseTo(34.38, 0);
    expect(a, "the first square's centre").toBeCloseTo(split - 17.19, 0);
  });

  it("wraps on past the faces it was given, round the wall beside them", async () => {
    // A drum of radius 10 mm with flats 8 mm either side of its axis, and
    // three 2 mm squares 10 mm apart facing the lower flat.  Fusion is given
    // that flat and the curve to its right, and wraps the left square onto
    // the curve on the left all the same: 4 mm round it from the flat's
    // end, 0.4 rad (22.92 degrees).  Stopped at the faces it was given, the
    // square was crushed flat onto the corner.  A boss on top makes the drum
    // a combined body, whose wall has no one sketch outline to wrap round.
    const arc = (a, b) => ({
      type: "adsk::fusion::SketchArc",
      token: `a${a}-${b}`,
      construction: false,
      center: { token: "o", xyz: [0, 0, 0] },
      start: { token: `p${a}`, xyz: [...a.split(",").map(Number), 0] },
      end: { token: `p${b}`, xyz: [...b.split(",").map(Number), 0] },
      radius: 1,
    });
    const drum = () => {
      const probe = plateProbe(
        [
          line("-0.6,-0.8", "0.6,-0.8"),
          arc("0.6,-0.8", "0.6,0.8"),
          line("0.6,0.8", "-0.6,0.8"),
          arc("-0.6,0.8", "-0.6,-0.8"),
        ],
        Math.PI - 2 * (Math.acos(0.8) - 0.48),
        [0, 0, 0],
      );
      const extrude = probe.timeline[1].entity;
      extrude.extentOne.distance = { expression: "10 mm", value: 1 };
      probe.timeline.push(
        {
          name: "Top",
          entityType: "adsk::fusion::Sketch",
          entity: {
            name: "Top",
            transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 1, 0, 0, 0, 1],
            curves: [
              line("-0.2,-0.2", "0.2,-0.2"),
              line("0.2,-0.2", "0.2,0.2"),
              line("0.2,0.2", "-0.2,0.2"),
              line("-0.2,0.2", "-0.2,-0.2"),
            ],
            constraints: [],
            dimensions: [],
          },
        },
        {
          name: "Boss",
          entityType: "adsk::fusion::ExtrudeFeature",
          entity: {
            ...extrude,
            operation: 0,
            extentOne: {
              ...extrude.extentOne,
              distance: { expression: "2 mm", value: 0.2 },
            },
            profile: {
              items: [
                {
                  type: "adsk::fusion::Profile",
                  sketch: "Top",
                  area: 0.16,
                  centroid: [0, 0, 0],
                },
              ],
            },
          },
        },
      );
      return probe;
    };
    const plan = planFromProbe(
      embossProbe({
        body: drum,
        transform: [1, 0, 0, 0, 0, 0, -1, -1.5, 0, 1, 0, 0, 0, 0, 0, 1],
        rects: [
          [-1.1, 0.4, -0.9, 0.6],
          [-0.1, 0.4, 0.1, 0.6],
          [0.9, 0.4, 1.1, 0.6],
        ],
        faces: [
          { surface: "Plane", point: [0, -0.8, 0.5], normal: [0, -1, 0] },
          {
            surface: "Cylinder",
            point: [Math.sqrt(0.75), -0.5, 0.5],
            normal: [Math.sqrt(0.75), -0.5, 0],
          },
        ],
        depth: 0.05,
      }),
    );
    useStore.getState().newDocument();
    const result = await executeFusionPlan(plan);
    expect(result.failed, result.notes.join("\n")).toEqual([]);
    const { tops } = reliefTops(
      (p) => Math.hypot(p[0], p[1]) > 10.25 || p[1] < -8.25,
    );
    const deg = (p) => (Math.atan2(p[1], p[0]) * 180) / Math.PI;
    const centre = (pts) => {
      const a = pts.map(deg);
      return (Math.min(...a) + Math.max(...a)) / 2;
    };
    const left = tops.filter((p) => p[0] < -6);
    const flat = tops.filter((p) => Math.abs(p[0]) < 6);
    const right = tops.filter((p) => p[0] > 6);
    expect(centre(left), "the left square's centre, in degrees").toBeCloseTo(
      deg([-6, -8]) - 22.92,
      1,
    );
    expect(centre(right), "the right square's centre").toBeCloseTo(
      deg([6, -8]) + 22.92,
      1,
    );
    // The middle one stands square on the flat, 0.5 mm proud of it.
    const xs = flat.map((p) => p[0]);
    expect(
      [Math.min(...xs), Math.max(...xs), ...flat.map((p) => p[1])].map(
        (v) => +v.toFixed(3),
      ),
    ).toEqual([-1, 1, ...flat.map(() => -8.5)]);
  });

  it("leaves out an emboss of a text it couldn't place, and goes on with the body", async () => {
    // The emboss of a text whose font isn't here is left out, as an
    // extrude of nothing but that text is.  Failing it stopped the body: a
    // chamfer jig whose "120" has no font lost its eleven later steps.
    const text = {
      type: "adsk::fusion::SketchText",
      entityToken: "words",
      text: "OK",
      fontName: "No Such Font",
      height: 0.3,
      angle: 0,
      position: { array: [0.5, 0.8, 0] },
      isHorizontalFlip: false,
      isVerticalFlip: false,
    };
    const probe = square();
    probe.version = 16;
    const box = {
      minPoint: { array: [0.5, 0.8, 0] },
      maxPoint: { array: [1.3, 1.1, 0] },
    };
    probe.timeline.push(
      {
        name: "Words",
        entityType: "adsk::fusion::Sketch",
        entity: {
          name: "Words",
          transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0.5, 0, 0, 0, 1],
          curves: [],
          constraints: [],
          dimensions: [],
          texts: [
            { ...text, boundingBox: { type: "adsk::core::BoundingBox3D" } },
          ],
        },
      },
      {
        name: "Emboss1",
        entityType: "adsk::fusion::EmbossFeature",
        entity: {
          name: "Emboss1",
          bodies: {
            items: [{ type: "adsk::fusion::BRepBody", name: "Plate" }],
          },
          depth: { expression: "1 mm", value: 0.1 },
          horizontalDistance: { value: 0 },
          verticalDistance: { value: 0 },
          rotationAngle: { value: 0 },
          profiles: [{ ...text, boundingBox: box }],
        },
        inputs: {
          inputFaces: [
            {
              type: "adsk::fusion::BRepFace",
              surface: "Plane",
              point: [1, 1, 0.5],
              normal: [0, 0, 1],
            },
          ],
        },
      },
      {
        name: "Grow",
        entityType: "adsk::fusion::ExtrudeFeature",
        entity: { ...probe.timeline[1].entity, operation: 0 },
      },
    );
    const plan = planFromProbe(probe);
    expect(plan.steps.map((s) => s.kind)).toContain("emboss");
    useStore.getState().newDocument();
    const result = await executeFusionPlan(plan);
    expect(result.failed, result.notes.join("\n")).toEqual([]);
    expect(result.notes).toContain(
      "Emboss1: not built, because its text wasn't placed",
    );
    expect(result.built.map((b) => b.step)).toContain("Grow");
  });

  it("leaves out an emboss Fusion's manipulator moved, and one an older probe wrote", () => {
    const moved = planFromProbe(
      embossProbe({
        body: square,
        transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0.6, 0, 0, 0, 1],
        rects: [[0.2, 0.2, 0.6, 0.4]],
        face: { surface: "Plane", point: [1, 1, 0.5], normal: [0, 0, 1] },
        moved: 0.3,
      }),
    );
    expect(moved.steps.map((s) => s.kind)).not.toContain("emboss");
    expect(moved.report.join("\n")).toMatch(
      /Emboss1: not imported yet, because it moves its profiles along the faces \(horizontalDistance\)/,
    );
    const probe = embossProbe({
      body: square,
      transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0.6, 0, 0, 0, 1],
      rects: [[0.2, 0.2, 0.6, 0.4]],
      face: { surface: "Plane", point: [1, 1, 0.5], normal: [0, 0, 1] },
    });
    delete probe.timeline.at(-1).entity.profiles;
    const old = planFromProbe(probe);
    expect(old.report.join("\n")).toMatch(
      /Emboss1: not imported yet, because the dump doesn't say which profiles it embosses/,
    );
  });
});
