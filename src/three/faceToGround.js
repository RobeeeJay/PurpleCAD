// Lay a body flat on a picked face: turn it so the face looks straight down,
// then drop it so its lowest point touches the ground (scene Y = 0).
import * as THREE from "three";
import { growFace, meshTopology } from "./meshPickCache.js";

// Triangles that turn by less than this still belong to the picked face.  An
// imported STL's "flat" face is a few microns out of plane, so one triangle's
// normal can be off by more than the face's; the area-weighted normal of the
// whole flat region averages that noise out.
const FLAT_COS = Math.cos((0.5 * Math.PI) / 180);

// The area-weighted normal, in the geometry's own frame, of the flat face that
// contains triangle `faceIndex`.
export function flatFaceNormal(geometry, faceIndex) {
  const tris = growFace(meshTopology(geometry), faceIndex, FLAT_COS);
  const p = geometry.attributes.position;
  const index = geometry.index;
  const vi = (k) => (index ? index.getX(k) : k);
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const c = new THREE.Vector3();
  const sum = new THREE.Vector3();
  for (const t of tris) {
    a.fromBufferAttribute(p, vi(3 * t));
    b.fromBufferAttribute(p, vi(3 * t + 1));
    c.fromBufferAttribute(p, vi(3 * t + 2));
    // The cross product's length is twice the area: that is the weighting.
    sum.add(b.sub(a).cross(c.sub(a)));
  }
  return sum.normalize();
}

// Whether the face under triangle `faceIndex` is flat, so a body can lie on
// it. A face is every triangle of the same surface, and it is flat only if all
// of them lie in the picked triangle's plane (within FACE_FLAT_COS, looser
// than FLAT_COS because single triangles of a "flat" imported face tilt by a
// few tenths of a degree). Which triangles share the surface:
// - exactFaces (an untouched OCC tessellation, which gives each face its own
//   vertices): those reachable through shared vertex INDICES -- exactly the
//   OCC face, so a plane meeting a fillet smoothly is still its own face;
// - otherwise (a plain extrude, an imported mesh): neighbours that turn by
//   less than smoothDeg, the curve-detection angle edge picking uses.
const FACE_FLAT_COS = Math.cos((1 * Math.PI) / 180);
export function faceIsFlat(geometry, faceIndex, { exactFaces, smoothDeg }) {
  const topo = meshTopology(geometry);
  const n = topo.normals;
  const region = exactFaces
    ? sharedVertexFace(geometry, faceIndex)
    : growFace(topo, faceIndex, Math.cos((smoothDeg * Math.PI) / 180));
  const [sx, sy, sz] = [
    n[3 * faceIndex],
    n[3 * faceIndex + 1],
    n[3 * faceIndex + 2],
  ];
  for (const t of region) {
    const [x, y, z] = [n[3 * t], n[3 * t + 1], n[3 * t + 2]];
    if (Math.hypot(x, y, z) < 0.5) continue; // degenerate: no direction
    if (x * sx + y * sy + z * sz < FACE_FLAT_COS) return false;
  }
  return true;
}

// The triangles connected to `seed` through shared vertex indices.
function sharedVertexFace(geometry, seed) {
  const idx = geometry.index;
  const T = idx.count / 3;
  const trisOf = new Map();
  for (let t = 0; t < T; t++)
    for (let k = 0; k < 3; k++) {
      const v = idx.getX(3 * t + k);
      const list = trisOf.get(v);
      if (list) list.push(t);
      else trisOf.set(v, [t]);
    }
  const seen = new Uint8Array(T);
  const out = [seed];
  seen[seed] = 1;
  for (let h = 0; h < out.length; h++)
    for (let k = 0; k < 3; k++)
      for (const q of trisOf.get(idx.getX(3 * out[h] + k)))
        if (!seen[q]) {
          seen[q] = 1;
          out.push(q);
        }
  return out;
}

// The flat end of a cylinder or cone under a click, as {normal, point} in the
// body's local frame, or null when the click is on the curved side or on a
// cone's point. These shapes are drawn by a shader inside a box (sceneBuilder),
// so the face can't come from mesh triangles; it comes from the click test's
// own normal instead. An end lies in the box's top or bottom face, so dropping
// by the box's vertices is exact once an end faces down. The cone's click test
// uses a cylinder of its LARGER radius, so a click must also fall inside the
// end's own radius. Top is +Y, as THREE.CylinderGeometry has it.
export function flatEndOf(type, dims, localNormal, localPoint) {
  const n = localNormal.clone().normalize();
  if (Math.abs(n.y) < 0.999) return null;
  const top = n.y > 0;
  const radius =
    type === "cylinder"
      ? dims.radius
      : type === "cone"
        ? top
          ? dims.radiusTop
          : dims.radiusBottom
        : 0;
  if (!(radius > 0)) return null;
  if (Math.hypot(localPoint.x, localPoint.z) > radius * (1 + 1e-6)) return null;
  return {
    normal: { x: 0, y: top ? 1 : -1, z: 0 },
    point: { x: localPoint.x, y: localPoint.y, z: localPoint.z },
  };
}

// The mesh pose that puts the face (normal and point in the mesh's local
// frame) face-down on the ground.  It turns about the picked point, so the
// body stays roughly where it was instead of swinging round its origin.
export function faceDownPose(mesh, localNormal, localPoint) {
  mesh.updateMatrixWorld(true);
  const normal = localNormal
    .clone()
    .applyMatrix3(new THREE.Matrix3().getNormalMatrix(mesh.matrixWorld))
    .normalize();
  const pivot = mesh.localToWorld(localPoint.clone());
  const turn = new THREE.Quaternion().setFromUnitVectors(
    normal,
    new THREE.Vector3(0, -1, 0),
  );
  const quaternion = turn.clone().multiply(mesh.quaternion);
  const position = mesh.position.clone().sub(pivot).applyQuaternion(turn);
  position.add(pivot);
  position.y -= lowestY(mesh.geometry, position, quaternion, mesh.scale);
  return { position, quaternion };
}

// The lowest world Y of the geometry at this pose, from its vertices: a
// rotated bounding box reaches lower than the body does, and dropping by it
// would leave the body floating.
function lowestY(geometry, position, quaternion, scale) {
  const m = new THREE.Matrix4().compose(position, quaternion, scale);
  const p = geometry.attributes.position;
  const v = new THREE.Vector3();
  let min = Infinity;
  for (let i = 0; i < p.count; i++) {
    v.fromBufferAttribute(p, i).applyMatrix4(m);
    if (v.y < min) min = v.y;
  }
  return min;
}

// The item's stored position and rotation for a mesh pose.  An extrude's mesh
// sits at the item position plus its centroid offset turned by the rotation,
// so the offset comes off under the NEW rotation.
export function itemPose(position, quaternion, extrudeLocalOffset) {
  const euler = new THREE.Euler().setFromQuaternion(quaternion, "XYZ");
  const off = extrudeLocalOffset
    ? new THREE.Vector3(
        extrudeLocalOffset.x,
        extrudeLocalOffset.y,
        extrudeLocalOffset.z,
      ).applyQuaternion(quaternion)
    : new THREE.Vector3();
  return {
    position: {
      x: position.x - off.x,
      y: position.y - off.y,
      z: position.z - off.z,
    },
    rotation: { x: euler.x, y: euler.y, z: euler.z },
  };
}
