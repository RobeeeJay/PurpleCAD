// Fusion bodies that no feature in the dump explains, brought in as they are:
// a direct-modelling design has no timeline at all, only its finished bodies;
// a Base Feature holds bodies made outside the timeline; and some steps can't
// be read or have no counterpart here.  The probe exports the bodies to a STEP
// file beside the dump, so each comes across as its exact shape, the recipe
// an imported STEP body has, and later steps can work on it.  Nothing in one
// follows a variable.

import * as THREE from "three";
import { useStore } from "../../store";
import { maxItemId } from "../../store/internals.js";
import { waitForSettled } from "../../api/settle.js";
import { finalizeImportedMesh } from "../importGeometry.js";
import { importStepSolids } from "../occClient.js";
import { activePrecision } from "../resolution.js";
import { meshSteps } from "./meshes.js";

// The frame a STEP file is read into: Fusion's Z up turned to the scene's Y
// up, (x, y, z) to (x, z, -y), as finalizeImportedMesh and the shape's own
// recipe have it.
const READ_FRAME = new THREE.Matrix4().set(
  ...[1, 0, 0, 0],
  ...[0, 0, 1, 0],
  ...[0, -1, 0, 0],
  ...[0, 0, 0, 1],
);

// One step for each component's solids in `file`.  `place(component)` takes
// the component's frame, which the dump's boxes are in, to the file's; and
// `frame(component)` the file's to the scene.
function solidSteps(name, listed, file, place, frame, bodies, report) {
  const byComponent = new Map();
  const before = new Set(bodies);
  for (const b of listed) {
    if (b.isSolid === false) {
      report.push(
        `${name}: ${b.name} is not imported yet, because it is a surface, not a solid`,
      );
      continue;
    }
    if (!(b.volume > 0) || !b.min || !b.max) continue;
    byComponent.set(b.component, [...(byComponent.get(b.component) ?? []), b]);
  }
  return [...byComponent].map(([component, own]) => {
    for (const b of own) bodies.add(b.name);
    return {
      kind: "solids",
      name,
      file,
      component,
      place: place(component).elements.slice(),
      frame: frame(component).elements.slice(),
      bodies: own.map(({ name, volume, min, max }) => ({
        name,
        volume,
        min,
        max,
        replaces: before.has(name),
      })),
      // The names a body here may go by when the step is built, to say so
      // when one taken away was several of Fusion's.
      live: [...bodies].filter((n) => !own.some((b) => b.name === n)),
    };
  });
}

// A design with no timeline, from the STEP file of the finished design, which
// has every body where its component's occurrence puts it.
export function finishedSteps(
  probe,
  bodies,
  meshes,
  frames,
  toScene,
  frameOf,
  report,
) {
  const name = "Finished bodies";
  const still = new THREE.Matrix4();
  const steps = meshSteps(
    { name, entityType: "Mesh", meshBodies: probe.meshBodies },
    meshes,
    bodies,
    frameOf,
    report,
  );
  if (!probe.step) {
    if (probe.bodies?.length)
      report.push(
        `${name}: not imported yet, because the probe couldn't export the design to STEP${probe.stepError ? ` (${probe.stepError})` : ""}`,
      );
    return steps;
  }
  report.push(
    "This design has no timeline to rebuild, so its bodies come in as Fusion finished them.",
  );
  return [
    ...steps,
    ...solidSteps(
      name,
      probe.bodies ?? [],
      probe.step,
      (c) => frames.get(c) ?? still,
      () => toScene,
      bodies,
      report,
    ),
  ];
}

// How far a box is from another, by the corner coordinate furthest out.
const boxGap = (a, min, max) =>
  Math.max(
    ...[0, 1, 2].flatMap((k) => [
      Math.abs(a.min.getComponent(k) - min[k]),
      Math.abs(a.max.getComponent(k) - max[k]),
    ]),
  );

