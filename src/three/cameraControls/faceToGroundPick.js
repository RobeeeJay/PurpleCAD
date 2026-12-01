// Face to Ground's clicks: the body, then the face of it to lay on the
// ground. Moved out of viewInteraction.js, which sits at its size limit.
import * as THREE from "three";
import { useStore } from "../../store";
import { faceIsFlat, flatEndOf, flatFaceNormal } from "../faceToGround.js";
import { primitiveDimensions } from "../sceneObjects/dimensions.js";

// Drawn by a shader inside a box (sceneBuilder), so their faces are not the
// mesh's triangles.
const SHADER_DRAWN = new Set(["sphere", "cylinder", "torus", "cone"]);
const plain = (v) => ({ x: v.x, y: v.y, z: v.z });

// An untouched OCC tessellation: it carries its real edges, and any op that
// welds or reorders vertices drops them (bodyOutline checks the same).
function hasExactFaces(item, geometry) {
  return (
    !!item.geometryData?.edges?.length &&
    !!geometry.index &&
    geometry.attributes.position.count ===
      item.geometryData.positions.length / 3
  );
}

// Handle a click while the tool is open. Returns false when it isn't. The
// face is kept in the body's local frame, so the preview and the commit both
// work from its rest pose. Other clicks change nothing, so the selection
// can't drift from the tool's body.
export function faceToGroundClick(hit, items) {
  const s = useStore.getState();
  const ftg = s.faceToGroundTool;
  if (!ftg) return false;
  const mesh = hit?.object;
  const it = mesh && items.find((i) => i.id === mesh.userData.itemId);
  if (!it || it.type === "sketch" || !ftg.picking) return true;
  const say = (m) => s.showNotification(m);

  if (ftg.picking === "object") {
    s.setFaceToGroundObject(it.id);
  } else if (it.id !== ftg.itemId) {
    say("That face is on another body. Use Select object to change body.");
  } else if (SHADER_DRAWN.has(it.type)) {
    // Only a cylinder's or cone's flat end is a face the box drops exactly.
    const q = mesh.getWorldQuaternion(new THREE.Quaternion()).invert();
    const end = flatEndOf(
      it.type,
      primitiveDimensions(it),
      hit.face.normal.clone().applyQuaternion(q),
      mesh.worldToLocal(hit.point.clone()),
    );
    if (end) s.setFaceToGroundFace(it.id, end.normal, end.point);
    else
      say(
        it.type === "sphere" || it.type === "torus"
          ? `Face to Ground can't lay a ${it.type}: it has no flat face.`
          : "Face to Ground can lay a cylinder or cone only on a flat end.",
      );
  } else if (hit.faceIndex != null) {
    const flat = faceIsFlat(mesh.geometry, hit.faceIndex, {
      exactFaces: hasExactFaces(it, mesh.geometry),
      smoothDeg: s.curveDetectionAngleDeg,
    });
    if (flat)
      s.setFaceToGroundFace(
        it.id,
        plain(flatFaceNormal(mesh.geometry, hit.faceIndex)),
        plain(mesh.worldToLocal(hit.point.clone())),
      );
    else say("That face is curved. Face to Ground needs a flat face.");
  }
  return true;
}
