// What a click on an open sketch selects: a point, then a line, then a
// region, as far as the selection-type widget allows.  Split out of
// sketchInteraction.js, which passes in the overlays and hit tests it uses.
import * as THREE from "three";
import { effectiveSketchSelTypes } from "../../store/selectionMode.js";
import { getSketchShapePoints } from "../sceneObjects/sketchShapes.js";
import { measurePicksVertex } from "../measure.js";
import { useStore } from "../../store";
import { getShapeLength } from "../sceneObjects.js";
import {
  isOffsetShapeIdx,
  isMirrorShapeIdx,
  isCircularPatternShapeIdx,
  isRectangularPatternShapeIdx,
  isCornerBridgeIdx,
  groupMembersOf,
} from "./sketchDragLifecycle.js";

export function createSketchElementSelect(
  {
    cameraRef,
    dimHintRef,
    itemsRef,
    multiSelectedRef,
    objectsRef,
    renderer,
    selectedIdRef,
    sketchShapesGroupRef,
  },
  {
    clearMultiSelectOverlays,
    clearSketchSelection,
    clearSketchSelectionOverlay,
    findSnap,
    hitTestSketchLines,
    pointInPolygon2D,
    screenToSketchLocal,
    showMultiSelectOverlays,
    sketchSelectLine,
    sketchSelectPoint,
  },
) {
  // The sketch shape index of the line under a screen point, or null --
  // the same lines, and the same test, as a line click below.
  const lineUnder = (screenX, screenY) => {
    const group = sketchShapesGroupRef?.current;
    if (!group) return null;
    const rect = renderer.domElement.getBoundingClientRect();
    const ray = new THREE.Raycaster();
    ray.setFromCamera(
      {
        x: ((screenX - rect.left) / rect.width) * 2 - 1,
        y: -((screenY - rect.top) / rect.height) * 2 + 1,
      },
      cameraRef.current,
    );
    const lineObjs = group.children.filter(
      (c) =>
        c.userData.shapeIdx != null &&
        !c.userData.isOffset &&
        !c.userData.isMirror &&
        !c.userData.isCircularPattern &&
        !c.userData.isRectangularPattern &&
        !c.userData.isCornerBridge,
    );
    const hits = hitTestSketchLines(ray, lineObjs);
    return hits.length > 0 ? (hits[0].object.userData.shapeIdx ?? null) : null;
  };

  const trySelectSketchElement = (screenX, screenY) => {
    const selItem = itemsRef.current.find(
      (i) => i.id === selectedIdRef.current,
    );
    const sketchMesh = selItem ? objectsRef.current[selItem.id] : null;
    if (!selItem || !sketchMesh) return;
    const shapes = selItem.shapes || [];
    // The top-right selection-type widget gates which kinds a click resolves to.
    const { eff } = effectiveSketchSelTypes(useStore.getState());
    // Point hit first (ignore offset-copy points — they're inert).
    let snap = eff.point
      ? findSnap(screenX, screenY, shapes, sketchMesh)
      : null;
    // Measuring, a line under the click beats a nearby end unless the click
    // is close to the end relative to the line (see measurePicksVertex).
    if (snap && eff.line && useStore.getState().measureTool) {
      const hit = lineUnder(screenX, screenY);
      const shape = hit != null ? shapes[hit] : null;
      if (shape) {
        const rect = renderer.domElement.getBoundingClientRect();
        const toPx = (w) => {
          const n = w.clone().project(cameraRef.current);
          return [
            ((n.x + 1) / 2) * rect.width + rect.left,
            ((-n.y + 1) / 2) * rect.height + rect.top,
          ];
        };
        const px = getSketchShapePoints(shape, sketchMesh).map(toPx);
        let lengthPx = 0;
        for (let i = 1; i < px.length; i++)
          lengthPx += Math.hypot(
            px[i][0] - px[i - 1][0],
            px[i][1] - px[i - 1][1],
          );
        const at = toPx(
          new THREE.Vector3(snap.x, snap.y, 0.003)
            .applyQuaternion(sketchMesh.quaternion)
            .add(sketchMesh.position),
        );
        const dist = Math.hypot(screenX - at[0], screenY - at[1]);
        if (!measurePicksVertex(dist, lengthPx)) snap = null;
      }
    }
    if (
      snap &&
      !isOffsetShapeIdx(selItem, snap.shapeIdx) &&
      !isMirrorShapeIdx(selItem, snap.shapeIdx) &&
      !isCircularPatternShapeIdx(selItem, snap.shapeIdx) &&
      !isRectangularPatternShapeIdx(selItem, snap.shapeIdx) &&
      !isCornerBridgeIdx(selItem, snap.shapeIdx)
    ) {
      // Measure tool: accumulate the snapped point as a pick (highlighted by a
      // marker, and measured between picks) rather than a normal point select.
      if (useStore.getState().measureTool) {
        const w = new THREE.Vector3(snap.x, snap.y, 0)
          .applyQuaternion(sketchMesh.quaternion)
          .add(sketchMesh.position);
        const at = [w.x, w.y, w.z];
        useStore
          .getState()
          .addMeasurePick({ kind: "point", pick: "point", p: at, at });
        useStore.getState().setSelectedSketchElement(null);
        clearSketchSelectionOverlay();
        clearMultiSelectOverlays();
        multiSelectedRef.current = [];
        if (dimHintRef.current) dimHintRef.current.style.display = "none";
        return;
      }
      sketchSelectPoint(snap, sketchMesh);
      if (dimHintRef.current) dimHintRef.current.style.display = "none";
      return;
    }
    // Measure tool: a non-point click starts a fresh selection (a line for
    // length, two lines for distance), so drop any accumulated point picks.
    if (useStore.getState().measureTool)
      useStore.getState().clearMeasurePicks();
    // Line hit
    const sketchGroup = eff.line ? sketchShapesGroupRef?.current : null;
    if (sketchGroup) {
      const rect = renderer.domElement.getBoundingClientRect();
      const nx = ((screenX - rect.left) / rect.width) * 2 - 1;
      const ny = -((screenY - rect.top) / rect.height) * 2 + 1;
      const ray = new THREE.Raycaster();
      ray.setFromCamera({ x: nx, y: ny }, cameraRef.current);
      const lineObjs = sketchGroup.children.filter(
        (c) =>
          c.userData.shapeIdx != null &&
          !c.userData.isOffset &&
          !c.userData.isMirror &&
          !c.userData.isCircularPattern &&
          !c.userData.isRectangularPattern &&
          !c.userData.isCornerBridge,
      );
      const hits = hitTestSketchLines(ray, lineObjs);
      if (hits.length > 0 && hits[0].object.userData.shapeIdx != null) {
        const shapeIdx = hits[0].object.userData.shapeIdx;
        const shape = shapes[shapeIdx];
        if (shape) {
          // A grouped shape selects the whole group as a multi-selection.
          const members = groupMembersOf(shapes, shapeIdx);
          if (members.length > 1) {
            multiSelectedRef.current = members;
            showMultiSelectOverlays(members);
            useStore.getState().setSelectedSketchElement(null);
            if (dimHintRef.current) dimHintRef.current.style.display = "none";
            return;
          }
          sketchSelectLine(shapeIdx, shape, sketchMesh);
          const len = getShapeLength(shape);
          if (len !== null && dimHintRef.current) {
            const rect2 = renderer.domElement.getBoundingClientRect();
            dimHintRef.current.textContent = `${len.toFixed(1)} mm`;
            dimHintRef.current.style.display = "block";
            dimHintRef.current.style.left = `${screenX - rect2.left + 16}px`;
            dimHintRef.current.style.top = `${screenY - rect2.top - 10}px`;
          }
          return;
        }
      }
    }
    // Region-fill ("shape") click: select all boundary shapes of the area.
    const localForFill = eff.shape
      ? screenToSketchLocal(screenX, screenY, sketchMesh)
      : null;
    const sketchGroup2 = eff.shape ? sketchShapesGroupRef?.current : null;
    if (localForFill && sketchGroup2) {
      // Sort fills so higher renderOrder (inner fills) are checked first
      const fillMeshes = sketchGroup2.children
        .filter((c) => c.userData.isRegionFill)
        .sort((a, b) => (b.renderOrder ?? 0) - (a.renderOrder ?? 0));
      for (const fill of fillMeshes) {
        const inOuter = pointInPolygon2D(localForFill, fill.userData.polygon2D);
        const inHole = (fill.userData.holes2D || []).some((h) =>
          pointInPolygon2D(localForFill, h),
        );
        if (inOuter && !inHole) {
          const indices = fill.userData.shapeIndices || [];
          if (indices.length > 0) {
            multiSelectedRef.current = indices;
            showMultiSelectOverlays(indices);
            clearSketchSelectionOverlay();
            useStore.getState().setSelectedSketchElement(null);
            if (dimHintRef.current) dimHintRef.current.style.display = "none";
            return;
          }
        }
      }
    }
    clearSketchSelection();
    if (dimHintRef.current) dimHintRef.current.style.display = "none";
  };

  return { trySelectSketchElement };
}
