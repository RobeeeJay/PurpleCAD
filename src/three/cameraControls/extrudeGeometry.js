// Geometry helpers for the extrude flow: build the translucent preview prism,
// and read a body face's exact outline as a profile.  No scene/store state —
// split out of extrude.js so that file stays focused on the hover/click/commit
// pipeline.

import * as THREE from "three";
import { CUT_FACE_HIGHLIGHT, EXTRUDE_FACE_HIGHLIGHT } from "../theme.js";
import { polyArea, polyCentroid } from "../sceneObjects.js";
import { loopShapesKey } from "../sceneObjects/closedLoops.js";
import { buildBrushTransform } from "../csgUtils.js";

// Build the translucent preview prism for a profile + depth.  Returns the mesh
// (positioned/oriented in world space); the caller owns adding/removing it from
// the scene.  cutMode tints it red (subtracts) vs blue (adds).  startOffset
// shifts the prism's base along the profile normal (local +Z) so the extrude
// can begin from a face / plane other than the sketch plane.
export function makeExtrudePreviewMesh(
  profile,
  depth,
  cutMode,
  startOffset = 0,
) {
  const poly = profile.polygon2D;
  if (!poly || poly.length < 3) return null;
  const shape = new THREE.Shape(poly.map((p) => new THREE.Vector2(p.x, p.y)));
  (profile.holes || []).forEach((h) => {
    if (h && h.length >= 3)
      shape.holes.push(
        new THREE.Path(h.map((p) => new THREE.Vector2(p.x, p.y))),
      );
  });
  // ExtrudeGeometry only accepts a positive depth.  For a negative depth we
  // extrude by the absolute value then translate the geometry so the prism
  // extends in the -Z (sketch-local) direction instead.
  const absDepth = Math.max(0.05, Math.abs(depth));
  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: absDepth,
    bevelEnabled: false,
  });
  // Base sits at local z=0; negative depth pushes it to -absDepth.  startOffset
  // then slides the whole prism along the normal.
  const baseZ = (depth < 0 ? -absDepth : 0) + (startOffset || 0);
  if (baseZ !== 0) geo.translate(0, 0, baseZ);
  const mat = new THREE.MeshBasicMaterial({
    color: cutMode ? CUT_FACE_HIGHLIGHT : EXTRUDE_FACE_HIGHLIGHT,
    transparent: true,
    opacity: cutMode ? 0.5 : 0.35,
    side: THREE.DoubleSide,
    depthTest: true,
  });
  const mesh = new THREE.Mesh(geo, mat);
  const rot = profile.rotation;
  mesh.rotation.set(rot.x, rot.y, rot.z);
  const pos = profile.position;
  mesh.position.set(pos.x, pos.y, pos.z);
  mesh.renderOrder = 10;
  return mesh;
}

// A face profile from the exact outline of a body's flat face (the
// faceOutline op, in the body's local frame): the face's own loops, holes
// and exact curves, placed in the world as the body is, in a frame turned
// from +Z onto the face's normal about the face's centre of area -- so two
// clicks on one face make the same profile.  `pick` is the face pick that
// found it.  It replaced the convex hull of every mesh vertex facing the
// same way, which filled a face's holes and notches and took in any other
// face on that plane.
export function faceProfileFromOutline(outline, item, pick = null) {
  const { position, rotation, scale } = buildBrushTransform(item);
  const m = new THREE.Matrix4().compose(
    new THREE.Vector3(position.x, position.y, position.z),
    new THREE.Quaternion().setFromEuler(
      new THREE.Euler(rotation.x || 0, rotation.y || 0, rotation.z || 0),
    ),
    new THREE.Vector3(scale.x, scale.y, scale.z),
  );
  const toWorld = (x, y, z) => new THREE.Vector3(x, y, z).applyMatrix4(m);
  const normalWorld = new THREE.Vector3(...outline.normal)
    .applyMatrix3(new THREE.Matrix3().getNormalMatrix(m))
    .normalize();
  const origin = toWorld(...outline.centre);
  const q = new THREE.Quaternion().setFromUnitVectors(
    new THREE.Vector3(0, 0, 1),
    normalWorld,
  );
  const euler = new THREE.Euler().setFromQuaternion(q);
  const xLocal = new THREE.Vector3(1, 0, 0).applyQuaternion(q);
  const yLocal = new THREE.Vector3(0, 1, 0).applyQuaternion(q);
  const flat = (w) => {
    const rel = w.clone().sub(origin);
    return { x: rel.dot(xLocal), y: rel.dot(yLocal) };
  };
  const at = (a, i) => flat(toWorld(a[i], a[i + 1], a[i + 2]));
  // A stretched circle is an ellipse no run here describes: under a
  // non-uniform scale arcs and ellipses stay as their samples.
  const s = scale.x;
  const uniform =
    Math.abs(scale.y - s) < 1e-9 * Math.abs(s) &&
    Math.abs(scale.z - s) < 1e-9 * Math.abs(s);
  const runsOf = (raw) => {
    const runs = [];
    for (let i = 0; i < raw.length; i += 15) {
      const [start, count, kind] = raw.slice(i, i + 3);
      const q3 = raw.slice(i + 3, i + 15);
      if (kind === 1 && uniform) {
        const c = at(q3, 0);
        runs.push({
          start,
          count,
          type: "arc",
          cx: c.x,
          cy: c.y,
          r: q3[3] * Math.abs(s),
        });
      } else if (kind === 3 && uniform) {
        const c = at(q3, 0);
        const a = flat(toWorld(q3[0] + q3[3], q3[1] + q3[4], q3[2] + q3[5]));
        runs.push({
          start,
          count,
          type: "ellipse",
          cx: c.x,
          cy: c.y,
          rx: q3[6] * Math.abs(s),
          ry: q3[7] * Math.abs(s),
          rotation: Math.atan2(a.y - c.y, a.x - c.x),
        });
      } else if (kind === 2) {
        const [p0, p1, p2, p3] = [0, 3, 6, 9].map((k) => at(q3, k));
        runs.push({ start, count, type: "bezier", p0, p1, p2, p3 });
      }
    }
    return runs;
  };
  const loops = outline.loops.map((l) => {
    const pts = [];
    for (let i = 0; i < l.pts.length; i += 3) pts.push(at(l.pts, i));
    return { pts, runs: runsOf(l.runs) };
  });
  const [outer, ...holes] = loops;
  return {
    type: "face",
    polygon2D: outer.pts,
    holes: holes.map((h) => h.pts),
    curves2D: { outer: outer.runs, holes: holes.map((h) => h.runs) },
    position: { x: origin.x, y: origin.y, z: origin.z },
    rotation: { x: euler.x, y: euler.y, z: euler.z },
    normalWorld: { x: normalWorld.x, y: normalWorld.y, z: normalWorld.z },
    sourceItemId: item.id,
    ...(pick ? { facePick: pick } : null),
  };
}

