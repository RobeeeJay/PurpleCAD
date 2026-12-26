// Fusion's Split of a body by a plane, and its Remove of a body, as
// PurpleCAD's plane-cut Split and a delete.  Both were left out, so a part
// cut in two kept the piece Fusion threw away: a drum stick holder's stick
// came out 1.8 cm3 over, and a fillet on it then missed its edge.
import { describe, it, expect, beforeAll } from "vitest";
import { ensureOcc } from "../../occ/init.js";
import { useStore } from "../../../store";
import { planFromProbe } from "../plan.js";
import { executeFusionPlan } from "../execute.js";
import { splitBody } from "../separate.js";
import { recalculateTimeline } from "../../regenerateOrchestrator.js";
import { buildItemShapeLocal } from "../../occOps.js";
import { activePrecision } from "../../resolution.js";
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
const body = (name) => ({ type: "adsk::fusion::BRepBody", name });

// In cm, Z up: a 3 x 1 x 1 block from x = 0 to 3, then `more`.
function blockProbe(more) {
  return {
    format: "purplecad-fusion-probe",
    version: 5,
    upPreference: "Z",
    userParameters: [],
    timeline: [
      {
        name: "Base",
        entityType: "adsk::fusion::Sketch",
        entity: {
          name: "Base",
          transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
          curves: [
            line(0, 0, 3, 0),
            line(3, 0, 3, 1),
            line(3, 1, 0, 1),
            line(0, 1, 0, 0),
          ],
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
            distance: { expression: "10 mm", value: 1 },
          },
          taperAngleOne: { value: 0 },
          profile: {
            items: [
              {
                type: "adsk::fusion::Profile",
                sketch: "Base",
                area: 3,
                centroid: [1.5, 0.5, 0],
              },
            ],
          },
          bodies: { items: [body("Block")] },
          startExtent: { type: "adsk::fusion::ProfilePlaneStartDefinition" },
        },
      },
      ...more,
    ],
  };
}

const split = (tool) => ({
  name: "Split1",
  entityType: "adsk::fusion::SplitBodyFeature",
  entity: {
    type: "adsk::fusion::SplitBodyFeature",
    bodies: { items: [body("Block"), body("Block (1)")] },
    isSplittingToolExtended: true,
  },
  inputs: { splitBodies: { items: [body("Block")] }, splittingTool: tool },
});
// A flat face through `point` facing `normal`; by default on x = 1, facing
// `nx` along X.
const face = (nx, point = [1, 0.5, 0.5], normal = [nx, 0, 0]) => ({
  type: "adsk::fusion::BRepFace",
  surface: "Plane",
  point,
  normal,
});
// A sketch at height `z` holding the rectangle x0..x1 by 0..1, and an
// extrude of it by `cm` with Fusion's operation code (0 join, 1 cut).
const rect = (name, z, x0, x1) => ({
  name,
  entityType: "adsk::fusion::Sketch",
  entity: {
    name,
    transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, z, 0, 0, 0, 1],
    curves: [
      line(x0, 0, x1, 0),
      line(x1, 0, x1, 1),
      line(x1, 1, x0, 1),
      line(x0, 1, x0, 0),
    ],
    constraints: [],
    dimensions: [],
  },
});
const extrude = (name, operation, sketch, x0, x1, cm, made, participants) => ({
  name,
  entityType: "adsk::fusion::ExtrudeFeature",
  entity: {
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
        {
          type: "adsk::fusion::Profile",
          sketch,
          area: x1 - x0,
          centroid: [(x0 + x1) / 2, 0.5, 0],
        },
      ],
    },
    bodies: { items: made.map(body) },
    participantBodies: participants.map(body),
    startExtent: { type: "adsk::fusion::ProfilePlaneStartDefinition" },
  },
});
const remove = (name) => ({
  name: `RemoveBody-${name}`,
  entityType: "adsk::fusion::RemoveFeature",
  entity: { type: "adsk::fusion::RemoveFeature" },
  inputs: { itemToRemove: body(name) },
});

// Each shown body's exact volume, in cm3, by name.
function volumes() {
  const items = useStore.getState().items;
  return Object.fromEntries(
    items
      .filter((i) => i.type !== "sketch" && i.visible !== false)
      .map((i) => [
        i.name,
        Math.abs(
          occ.shapeVolume(
            buildItemShapeLocal(i, items, activePrecision()),
            1e-9,
          ),
        ),
      ]),
  );
}

