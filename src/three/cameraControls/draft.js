// Draft tool commit + live preview.  Tapers the selected faces about the neutral
// (main) face's plane, ghosting the result over the source body.  Mirrors hole.js
// / emboss.js.

import * as THREE from "three";
import { useStore } from "../../store";
import { activePrecision } from "../resolution.js";
import { withLivePolygons, UNIT_SCALE } from "../csgUtils.js";
import { chamferResultTransform } from "./chamferCommit.js";
import { DEFAULT_MESH_COLOR, WIREFRAME_EDGE_COLOR } from "../theme.js";
import { releaseSolid } from "../solidCache.js";
import { createGhost } from "./ghostSource.js";

// Source snapshot + draft params for the active draft tool, or null until a
// neutral face and at least one face to taper are picked.
export function buildDraftRecipe(items, printPrecision) {
  const dt = useStore.getState().draftTool;
  if (!dt || !dt.neutral || !dt.faces || dt.faces.length === 0) return null;
  const item = items.find((i) => i.id === dt.itemId);
  if (!item) return null;
  const source = dt.source
    ? dt.source
    : withLivePolygons({ ...item }, items, printPrecision);
  return {
    item,
    source,
    neutral: dt.neutral,
    faces: dt.faces,
    angleDeg: dt.angleDeg,
    flip: !!dt.flip,
  };
}

export async function commitDraft({ items, printPrecision }) {
  const recipe = buildDraftRecipe(items, printPrecision);
  if (!recipe) return false;
  const editEntryId = useStore.getState().draftTool?.editEntryId;
  try {
    if (!(await commitDraftRecipe(recipe, items, printPrecision, editEntryId)))
      return false;
  } catch (e) {
    useStore.getState().setToolError(e?.message || "Draft failed.");
    return false;
  }
  useStore.getState().cancelDraftTool();
  return true;
}

// The draft itself, as a new step or in place of `editEntryId`'s.
export async function commitDraftRecipe(
  { item, source, neutral, faces, angleDeg, flip },
  items,
  printPrecision,
  editEntryId = null,
) {
  const { draftItem, withCommitGuard } = await import("../occClient.js");
  const result = await withCommitGuard(() =>
    draftItem({
      source,
      neutral,
      faces,
      angleDeg,
      flip,
      allItems: items,
      printPrecision,
    }),
  );
  if (!result) return false;
  const { geometryData, centerOffset } = result;
  const { position, basePos } = chamferResultTransform(source, centerOffset);
  const store = useStore.getState();
  store._cameraControls?.clearDraftPreview?.();
  const regenerator = {
    kind: "draft",
    drawnScale: true,
    source,
    neutral,
    faces,
    angleDeg,
    flip,
    centerOffset,
    basePosition: basePos,
    regeneratedAt: printPrecision,
  };
  if (editEntryId != null) {
    store.updateDraftEntry(editEntryId, {
      regenerator,
      position,
      scale: { ...UNIT_SCALE },
      geometryData,
    });
    // Fresh committed geometry stays (no recompute) — drop the stale cached solid.
    releaseSolid(editEntryId);
  } else {
    store.modifyItem(
      item.id,
      // Built on the body as drawn, so its own scale is in the result.
      {
        type: "csg",
        position,
        scale: { ...UNIT_SCALE },
        regenerator,
        geometryData,
      },
      "Draft",
    );
  }
  return true;
}

export function createDraftPreviewHelpers({ scene, itemsRef, objectsRef }) {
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
  const clearDraftPreview = () => {
    requestId++;
    removePreview();
    unghostSource();
    useStore.getState().setToolError(null);
  };

  const updateDraftPreview = async () => {
    const myRequest = ++requestId;
    const items = itemsRef.current;
    const printPrecision = activePrecision();
    const recipe = buildDraftRecipe(items, printPrecision);
    if (!recipe) {
      clearDraftPreview();
      return;
    }
    let result;
    try {
      const { draftItem } = await import("../occClient.js");
      result = await draftItem({
        source: recipe.source,
        neutral: recipe.neutral,
        faces: recipe.faces,
        angleDeg: recipe.angleDeg,
        flip: recipe.flip,
        allItems: items,
        printPrecision,
      });
    } catch (e) {
      if (myRequest === requestId)
        useStore.getState().setToolError(e?.message || "Draft failed.");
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

  return { updateDraftPreview, clearDraftPreview };
}