// The solid in the file that each of the step's bodies is.  Fusion's names
// don't always reach the file, and a design can hold a dozen of one screw, so
// a body is the solid whose box is its own, told from one of the same box (a
// screw in a sleeve) by its volume.  The volume alone can't say: Fusion's was
// up to 0.61% from the exact one on solids whose boxes agreed to a micron.
function matchSolids(step, solids) {
  const toComponent = new THREE.Matrix4().fromArray(step.place).invert();
  const v = new THREE.Vector3();
  const boxes = new Map();
  const boxOf = (s) => {
    if (!boxes.has(s)) {
      const box = new THREE.Box3();
      const p = s.positions;
      for (let i = 0; i < p.length; i += 3)
        box.expandByPoint(
          v
            .set(p[i], p[i + 1], p[i + 2])
            .multiplyScalar(0.1)
            .applyMatrix4(toComponent),
        );
      boxes.set(s, box);
    }
    return boxes.get(s);
  };
  const sizeOf = (b) => Math.hypot(...b.max.map((m, k) => m - b.min[k]));
  const missOf = (b, volume, box) => {
    const off = Math.abs(volume / 1000 / b.volume - 1);
    const gap = boxGap(box, b.min, b.max) / sizeOf(b);
    return off < 0.02 && gap < 0.05 ? gap + off : Infinity;
  };
  const free = new Set(solids);
  const found = step.bodies.map((b) => {
    let best = null;
    for (const s of free) {
      const miss = missOf(b, s.volume, boxOf(s));
      if (miss < (best?.miss ?? Infinity)) best = { s, miss };
    }
    if (best) free.delete(best.s);
    return best?.s ?? null;
  });
  // A body in several lumps is one body in Fusion and that many solids in the
  // file: every solid left over inside its box, if together they are its size.
  const lumps = step.bodies.map((b, i) => {
    if (found[i]) return null;
    const within = new THREE.Box3(
      new THREE.Vector3(...b.min),
      new THREE.Vector3(...b.max),
    ).expandByScalar(1e-3 * sizeOf(b));
    const own = [...free].filter(
      (s) => !s.joined && within.containsBox(boxOf(s)),
    );
    if (own.length < 2) return null;
    const box = own.reduce((all, s) => all.union(boxOf(s)), new THREE.Box3());
    const volume = own.reduce((sum, s) => sum + s.volume, 0);
    if (missOf(b, volume, box) === Infinity) return null;
    for (const s of own) free.delete(s);
    return own;
  });
  return { found, lumps };
}

// Takes away the bodies here that the step's own take the place of, leaving
// any the file doesn't hold as it was.
async function clearReplaced(step, found, { bodies, notes, shown }) {
  const names = step.bodies
    .filter((b, i) => b.replaces && found[i] && bodies.has(b.name))
    .map((b) => b.name);
  const ids = new Set(names.map((n) => bodies.get(n)));
  const lost = step.live.filter((n) => ids.has(bodies.get(n)));
  if (lost.length)
    notes.push(
      `${step.name}: ${lost.map(shown).join(", ")} went with the body it replaced, which was one body here`,
    );
  // Names sharing a body are let go first, or the new body of one would be
  // taken for the other's (BodyNames).
  for (const n of names)
    if (names.some((m) => m !== n && bodies.get(m) === bodies.get(n)))
      bodies.delete(n);
  for (const id of ids) {
    if (useStore.getState().items.some((i) => i.id === id))
      useStore.getState().deleteItem(id);
    await waitForSettled();
  }
}

// Fusion's Remove.
export async function removeBody(step, bodies, notes) {
  const id = bodies.get(step.bodyName);
  // Lumps or copies Fusion named apart are one body here; removing it
  // would take the others too.
  const shared = [...bodies]
    .filter(([n, i]) => i === id && n !== step.bodyName)
    .map(([n]) => n);
  const live = useStore
    .getState()
    .items.find((i) => i.id === id && i.visible !== false);
  if (shared.length)
    notes.push(
      `${step.name}: ${step.bodyName} left in, because it is one body here with ${shared.join(", ")}`,
    );
  else if (!live)
    // A later step consumed it: deleting it would undo that step.
    throw new Error(
      `${step.name}: ${step.bodyName} is no longer a body of its own here`,
    );
  else {
    useStore.getState().deleteItem(id);
    await waitForSettled();
  }
  bodies.delete(step.bodyName);
}

