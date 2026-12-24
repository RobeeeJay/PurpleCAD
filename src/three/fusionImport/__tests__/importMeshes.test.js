// Fusion's mesh bodies (probe version 18): an inserted mesh, a mesh feature
// that changes it, and a faceted Convert Mesh, built from the STL files the
// probe writes beside the dump.
import { describe, it, expect } from "vitest";
import * as THREE from "three";
import { useStore } from "../../../store";
import { planFromProbe, PROBE_VERSION } from "../plan.js";
import { executeFusionPlan } from "../execute.js";
import { meshVolume } from "../meshes.js";

const state = () => useStore.getState();

// A binary STL of an axis-aligned box from `min` to `max`, cm, outward.
function boxStl(min, max) {
  const c = (i) => [0, 1, 2].map((k) => (i & (1 << k) ? max[k] : min[k]));
  // Each face as two triangles, corners by bit (x 1, y 2, z 4), outward.
  const quads = [
    [0, 2, 3, 1],
    [4, 5, 7, 6],
    [0, 1, 5, 4],
    [2, 6, 7, 3],
    [0, 4, 6, 2],
    [1, 3, 7, 5],
  ];
  const tris = quads.flatMap(([a, b, d, e]) => [
    [a, b, d],
    [a, d, e],
  ]);
  const buf = new ArrayBuffer(84 + 50 * tris.length);
  const view = new DataView(buf);
  view.setUint32(80, tris.length, true);
  tris.forEach((t, i) => {
    t.forEach((corner, j) =>
      c(corner).forEach((x, k) =>
        view.setFloat32(84 + 50 * i + 12 + 12 * j + 4 * k, x, true),
      ),
    );
  });
  return buf;
}

const volumeOf = (min, max) =>
  (max[0] - min[0]) * (max[1] - min[1]) * (max[2] - min[2]);

const meshBody = (name, file, min, max, extra = {}) => ({
  type: "adsk::fusion::MeshBody",
  name,
  file,
  triangles: 12,
  isClosed: true,
  volume: volumeOf(min, max),
  component: "Part",
  ...extra,
});

// Inserted at 1 x 2 x 3 cm, repaired to 2 x 2 x 3, converted; in a
// component its occurrence moves (4, 0, 1) cm.
const small = [
  [0, 0, 0],
  [1, 2, 3],
];
const big = [
  [0, 0, 0],
  [2, 2, 3],
];
const files = () =>
  new Map([
    ["d-mesh-1.stl", boxStl(...small)],
    ["d-mesh-2.stl", boxStl(...big)],
  ]);

function meshProbe({ method = 0, convertFile = "d-mesh-2.stl" } = {}) {
  return {
    format: "purplecad-fusion-probe",
    version: PROBE_VERSION,
    userParameters: [],
    occurrences: [
      {
        name: "Part:1",
        component: "Part",
        transform: [1, 0, 0, 4, 0, 1, 0, 0, 0, 0, 1, 1, 0, 0, 0, 1],
      },
    ],
    timeline: [
      {
        name: "Base Mesh Feature1",
        entityType: "adsk::fusion::Feature",
        component: "Part",
        entity: { bodies: { items: [] } },
        meshBodies: [meshBody("Scan", "d-mesh-1.stl", ...small)],
      },
      {
        name: "MeshRepair1",
        entityType: "adsk::fusion::MeshRepairFeature",
        component: "Part",
        entity: {},
        meshBodies: [meshBody("Scan", "d-mesh-2.stl", ...big)],
      },
      {
        name: "GenerateFaceGroups1",
        entityType: "adsk::fusion::MeshGenerateFaceGroupsFeature",
        component: "Part",
        entity: {},
        meshBodies: [meshBody("Scan", "d-mesh-2.stl", ...big)],
      },
      {
        name: "Convert Mesh1",
        entityType: "adsk::fusion::MeshConvertFeature",
        component: "Part",
        entity: {
          meshConvertMethodType: method,
          inputBodies: [meshBody("Scan", convertFile, ...big)],
          bodies: {
            items: [{ type: "adsk::fusion::BRepBody", name: "Scan" }],
          },
        },
      },
    ],
  };
}

// World bounds of a mesh body as drawn: its mesh about its position.
function drawnBounds(item) {
  const p = item.geometryData.positions;
  const box = new THREE.Box3();
  for (let i = 0; i < p.length; i += 3)
    box.expandByPoint(
      new THREE.Vector3(p[i], p[i + 1], p[i + 2]).add(item.position),
    );
  return box;
}

