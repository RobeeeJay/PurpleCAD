// Bodies no feature explains, brought in from the STEP file beside the dump:
// a direct-modelling design, which has no timeline at all.
import { createRequire } from "module";
import { describe, it, expect, afterEach } from "vitest";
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
  it("come in as one when Fusion's is in several lumps", async () => {
    state().newDocument();
    const { probe, files } = await design();
    // The two Pegs as one body: two solids in the file.
    const [base, a, b] = probe.bodies;
    probe.bodies = [
      base,
      { ...a, min: a.min, max: [1, 2, 11], volume: a.volume + b.volume },
    ];
    const { notes } = await executeFusionPlan(planFromProbe(probe), {
      meshFiles: files,
    });
    expect(
      solids().map((i) => [i.name, drawnBounds(i)]),
      notes.join("\n"),
    ).toEqual([
      ["Base", [-1, -1, -1, 1, 1, 1]],
      ["Body1", [3, 0, -1, 7, 12, 1]],
    ]);
    const { items } = state();
    const id = buildItemShapeLocal(solids()[1], items, 0.1);
    expect(occ.shapeVolume(id, 1e-6)).toBeCloseTo(40, 6);
  }, 30000);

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

  // The probe also brings the bodies after a step the import knows but
  // couldn't build ("<dump>.wanted").  They stand in for the step, and what
  // follows works on them instead of being left out with it.
  describe("for a step that could have been rebuilt", () => {
    const fillet = (point) => ({
      name: "Fillet1",
      entityType: "adsk::fusion::FilletFeature",
      entity: {
        bodies: { items: [{ type: "adsk::fusion::BRepBody", name: "Base" }] },
      },
      inputs: {
        edgeSets: {
          items: [
            {
              type: "adsk::fusion::ConstantRadiusFilletEdgeSet",
              radius: { value: 0.2, expression: "2 mm" },
              edges: {
                items: [
                  {
                    type: "adsk::fusion::BRepEdge",
                    curve: "Line3D",
                    start: point,
                    end: [point[0], point[1], point[2] + 1],
                  },
                ],
              },
            },
          ],
        },
      },
    });
    const bar = { min: [3, -1, 0], max: [7, 1, 2], volume: 16 };
    let options = {};
    afterEach(() => (options = {}));
    const withBase = async (...entries) => {
      const { probe, files } = await design();
      const base = {
        ...probe.bodies[0],
        type: "adsk::fusion::BRepBody",
        entityToken: probe.bodies[0].token,
      };
      const brought = (b, gone = []) => ({
        files: [
          { component: "Clip v1", file: FILE, bodies: [{ ...base, ...b }] },
        ],
        gone,
      });
      probe.designType = 1;
      probe.occurrences = [];
      probe.bodies = [base];
      probe.timeline = [
        {
          name: "Base Feature1",
          entityType: "adsk::fusion::BaseFeature",
          solids: brought({}),
        },
        ...entries.map(({ brings, gone, ...e }) => ({
          ...e,
          ...(brings && { solids: brought(brings, gone) }),
        })),
      ];
      state().newDocument();
      const plan = planFromProbe(probe);
      const result = await executeFusionPlan(plan, {
        meshFiles: files,
        ...options,
      });
      const drawn = solids()
        .filter((i) => i.visible !== false)
        .map((i) => [i.name, drawnBounds(i)]);
      return { plan, result, drawn, said: result.notes.join("\n") };
    };
    const asBar = [["Base", [3, 0, -1, 7, 2, 1]]];

    it("stand in when it fails to build", async () => {
      // No edge of the cylinder is there, so the fillet finds nothing.
      const { plan, result, drawn, said } = await withBase({
        ...fillet([9, 9, 9]),
        brings: bar,
      });
      expect(plan.steps.map((s) => s.kind)).toEqual(["solids", "fillet"]);
      expect(result.failed, said).toEqual([]);
      expect(said).toMatch(
        /Fillet1: taken from Fusion's result instead, because /,
      );
      expect(drawn, said).toEqual(asBar);
      expect(result.unbuilt).toEqual([1]);
    }, 30000);

    // The base's top rim, which rounds without trouble.
    const rim = () => {
      const f = fillet([1, 0, 1]);
      Object.assign(f.inputs.edgeSets.items[0].edges.items[0], {
        curve: "Circle3D",
        start: [1, 0, 1],
        end: [1, 0, 1],
        mid: [-1, 0, 1],
        center: [0, 0, 1],
        axis: [0, 0, 1],
        radius: 1,
      });
      return f;
    };

    // Fifty-five fillets in the samples can only be built in part.  A missing
    // edge can be too little of the body for its volume to tell: a watering
    // can's lid kept eight sharp edges and passed for Fusion's.
    it("stand in for a fillet that can only be built in part", async () => {
      // Rounds of 12 mm on both top edges of a bar 20 mm wide: each fits
      // alone.
      const toBar = {
        name: "Base Feature2",
        entityType: "adsk::fusion::BaseFeature",
        brings: bar,
      };
      const both = () => {
        const f = fillet([3, -1, 2]);
        const [set] = f.inputs.edgeSets.items;
        set.radius = { value: 1.2, expression: "12 mm" };
        set.edges.items = [-1, 1].map((y) => ({
          type: "adsk::fusion::BRepEdge",
          curve: "Line3D",
          start: [3, y, 2],
          end: [7, y, 2],
        }));
        return f;
      };
      const { result, drawn, said } = await withBase(toBar, {
        ...both(),
        brings: {},
      });
      expect(said).toContain("Fillet1: taken from Fusion's result instead");
      expect(said).not.toContain("left sharp");
      expect(drawn, said).toEqual([["Base", [-1, -1, -1, 1, 1, 1]]]);
      expect(result.unbuilt).toEqual([2]);
      // Without Fusion's, part of it is better than none, and the probe is
      // asked for the rest.
      const alone = await withBase(toBar, both());
      expect(alone.said).toContain("Fillet1: 1 of its 2 edges have the fillet");
      expect(alone.result.failed).toEqual([]);
      expect(alone.result.unbuilt).toEqual([2]);
    }, 30000);

    // A lamp shade cut by a tool of 10,000 faces was still going when its
    // import was stopped at 18 minutes.
    it("stand in when it takes too long, and the next step has its own time", async () => {
      options = { stepSeconds: 0.001 };
      const { result, drawn, said } = await withBase({
        ...rim(),
        brings: bar,
      });
      expect(result.failed, said).toEqual([]);
      expect(said).toContain(
        "Fillet1: taken from Fusion's result instead, because it took longer than 0.001 s",
      );
      expect(drawn, said).toEqual(asBar);
      // Nothing is left of the limit for whatever the app does next.
      options = {};
      const after = await withBase(rim());
      expect(after.result.failed, after.said).toEqual([]);
      expect(after.result.built.map((b) => b.step)).toContain("Fillet1");
    }, 30000);

    it("are waited for half as long after each step that took too long", async () => {
      options = { stepSeconds: 0.004 };
      const { result, said } = await withBase(
        { ...rim(), brings: bar },
        {
          // An upright corner of the bar that stood in.
          ...fillet([7, 1, 0]),
          name: "Fillet2",
          brings: bar,
        },
      );
      expect(result.failed, said).toEqual([]);
      expect(said).toContain("Fillet1: taken from Fusion's result instead");
      expect(said).toContain("because it took longer than 0.004 s");
      expect(said).toContain("because it took longer than 0.002 s");
    }, 30000);

    it("don't stand in for a slow step when the dump has none", async () => {
      options = { stepSeconds: 0.001 };
      const { result, said } = await withBase(rim());
      expect(result.failed, said).toEqual([]);
      expect(result.built.map((b) => b.step)).toContain("Fillet1");
    }, 30000);

    it("stand in when it can't be planned, and mend what it left undone", async () => {
      const split = {
        name: "Split1",
        entityType: "adsk::fusion::SplitBodyFeature",
        entity: { bodies: { items: [] } },
        inputs: { splitBodies: { items: [] } },
      };
      const { result, drawn, said } = await withBase(fillet([9, 9, 9]), {
        ...split,
        brings: bar,
      });
      expect(result.failed, said).toEqual(["Fillet1"]);
      expect(said).toContain(
        "Split1: not rebuilt, because the dump doesn't say which body it splits",
      );
      expect(drawn, said).toEqual(asBar);
      expect(said).not.toContain("Not finished");
      // Only the fillet still leaves something out.
      expect(result.unbuilt).toEqual([1]);
    }, 30000);

    // A step can be built and still be wrong.  A move changes no volume, so
    // what Fusion measured after this one is all that sets the cases apart.
    const move = (volume) => ({
      name: "Move1",
      entityType: "adsk::fusion::MoveFeature",
      volumes: [{ type: "adsk::fusion::BRepBody", name: "Base", volume }],
      entity: {
        bodies: { items: [{ type: "adsk::fusion::BRepBody", name: "Base" }] },
        definition: {
          type: "adsk::fusion::MoveFeatureFreeMoveDefinition",
          transform: {
            array: [1, 0, 0, 3, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
          },
        },
      },
    });
    const moved = [["Base", [2, -1, -1, 4, 1, 1]]];

    it("stand in when it builds a body of another size than Fusion's", async () => {
      const { result, drawn, said } = await withBase({
        ...move(16),
        brings: bar,
      });
      expect(said).toContain(
        "Move1: taken from Fusion's result instead, because Base came out 61% too small",
      );
      expect(drawn, said).toEqual(asBar);
      // Still the probe's to bring, though it has.
      expect(result.unbuilt).toEqual([1]);
    }, 30000);

    // A Combine that builds has used up its tool, and Fusion's result still
    // says to remove it: that used to fail, and the wrong body stayed.
    it("stand in for a Combine that built wrong, whose tool is already gone", async () => {
      const body = (name) => ({ type: "adsk::fusion::BRepBody", name });
      const { result, drawn, said } = await withBase(
        {
          name: "Copy1",
          entityType: "adsk::fusion::CopyPasteBody",
          entity: {
            sourceBody: { items: [body("Base")] },
            bodies: { items: [body("Tool")] },
          },
        },
        {
          name: "Combine1",
          entityType: "adsk::fusion::CombineFeature",
          volumes: [{ ...body("Base"), volume: 16 }],
          entity: {
            operation: 0,
            isKeepToolBodies: false,
            isNewComponent: false,
            bodies: { items: [body("Base")] },
          },
          inputs: {
            targetBody: body("Base"),
            toolBodies: { items: [body("Tool")] },
          },
          brings: bar,
          gone: [body("Tool")],
        },
      );
      expect(result.failed, said).toEqual([]);
      expect(said).toContain(
        "Combine1: taken from Fusion's result instead, because Base came out",
      );
      expect(drawn, said).toEqual(asBar);
    }, 30000);

    it("are asked for when it builds a body of another size and the dump has none", async () => {
      const { result, drawn, said } = await withBase(move(16), move(16));
      expect(drawn[0][1][0], said).toBe(5);
      // Once: the second move is wrong only because the first was.
      expect(result.unbuilt).toEqual([1]);
      expect(said.match(/came out/g), said).toHaveLength(1);
      expect(said).toContain("Move1: Base came out 61% too small");
    }, 30000);

    it("are asked for again when a body that was a little off gets much worse", async () => {
      const { result, said } = await withBase(
        move(2 * Math.PI * 1.01),
        move(16),
      );
      expect(result.unbuilt, said).toEqual([1, 2]);
      expect(said).toContain("Base came out 0.99% too small");
      expect(said).toContain("Base came out 61% too small");
    }, 30000);

    // OCC works a volume out face by face, and on a textured lamp shade spent
    // minutes at it with nothing able to stop it.
    it("are left alone when a body's volume takes too long to work out", async () => {
      options = { checkSeconds: 1e-6 };
      const { result, said } = await withBase(move(16), move(16));
      expect(result.unbuilt, said).toEqual([]);
      expect(said).toContain("Move1: Base not checked against Fusion's volume");
      // Nor is it tried again at every step after.
      expect(said.match(/not checked/g), said).toHaveLength(1);
    }, 30000);

    it("stay out when only Fusion's figure for the volume is off", async () => {
      // 0.5% off the cylinder's, whose solid in the file is the exact one.
      const { result, drawn, said } = await withBase({
        ...move(2 * Math.PI * 1.005),
        brings: {},
      });
      expect(drawn, said).toEqual(moved);
      expect(result.unbuilt, said).toEqual([]);
    }, 30000);
  });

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
