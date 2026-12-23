// Fusion's mesh bodies (probe version 18): an inserted mesh, the mesh
// features that change it, and Convert Mesh, which makes a solid of it.  The
// probe writes each mesh as an STL file beside the dump, so a mesh step names
// a file and the importer is handed the files (executeFusionPlan's
// `meshFiles`).  A PurpleCAD mesh body is already a solid -- every op sews it
// -- so a faceted convert adds no geometry; it checks the mesh and makes the
// body a body Fusion's later features can name.

import * as THREE from "three";
import { STLLoader } from "three/addons/loaders/STLLoader.js";
import { useStore } from "../../store";
import { maxItemId } from "../../store/internals.js";
import { waitForSettled } from "../../api/settle.js";
import { weldForImport } from "../importWeld.js";

const kind = (t) =>
  String(t ?? "")
    .split("::")
    .pop();

// MakeSolidFromMesh refuses an imported mesh of more triangles than this
// (kMaxTris, native/occ-addon/src/occ_io.cc), so that a dense mesh can't
// stall a later boolean.
const MAX_SEWN_TRIANGLES = 50000;

// Fusion's MeshConvertMethodTypes: faceted keeps a flat face per triangle,
// which is what sewing the mesh gives; prismatic fits planes and cylinders
// to face groups, and organic fits a smooth surface.
const METHODS = ["faceted", "prismatic", "organic"];

const meshIO = (name) => `mesh:${name}`;

// The mesh steps one timeline entry makes, given each mesh body's file so
// far (`meshes`, name to file, updated here).  `frameOf(component)` is the
// scene matrix of a component's frame.
export function meshSteps(entry, meshes, bodies, frameOf, report) {
  const k = kind(entry.entityType);
  if (k === "MeshConvertFeature")
    return [convertStep(entry, meshes, bodies, frameOf, report)];
  const steps = [];
  const listed = new Set();
  for (const b of entry.meshBodies ?? []) {
    listed.add(b.name);
    if (!b.file) {
      report.push(
        `${entry.name}: ${b.name} is not imported yet, because the probe couldn't write its mesh${b.meshError ? ` (${b.meshError})` : ""}`,
      );
      continue;
    }
    if (meshes.get(b.name) === b.file) continue;
    steps.push({
      kind: "mesh",
      name: entry.name,
      meshName: b.name,
      replaces: meshes.has(b.name),
      file: b.file,
      // Fusion gives a mesh whose triangles don't agree which way is out a
      // volume of 0.
      volume: b.isClosed && b.isOriented !== false ? b.volume : null,
      // Fusion's triangle list already has its quads in it, and version 18
      // added each again as two triangles at the end of the file.
      repeated: 2 * (b.split?.quads ?? 0),
      frame: frameOf(b.component).elements.slice(),
    });
    meshes.set(b.name, b.file);
  }
  // A mesh feature that changes nothing PurpleCAD keeps (face groups) still
  // counts as imported: it adds no step and says nothing.
  return steps;
}

function convertStep(entry, meshes, bodies, frameOf, report) {
  const f = { ...entry.inputs, ...entry.entity };
  const skip = (why) => {
    report.push(`${entry.name}: not imported yet, because ${why}`);
    return null;
  };
  const method = METHODS[f.meshConvertMethodType] ?? "an unknown";
  if (method !== "faceted")
    return skip(
      `it converts by the ${method} method, and only faceted conversion is imported`,
    );
  const inputs = (f.inputBodies ?? []).filter(
    (b) => kind(b.type) === "MeshBody",
  );
  const made = (f.bodies?.items ?? []).map((b) => b.name);
  if (inputs.length !== 1) return skip(`it converts ${inputs.length} meshes`);
  if (made.length !== 1) return skip(`it makes ${made.length} bodies`);
  const [mesh] = inputs;
  if (!meshes.has(mesh.name))
    return skip(`its body ${mesh.name} wasn't imported`);
  if (!mesh.file) return skip(`the probe couldn't write ${mesh.name}'s mesh`);
  if (mesh.isClosed === false)
    return skip(`${mesh.name} isn't closed, so it isn't a solid`);
  if (mesh.triangles > MAX_SEWN_TRIANGLES)
    return skip(
      `${mesh.name} has ${mesh.triangles} triangles, more than the ${MAX_SEWN_TRIANGLES} PurpleCAD sews into a solid`,
    );
  meshes.delete(mesh.name);
  bodies.add(made[0]);
  return {
    kind: "meshConvert",
    name: entry.name,
    meshName: mesh.name,
    bodyName: made[0],
    file: mesh.file,
    volume: mesh.volume,
    repeated: 2 * (mesh.split?.quads ?? 0),
    frame: frameOf(mesh.component).elements.slice(),
  };
}