const solidsOf = (bytes, groups) =>
  importStepSolids({
    stepText: new TextDecoder().decode(bytes),
    printPrecision: activePrecision(useStore.getState()),
    groups,
  });

// The step's solids, one for each of its bodies (null for one the file
// lacks).  `files` are those chosen with the dump, by name, and `read` keeps
// each file's solids for the design's other components.
export async function findSolids(step, { files, read }) {
  if (!read.has(step.file)) {
    const bytes = files?.get(step.file);
    if (!bytes)
      throw new Error(
        `${step.name}: its bodies are in ${step.file}, which wasn't given with the dump; choose it with the dump to bring them across`,
      );
    read.set(step.file, await solidsOf(bytes));
  }
  const solids = read.get(step.file);
  const { found, lumps } = matchSolids(step, solids);
  const groups = lumps
    .filter(Boolean)
    .map((own) => own.map((s) => solids.indexOf(s)));
  if (!groups.length) return found;
  const joined = await solidsOf(files.get(step.file), groups);
  // Kept with the file's own, for the next to look for the same body.
  for (const s of joined) s.joined = true;
  read.set(step.file, [...solids, ...joined]);
  return found.map((s, i) => s ?? (lumps[i] ? joined.shift() : null));
}

// Builds a "solids" step.
export async function addSolids(step, { files, read, bodies, notes, shown }) {
  const found = await findSolids(step, { files, read });
  const turn = new THREE.Matrix4()
    .fromArray(step.frame)
    .multiply(READ_FRAME.clone().invert());
  const rotation = new THREE.Euler().setFromRotationMatrix(turn);
  await clearReplaced(step, found, { bodies, notes, shown });
  const made = [];
  const missing = [];
  step.bodies.forEach((b, i) => {
    const solid = found[i];
    if (!solid) {
      missing.push(b.name);
      return;
    }
    const { geometryData, center } = finalizeImportedMesh(
      solid.positions,
      solid.indices,
    );
    const at = new THREE.Vector3(center.x, center.y, center.z).applyMatrix4(
      turn,
    );
    const s = useStore.getState();
    const id = maxItemId(s.history) + 1;
    s.addItem({
      id,
      name: shown(b.name),
      type: "csg",
      children: [],
      geometryData: { ...geometryData, edges: solid.edges },
      regenerator: {
        kind: "importedShape",
        brep: solid.brep,
        regeneratedAt: activePrecision(s),
      },
      position: { x: at.x, y: at.y, z: at.z },
      rotation: { x: rotation.x, y: rotation.y, z: rotation.z },
      scale: { x: 1, y: 1, z: 1 },
    });
    bodies.set(b.name, id);
    made.push(id);
  });
  if (missing.length)
    notes.push(
      `${step.name}: no solid in ${step.file} is the size and in the place of ${missing.map(shown).join(", ")}. Fusion may leave a hidden body out of the file: show it there and run the probe again`,
    );
  useStore.getState().selectItem(null);
  await waitForSettled();
  return { made, missing };
}

// The bodies a timeline step made or changed (probe version 19), each
// component's in a file of its own and in the component's frame, and a remove
// for each body it used up.
export function broughtSteps(entry, bodies, frameOf, report) {
  const still = new THREE.Matrix4();
  const { files, gone } = entry.solids;
  const steps = files.flatMap((f) => {
    if (f.file)
      return solidSteps(
        entry.name,
        f.bodies,
        f.file,
        () => still,
        frameOf,
        bodies,
        report,
      );
    report.push(
      `${entry.name}: ${f.bodies.map((b) => b.name).join(", ")} not imported yet, because the probe couldn't export ${f.bodies.length > 1 ? "them" : "it"} (${f.fileError})`,
    );
    return [];
  });
  if (steps.length)
    report.push(
      `${entry.name}: ${steps.flatMap((s) => s.bodies.map((b) => b.name)).join(", ")} taken from Fusion's result as the probe wrote it, so no variable changes this step`,
    );
  for (const b of gone)
    if (bodies.delete(b.name))
      steps.push({ kind: "remove", name: entry.name, bodyName: b.name });
  return steps;
}