// The face profile of the flat face `pick` names in `source`'s local frame,
// read off its shape; `source` carries its live sketch and depth, which the
// OCC bridge can't derive.  Null when the pick finds no flat face.
export async function readFaceProfile(source, items, pick, printPrecision) {
  const { faceOutline } = await import("../occClient.js");
  const outline = await faceOutline({
    source,
    subGeo: { faces: [pick] },
    allItems: items,
    printPrecision,
  });
  return outline ? faceProfileFromOutline(outline, source, pick) : null;
}

// Two face profiles are the same face (to toggle a second click off):
// aligned normals and the same centre of area.
export function sameFace(a, b) {
  if (a.type !== "face" || b.type !== "face") return false;
  const na = a.normalWorld,
    nb = b.normalWorld;
  if (na.x * nb.x + na.y * nb.y + na.z * nb.z < 0.999) return false;
  return (
    Math.hypot(
      a.position.x - b.position.x,
      a.position.y - b.position.y,
      a.position.z - b.position.z,
    ) < 1e-2
  );
}

// Which candidate region profile is the one an extrude was built from?
//
// Matches on the stored profile's POLYGON — relative area, centroid, and hole
// count — rather than "the smallest region containing the stored centroid".
// A ring-shaped profile's centroid sits inside its own hole, so a containment
// test skips the real region and matches a nested one instead, which made
// editing an extrude start on the wrong geometry.  Returns the index of the
// best candidate in `candidates`, or -1 when nothing matches the sketch.
export function bestProfileMatchIndex(sp, candidates) {
  if (!sp?.polygon2D) return -1;
  // The region bounded by the same sketch shapes is the profile's own, however
  // the sketch has been edited since (regionsForProfile); geometry decides
  // only between regions that share those shapes, or when none does.
  const key = loopShapesKey(sp.loopShapes);
  if (key && sp.loopShapes.outer.length) {
    const same = candidates
      .map((fp, i) => (loopShapesKey(fp?.loopShapes) === key ? i : -1))
      .filter((i) => i >= 0);
    if (same.length === 1) return same[0];
    if (same.length > 1) {
      const sub = bestProfileMatchIndex(
        { ...sp, loopShapes: null },
        same.map((i) => candidates[i]),
      );
      return sub >= 0 ? same[sub] : -1;
    }
  }
  const spArea = polyArea(sp.polygon2D);
  const spC = polyCentroid(sp.polygon2D);
  const spHoles = (sp.holes || []).length;
  let bestIdx = -1;
  let bestErr = Infinity;
  candidates.forEach((fp, i) => {
    if (!fp?.polygon2D || fp.sketchId !== sp.sketchId) return;
    const fC = polyCentroid(fp.polygon2D);
    // Relative area error tolerates a curve tessellated at a different
    // resolution; the centroid term separates same-area regions; a hole-count
    // mismatch is a strong (but not fatal) penalty.
    const err =
      Math.abs(polyArea(fp.polygon2D) - spArea) / Math.max(spArea, 1e-9) +
      Math.hypot(fC.x - spC.x, fC.y - spC.y) * 0.1 +
      ((fp.holes || []).length === spHoles ? 0 : 0.5);
    if (err < bestErr) {
      bestErr = err;
      bestIdx = i;
    }
  });
  return bestIdx;
}
