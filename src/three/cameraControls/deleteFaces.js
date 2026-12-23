// Delete Face: faces go and the faces round them are extended over the gap,
// as Fusion's Delete Face does on a solid (native DeleteFaces, occ_modify.cc).
// The commit is shared by the tool and the Fusion import; the result carries
// its recipe, so a recalc rebuilds it on its live source.  The tool's live
// preview ghosts the result over the body, as draft.js does.

import * as THREE from "three";
import { useStore } from "../../store";
import { activePrecision } from "../resolution.js";
import { withLivePolygons, withLiveDepth, UNIT_SCALE } from "../csgUtils.js";
import { chamferResultTransform } from "./chamferCommit.js";
import { DEFAULT_MESH_COLOR, WIREFRAME_EDGE_COLOR } from "../theme.js";
import { releaseSolid } from "../solidCache.js";
import { createGhost } from "./ghostSource.js";

const snapshot = (item, items, printPrecision) =>
  withLivePolygons(
    withLiveDepth({ ...item }, item.depth),
    items,
    printPrecision,
  );

// Deletes `faces` (picks in the item's local frame) from `item` and records
// a "Deleted faces" step, or rewrites step `editEntryId` in place.  Throws
// OCC's reason when the gap can't be closed.
export async function commitDeleteFaces({
  item,
  items,
  faces,
  printPrecision,
  source = snapshot(item, items, printPrecision),
  editEntryId = null,
}) {
  const { deleteFacesItem, withCommitGuard } = await import("../occClient.js");
  const store = useStore.getState();
  const result = await withCommitGuard(() =>
    deleteFacesItem({ source, faces, allItems: items, printPrecision }),
  );
  if (!result) return false;
  const { geometryData, centerOffset } = result;
  const { position, basePos } = chamferResultTransform(source, centerOffset);
  const regenerator = {
    kind: "deleteFaces",
    drawnScale: true,
    source,
    faces,
    centerOffset,
    basePosition: basePos,
    regeneratedAt: printPrecision,
  };
  if (editEntryId != null) {
    store.updateDeleteFacesEntry(editEntryId, {
      regenerator,
      position,
      scale: { ...UNIT_SCALE },
      geometryData,
    });
    // Fresh committed geometry stays (no recompute): drop the stale cached solid.
    releaseSolid(editEntryId);
  } else
    store.modifyItem(
      item.id,
      {
        type: "csg",
        position,
        // Built on the body as drawn, so its own scale is in the result.
        scale: { ...UNIT_SCALE },
        regenerator,
        geometryData,
      },
      "Deleted faces",
    );
  return true;
}

// The open tool's body, source and faces, or null until a face is picked.
function toolRecipe(items, printPrecision) {
  const t = useStore.getState().deleteFacesTool;
  if (!t || t.itemId == null || !t.faces.length) return null;
  const item = items.find((i) => i.id === t.itemId);
  if (!item) return null;
  return {
    item,
    faces: t.faces,
    source: t.source ?? snapshot(item, items, printPrecision),
    editEntryId: t.editEntryId ?? null,
  };
}

// The tool's Confirm: a refusal goes on the tool's error line.
export async function commitDeleteFacesTool({ items, printPrecision }) {
  const recipe = toolRecipe(items, printPrecision);
  if (!recipe) return false;
  const store = useStore.getState();
  let done;
  try {
    done = await commitDeleteFaces({ ...recipe, items, printPrecision });
  } catch (e) {
    store.setToolError(e?.message || "Delete Face failed.");
    return false;
  }
  if (!done) {
    store.setToolError("Delete Face found none of its faces.");
    return false;
  }
  store._cameraControls?.clearDeleteFacesPreview?.();
  store.cancelDeleteFacesTool();
  return true;
}

export function createDeleteFacesPreviewHelpers({
  scene,
  itemsRef,
  objectsRef,
}) {
  let previewGroup = null;
  const { ghost: ghostSource, unghost: unghostSource } =
    createGhost(objectsRef);
  let requestId = 0;

  const removePreview = () => {
    if (!previewGroup) return;
    scene.remove(previewGroup);
    previewGroup.traverse((o) => {
      o.geometry?.dispose();
      o.material?.dispose();
    });
    previewGroup = null;
  };
  const clearDeleteFacesPreview = () => {
    requestId++;
    removePreview();
    unghostSource();
    useStore.getState().setToolError(null);
  };

  const updateDeleteFacesPreview = async () => {
    const myRequest = ++requestId;
    const items = itemsRef.current;
    const printPrecision = activePrecision();
    const recipe = toolRecipe(items, printPrecision);
    if (!recipe) {
      clearDeleteFacesPreview();
      return;
    }
    let result;
    try {
      const { deleteFacesItem } = await import("../occClient.js");
      result = await deleteFacesItem({
        source: recipe.source,
        faces: recipe.faces,
        allItems: items,
        printPrecision,
      });
    } catch (e) {
      if (myRequest === requestId)
        useStore.getState().setToolError(e?.message || "Delete Face failed.");
      return;
    }
    if (myRequest !== requestId || !result) return;
    useStore.getState().setToolError(null);

    const { positions, indices } = result.geometryData;
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute(
      "position",
      new THREE.BufferAttribute(new Float32Array(positions), 3),
    );
    if (indices)
      geometry.setIndex(new THREE.BufferAttribute(new Uint32Array(indices), 1));
    geometry.computeVertexNormals();
    const { position, rotation } = chamferResultTransform(
      recipe.source,
      result.centerOffset,
    );

    ghostSource(recipe.item.id);
    removePreview();
    const group = new THREE.Group();
    const fill = new THREE.Mesh(
      geometry,
      new THREE.MeshStandardMaterial({
        color: DEFAULT_MESH_COLOR,
        roughness: 0.55,
        metalness: 0,
        transparent: true,
        opacity: 0.92,
      }),
    );
    fill.renderOrder = 990;
    group.add(fill);
    const lines = new THREE.LineSegments(
      new THREE.EdgesGeometry(geometry),
      new THREE.LineBasicMaterial({
        color: WIREFRAME_EDGE_COLOR,
        depthTest: false,
      }),
    );
    lines.renderOrder = 999;
    group.add(lines);
    group.position.set(position.x, position.y, position.z);
    group.rotation.set(rotation.x || 0, rotation.y || 0, rotation.z || 0);
    scene.add(group);
    previewGroup = group;
  };

  return { updateDeleteFacesPreview, clearDeleteFacesPreview };
}
