// 3D view-mode pointer interaction: object hover highlighting (plain object
// hover, edge/face/point modifier modes, sketch-placement-plane hover) and the
// mouse-up handling (orbit-flag reset, sketch-placement click, and object /
// sub-geometry click-select).  Split out of cameraControls.js.

import * as THREE from "three";
import { useStore } from "../../store";
import { maxItemId } from "../../store/internals.js";
import { START_FACE_HIGHLIGHT, FACE_HOVER_COLOR } from "../theme.js";
import { nearestVertexOf } from "../objectOrigin.js";
import { growConnectedFaceSet } from "../embossFaceSet.js";
import { effectiveSelectionTypes } from "../../store/selectionMode.js";
import { faceToGroundClick } from "./faceToGroundPick.js";

// Turn a 3D click into a measure entity (world coords): snap to the nearest
// vertex when close, else the clicked planar face (its triangles + normal); for a
// raymarched primitive (box-hull geometry, so no real faces) use the clicked
// surface point.
function buildMeasureEntity(mesh, hit, isPrimitive, allowFace = true) {
  if (!hit) return null;
  const localToWorldArr = (x, y, z) => {
    const w = mesh.localToWorld(new THREE.Vector3(x, y, z));
    return [w.x, w.y, w.z];
  };
  const at = [hit.point.x, hit.point.y, hit.point.z];
  const id = mesh.userData.itemId;
  if (isPrimitive || !hit.face) {
    return { kind: "point", p: at, at, itemId: id, pick: "point" };
  }
  const pos = mesh.geometry?.attributes?.position?.array;
  const lp = mesh.worldToLocal(hit.point.clone());
  if (pos) {
    const v = nearestVertexOf(pos, lp.x, lp.y, lp.z);
    const vw = mesh.localToWorld(new THREE.Vector3(v.x, v.y, v.z));
    mesh.geometry.computeBoundingSphere?.();
    const r = mesh.geometry.boundingSphere?.radius || 1;
    const ws = mesh.getWorldScale(new THREE.Vector3()).x || 1;
    if (vw.distanceTo(hit.point) < r * ws * 0.07) {
      const p = [vw.x, vw.y, vw.z];
      return { kind: "point", p, at: p, itemId: id, pick: "vertex" };
    }
  }
  // Only measure a face when the active selection types permit it — in
  // Edge/Point mode a click falls through to the surface point instead.
  const grown = allowFace
    ? growConnectedFaceSet(mesh.geometry, hit.faceIndex, hit.face.normal, 1.5)
    : null;
  if (grown && grown.positions.length >= 9) {
    const pts = [];
    for (let i = 0; i < grown.positions.length; i += 3)
      pts.push(
        localToWorldArr(
          grown.positions[i],
          grown.positions[i + 1],
          grown.positions[i + 2],
        ),
      );
    const n = hit.face.normal
      .clone()
      .applyMatrix3(new THREE.Matrix3().getNormalMatrix(mesh.matrixWorld))
      .normalize();
    return {
      kind: "face",
      pts,
      normal: [n.x, n.y, n.z],
      at,
      itemId: id,
      pick: "face",
    };
  }
  return { kind: "point", p: at, at, itemId: id, pick: "point" };
}

// The snappable 2D points of a sketch shape (endpoints, corners, centres) — the
// candidates the hole tool highlights/snaps its centre to.
function shapeSnapPoints2D(shape) {
  switch (shape.type) {
    case "line":
      return [
        { x: shape.x1, y: shape.y1 },
        { x: shape.x2, y: shape.y2 },
      ];
    case "rect":
      return [
        { x: shape.x1, y: shape.y1 },
        { x: shape.x2, y: shape.y1 },
        { x: shape.x2, y: shape.y2 },
        { x: shape.x1, y: shape.y2 },
      ];
    case "circle":
    case "ellipse":
      return [{ x: shape.cx, y: shape.cy }];
    case "arc":
      return [
        { x: shape.cx, y: shape.cy },
        {
          x: shape.cx + Math.cos(shape.startAngle) * shape.r,
          y: shape.cy + Math.sin(shape.startAngle) * shape.r,
        },
        {
          x: shape.cx + Math.cos(shape.endAngle) * shape.r,
          y: shape.cy + Math.sin(shape.endAngle) * shape.r,
        },
      ];
    case "point":
      return [{ x: shape.x, y: shape.y }];
    default:
      return [];
  }
}

