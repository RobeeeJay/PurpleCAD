// Fusion's construction geometry: planes, imported as PurpleCAD Planes with
// the sketches drawn on them hosted there, so editing the Plane moves them,
// and axes, as sketches holding a construction line along them.
import { describe, it, expect } from "vitest";
import * as THREE from "three";
import { useStore } from "../../../store";
import { planFromProbe, PROBE_VERSION } from "../plan.js";
import { executeFusionPlan } from "../execute.js";

const state = () => useStore.getState();
const v = (...a) => new THREE.Vector3(...a);
// Fusion is Z-up, the scene Y-up: (x, y, z) goes to (x, z, -y).
const toScene = (p) => v(p.x, p.z, -p.y);

// A plane turned off every axis, so a frame read the wrong way round moves
// the normal; offset 1.5 cm from where its parent would be.
const turn = new THREE.Quaternion().setFromEuler(new THREE.Euler(0.4, 0.3, 0));
const u = v(1, 0, 0).applyQuaternion(turn);
const w = v(0, 1, 0).applyQuaternion(turn);
const n = v(0, 0, 1).applyQuaternion(turn);
const origin = v(1, -2, 3);
// Shown about (2, 1) on the plane.
const middle = origin.clone().addScaledVector(u, 2).addScaledVector(w, 1);

const matrix = (x, y, z, o) => [
  x.x,
  y.x,
  z.x,
  o.x,
  x.y,
  y.y,
  z.y,
  o.y,
  x.z,
  y.z,
  z.z,
  o.z,
  0,
  0,
  0,
  1,
];

const planeEntry = (lightBulb = true) => ({
  name: "Plane1",
  entityType: "adsk::fusion::ConstructionPlane",
  entity: {
    name: "Plane1",
    entityToken: "plane-token",
    isLightBulbOn: lightBulb,
    definition: {
      type: "adsk::fusion::ConstructionPlaneOffsetDefinition",
      offset: { value: 1.5, expression: "15 mm" },
      planarEntity: { type: "adsk::fusion::ConstructionPlane", name: "XY" },
    },
    geometry: {
      origin: { array: origin.toArray() },
      normal: { array: n.toArray() },
      uDirection: { array: u.toArray() },
      vDirection: { array: w.toArray() },
    },
    displayBounds: {
      minPoint: { array: [1, 0, 0] },
      maxPoint: { array: [3, 2, 0] },
    },
  },
});

// A 1 x 1 square on the plane, drawn in a sketch whose own origin is the
// plane's.
const sketchEntry = (sketchOrigin = origin) => ({
  name: "Sketch1",
  entityType: "adsk::fusion::Sketch",
  entity: {
    name: "Sketch1",
    plane: {
      name: "Plane1",
      type: "adsk::fusion::ConstructionPlane",
      entityToken: "plane-token",
    },
    transform: matrix(u, w, n, sketchOrigin),
    points: [],
    curves: [
      [0, 0, 1, 0],
      [1, 0, 1, 1],
      [1, 1, 0, 1],
      [0, 1, 0, 0],
    ].map(([x1, y1, x2, y2], i) => ({
      type: "adsk::fusion::SketchLine",
      token: `line${i}`,
      construction: false,
      start: { token: `p${i}`, xyz: [x1, y1, 0] },
      end: { token: `p${(i + 1) % 4}`, xyz: [x2, y2, 0] },
    })),
    constraints: [],
    dimensions: [],
  },
});

const probe = (...timeline) => ({
  format: "purplecad-fusion-probe",
  version: PROBE_VERSION,
  userParameters: [],
  timeline,
});

const normalOf = (r) =>
  v(0, 0, 1).applyEuler(new THREE.Euler(r.x, r.y, r.z, "XYZ"));