// A Delete Face on a faceted body removes single triangles, and the sew
// merges a triangle into the flat faces beside it, so the pick would name
// them all (occ_io.cc#MakeSolidFromMesh, keepApart).  Each step that makes
// such a body from a mesh is given the flat faces deleted from it later, as
// points and normals in the scene frame.
export function keepDeletedTriangles(steps) {
  const fromMesh = new Map();
  const bodyMakers = new Map();
  for (const s of steps) {
    if (s.kind === "mesh")
      fromMesh.set(s.meshName, [
        ...((s.replaces && fromMesh.get(s.meshName)) || []),
        s,
      ]);
    else if (s.kind === "meshConvert")
      bodyMakers.set(s.bodyName, [...(fromMesh.get(s.meshName) ?? []), s]);
    else if (s.kind === "deleteFaces" && bodyMakers.has(s.bodyName)) {
      const picks = s.faces
        .filter((_, k) => s.flat[k])
        .flatMap((f) => [...f.point, ...f.normal]);
      for (const m of bodyMakers.get(s.bodyName))
        m.keepApart = [...(m.keepApart ?? []), ...picks];
    }
  }
}

export function meshStepIO(step) {
  if (step.kind === "mesh")
    return {
      reads: step.replaces ? [meshIO(step.meshName)] : [],
      writes: [meshIO(step.meshName)],
    };
  return {
    reads: [meshIO(step.meshName)],
    writes: [meshIO(step.meshName), `body:${step.bodyName}`],
  };
}

// The probe's STL in the scene: its points (cm, in the component's frame)
// through `frame`, centred on their bounding box, welded.
async function readMesh(step, meshFiles) {
  const bytes = meshFiles?.get(step.file);
  if (!bytes)
    throw new Error(
      `${step.name}: its mesh, ${step.file}, wasn't given with the dump; choose it with the dump to bring the mesh across`,
    );
  const buffer =
    bytes instanceof ArrayBuffer
      ? bytes
      : bytes.buffer.slice(
          bytes.byteOffset,
          bytes.byteOffset + bytes.byteLength,
        );
  const read = new STLLoader().parse(buffer).attributes.position.array;
  const raw = read.subarray(0, read.length - 9 * (step.repeated ?? 0));
  const m = new THREE.Matrix4().fromArray(step.frame);
  const v = new THREE.Vector3();
  const box = new THREE.Box3();
  const p = new Array(raw.length);
  for (let i = 0; i < raw.length; i += 3) {
    v.set(raw[i], raw[i + 1], raw[i + 2]).applyMatrix4(m);
    [p[i], p[i + 1], p[i + 2]] = [v.x, v.y, v.z];
    box.expandByPoint(v);
  }
  const centre = box.getCenter(new THREE.Vector3());
  for (let i = 0; i < p.length; i += 3) {
    p[i] -= centre.x;
    p[i + 1] -= centre.y;
    p[i + 2] -= centre.z;
  }
  const { geometryData, report } = await weldForImport({
    positions: p,
    normals: null,
    indices: null,
  });
  return { geometryData, report, centre };
}

