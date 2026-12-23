// Bodies no feature explains, brought in from the STEP file beside the dump:
// a direct-modelling design, which has no timeline at all.
import { createRequire } from "module";
import { describe, it, expect } from "vitest";
import * as THREE from "three";
import { gzipSync, strToU8 } from "three/examples/jsm/libs/fflate.module.js";
import { useStore } from "../../../store";
import { ops, buildItemShapeLocal } from "../../occOps.js";
import { planFromProbe, PROBE_VERSION } from "../plan.js";
import { executeFusionPlan } from "../execute.js";

const occ = createRequire(import.meta.url)(
  "../../../../native/occ-addon/build/Release/occ_addon.node",
);
const state = () => useStore.getState();
const O = { x: 0, y: 0, z: 0 };
const FILE = "Clip-probe.step";

// A 2 x 2 x 2 cube in the scene, stretched and moved.
const cube = (id, position, scale) => ({
  id,
  type: "cube",
  position: { ...O, ...position },
  rotation: O,
  scale: { x: 1, y: 1, z: 1, ...scale },
});

// A token as Fusion writes one, ending in the component and the number.
const token = (component, n) =>
  btoa(
    String.fromCharCode(
      ...gzipSync(
        strToU8(`0;${component}000000-0000-4000-8000-000000000000;${n}`),
      ),
    ),
  );

// The design: a Base, a cylinder 2 across and 2 high, at the origin, and a Peg component placed at
// (5, 0, 1) in Fusion's frame and turned a quarter about Z, holding two
// bodies of the same name, 2 x 4 x 2 and 2 x 2 x 6 in its own frame.  The
// file holds the finished design: the scene's (x, y, z) is its (x, -z, y).
async function design() {
  const items = [
    { ...cube(1, {}, {}), type: "cylinder" },
    cube(2, { x: 5, y: 1 }, { x: 2 }),
    cube(3, { x: 5, y: 9 }, { y: 3 }),
  ];
  const step = await ops.exportSTEP({
    items,
    allItems: items,
    precision: 0.1,
  });
  const body = (component, name, t, min, max, extra) => ({
    component,
    name,
    token: t,
    isSolid: true,
    volume: min.reduce((v, m, k) => v * (max[k] - m), 1),
    min,
    max,
    ...extra,
  });
  return {
    probe: {
      format: "purplecad-fusion-probe",
      version: PROBE_VERSION,
      document: "Clip v1",
      designType: 0,
      userParameters: [],
      occurrences: [
        {
          name: "Peg:1",
          component: "Peg",
          transform: [0, -1, 0, 5, 1, 0, 0, 0, 0, 0, 1, 1, 0, 0, 0, 1],
        },
      ],
      step: FILE,
      bodies: [
        body("Clip v1", "Base", token("aa", 1), [-1, -1, -1], [1, 1, 1], {
          volume: 2 * Math.PI,
        }),
        body("Peg", "Body1", token("bb", 1), [-1, -2, -1], [1, 2, 1], {
          // As Fusion reports it: not quite the exact 16.
          volume: 16.05,
        }),
        body("Peg", "Body1", token("bb", 2), [-1, -1, 5], [1, 1, 11]),
      ],
    },
    files: new Map([[FILE, strToU8(step)]]),
  };
}

// World bounds of a body as drawn.
function drawnBounds(item) {
  const p = item.geometryData.positions;
  const turn = new THREE.Euler(
    item.rotation.x,
    item.rotation.y,
    item.rotation.z,
  );
  const box = new THREE.Box3();
  for (let i = 0; i < p.length; i += 3)
    box.expandByPoint(
      new THREE.Vector3(p[i], p[i + 1], p[i + 2])
        .applyEuler(turn)
        .add(item.position),
    );
  return [...box.min.toArray(), ...box.max.toArray()].map(
    (v) => Math.round(v * 1000) / 1000 + 0,
  );
}

const solids = () =>
  state().items.filter((i) => i.regenerator?.kind === "importedShape");