describe("Fusion construction planes", () => {
  it("adds a Plane where Fusion's stands and hosts the sketch drawn on it", async () => {
    state().newDocument();
    const plan = planFromProbe(probe(planeEntry(), sketchEntry()));
    expect(plan.report).toEqual([]);
    const result = await executeFusionPlan(plan);
    expect(result.failed, result.notes.join("\n")).toEqual([]);
    const plane = state().items.find((i) => i.type === "plane");
    const sketch = state().items.find((i) => i.type === "sketch");

    const at = toScene(middle);
    const gap = v(plane.position.x, plane.position.y, plane.position.z)
      .sub(at)
      .length();
    expect(gap, `plane at ${JSON.stringify(plane.position)}`).toBeLessThan(
      1e-9,
    );
    const dot = normalOf(plane.rotation).dot(toScene(n));
    expect(dot, "plane normal against Fusion's").toBeCloseTo(1, 12);

    // The Plane Edit starts from the base it was offset from, 15 mm back
    // along the normal.
    const { base, offset } = plane.planeInputs;
    expect(offset).toBe(15);
    const back = at.clone().addScaledVector(toScene(n), -1.5);
    expect(
      v(base.position.x, base.position.y, base.position.z).sub(back).length(),
      "base position",
    ).toBeLessThan(1e-9);

    expect(sketch.hostSolidId, "sketch hosted on the plane").toBe(plane.id);
  });

  it("moves the sketch on it when the imported Plane is edited", async () => {
    state().newDocument();
    await executeFusionPlan(planFromProbe(probe(planeEntry(), sketchEntry())));
    const plane = state().items.find((i) => i.type === "plane");
    const before = {
      ...state().items.find((i) => i.type === "sketch").position,
    };
    const step = state().history.find(
      (h) => h.instruction?.item?.id === plane.id,
    );
    state().updateCreatedEntry(step.id, {
      item: { position: { ...plane.position, y: plane.position.y + 2 } },
    });
    state().restoreToHistory(state().history.at(-1).id);
    const after = state().items.find((i) => i.type === "sketch").position;
    expect(after.y - before.y, "sketch raised with its plane").toBeCloseTo(
      2,
      9,
    );
    expect(after.x - before.x).toBeCloseTo(0, 9);
  });

  // Fusion's light bulb turned off: the plane is in the document, hidden
  // once everything on it is built.
  it("hides a plane Fusion hides", async () => {
    state().newDocument();
    await executeFusionPlan(planFromProbe(probe(planeEntry(false))));
    const plane = state().items.find((i) => i.type === "plane");
    expect(state().history.at(-1).hiddenIds).toContain(plane.id);
  });

  // A plane's timeline entry names no component; only the plane does, and
  // read from the entry, a plane in a moved component stood where the
  // component would be unmoved, off the sketches drawn on it.
  it("places a plane in its own component's frame", () => {
    const inPart = (entry) => ({ ...entry, component: "Part" });
    const plane = planeEntry();
    plane.entity.component = { type: "adsk::fusion::Component", name: "Part" };
    const p = probe(plane, inPart(sketchEntry()));
    p.occurrences = [
      {
        component: "Part",
        transform: [1, 0, 0, 4, 0, 1, 0, -1, 0, 0, 1, 2, 0, 0, 0, 1],
      },
    ];
    const plan = planFromProbe(p);
    expect(plan.report).toEqual([]);
    const sketch = plan.steps.find((s) => s.kind === "sketch");
    expect(sketch.hostPlane).toBe("plane-token");
    const at = plan.steps.find((s) => s.kind === "plane").position;
    const want = toScene(middle.clone().add(v(4, -1, 2)));
    expect(v(at.x, at.y, at.z).sub(want).length()).toBeLessThan(1e-9);
  });

  it("leaves a sketch off a plane it doesn't lie on, saying why", () => {
    const off = origin.clone().addScaledVector(n, 0.2);
    const plan = planFromProbe(probe(planeEntry(), sketchEntry(off)));
    const sketch = plan.steps.find((s) => s.kind === "sketch");
    expect(sketch.hostPlane).toBeUndefined();
    expect(plan.report).toEqual([
      "Sketch1: not put on Plane1, because it doesn't lie on it here",
    ]);
  });
});

