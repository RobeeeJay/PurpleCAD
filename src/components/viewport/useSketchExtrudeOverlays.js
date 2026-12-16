// The sketch and extrude overlay groups Viewport keeps in the scene: the
// selected sketch's shape lines and traced-over image, every sketch's
// construction lines in object view, and the region fills the extrude and
// sweep tools pick profiles from -- plus the depth field the extrude flow
// opens with.  Called from useSceneSync at the point these effects used to
// sit, so they still run in the same order as the rest.
import { useEffect, useRef } from "react";
import { useStore } from "../../store";
import {
  buildSketchShapesGroup,
  buildAllSketchShapesGroup,
  buildExtrudeSelectGroup,
} from "../../three/sceneObjects.js";
import { buildSketchUnderlayGroup } from "../../three/sceneObjects/sketchUnderlay.js";
import { requestRender } from "../../three/cameraControls/animateLoop.js";
import { resolveItemDepth } from "../../three/geometryParams.js";
import { hiddenByComponents } from "../../three/componentMotion.js";

export function useSketchExtrudeOverlays({
  sceneRef,
  rendererRef,
  cameraControlsRef,
  objectsRef,
  sketchShapesGroupRef,
  allSketchGroupRef,
  extrudeSelectGroupRef,
  sweepSelectMode,
  items,
  selectedId,
  renderMode,
  constraintsVisible,
  dimensionsVisible,
  sketchMode,
  extrudeSelectMode,
  curveSegments,
  printPrecision,
  activeSketchTool,
}) {
  const componentHidden = useStore((s) =>
    [...hiddenByComponents(s.items, s.folders)].join(),
  );
  // The Emboss tool reuses the extrude-select fills to pick sketch geometry.
  const embossGeomPicking = useStore(
    (s) => s.embossTool?.picking === "geometry",
  );

  // ── Sketch shape lines ────────────────────────────────────────────────────

  useEffect(() => {
    if (!sceneRef.current) return;
    const scene = sceneRef.current;
    if (sketchShapesGroupRef.current) {
      scene.remove(sketchShapesGroupRef.current);
      sketchShapesGroupRef.current.traverse((obj) => {
        if (obj.geometry) obj.geometry.dispose();
        if (obj.material) obj.material.dispose();
      });
      sketchShapesGroupRef.current = null;
    }
    const group = buildSketchShapesGroup(
      selectedId,
      items,
      objectsRef,
      rendererRef.current,
      constraintsVisible,
      dimensionsVisible,
      curveSegments,
      printPrecision,
    );
    if (group) {
      if (renderMode === "smooth") group.visible = false;
      group.userData.isSketchOverlay = true;
      scene.add(group);
      sketchShapesGroupRef.current = group;
    }
  }, [
    selectedId,
    items,
    constraintsVisible,
    dimensionsVisible,
    printPrecision,
    // Entering / leaving a mirror-or-pattern edit (double-click) toggles which
    // copies are hidden, so the in-sketch group must rebuild on tool change.
    activeSketchTool,
  ]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Sketch reference underlay (traced-over image) ─────────────────────────
  // Its own effect (not part of the shapes group) for two reasons: the group
  // above bails on an empty sketch — exactly when a tracing guide is needed
  // most — and the image decodes asynchronously, so rebuilding it on every
  // `items` change would re-decode the texture on each edit.  While placing,
  // the live values from the placement bar win over the committed ones.
  const sketchUnderlayGroupRef = useRef(null);
  const selectedSketchUnderlay = items.find(
    (i) => i.id === selectedId,
  )?.underlay;
  const underlayImport = useStore((s) => s.underlayImport);
  const liveUnderlay =
    underlayImport && underlayImport.sketchId === selectedId
      ? underlayImport
      : selectedSketchUnderlay;
  // Only the fields that affect what's drawn — so unrelated store churn (or a
  // shape edit) doesn't rebuild the plane and re-decode the image.
  const underlaySig = liveUnderlay
    ? JSON.stringify([
        liveUnderlay.dataUrl?.length ?? 0,
        liveUnderlay.dataUrl?.slice(-32) ?? "",
        liveUnderlay.widthMm,
        liveUnderlay.offsetX,
        liveUnderlay.offsetY,
        liveUnderlay.rotationDeg,
        liveUnderlay.opacity,
        liveUnderlay.imageAspect,
      ])
    : null;

  useEffect(() => {
    if (!sceneRef.current) return;
    const scene = sceneRef.current;
    const dispose = () => {
      const g = sketchUnderlayGroupRef.current;
      if (!g) return;
      scene.remove(g);
      g.traverse((o) => {
        o.geometry?.dispose();
        o.material?.map?.dispose();
        o.material?.dispose();
      });
      sketchUnderlayGroupRef.current = null;
    };
    dispose();
    const sketchMesh = objectsRef.current[selectedId];
    const group = buildSketchUnderlayGroup(
      { underlay: liveUnderlay },
      sketchMesh,
      requestRender,
    );
    if (group) {
      if (renderMode === "smooth") group.visible = false;
      group.userData.isSketchOverlay = true;
      scene.add(group);
      sketchUnderlayGroupRef.current = group;
      requestRender();
    }
    return dispose;
  }, [selectedId, underlaySig, renderMode]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Object-view sketch construction lines ────────────────────────────────

  useEffect(() => {
    if (!sceneRef.current || !rendererRef.current) return;
    const scene = sceneRef.current;
    if (allSketchGroupRef.current) {
      scene.remove(allSketchGroupRef.current);
      allSketchGroupRef.current.traverse((obj) => {
        if (obj.geometry) obj.geometry.dispose();
        if (obj.material) obj.material.dispose();
      });
      allSketchGroupRef.current = null;
    }
    if (sketchMode) return;
    // A hidden component's sketches go with it.
    const away = hiddenByComponents(items, useStore.getState().folders);
    const group = buildAllSketchShapesGroup(
      items.filter((i) => !away.has(i.id)),
      objectsRef,
      rendererRef.current,
    );
    if (group) {
      if (renderMode === "smooth") group.visible = false;
      group.userData.isSketchOverlay = true;
      scene.add(group);
      allSketchGroupRef.current = group;
    }
  }, [items, sketchMode, componentHidden]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Extrude profile selection fills ──────────────────────────────────────

  useEffect(() => {
    const scene = sceneRef.current;
    if (!scene) return;
    // The region fills are needed for the whole extrude flow, not just profile
    // selection: the "Start from…" offset picker raycasts them as candidate
    // sketch planes.  Keep the group alive through depth + start, building it
    // once on entry and disposing only when the extrude ends.
    // The same loop fills are reused by the sweep tools (Revolve/Pipe/Loft) to
    // pick a profile — build them while a sweep tool is awaiting a profile.
    // Loft picks two regions, so keep them while its second profile is pending.
    const sweepPicking =
      !!sweepSelectMode &&
      (!sweepSelectMode.profile ||
        (sweepSelectMode.kind === "loft" && !sweepSelectMode.secondProfile));
    const active =
      ["profile", "start"].includes(extrudeSelectMode) ||
      sweepPicking ||
      embossGeomPicking;
    if (!active) {
      if (extrudeSelectGroupRef.current) {
        scene.remove(extrudeSelectGroupRef.current);
        extrudeSelectGroupRef.current.traverse((obj) => {
          if (obj.geometry) obj.geometry.dispose();
          if (obj.material) obj.material.dispose();
        });
        extrudeSelectGroupRef.current = null;
      }
      return;
    }
    if (!extrudeSelectGroupRef.current) {
      // Editing an extrude: its own sketches are offered even if hidden.
      const st = useStore.getState();
      const editedIds =
        st.extrudeRetargetGroup ??
        (st.extrudeRetargetId != null ? [st.extrudeRetargetId] : []);
      const fused =
        st.extrudeRetargetFusedId != null
          ? items.find((i) => i.id === st.extrudeRetargetFusedId)
          : null;
      const editedProfiles = [
        ...editedIds.map((id) => items.find((i) => i.id === id)?.profile),
        ...(fused?.regenerator?.extrudeDefs || []).map((d) => d.profile),
      ];
      const sourceSketches = new Set(
        editedProfiles.map((p) => p?.sketchId).filter((id) => id != null),
      );
      const group = buildExtrudeSelectGroup(
        items,
        objectsRef,
        curveSegments,
        printPrecision,
        sourceSketches,
      );
      if (group) {
        scene.add(group);
        extrudeSelectGroupRef.current = group;
        // Retargeting an extrude: now that the region fills exist, start the
        // selection on the extrude's original profile so the user begins from
        // the existing geometry rather than an empty selection.
        const s = useStore.getState();
        if (s.extrudeRetargetId != null || s.extrudeRetargetFusedId != null) {
          cameraControlsRef.current?.preselectRetargetProfile?.();
        }
      }
    }
  }, [
    extrudeSelectMode,
    sweepSelectMode,
    embossGeomPicking,
    items,
    printPrecision,
  ]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Extrude depth input init ──────────────────────────────────────────────
  // The distance overlay + Confirm button appear as soon as the unified
  // select-and-extrude phase begins, so seed the input here (the face-pick
  // shortcut sets it first; the guard avoids clobbering that).  A retarget
  // pre-fills from the extrude being re-pointed; a fresh extrude uses a 10 mm
  // default.
  useEffect(() => {
    if (extrudeSelectMode !== "profile") return;
    const st = useStore.getState();
    if (st.extrudeDepthInput) return;
    const retargetId = st.extrudeRetargetId;
    const fusedId = st.extrudeRetargetFusedId;
    // A fused extrude seeds from its first embedded prism recipe (all prisms
    // share depth / cut / startOffset); a single retarget from the extrude item.
    const fusedDef =
      fusedId != null
        ? items.find((i) => i.id === fusedId)?.regenerator?.extrudeDefs?.[0]
        : null;
    const retarget =
      fusedDef ??
      (retargetId != null ? items.find((i) => i.id === retargetId) : null);
    const depth = retarget ? resolveItemDepth(retarget) : 1.0;
    // Combine starts as the edited extrusion is: ticked if it merged into a
    // body, unticked if it stands alone; a new one starts ticked.  Locked for
    // a multi-region group, and for an extrusion merged by a SEPARATE union
    // step (the older multi-region path) -- toggling either would need a
    // conversion that isn't built, and merging the latter again would merge
    // it twice.
    const fusedItem =
      fusedId != null ? items.find((i) => i.id === fusedId) : null;
    const mergedElsewhere =
      retargetId != null &&
      st.history.some((e) => {
        const r = e.instruction?.item?.regenerator;
        return (
          (r?.kind === "boolean" || r?.kind === "extrudeUnion") &&
          (r.inputIds || []).includes(retargetId)
        );
      });
    st.setExtrudeDepthInput({
      defaultDepth: depth,
      currentDepth: depth,
      cut: !!retarget?.isCut,
      startOffset: retarget?.startOffset ?? 0,
      combine: fusedItem
        ? (fusedItem.regenerator?.inputIds?.length ?? 0) > 0
        : retargetId == null,
      combineLocked: !!st.extrudeRetargetGroup || mergedElsewhere,
    });
  }, [extrudeSelectMode]); // eslint-disable-line react-hooks/exhaustive-deps
}