describe("Fusion bodies with no timeline", () => {
  it("come in as exact solids where Fusion has them, in their components", async () => {
    state().newDocument();
    const { probe, files } = await design();
    const plan = planFromProbe(probe);
    const result = await executeFusionPlan(plan, { meshFiles: files });
    expect(result.failed, result.notes.join("\n")).toEqual([]);
    expect(solids().map((i) => [i.name, drawnBounds(i)])).toEqual([
      ["Base", [-1, -1, -1, 1, 1, 1]],
      ["Body1", [3, 0, -1, 7, 2, 1]],
      ["Body1", [4, 6, -1, 6, 12, 1]],
    ]);
    const peg = state().folders.find((f) => f.name === "Peg");
    expect(solids().map((i) => (i.parentId === peg.id ? "Peg" : null))).toEqual(
      [null, "Peg", "Peg"],
    );
    expect(result.notes).toContain(
      "This design has no timeline to rebuild, so its bodies come in as Fusion finished them.",
    );
  }, 30000);

  // What every later step builds on; the triangles drawn hold 6.2, not 2 pi.
  it("are the exact shape to a later step", async () => {
    state().newDocument();
    const { probe, files } = await design();
    await executeFusionPlan(planFromProbe(probe), { meshFiles: files });
    const id = buildItemShapeLocal(solids()[0], state().items, 0.1);
    expect(occ.shapeVolume(id, 1e-9)).toBeCloseTo(2 * Math.PI, 9);
  }, 30000);

  it("says which body the STEP file doesn't hold, and brings in the rest", async () => {
    state().newDocument();
    const { probe, files } = await design();
    probe.bodies.push({
      ...probe.bodies[0],
      name: "Hidden",
      token: token("aa", 9),
      min: [10, 10, 10],
      max: [12, 12, 12],
    });
    const result = await executeFusionPlan(planFromProbe(probe), {
      meshFiles: files,
    });
    expect(result.failed).toEqual([]);
    expect(solids()).toHaveLength(3);
    expect(result.notes.join("\n")).toMatch(
      /no solid in Clip-probe\.step is the size and in the place of Hidden/,
    );
  }, 30000);

  // Fusion calls the first mesh of every component MeshBody1; the second was
  // taken for a new state of the first and replaced it.
  it("keep mesh bodies of one name in two components apart", async () => {
    const { probe } = await design();
    const mesh = (component, c) => ({
      type: "adsk::fusion::MeshBody",
      name: "MeshBody1",
      entityToken: token(c, 1),
      component,
      file: `Clip-probe-mesh-${c}.stl`,
      isClosed: true,
      volume: 1,
    });
    probe.meshBodies = [mesh("Blade", "cc"), mesh("Cover", "dd")];
    const meshes = planFromProbe(probe).steps.filter((s) => s.kind === "mesh");
    expect(meshes.map((s) => [s.meshName, s.replaces])).toEqual([
      ["MeshBody1 [Blade]", false],
      ["MeshBody1 [Cover]", false],
    ]);
  });

  // Probe version 19: a step the import can't rebuild, or couldn't be read,
  // comes with the bodies it made or changed, as they were just after it.
  it("come from the file for a step that can't be rebuilt, in place of what was there", async () => {
    state().newDocument();
    const { probe, files } = await design();
    const [base, bar, post] = probe.bodies.map((b) => ({
      ...b,
      type: "adsk::fusion::BRepBody",
      entityToken: b.token,
    }));
    probe.designType = 1;
    // Each component's file is in the component's own frame: here the same
    // file will do for the root, and Peg's bodies as they stand in it.
    const inFile = (b, min, max) => ({ ...b, component: "Clip v1", min, max });
    const barThere = inFile(bar, [3, -1, 0], [7, 1, 2]);
    const postThere = inFile(post, [4, -1, 6], [6, 1, 12]);
    probe.occurrences = [];
    probe.bodies = [base, { ...postThere, name: "Post" }];
    const step = (name, bodies, gone = [], type) => ({
      name,
      ...(type ? { entityType: type } : { entityError: "3 : invalid" }),
      solids: {
        files: bodies.length
          ? [{ component: "Clip v1", file: FILE, bodies }]
          : [],
        gone,
      },
    });
    probe.timeline = [
      step(
        "Base Feature1",
        [{ ...barThere, name: "Base", entityToken: base.token }],
        [],
        "adsk::fusion::BaseFeature",
      ),
      step("Thicken1", [base, { ...postThere, name: "Post" }]),
      step("Stitch1", [], [{ ...postThere, name: "Post" }]),
    ];
    const plan = planFromProbe(probe);
    expect(plan.report.join("\n")).toContain(
      "Thicken1: Base, Post taken from Fusion's result",
    );
    expect(plan.steps.map((s) => s.kind)).toEqual([
      "solids",
      "solids",
      "remove",
    ]);
    const result = await executeFusionPlan(plan, { meshFiles: files });
    expect(result.failed, result.notes.join("\n")).toEqual([]);
    // The Base of the first step is gone for the second's, and Post again.
    expect(
      solids()
        .filter((i) => i.visible !== false)
        .map((i) => [i.name, drawnBounds(i)]),
    ).toEqual([["Base", [-1, -1, -1, 1, 1, 1]]]);
  }, 30000);

  it("names the STEP file when it wasn't chosen with the dump", async () => {
    state().newDocument();
    const { probe } = await design();
    const result = await executeFusionPlan(planFromProbe(probe));
    expect(result.ok).toBe(false);
    expect(result.notes.join("\n")).toContain(
      "its bodies are in Clip-probe.step, which wasn't given with the dump",
    );
  });
});