// PurpleCAD has no axis object; a sketch line is what its Revolve and
// Circular Pattern take as an axis, so that's what an axis becomes.
describe("Fusion construction axes", () => {
  const dir = v(1, 2, 2).normalize();
  const through = v(1, -1, 0.5);
  const axisEntry = (lightBulb = true) => ({
    name: "Axis1",
    entityType: "adsk::fusion::ConstructionAxis",
    entity: {
      name: "Axis1",
      isLightBulbOn: lightBulb,
      definition: { type: "adsk::fusion::ConstructionAxisTwoPointDefinition" },
      geometry: {
        origin: { array: through.toArray() },
        direction: { array: dir.toArray() },
      },
    },
  });
  // A body whose box runs from 0 to 30 along the axis from `through`,
  // longer than the 5 cm each way the line has with no bodies.
  const body = {
    name: "Body1",
    min: through.toArray(),
    max: through.clone().addScaledVector(dir, 30).toArray(),
  };

  it("adds a sketch with a dashed line along the axis, spanning the bodies", async () => {
    state().newDocument();
    const p = probe(axisEntry());
    p.bodies = [body];
    const plan = planFromProbe(p);
    expect(plan.report).toEqual([]);
    const result = await executeFusionPlan(plan);
    expect(result.failed, result.notes.join("\n")).toEqual([]);
    const sketch = state().items.find((i) => i.name === "Axis1");
    expect(sketch.type).toBe("sketch");
    const [line] = sketch.shapes;
    expect(line.dashed).toBe(true);
    const r = sketch.rotation;
    const q = new THREE.Quaternion().setFromEuler(
      new THREE.Euler(r.x, r.y, r.z, "XYZ"),
    );
    const world = (sx, sy) =>
      v(sx, sy, 0)
        .applyQuaternion(q)
        .add(v(sketch.position.x, sketch.position.y, sketch.position.z));
    const a = toScene(dir);
    const o = toScene(through);
    for (const [sx, sy] of [
      [line.x1, line.y1],
      [line.x2, line.y2],
    ]) {
      const off = world(sx, sy).sub(o);
      const across = off.clone().addScaledVector(a, -off.dot(a)).length();
      expect(across, `end (${sx}, ${sy}) off the axis`).toBeLessThan(1e-9);
    }
    // The box's corners project onto the axis from 0 to 30 at most and at
    // least; the line covers them with a tenth to spare at each end.
    const ts = [world(line.x1, 0), world(line.x2, 0)]
      .map((p) => p.sub(o).dot(a))
      .sort((m, n) => m - n);
    expect(ts[0]).toBeLessThan(0);
    expect(ts[1], `line ends at ${ts[1]}`).toBeGreaterThan(30);
  });

  it("hides an axis Fusion hides", async () => {
    state().newDocument();
    await executeFusionPlan(planFromProbe(probe(axisEntry(false))));
    const sketch = state().items.find((i) => i.name === "Axis1");
    expect(state().history.at(-1).hiddenIds).toContain(sketch.id);
  });
});

// A component's planes and axes go in its component, beside its bodies;
// the root's stay at the top.
describe("construction geometry in components", () => {
  const face = (c, n) => ({
    surface: "Plane",
    centroid: c,
    normal: n,
    geometry: { surface: "Plane", origin: c, normal: n },
  });
  // A 2 x 2 x 2 box about the origin, made by a box primitive.
  const faces = [0, 1, 2].flatMap((i) =>
    [1, -1].map((s) => {
      const n = [0, 0, 0];
      n[i] = s;
      return face(n, n);
    }),
  );
  const inPart = { type: "adsk::fusion::Component", name: "Part" };
  const inRoot = { type: "adsk::fusion::Component", name: "Root" };
  const designProbe = () => {
    const partPlane = planeEntry();
    partPlane.entity.component = inPart;
    const rootPlane = planeEntry();
    rootPlane.name = rootPlane.entity.name = "Plane2";
    rootPlane.entity.entityToken = "root-plane";
    rootPlane.entity.component = inRoot;
    const axis = {
      name: "Axis1",
      entityType: "adsk::fusion::ConstructionAxis",
      entity: {
        name: "Axis1",
        component: inPart,
        geometry: {
          origin: { array: [0, 0, 0] },
          direction: { array: [0, 0, 1] },
        },
      },
    };
    const box = {
      name: "BoxPrimitive1",
      entityType: "adsk::fusion::BoxFeature",
      component: "Part",
      entity: {
        bodies: { items: [{ type: "adsk::fusion::BRepBody", name: "Block" }] },
      },
      primitive: { bodies: [{ name: "Block", faces, volume: 8 }] },
    };
    const p = probe(partPlane, rootPlane, axis, box);
    p.occurrences = [{ name: "Part:1", component: "Part", transform: null }];
    p.bodies = [
      {
        name: "Block",
        component: "Part",
        min: [-1, -1, -1],
        max: [1, 1, 1],
        volume: 8,
      },
    ];
    return p;
  };

  it("puts a component's planes and axes in its component", async () => {
    state().newDocument();
    const plan = planFromProbe(designProbe());
    const result = await executeFusionPlan(plan);
    expect(result.failed, result.notes.join("\n")).toEqual([]);
    const { items, folders } = state();
    const parentOf = (name) => {
      const it = items.find((i) => i.name === name);
      return folders.find((f) => f.id === it.parentId)?.name ?? null;
    };
    expect(
      ["Block", "Plane1", "Axis1", "Plane2"].map((n) => [n, parentOf(n)]),
    ).toEqual([
      ["Block", "Part"],
      ["Plane1", "Part"],
      ["Axis1", "Part"],
      ["Plane2", null],
    ]);
  });
});