// Signed volume of a closed mesh, from the tetrahedra its triangles make
// with the origin.
export function meshVolume({ positions: p, indices }) {
  const tri = indices ?? [...Array(p.length / 3).keys()];
  let sum = 0;
  for (let t = 0; t < tri.length; t += 3) {
    const [a, b, c] = [tri[t], tri[t + 1], tri[t + 2]].map((i) => 3 * i);
    sum +=
      p[a] * (p[b + 1] * p[c + 2] - p[b + 2] * p[c + 1]) -
      p[a + 1] * (p[b] * p[c + 2] - p[b + 2] * p[c]) +
      p[a + 2] * (p[b] * p[c + 1] - p[b + 1] * p[c]);
  }
  return sum / 6;
}

// Fusion's volume of the mesh against the mesh as read: a wrong file, frame
// or weld shows here before anything is built on it.  Float32 points in a
// binary STL put the two a few parts in ten million apart.
function checkVolume(step, geometryData) {
  if (step.volume == null) return;
  const ours = Math.abs(meshVolume(geometryData));
  if (Math.abs(ours - step.volume) > 1e-5 * step.volume)
    throw new Error(
      `${step.name}: ${step.meshName}'s mesh reads as ${ours.toPrecision(7)} cm3, where Fusion's is ${step.volume.toPrecision(7)}`,
    );
}

async function addMeshBody(step, name, meshFiles, notes) {
  const { geometryData, report, centre } = await readMesh(step, meshFiles);
  checkVolume(step, geometryData);
  if (report?.openEdges)
    notes.push(
      `${step.name}: ${step.meshName} isn't closed (${report.openEdges} open edges)`,
    );
  const s = useStore.getState();
  const id = maxItemId(s.history) + 1;
  // The mesh is centred on `centre`, so the picks are moved with it.
  const keepTriangles = step.keepApart?.map((v, i) =>
    i % 6 < 3 ? v - centre.getComponent(i % 6) : v,
  );
  s.addItem({
    id,
    name,
    type: "csg",
    children: [],
    geometryData,
    ...(keepTriangles?.length && { keepTriangles }),
    position: { x: centre.x, y: centre.y, z: centre.z },
    rotation: { x: 0, y: 0, z: 0 },
    scale: { x: 1, y: 1, z: 1 },
  });
  useStore.getState().selectItem(null);
  await waitForSettled();
  return id;
}

// Builds a mesh or meshConvert step; `meshes` is name to { id, file } here.
// Returns the id of the body it made or kept.
export async function addMeshStep(step, ctx) {
  const { meshes, bodies, meshFiles, notes, shown } = ctx;
  if (step.kind === "mesh") {
    // Fusion's result, as the probe wrote it: PurpleCAD doesn't repeat
    // Fusion's repair or reduction, so the step won't follow an edit.
    if (step.replaces) {
      useStore.getState().deleteItem(meshes.get(step.meshName).id);
      await waitForSettled();
      notes.push(
        `${step.name}: ${step.meshName}'s mesh is taken from Fusion's result, as the probe wrote it`,
      );
    }
    const id = await addMeshBody(step, shown(step.meshName), meshFiles, notes);
    meshes.set(step.meshName, { id, file: step.file });
    return id;
  }
  // A faceted conversion: the mesh body is already the solid.  Built again
  // from the mesh the conversion took if that isn't the one here, which a
  // mesh feature that wasn't imported would leave.
  let { id, file } = meshes.get(step.meshName);
  const s = useStore.getState();
  if (file !== step.file) {
    s.deleteItem(id);
    await waitForSettled();
    id = await addMeshBody(step, shown(step.bodyName), meshFiles, notes);
  } else {
    checkVolume(step, s.items.find((i) => i.id === id).geometryData);
    if (shown(step.meshName) !== shown(step.bodyName))
      s.renameItem(id, shown(step.bodyName));
  }
  meshes.delete(step.meshName);
  bodies.set(step.bodyName, id);
  return id;
}