describe("a Fusion split by a plane", () => {
  it("keeps the body's name on the side its face's normal points away from", async () => {
    useStore.getState().newDocument();
    const result = await executeFusionPlan(
      planFromProbe(blockProbe([split(face(1))])),
    );
    expect(result.ok, result.notes.join("\n")).toBe(true);
    const v = volumes();
    expect(Object.keys(v).sort(), JSON.stringify(v)).toEqual([
      "Block",
      "Block (1)",
    ]);
    expect(v.Block, JSON.stringify(v)).toBeCloseTo(1, 9);
    expect(v["Block (1)"], JSON.stringify(v)).toBeCloseTo(2, 9);
  }, 60000);

  it("follows the normal: facing the other way, the name keeps the far side", async () => {
    useStore.getState().newDocument();
    const result = await executeFusionPlan(
      planFromProbe(blockProbe([split(face(-1))])),
    );
    expect(result.ok, result.notes.join("\n")).toBe(true);
    const v = volumes();
    expect(v.Block, JSON.stringify(v)).toBeCloseTo(2, 9);
    expect(v["Block (1)"], JSON.stringify(v)).toBeCloseTo(1, 9);
  }, 60000);

  // Every component of the normal counts here, in Fusion's frame and the
  // scene's: x + y + z < 1 leaves a corner of 1/6 cm3, and a sign slipped on
  // any one axis cuts off something else.
  it("cuts along a slanted face, its corner keeping the name", async () => {
    useStore.getState().newDocument();
    const result = await executeFusionPlan(
      planFromProbe(blockProbe([split(face(0, [1, 0, 0], [1, 1, 1]))])),
    );
    expect(result.ok, result.notes.join("\n")).toBe(true);
    const v = volumes();
    expect(v.Block, JSON.stringify(v)).toBeCloseTo(1 / 6, 9);
    expect(v["Block (1)"], JSON.stringify(v)).toBeCloseTo(3 - 1 / 6, 9);
  }, 60000);

  const slotted = (made, more = []) =>
    blockProbe([
      rect("Slot", 1, 1, 2),
      extrude("Extrude2", 1, "Slot", 1, 2, -1, made, ["Block"]),
      rect("Cap", 1, 0, 1),
      extrude("Extrude3", 0, "Cap", 0, 1, 1, ["Block"], ["Block"]),
      remove("Body3"),
      ...more,
    ]);

  // A cut through the middle leaves two lumps Fusion names Block and Body3.
  // They used to stay one body here, so removing Body3 had to leave it in.
  it("removes a lump a cut left, after a join onto the other", async () => {
    useStore.getState().newDocument();
    const result = await executeFusionPlan(
      planFromProbe(slotted(["Block", "Body3"])),
    );
    expect(result.ok, result.notes.join("\n")).toBe(true);
    // The other lump and the cap: 1 + 1.
    expect(volumes(), result.notes.join("\n")).toEqual({
      Block: expect.closeTo(2, 9),
    });
    await recalculateTimeline(true);
    expect(volumes(), "after a full recalculation").toEqual({
      Block: expect.closeTo(2, 9),
    });
  }, 60000);

  // With more names than lumps nothing says which lump goes without one, so
  // they stay one body.  A join then replaces Block's item, and Body3 used to
  // stay on the item the join consumed: its Remove deleted that, and the
  // join, rebuilt without its host, left Block as the cap alone.
  it("leaves in a removed lump that is one body with another, after a join replaced it", async () => {
    useStore.getState().newDocument();
    const result = await executeFusionPlan(
      planFromProbe(slotted(["Block", "Body3", "Body4"])),
    );
    expect(result.ok, result.notes.join("\n")).toBe(true);
    const note = result.notes.find((n) => n.startsWith("RemoveBody-Body3"));
    expect(note, result.notes.join("\n")).toMatch(/one body here with Block/);
    // Both lumps and the cap: 1 + 1 + 1.
    expect(volumes(), "after the import").toEqual({
      Block: expect.closeTo(3, 9),
    });
  }, 60000);

  // A Combine's cut leaves lumps too: 13 in the sample designs did, and each
  // was replaced with Fusion's finished bodies, which follow no variable.
  it("gives each lump a Combine's cut leaves the name Fusion gave it", async () => {
    useStore.getState().newDocument();
    const probe = blockProbe([
      rect("Slot", 0, 0.5, 1),
      extrude("Extrude2", 3, "Slot", 0.5, 1, 1, ["Cutter"], []),
      {
        name: "Combine1",
        entityType: "adsk::fusion::CombineFeature",
        entity: {
          operation: 1,
          isKeepToolBodies: true,
          isNewComponent: false,
          bodies: { items: ["Block", "Long", "Cutter"].map(body) },
        },
        inputs: {
          targetBody: body("Block"),
          toolBodies: { items: [body("Cutter")] },
        },
      },
    ]);
    const plan = planFromProbe(probe);
    // Fusion's volumes just after the step, as version 20 of the probe has.
    plan.measured.set(plan.entries.at(-1), [
      { name: "Block", volume: 0.5 },
      { name: "Long", volume: 2 },
      { name: "Cutter", volume: 0.5 },
    ]);
    const result = await executeFusionPlan(plan);
    expect(result.ok, result.notes.join("\n")).toBe(true);
    const want = {
      Block: expect.closeTo(0.5, 9),
      Long: expect.closeTo(2, 9),
      Cutter: expect.closeTo(0.5, 9),
    };
    expect(volumes(), result.notes.join("\n")).toEqual(want);
    await recalculateTimeline(true);
    expect(volumes(), "after a full recalculation").toEqual(want);
  }, 60000);

  it("cuts a body into three where the plane leaves one side in two lumps", async () => {
    useStore.getState().newDocument();
    // A slot half way down, then a cut level with its floor.
    const three = split(face(0, [1.5, 0.5, 0.5], [0, 0, 1]));
    three.entity.bodies = { items: ["Block", "Short", "Tall"].map(body) };
    const plan = planFromProbe(
      blockProbe([
        rect("Slot", 1, 0.5, 1),
        extrude("Extrude2", 1, "Slot", 0.5, 1, -0.5, ["Block"], ["Block"]),
        three,
      ]),
    );
    plan.measured.set(plan.entries.at(-1), [
      { name: "Block", volume: 1.5 },
      { name: "Short", volume: 0.25 },
      { name: "Tall", volume: 1 },
    ]);
    const result = await executeFusionPlan(plan);
    expect(result.ok, result.notes.join("\n")).toBe(true);
    expect(volumes(), result.notes.join("\n")).toEqual({
      Block: expect.closeTo(1.5, 9),
      Short: expect.closeTo(0.25, 9),
      Tall: expect.closeTo(1, 9),
    });
  }, 60000);

  // Block is 0..3 long and Bar 0.5..2.5, above it; Cube only touches x = 1.
  const stacked = (more) =>
    blockProbe([
      rect("Bar", 2, 0.5, 2.5),
      extrude("Extrude2", 3, "Bar", 0.5, 2.5, 1, ["Bar"], []),
      rect("Cube", 4, 1, 2),
      extrude("Extrude3", 3, "Cube", 1, 2, 1, ["Cube"], []),
      more,
    ]);

  // Fusion gives the new pieces' names in one list, so their sizes say whose
  // each is.  A step on several bodies used to be taken from Fusion's result,
  // which follows no variable.
  it("splits several bodies with one plane, leaving one it only touches", async () => {
    useStore.getState().newDocument();
    const both = split(face(1));
    both.entity.bodies = {
      items: ["Block", "Bar", "Cube", "Bar end", "Block end"].map(body),
    };
    both.inputs.splitBodies = { items: ["Block", "Bar", "Cube"].map(body) };
    const plan = planFromProbe(stacked(both));
    plan.measured.set(plan.entries.at(-1), [
      { name: "Block", volume: 1 },
      { name: "Bar", volume: 0.5 },
      { name: "Cube", volume: 1 },
      { name: "Bar end", volume: 1.5 },
      { name: "Block end", volume: 2 },
    ]);
    const result = await executeFusionPlan(plan);
    expect(result.ok, result.notes.join("\n")).toBe(true);
    const want = {
      Block: expect.closeTo(1, 9),
      Bar: expect.closeTo(0.5, 9),
      Cube: expect.closeTo(1, 9),
      "Bar end": expect.closeTo(1.5, 9),
      "Block end": expect.closeTo(2, 9),
    };
    expect(volumes(), result.notes.join("\n")).toEqual(want);
    await recalculateTimeline(true);
    expect(volumes(), "after a full recalculation").toEqual(want);
  }, 60000);

  // A primitive in the document is only its measurements, with no mesh to take
  // a box from: a cylinder split along its middle was passed over as missed.
  it("splits a primitive that hasn't been drawn", async () => {
    useStore.getState().newDocument();
    const cube = (id, name, x) =>
      useStore.getState().addItem({
        id,
        name,
        type: "cube",
        children: [],
        parentId: null,
        dimensions: { width: 1, height: 1, depth: 1 },
        position: { x, y: 0, z: 0 },
        rotation: { x: 0, y: 0, z: 0 },
        scale: { x: 1, y: 1, z: 1 },
      });
    cube(1, "Cut", 0);
    cube(2, "Clear", 3);
    const bodies = new Map([
      ["Cut", 1],
      ["Clear", 2],
    ]);
    const step = {
      name: "Split1",
      bodyName: "Cut",
      bodyNames: ["Cut", "Clear"],
      newNames: ["Off"],
      point: [0.25, 0, 0],
      normal: [1, 0, 0],
    };
    const out = await splitBody(
      step,
      bodies,
      { volumes: {}, centres: {} },
      (n) => n,
    );
    expect(out.map(([n]) => n)).toEqual(["Cut", "Off"]);
    expect(volumes()).toEqual({
      Cut: expect.closeTo(0.75, 9),
      Off: expect.closeTo(0.25, 9),
      Clear: expect.closeTo(1, 9),
    });
  }, 60000);

  const offset = (faces) => ({
    name: "OffsetFaces1",
    entityType: "adsk::fusion::OffsetFacesFeature",
    entity: { bodies: { items: ["Bar", "Block"].map(body) } },
    inputs: {
      inputFaces: faces,
      distance: { value: 0.1, expression: "1 mm" },
    },
  });

  it("offsets faces of several bodies, each on its own body", async () => {
    useStore.getState().newDocument();
    const result = await executeFusionPlan(
      planFromProbe(
        stacked(
          offset([
            face(0, [1.5, 0.5, 1], [0, 0, 1]),
            face(0, [3, 0.5, 0.5], [1, 0, 0]),
            face(0, [1.5, 0.5, 3], [0, 0, 1]),
          ]),
        ),
      ),
    );
    expect(result.ok, result.notes.join("\n")).toBe(true);
    expect(volumes(), result.notes.join("\n")).toEqual({
      Block: expect.closeTo(3.1 * 1.1, 9),
      Bar: expect.closeTo(2 * 1.1, 9),
      Cube: expect.closeTo(1, 9),
    });
  }, 60000);

  // On the first body instead, its nearest face would have moved unasked.
  it("refuses to offset a face that lies on none of its bodies", async () => {
    useStore.getState().newDocument();
    const result = await executeFusionPlan(
      planFromProbe(stacked(offset([face(0, [9, 0.5, 1], [0, 0, 1])]))),
    );
    expect(result.notes.join("\n")).toContain(
      "OffsetFaces1: its faces can't be told apart by body",
    );
    expect(volumes().Block).toBeCloseTo(3, 9);
  }, 60000);

  it("cuts along a construction plane, and the removed piece is gone after a recalculation", async () => {
    useStore.getState().newDocument();
    // The plane x = 1, its Z axis along +X.
    const plane = {
      type: "adsk::fusion::ConstructionPlane",
      transform: {
        type: "adsk::core::Matrix3D",
        array: [0, 0, 1, 1, 0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 0, 1],
      },
    };
    const result = await executeFusionPlan(
      planFromProbe(blockProbe([split(plane), remove("Block (1)")])),
    );
    expect(result.ok, result.notes.join("\n")).toBe(true);
    expect(volumes(), "after the import").toEqual({
      Block: expect.closeTo(1, 9),
    });
    await recalculateTimeline(true);
    expect(volumes(), "after a full recalculation").toEqual({
      Block: expect.closeTo(1, 9),
    });
  }, 60000);
});
