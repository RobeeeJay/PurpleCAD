// Build a Fusion import plan (plan.js) into the open document: variables,
// sketches, extrudes and fillets, each through the same commit path its tool
// uses, waiting for the model to settle after every step.

import * as THREE from "three";
import { useStore } from "../../store";
import { maxItemId } from "../../store/internals.js";
import { buildExtrudeDef } from "../cameraControls/extrude.js";
import {
  buildChamferSourceAndSubGeo,
  commitChamferResult,
} from "../cameraControls/chamferCommit.js";
import { chamferOrFilletItem, withCommitGuard } from "../occClient.js";
import { buildBrushTransform } from "../csgUtils.js";
import { activePrecision } from "../resolution.js";
import { polyArea, polyAreaCentroid } from "../sceneObjects/polygonUtil.js";
import { extrudeProfile, sketchRegions } from "../../api/profiles.js";
import { waitForSettled } from "../../api/settle.js";

// How far a region's area may differ from the Fusion profile it stands for
// before the import says so.  The splines' fit is 1 um, far inside this.
const AREA_TOLERANCE = 1e-3;

const regionArea = (r) =>
  polyArea(r.polygon) - r.holes.reduce((s, h) => s + polyArea(h), 0);

function addSketch(step) {
  const s = useStore.getState();
  const id = maxItemId(s.history) + 1;
  s.addItem({
    id,
    name: step.name,
    type: "sketch",
    children: [],
    parentId: null,
    position: step.position,
    rotation: step.rotation,
    scale: { x: 1, y: 1, z: 1 },
    shapes: step.shapes,
    constraints: [],
  });
  // A selected sketch drops the viewport into sketch mode, which defers the
  // recalculation -- nothing would settle (src/api/README.md).
  useStore.getState().selectItem(null);
  return id;
}

// The sketch region Fusion extruded: nearest by area centroid, checked by area.
function matchRegion(sketch, profile, notes, stepName) {
  const regions = sketchRegions(sketch);
  if (!regions.length)
    throw new Error(`${stepName}: the sketch has no closed region`);
  const [fx, fy] = profile.centroid;
  let best = null;
  for (const r of regions) {
    const c = polyAreaCentroid(r.polygon);
    const d = Math.hypot(c.x - fx, c.y - fy);
    if (!best || d < best.d) best = { r, d };
  }
  const area = regionArea(best.r);
  const rel = Math.abs(area - profile.area) / profile.area;
  if (rel > AREA_TOLERANCE)
    notes.push(
      `${stepName}: the region's area is ${(area * 100).toFixed(3)} mm2, Fusion's profile ${(profile.area * 100).toFixed(3)} mm2`,
    );
  return best.r;
}

async function addExtrude(step, sketchId, notes) {
  const sketch = useStore.getState().items.find((i) => i.id === sketchId);
  const region = matchRegion(sketch, step.profile, notes, step.name);
  const id = maxItemId(useStore.getState().history) + 1;
  const def = buildExtrudeDef(
    extrudeProfile(sketch, region),
    step.depth,
    false,
    0,
    id,
  );
  useStore.getState().addItem({ ...def, name: step.bodyName ?? def.name });
  await waitForSettled();
  return id;
}

// World-frame points and normals into the frame the fillet searches: the
// body's OCC frame, which buildBrushTransform places in the world.  (A click
// records the same frame off the mesh; this needs no mesh, so it also runs
// under vitest.)
function localSelection(item, step) {
  const { position, rotation, scale } = buildBrushTransform(item);
  const inv = new THREE.Matrix4()
    .compose(
      new THREE.Vector3(position.x, position.y, position.z),
      new THREE.Quaternion().setFromEuler(
        new THREE.Euler(rotation.x || 0, rotation.y || 0, rotation.z || 0),
      ),
      new THREE.Vector3(scale.x, scale.y, scale.z),
    )
    .invert();
  const at = (p) => new THREE.Vector3(...p).applyMatrix4(inv);
  const edges = step.edges.map(({ a, b }) => {
    const pa = at(a);
    const pb = at(b);
    return { ax: pa.x, ay: pa.y, az: pa.z, bx: pb.x, by: pb.y, bz: pb.z };
  });
  const faces = step.faces.map(({ point, normal }) => {
    const c = at(point);
    const n = new THREE.Vector3(...normal).transformDirection(inv);
    return { nx: n.x, ny: n.y, nz: n.z, cx: c.x, cy: c.y, cz: c.z };
  });
  return { itemId: item.id, edges, faces };
}

async function addFillet(step, itemId) {
  const state = useStore.getState();
  const item = state.items.find((i) => i.id === itemId);
  const printPrecision = activePrecision();
  const amount = step.radius;
  const segments = 3;
  const { source, subGeo } = buildChamferSourceAndSubGeo({
    item,
    items: state.items,
    selectedSubGeometry: localSelection(item, step),
    amount,
    segments,
    printPrecision,
    editing: false,
  });
  const result = await withCommitGuard(() =>
    chamferOrFilletItem({
      source,
      subGeo,
      amount,
      angleRad: null,
      segments,
      allItems: state.items,
      printPrecision,
    }),
  );
  if (!result) throw new Error(`${step.name}: the fillet was refused`);
  commitChamferResult(
    item,
    source,
    result,
    subGeo,
    {
      kind: "chamfer",
      amount,
      segments,
      angleRad: null,
      regeneratedAt: printPrecision,
    },
    "Filleted",
  );
  await waitForSettled();
}

// Returns what was built and every note on the way.  A step that throws stops
// the import there: later steps build on it.
export async function executeFusionPlan(plan) {
  const notes = [...plan.report];
  const built = [];
  const s = useStore.getState();
  const names = new Set(plan.variables.map((v) => v.name));
  const clashes = s.variables.filter((v) => names.has(v.name));
  if (clashes.length)
    notes.push(
      `Replaced existing variables: ${clashes.map((v) => v.name).join(", ")}`,
    );
  s.setVariables([
    ...s.variables.filter((v) => !names.has(v.name)),
    ...plan.variables,
  ]);
  await waitForSettled();

  const sketches = new Map();
  const bodies = new Map();
  try {
    for (const step of plan.steps) {
      if (step.kind === "sketch") {
        const id = addSketch(step);
        sketches.set(step.name, id);
        built.push({ step: step.name, id });
        if (step.splineDeviationMm > 0)
          notes.push(
            `${step.name}: splines rebuilt as cubic beziers within ${step.splineDeviationMm.toExponential(1)} mm`,
          );
        await waitForSettled();
      } else if (step.kind === "extrude") {
        const id = await addExtrude(step, sketches.get(step.sketch), notes);
        bodies.set(step.bodyName, id);
        built.push({ step: step.name, id });
      } else if (step.kind === "fillet") {
        const id = bodies.get(step.bodyName);
        await addFillet(step, id);
        built.push({ step: step.name, id });
      }
    }
  } catch (err) {
    notes.push(`Stopped: ${err.message}`);
    return { ok: false, built, notes };
  }
  return { ok: true, built, notes };
}