describe("Fusion mesh bodies", () => {
  it("inserts a mesh, takes a repair's result and converts it where Fusion has it", async () => {
    state().newDocument();
    const plan = planFromProbe(meshProbe());
    expect(plan.report).toEqual([]);
    expect(plan.steps.map((s) => s.kind)).toEqual([
      "mesh",
      "mesh",
      "meshConvert",
    ]);
    const result = await executeFusionPlan(plan, { meshFiles: files() });
    expect(result.failed, result.notes.join("\n")).toEqual([]);
    const shown = state().items.filter(
      (i) => i.type === "csg" && i.visible !== false,
    );
    expect(shown.map((i) => i.name)).toEqual(["Scan"]);
    const [body] = shown;
    // The 2 x 2 x 3 box, moved (4, 0, 1) by its component; Fusion's (x, y,
    // z) is the scene's (x, z, -y).
    const box = drawnBounds(body);
    const want = new THREE.Box3(
      new THREE.Vector3(4, 1, -2),
      new THREE.Vector3(6, 4, 0),
    );
    for (const k of ["x", "y", "z"]) {
      expect(box.min[k], `min ${k}`).toBeCloseTo(want.min[k], 6);
      expect(box.max[k], `max ${k}`).toBeCloseTo(want.max[k], 6);
    }
    expect(Math.abs(meshVolume(body.geometryData))).toBeCloseTo(12, 6);
    expect(result.notes).toContain(
      "MeshRepair1: Scan's mesh is taken from Fusion's result, as the probe wrote it",
    );
  });

  // Version 18 of the probe wrote a mesh's quads twice: in Fusion's triangle
  // list, and again as two triangles each at the end of the file.
  it("leaves out the quads version 18 wrote a second time", async () => {
    state().newDocument();
    const probe = meshProbe();
    for (const e of probe.timeline)
      for (const m of e.meshBodies ?? e.entity.inputBodies)
        m.split = { quads: 2, polygons: 0 };
    const twice = files();
    for (const [name, stl] of twice) {
      const out = new Uint8Array(stl.byteLength + 200);
      out.set(new Uint8Array(stl));
      // The box's first four triangles, its first two faces, again.
      out.set(new Uint8Array(stl, 84, 200), stl.byteLength);
      new DataView(out.buffer).setUint32(80, 16, true);
      twice.set(name, out);
    }
    const result = await executeFusionPlan(planFromProbe(probe), {
      meshFiles: twice,
    });
    expect(result.failed, result.notes.join("\n")).toEqual([]);
    const [body] = state().items.filter(
      (i) => i.type === "csg" && i.visible !== false,
    );
    expect(body.geometryData.indices.length / 3).toBe(12);
  });

  // A mesh read wrongly -- another file, a wrong frame, a bad weld -- would
  // carry on into every step on it; Fusion's own volume catches it first.
  it("fails a mesh whose file doesn't hold Fusion's volume", async () => {
    state().newDocument();
    const plan = planFromProbe(meshProbe());
    const swapped = files();
    swapped.set("d-mesh-2.stl", boxStl(...small));
    const result = await executeFusionPlan(plan, { meshFiles: swapped });
    expect(result.failed).toEqual(["MeshRepair1"]);
    expect(result.notes.join("\n")).toMatch(
      /Scan's mesh reads as 6\.000000 cm3, where Fusion's is 12\.00000/,
    );
  });

  it("says which mesh file wasn't given with the dump", async () => {
    state().newDocument();
    const result = await executeFusionPlan(planFromProbe(meshProbe()));
    expect(result.notes[0]).toBe(
      "Failed: Base Mesh Feature1: its mesh, d-mesh-1.stl, wasn't given with the dump; choose it with the dump to bring the mesh across",
    );
  });

  it("leaves out a conversion that isn't faceted, saying why", () => {
    const plan = planFromProbe(meshProbe({ method: 1 }));
    expect(plan.report).toEqual([
      "Convert Mesh1: not imported yet, because it converts by the prismatic method, and only faceted conversion is imported",
    ]);
  });

  // Fusion lists Modify and MoveFace as plain Features too; one that brings
  // no new mesh body isn't a mesh insert, and isn't passed over silently.
  it("still reports a plain Feature that inserts no mesh", () => {
    const p = meshProbe();
    p.timeline.push({
      name: "Modify1",
      entityType: "adsk::fusion::Feature",
      entity: {},
      meshBodies: [],
    });
    expect(planFromProbe(p).report).toEqual([
      "Modify1: Feature is not imported yet",
    ]);
  });
});