export function createViewInteraction(
  {
    renderer,
    cameraRef,
    mouseRef,
    raycasterRef,
    objectsRef,
    itemsRef,
    sketchModeRef,
    sketchPlacementModeRef,
    sketchPlacementPlanesRef,
    cameraControlsRef,
    orbitIndicator,
  },
  {
    setHoveredId,
    selectItem,
    save,
    highlights,
    applyFaceHighlight,
    clearFaceHighlight,
    applyEdgeHighlight,
    clearEdgeHighlight,
    applyPointHighlight,
    clearPointHighlight,
    highlightWorldPoint,
    isMac,
  },
) {
  const controls = cameraControlsRef.current;
  // World-space hole-centre snap captured on hover (a sketch point), consumed by
  // the click handler so it commits exactly what was highlighted.
  let holeSketchSnap = null;

  // Nearest visible sketch point to the cursor, in world space, within `maxPx`
  // screen distance — or null.  Sketch meshes carry the plane transform even
  // while hidden, so the points project correctly.
  const nearestSketchPoint = (clientX, clientY, cam, rect, maxPx = 14) => {
    const cx = clientX - rect.left,
      cy = clientY - rect.top;
    let best = null,
      bestD = maxPx;
    for (const item of itemsRef.current) {
      if (item.type !== "sketch" || item.visible === false || !item.shapes)
        continue;
      const mesh = objectsRef.current[item.id];
      if (!mesh) continue;
      for (const shape of item.shapes) {
        for (const pt of shapeSnapPoints2D(shape)) {
          const w = new THREE.Vector3(pt.x, pt.y, 0)
            .applyQuaternion(mesh.quaternion)
            .add(mesh.position);
          const p = w.clone().project(cam);
          if (p.z > 1) continue; // behind the camera
          const sx = (p.x * 0.5 + 0.5) * rect.width;
          const sy = (-p.y * 0.5 + 0.5) * rect.height;
          const d = Math.hypot(sx - cx, sy - cy);
          if (d < bestD) {
            bestD = d;
            best = w;
          }
        }
      }
    }
    return best;
  };
  // What the last hover settled on ("object" | "face" | "edge" | "point" | null)
  // so the click commits the same entity the priority highlighted.
  let lastHoverType = null;

  // While the Shell tool picks faces to leave open, only the shelled body can
  // be hovered or clicked: a body in front no longer blocks its faces.  Delete
  // Face does the same once its first face has named the body.
  const onlyPickable = (meshes) => {
    const { shellTarget: shell, deleteFacesTool: del } = useStore.getState();
    const only = shell?.picking
      ? shell.itemId
      : del?.picking
        ? del.itemId
        : null;
    return only != null
      ? meshes.filter((m) => m.userData.itemId === only)
      : meshes;
  };

  const onViewHover = (e) => {
    const currentCamera = cameraRef.current;
    if (!currentCamera) return;
    const rect = renderer.domElement.getBoundingClientRect();
    mouseRef.current.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    mouseRef.current.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
    raycasterRef.current.setFromCamera(mouseRef.current, currentCamera);
    const meshArray = onlyPickable(
      Object.values(objectsRef.current).filter((m) => {
        const it = itemsRef.current.find((i) => i.id === m.userData.itemId);
        return it?.type !== "sketch" && m.visible !== false;
      }),
    );
    const intersects = raycasterRef.current.intersectObjects(meshArray, false);

    // Hole tool, point phase: snap-highlight the hole centre to the nearest
    // object vertex (on the body under the cursor) or sketch point.
    const holeToolHover = useStore.getState().holeTool;
    if (holeToolHover && holeToolHover.phase === "point") {
      clearFaceHighlight();
      clearEdgeHighlight();
      clearPointHighlight();
      setHoveredId(null);
      holeSketchSnap = null;
      const hit = intersects[0];
      let onVertex = false;
      if (hit) {
        const d = applyPointHighlight(hit);
        const cam = currentCamera;
        const worldPerPx = cam.isPerspectiveCamera
          ? (2 * Math.tan((cam.fov * Math.PI) / 360) * hit.distance) /
            rect.height
          : (cam.top - cam.bottom) / rect.height;
        if (d != null && d <= 11 * worldPerPx) onVertex = true;
        else clearPointHighlight();
      }
      if (!onVertex) {
        const sp = nearestSketchPoint(
          e.clientX,
          e.clientY,
          currentCamera,
          rect,
        );
        if (sp) {
          highlightWorldPoint(sp);
          holeSketchSnap = sp;
        }
      }
      return;
    }

    if (sketchPlacementModeRef.current) {
      setHoveredId(null);
      sketchPlacementPlanesRef.current.forEach(({ mesh }) => {
        mesh.material.opacity = 0.18;
      });
      // Prioritise the three main sketch planes; highlight an object face only
      // when the cursor isn't over a plane.
      const planeMeshes = sketchPlacementPlanesRef.current.map((p) => p.mesh);
      const planeHits = raycasterRef.current.intersectObjects(
        planeMeshes,
        false,
      );
      if (planeHits.length > 0) {
        clearFaceHighlight();
        planeHits[0].object.material.opacity = 0.45;
      } else if (intersects.length > 0) {
        applyFaceHighlight(intersects[0], START_FACE_HIGHLIGHT, {
          flat: true,
        });
      } else {
        clearFaceHighlight();
      }
    } else {
      // Selection widget drives what hovering highlights (no modifier keys).
      const eff = effectiveSelectionTypes(useStore.getState());
      clearFaceHighlight();
      clearEdgeHighlight();
      clearPointHighlight();
      if (eff.object) {
        lastHoverType = "object";
        setHoveredId(
          intersects.length > 0
            ? intersects[0].object.userData.itemId || null
            : null,
        );
      } else {
        setHoveredId(null);
        lastHoverType = null;
        const hit = intersects[0];
        if (hit) {
          // Priority point > edge > face, gated by a pixel budget converted to
          // world units at the hit depth so corners/edges win only when near.
          const cam = currentCamera;
          const worldPerPx = cam.isPerspectiveCamera
            ? (2 * Math.tan((cam.fov * Math.PI) / 360) * hit.distance) /
              rect.height
            : (cam.top - cam.bottom) / rect.height;
          const vThr = 11 * worldPerPx;
          const eThr = 9 * worldPerPx;
          if (eff.point) {
            const d = applyPointHighlight(hit);
            if (d != null && d <= vThr) lastHoverType = "point";
            else clearPointHighlight();
          }
          if (!lastHoverType && eff.edge) {
            const d = applyEdgeHighlight(hit);
            if (d != null && d <= eThr) lastHoverType = "edge";
            else clearEdgeHighlight();
          }
          if (!lastHoverType && eff.face) {
            applyFaceHighlight(hit, FACE_HOVER_COLOR);
            lastHoverType = "face";
          }
        }
      }
    }
  };

  const onViewMouseUp = (e) => {
    orbitIndicator.visible = false;

    // Split tool: a click picks the object to split, then the cut plane/face.
    const splitPick = useStore.getState().splitPick;
    if (splitPick && e.button === 0) {
      const dx = e.clientX - (controls.mouseDownX || e.clientX);
      const dy = e.clientY - (controls.mouseDownY || e.clientY);
      if (Math.hypot(dx, dy) < 5) {
        if (splitPick === "object")
          controls.pickSplitObject(e.clientX, e.clientY);
        else controls.pickSplitCut(e.clientX, e.clientY);
      }
      return;
    }

    // Circular pattern axis: a click picks the sketch line / face edge to rotate
    // around.
    if (useStore.getState().circularAxisPick && e.button === 0) {
      const dx = e.clientX - (controls.mouseDownX || e.clientX);
      const dy = e.clientY - (controls.mouseDownY || e.clientY);
      if (Math.hypot(dx, dy) < 5)
        controls.pickCircularAxis(e.clientX, e.clientY);
      return;
    }

    // Plane picking: clicks either accumulate vertices (3-point mode) or pick a
    // single face's plane, depending on the active mode.
    const planePick = useStore.getState().planePickActive;
    if (planePick && e.button === 0) {
      const dx = e.clientX - (controls.mouseDownX || e.clientX);
      const dy = e.clientY - (controls.mouseDownY || e.clientY);
      if (Math.hypot(dx, dy) < 5) {
        if (planePick === "face")
          controls.planeFacePickClick(e.clientX, e.clientY);
        else controls.planePickClick(e.clientX, e.clientY);
      }
      return;
    }

    if (sketchPlacementModeRef.current && e.button === 0) {
      const dx = e.clientX - (controls.mouseDownX || e.clientX);
      const dy = e.clientY - (controls.mouseDownY || e.clientY);
      if (Math.hypot(dx, dy) < 5) {
        const currentCamera = cameraRef.current;
        if (currentCamera) {
          const rect = renderer.domElement.getBoundingClientRect();
          const nx = ((e.clientX - rect.left) / rect.width) * 2 - 1;
          const ny = -((e.clientY - rect.top) / rect.height) * 2 + 1;
          raycasterRef.current.setFromCamera({ x: nx, y: ny }, currentCamera);

          // Prioritise the three main sketch planes; only fall back to an
          // object face when the cursor isn't over a plane.
          const planeMeshes = sketchPlacementPlanesRef.current.map(
            (p) => p.mesh,
          );
          const planeHits = raycasterRef.current.intersectObjects(
            planeMeshes,
            false,
          );
          let position, rotation;
          let hostSolidId = null;
          if (planeHits.length > 0) {
            const hitPlane = sketchPlacementPlanesRef.current.find(
              (p) => p.mesh === planeHits[0].object,
            );
            if (hitPlane) {
              const hp = planeHits[0].point;
              // The placement-plane meshes are drawn at the current camera
              // target so they stay visible to the user, but the canonical
              // XZ/XY/YZ planes themselves pass through the world origin.
              // Zero out the axis perpendicular to the selected plane so a
              // sketch created on (e.g.) XZ lands at world Y=0 rather than
              // wherever the camera happened to be focused.
              const onAxis = { x: hp.x, y: hp.y, z: hp.z };
              if (hitPlane.name === "XZ") onAxis.y = 0;
              else if (hitPlane.name === "XY") onAxis.z = 0;
              else if (hitPlane.name === "YZ") onAxis.x = 0;
              position = onAxis;
              rotation = hitPlane.euler;
            }
          } else {
            const objHits = raycasterRef.current.intersectObjects(
              Object.values(objectsRef.current).filter(
                (m) => m.visible !== false,
              ),
              false,
            );
            if (objHits.length > 0) {
              const hit = objHits[0];
              const normalMatrix = new THREE.Matrix3().getNormalMatrix(
                hit.object.matrixWorld,
              );
              const worldNormal = hit.face.normal
                .clone()
                .applyMatrix3(normalMatrix)
                .normalize();
              const q = new THREE.Quaternion().setFromUnitVectors(
                new THREE.Vector3(0, 0, 1),
                worldNormal,
              );
              const euler = new THREE.Euler().setFromQuaternion(q);
              position = { x: hit.point.x, y: hit.point.y, z: hit.point.z };
              rotation = { x: euler.x, y: euler.y, z: euler.z };
              // Remember which solid this sketch was placed on so a later
              // cut-extrude from the sketch's loops targets only that solid.
              hostSolidId = hit.object.userData?.itemId ?? null;
            }
          }

          if (position && rotation) {
            // maxItemId counts every id ever created, a Split's pieces
            // included -- a count of single "create" steps alone handed a new
            // sketch the id of a deleted split piece.
            const id = maxItemId(useStore.getState().history) + 1;
            useStore.getState().addItem({
              id,
              name: `Sketch ${id}`,
              type: "sketch",
              children: [],
              position,
              scale: { x: 1, y: 1, z: 1 },
              rotation,
              hostSolidId,
            });
            useStore.getState().setSketchPlacementMode(false);
          } else {
            useStore.getState().setSketchPlacementMode(false);
          }
        }
      }
      save();
      return;
    }

    if (sketchModeRef.current) {
      save();
      return;
    }

    const currentCamera = cameraRef.current;
    if (currentCamera) {
      const rect = renderer.domElement.getBoundingClientRect();
      const nx = ((e.clientX - rect.left) / rect.width) * 2 - 1;
      const ny = -((e.clientY - rect.top) / rect.height) * 2 + 1;
      raycasterRef.current.setFromCamera({ x: nx, y: ny }, currentCamera);
      const selectableMeshes = Object.values(objectsRef.current).filter((m) => {
        if (!m.visible) return false;
        const it = itemsRef.current.find((i) => i.id === m.userData.itemId);
        return it?.type !== "sketch";
      });
      const intersects = raycasterRef.current.intersectObjects(
        onlyPickable(selectableMeshes),
        false,
      );

      // Measure tool: a (non-drag) left click adds an entity (vertex / face /
      // surface point); the overlay shows its dimension or the distance to the
      // previous pick.  Guard against orbit/pan releases adding stray picks.
      const measure = useStore.getState().measureTool;
      if (measure) {
        const dx = e.clientX - (controls.mouseDownX ?? e.clientX);
        const dy = e.clientY - (controls.mouseDownY ?? e.clientY);
        if (e.button === 0 && Math.hypot(dx, dy) < 5 && intersects.length > 0) {
          const hit = intersects[0];
          const it = itemsRef.current.find(
            (i) => i.id === hit.object.userData.itemId,
          );
          if (it && it.type !== "sketch") {
            const isPrim = ["sphere", "cylinder", "torus", "cone"].includes(
              it.type,
            );
            // Respect the selection widget: faces are pickable only in Object or
            // Face mode, so measuring in Edge/Point mode won't grab a face.
            const eff = effectiveSelectionTypes(useStore.getState());
            const allowFace = eff.object || eff.face;
            const entity = buildMeasureEntity(
              hit.object,
              hit,
              isPrim,
              allowFace,
            );
            if (entity) useStore.getState().addMeasurePick(entity);
          }
        }
        save();
        return;
      }

      // Point-to-Point move: capture the nearest vertex (in world coords) of the
      // clicked body for the armed point.  Point B must be a different object.
      const ptp = useStore.getState().pointToPointTool;
      if (ptp && ptp.picking) {
        if (intersects.length > 0) {
          const hit = intersects[0];
          const mesh = hit.object;
          const id = mesh.userData.itemId;
          const it = itemsRef.current.find((i) => i.id === id);
          if (it && it.type !== "sketch") {
            if (ptp.picking === "B" && ptp.a && ptp.a.itemId === id) {
              useStore
                .getState()
                .showNotification?.(
                  "Pick a vertex on a different object for Point B.",
                );
            } else {
              const lp = mesh.worldToLocal(hit.point.clone());
              const pos = mesh.geometry?.attributes?.position?.array;
              if (pos) {
                const v = nearestVertexOf(pos, lp.x, lp.y, lp.z);
                const w = mesh.localToWorld(new THREE.Vector3(v.x, v.y, v.z));
                useStore.getState().setPointToPointPoint(ptp.picking, id, {
                  x: w.x,
                  y: w.y,
                  z: w.z,
                });
              }
            }
          }
        }
        save();
        return;
      }

      // Face to Ground: the body, then the face to lay it on.
      if (faceToGroundClick(intersects[0], itemsRef.current)) {
        save();
        return;
      }

      // Shell tool: each click on the body toggles a face to leave open, as a
      // {normal, point} in the body's local frame, the same as draft's picks.
      const shell = useStore.getState().shellTarget;
      if (shell?.picking) {
        const hit = intersects[0];
        const mesh = hit?.object;
        if (hit?.face && mesh.userData.itemId === shell.itemId) {
          const lN = hit.face.normal
            .clone()
            .applyMatrix3(new THREE.Matrix3().getNormalMatrix(mesh.matrixWorld))
            .applyQuaternion(
              mesh.getWorldQuaternion(new THREE.Quaternion()).invert(),
            )
            .normalize();
          const lP = mesh.worldToLocal(hit.point.clone());
          useStore.getState().toggleShellOpenFace({
            nx: lN.x,
            ny: lN.y,
            nz: lN.z,
            cx: lP.x,
            cy: lP.y,
            cz: lP.z,
          });
        }
        save();
        return;
      }

      // Delete Face: each click toggles a face of the body, picked as draft's
      // and shell's are.
      const del = useStore.getState().deleteFacesTool;
      if (del?.picking) {
        const hit = intersects[0];
        const mesh = hit?.object;
        const it = mesh
          ? itemsRef.current.find((i) => i.id === mesh.userData.itemId)
          : null;
        if (hit?.face && it && it.type !== "sketch") {
          const lN = hit.face.normal
            .clone()
            .applyMatrix3(new THREE.Matrix3().getNormalMatrix(mesh.matrixWorld))
            .applyQuaternion(
              mesh.getWorldQuaternion(new THREE.Quaternion()).invert(),
            )
            .normalize();
          const lP = mesh.worldToLocal(hit.point.clone());
          useStore
            .getState()
            .toggleDeleteFace(
              { nx: lN.x, ny: lN.y, nz: lN.z, cx: lP.x, cy: lP.y, cz: lP.z },
              it.id,
            );
        }
        save();
        return;
      }

      // Draft tool: pick the neutral (main) face, then the faces to taper.  Each
      // pick is a {normal, point} in the body's local frame (the native draft
      // matches OCC faces by normal + nearby centroid).
      const draft = useStore.getState().draftTool;
      if (draft && draft.picking) {
        if (intersects.length > 0 && intersects[0].face) {
          const hit = intersects[0];
          const mesh = hit.object;
          const id = mesh.userData.itemId;
          const it = itemsRef.current.find((i) => i.id === id);
          const okBody = it && it.type !== "sketch";
          if (okBody && (draft.itemId == null || draft.itemId === id)) {
            const wN = hit.face.normal
              .clone()
              .applyMatrix3(
                new THREE.Matrix3().getNormalMatrix(mesh.matrixWorld),
              )
              .normalize();
            const lN = wN
              .applyQuaternion(
                mesh.getWorldQuaternion(new THREE.Quaternion()).invert(),
              )
              .normalize();
            const lP = mesh.worldToLocal(hit.point.clone());
            const desc = {
              nx: lN.x,
              ny: lN.y,
              nz: lN.z,
              cx: lP.x,
              cy: lP.y,
              cz: lP.z,
            };
            if (draft.picking === "main")
              useStore.getState().setDraftNeutral(desc, id);
            else useStore.getState().toggleDraftFace(desc);
          }
        }
        save();
        return;
      }

      // Change-origin tool intercepts the click before normal selection.
      const { originVertexPick, originToolActive } = useStore.getState();
      if (originVertexPick != null || originToolActive) {
        if (intersects.length > 0) {
          const hit = intersects[0];
          const clickedId = hit.object.userData.itemId;
          if (originVertexPick != null) {
            // Snap the origin to the nearest vertex of the picked object.
            if (clickedId === originVertexPick) {
              const mesh = hit.object;
              const lp = mesh.worldToLocal(hit.point.clone());
              const pos = mesh.geometry?.attributes?.position?.array;
              if (pos) {
                const v = nearestVertexOf(pos, lp.x, lp.y, lp.z);
                useStore.getState().setItemOrigin(clickedId, v);
              }
            }
          } else if (clickedId != null) {
            // Tool armed: open the origin chooser for the clicked object.
            useStore.getState().openOriginDialog(clickedId);
          }
        }
        save();
        return;
      }

      // Hole tool: phase "face" captures the drilled face; phase "point"
      // captures the hole centre (a vertex if near one, else the spot on the
      // face).  Both stored in the target's local geometry frame.
      const holeTool = useStore.getState().holeTool;
      if (
        holeTool &&
        (holeTool.phase === "face" || holeTool.phase === "point")
      ) {
        // A sketch point was snap-highlighted on hover: commit it (in the body's
        // local frame) regardless of what the ray hit.
        if (holeTool.phase === "point" && holeSketchSnap) {
          const mesh = objectsRef.current[holeTool.itemId];
          if (mesh) {
            const lp = mesh.worldToLocal(holeSketchSnap.clone());
            useStore.getState().setHolePoint({ x: lp.x, y: lp.y, z: lp.z });
          }
          save();
          return;
        }
        if (intersects.length > 0) {
          const hit = intersects[0];
          const mesh = hit.object;
          const id = mesh.userData.itemId;
          if (holeTool.phase === "face") {
            const it = itemsRef.current.find((i) => i.id === id);
            const isPrim = ["sphere", "cylinder", "torus", "cone"].includes(
              it?.type,
            );
            const worldN = hit.face
              ? hit.face.normal.clone()
              : new THREE.Vector3(0, 1, 0);
            if (!isPrim && hit.face)
              worldN.applyMatrix3(
                new THREE.Matrix3().getNormalMatrix(mesh.matrixWorld),
              );
            worldN.normalize();
            const invQ = mesh
              .getWorldQuaternion(new THREE.Quaternion())
              .invert();
            const localN = worldN.clone().applyQuaternion(invQ).normalize();
            const localP = mesh.worldToLocal(hit.point.clone());
            useStore.getState().setHoleFace(id, {
              normal: { x: localN.x, y: localN.y, z: localN.z },
              point: { x: localP.x, y: localP.y, z: localP.z },
            });
          } else if (id === holeTool.itemId) {
            // Snap to the nearest vertex when close, else use the hit point.
            const lp = mesh.worldToLocal(hit.point.clone());
            const pos = mesh.geometry?.attributes?.position?.array;
            let p = { x: lp.x, y: lp.y, z: lp.z };
            if (pos) {
              const v = nearestVertexOf(pos, lp.x, lp.y, lp.z);
              const d = Math.hypot(v.x - lp.x, v.y - lp.y, v.z - lp.z);
              if (d < 0.12) p = v;
            }
            useStore.getState().setHolePoint(p);
          }
        }
        save();
        return;
      }

      // The selection widget decides what a click commits — matching the hover
      // priority (point > edge > face) captured in lastHoverType.  Shift stays
      // additive within a sub-type.
      if (intersects.length > 0) {
        const clickedId = intersects[0].object.userData.itemId || null;
        if (
          lastHoverType === "face" &&
          highlights.pendingFaceSelection &&
          highlights.pendingFaceSelection.itemId === clickedId
        ) {
          // Alt+click in face mode: commit face to sub-geometry selection.
          // Faces and edges are mutually exclusive — always clear edges.
          // With shift held, keep any existing face selection on this item
          // and toggle the clicked face; without shift, replace it.
          const prev = useStore.getState().selectedSubGeometry;
          const faces =
            e.shiftKey && prev?.itemId === clickedId && prev.edges.length === 0
              ? [...prev.faces]
              : [];
          const n = highlights.pendingFaceSelection;
          // Two stored faces are "the same" if BOTH the normal and the
          // centroid sample point are close — normal alone can't
          // distinguish coplanar disconnected faces.
          const sameFace = (f) =>
            Math.abs(f.nx - n.nx) < 0.01 &&
            Math.abs(f.ny - n.ny) < 0.01 &&
            Math.abs(f.nz - n.nz) < 0.01 &&
            (f.cx == null ||
              n.cx == null ||
              (Math.abs(f.cx - n.cx) < 0.05 &&
                Math.abs(f.cy - n.cy) < 0.05 &&
                Math.abs(f.cz - n.cz) < 0.05));
          const already = faces.some(sameFace);
          useStore.getState().setSelectedSubGeometry({
            itemId: clickedId,
            edges: [],
            faces: already
              ? faces.filter((f) => !sameFace(f))
              : [
                  ...faces,
                  {
                    nx: n.nx,
                    ny: n.ny,
                    nz: n.nz,
                    ...(n.cx != null ? { cx: n.cx, cy: n.cy, cz: n.cz } : null),
                    ...(n.smoothDeg != null
                      ? { smoothDeg: n.smoothDeg }
                      : null),
                  },
                ],
          });
          // Sub-geometry selection is exclusive with multi-object selection.
          selectItem(null);
          // Remove the hover overlay so the persistent selection highlight
          // (a darker shade, drawn at a lower renderOrder) becomes immediately
          // visible at click time.  Without this, the bright hover overlay
          // continues drawing over the selection until the next pointer move,
          // making the click appear to have no visual effect.
          clearFaceHighlight();
        } else if (
          lastHoverType === "edge" &&
          highlights.pendingEdgeSelection &&
          highlights.pendingEdgeSelection.itemId === clickedId
        ) {
          // Ctrl/Cmd+click in edge mode: commit edge to sub-geometry
          // selection.  Edges and faces are mutually exclusive — always
          // clear faces.  Shift extends the prior edge selection.
          const prev = useStore.getState().selectedSubGeometry;
          const edges =
            e.shiftKey && prev?.itemId === clickedId && prev.faces.length === 0
              ? [...prev.edges]
              : [];
          const ed = highlights.pendingEdgeSelection;
          // Curve detection selects the whole connected chain at once; a plain
          // edge is a one-element chain.
          const chain = ed.edges?.length ? ed.edges : [ed];
          const eqEdge = (a, b) =>
            Math.abs(a.ax - b.ax) < 0.001 &&
            Math.abs(a.ay - b.ay) < 0.001 &&
            Math.abs(a.az - b.az) < 0.001 &&
            Math.abs(a.bx - b.bx) < 0.001 &&
            Math.abs(a.by - b.by) < 0.001 &&
            Math.abs(a.bz - b.bz) < 0.001;
          // Toggle off the whole chain when its primary edge is already in.
          const primaryPresent = edges.some((e2) => eqEdge(e2, ed));
          let newEdges;
          if (primaryPresent) {
            newEdges = edges.filter((e2) => !chain.some((c) => eqEdge(e2, c)));
          } else {
            newEdges = [...edges];
            chain.forEach((c) => {
              if (!newEdges.some((e2) => eqEdge(e2, c)))
                newEdges.push({
                  ax: c.ax,
                  ay: c.ay,
                  az: c.az,
                  bx: c.bx,
                  by: c.by,
                  bz: c.bz,
                });
            });
          }
          useStore.getState().setSelectedSubGeometry({
            itemId: clickedId,
            edges: newEdges,
            faces: [],
          });
          // Sub-geometry selection is exclusive with multi-object selection.
          selectItem(null);
          // Remove the hover overlay so the persistent selection highlight
          // becomes immediately visible at click time (same rationale as in
          // the face-commit branch above).
          clearEdgeHighlight();
        } else if (lastHoverType === "point") {
          // Point selection: snap to the nearest vertex and record it (the hover
          // sphere stays as the marker until the next pointer move).
          const mesh = intersects[0].object;
          const lp = mesh.worldToLocal(intersects[0].point.clone());
          const posArr = mesh.geometry?.attributes?.position?.array;
          if (posArr) {
            // Stored in the mesh's local frame (like edges) so the persistent
            // selection-highlight group can place it with the mesh transform.
            const v = nearestVertexOf(posArr, lp.x, lp.y, lp.z);
            useStore.getState().setSelectedSubGeometry({
              itemId: clickedId,
              edges: [],
              faces: [],
              points: [{ x: v.x, y: v.y, z: v.z }],
            });
            selectItem(null);
          }
        } else {
          // Normal (object-mode) click: shift — or a tool's additive-pick mode
          // (e.g. the Boolean dialog) — adds to / toggles the multi-selection.
          useStore.getState().clearSelectedSubGeometry();
          const additive = e.shiftKey || useStore.getState().additiveObjectPick;
          if (additive && clickedId)
            useStore.getState().addToSelection(clickedId);
          else selectItem(clickedId);
        }
      } else if (!e.shiftKey && !useStore.getState().additiveObjectPick) {
        // Empty-space click clears the selection — but not while an additive
        // pick tool is gathering objects (a stray miss shouldn't wipe them).
        selectItem(null);
        useStore.getState().clearSelectedSubGeometry();
      }
    }
    save();
  };

  return { onViewHover, onViewMouseUp };
}
