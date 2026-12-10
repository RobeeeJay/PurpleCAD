// Sketch-mode interaction: all the stateful sketch subsystem extracted from
// cameraControls.js.  Owns the sketch selection / marquee / multi-select /
// drag / clipboard / long-press-menu state plus the region-fill and constraint
// helpers, and wires up the sketch sub-factories (element selection, drag,
// modify, constraint-click, draw, pointer, keyboard).  Returns the sketch
// branches of the mouse/keyboard handlers (sketchPointer.js; onSketch* return
// true when they handled the event) so cameraControls can stay a thin
// dispatcher.  The foundational geometry helpers (screenToSketchLocal,
// pointInPolygon2D, makeRay, hitTestSketchLines), snap helpers, and
// hover/constraint-selection visuals live in cameraControls and are passed
// in — they are shared with the extrude and 3D-view paths.

import { useStore } from "../../store";
import { polyArea } from "../sceneObjects.js";
import { SKETCH_HOVER_POINT_LINE_COLOR } from "../theme.js";
import { createSketchSelectionOverlays } from "./sketchSelectionOverlays.js";
import { createSketchModifyHelpers } from "./sketchModify.js";
import { createSketchMirrorHelpers } from "./sketchMirrorTool.js";
import { createSketchCircularPatternHelpers } from "./sketchCircularPatternTool.js";
import { createSketchRectangularPatternHelpers } from "./sketchRectangularPatternTool.js";
import { createSketchCentreHelpers } from "./sketchCentreTool.js";
import { createSketchCogHelpers } from "./sketchCogTool.js";
import { createSketchConstraintHandlers } from "./sketchConstraintHandlers.js";
import { createSketchDrawHelpers } from "./sketchDraw.js";
import { createSketchDragLifecycle } from "./sketchDragLifecycle.js";
import { createSketchKeyboardHandler } from "./sketchKeyboard.js";
import { createSketchSvgPlacement } from "./sketchSvgPlacement.js";
import { createSketchTrimTool } from "./sketchTrimTool.js";
import { createLongPressItems } from "./sketchLongPress.js";
import { createSketchMarquee } from "./sketchMarquee.js";
import { createSketchPointerHandlers } from "./sketchPointer.js";
import { createSketchElementSelect } from "./sketchElementSelect.js";

export function createSketchInteraction(
  {
    scene,
    renderer,
    cameraRef,
    objectsRef,
    itemsRef,
    selectedIdRef,
    sketchModeRef,
    sketchShapesGroupRef,
    sketchDrawRef,
    activeSketchToolRef,
    dimHintRef,
    extrudeSelectModeRef,
    sketchPlacementModeRef,
    cameraControlsRef,
    propagateConstraintsRef,
  },
  {
    screenToSketchLocal,
    pointInPolygon2D,
    makeRay,
    hitTestSketchLines,
    clearSnapIndicator,
    showSnapIndicator,
    findSnap,
    makePreviewLine2,
    clearAllSketchHover,
    updateSketchHover,
    clearHoverLineHighlight,
    applyHoverLineHighlight,
    showHoverPointIndicator,
    clearHoverPointIndicator,
    clearConstraintHoverHighlight,
    applyConstraintHoverHighlight,
    clearConstraintSelection,
    reapplyConstraintSelectionVisual,
    selectConstraint,
    getSelectedConstraintIdx,
    cancelExtrude,
    clearStartHighlight,
    setSketchDrawPhase,
    isMac,
  },
) {
  const controls = cameraControlsRef.current;

  // ── SVG import placement ──────────────────────────────────────────────────
  const { svgDragRef, updateSvgPreview } = createSketchSvgPlacement({
    scene,
    renderer,
    objectsRef,
    controls,
  });

  // Drag state for placing a reference underlay image.  Unlike the SVG import
  // there's no preview group to rebuild — useSceneSync redraws the plane
  // straight from the live store values.
  const underlayDragRef = { current: null };

  // ── Sketch drawing preview cleanup ────────────────────────────────────────
  const clearSketchPreview = () => {
    const draw = sketchDrawRef.current;
    if (draw) {
      draw.previewObjects.forEach((obj) => {
        scene.remove(obj);
        if (obj.geometry) obj.geometry.dispose();
        if (obj.material) obj.material.dispose();
      });
      draw.previewObjects = [];
    }
  };
  const clearHoverFills = () => {
    const g = sketchShapesGroupRef?.current;
    if (g)
      g.children.forEach((c) => {
        if (c.userData.isRegionFill) c.visible = false;
      });
  };

  const updateHoverFills = (screenX, screenY) => {
    const g = sketchShapesGroupRef?.current;
    if (!g) return;
    // While applying a constraint / dimension, the enclosed-region hover
    // highlight is noise — the user is picking edges/points, not regions.
    const st = useStore.getState();
    if (st.sketchConstraintMode || st.sketchDistanceInput) {
      clearHoverFills();
      return;
    }
    const selItem = itemsRef.current.find(
      (i) => i.id === selectedIdRef.current,
    );
    const sketchMesh = selItem ? objectsRef.current[selItem.id] : null;
    if (!sketchMesh) {
      clearHoverFills();
      return;
    }
    const localPt = screenToSketchLocal(screenX, screenY, sketchMesh);
    if (!localPt) {
      clearHoverFills();
      return;
    }
    // First pass: determine which fill is the best match.
    // Priority: highest renderOrder first; among equal renderOrders prefer smallest
    // polygon area so that a small inner region (e.g. a circle sitting inside a triangle)
    // always wins over the triangle when both are at the same nesting depth.
    let bestFill = null;
    for (const c of g.children) {
      if (!c.userData.isRegionFill) continue;
      const inOuter = pointInPolygon2D(localPt, c.userData.polygon2D);
      const inHole = (c.userData.holes2D || []).some((h) =>
        pointInPolygon2D(localPt, h),
      );
      if (inOuter && !inHole) {
        const cOrder = c.renderOrder ?? 0;
        const bOrder = bestFill ? (bestFill.renderOrder ?? 0) : -1;
        const cArea = polyArea(c.userData.polygon2D);
        const bArea = bestFill
          ? polyArea(bestFill.userData.polygon2D)
          : Infinity;
        if (
          !bestFill ||
          cOrder > bOrder ||
          (cOrder === bOrder && cArea < bArea)
        )
          bestFill = c;
      }
    }
    // Second pass: show only the best match
    g.children.forEach((c) => {
      if (!c.userData.isRegionFill) return;
      c.visible = c === bestFill;
    });
  };
  const multiSelectedRef = { current: [] };
  const marqueeStartRef = { current: null };
  const marqueeActiveRef = { current: false };
  let lastClickTime = 0;
  let lastClickX = 0;
  let lastClickY = 0;
  const longPressMenuRef = { current: false };

  // ── Selection / coincident-first / multi-select / drag overlay meshes ─────
  const {
    setCoincidentFirstOverlay,
    refreshSketchSelectionOverlay,
    clearSketchSelectionOverlay,
    clearCoincidentFirstOverlay,
    addConstraintPickLine,
    makeRingOverlay,
    sketchSelectPoint,
    sketchSelectLine,
    clearMultiSelectOverlays,
    showMultiSelectOverlays,
    clearDragIndicator,
    showDragIndicator,
    hasSketchSelectionOverlay,
    hasMultiSelectOverlays,
    getRotationHandle,
    refreshRotationHandle,
    updateSelectionForDrag,
    selectionHighlights,
  } = createSketchSelectionOverlays({
    scene,
    renderer,
    objectsRef,
    itemsRef,
    selectedIdRef,
  });

  // After an external shapes change (e.g. undoing a move) the selection overlays
  // linger at the old positions until the user reselects — snap them back to the
  // committed geometry.  Driven by useSceneSync on every items change.
  controls.refreshSketchSelectionOverlays = () => {
    if (!hasMultiSelectOverlays() && !hasSketchSelectionOverlay()) return;
    const selItem = itemsRef.current.find(
      (i) => i.id === selectedIdRef.current,
    );
    const sketchMesh = selItem ? objectsRef.current[selItem.id] : null;
    if (!selItem || !sketchMesh) return;
    updateSelectionForDrag(selItem.shapes || [], sketchMesh, true);
  };

  controls.clearConstraintPicks = clearCoincidentFirstOverlay;
  controls.selectionHighlights = () => {
    const sketchMesh = objectsRef.current[selectedIdRef.current];
    if (!sketchMesh) return [];
    sketchMesh.updateMatrixWorld();
    return selectionHighlights(sketchMesh);
  };

  // Exposed on cameraControlsRef so SketchOverlays can drive hover/select for
  // the long-press context menu without duplicating these highlight functions.
  controls.highlightForMenu = (item) => {
    clearHoverLineHighlight();
    clearHoverPointIndicator();
    clearConstraintHoverHighlight();
    const selItem = itemsRef.current.find(
      (i) => i.id === selectedIdRef.current,
    );
    const sketchMesh = selItem ? objectsRef.current[selItem.id] : null;
    if (!selItem || !sketchMesh) return;
    if (item.kind === "point") {
      showHoverPointIndicator({ x: item.localX, y: item.localY }, sketchMesh);
      // Match the cursor-hover behaviour: tint the point's owner line amber.
      const g = sketchShapesGroupRef?.current;
      const ownerLine = g?.children.find(
        (c) =>
          c.userData.shapeIdx === item.shapeIdx &&
          !c.userData.isConstraintObj &&
          c.material?.color,
      );
      if (ownerLine)
        applyHoverLineHighlight(ownerLine, SKETCH_HOVER_POINT_LINE_COLOR);
    } else if (item.kind === "line") {
      const g = sketchShapesGroupRef?.current;
      if (g) {
        const lineObj = g.children.find(
          (c) =>
            c.userData.shapeIdx === item.shapeIdx &&
            !c.userData.isConstraintObj &&
            c.material?.color,
        );
        if (lineObj) applyHoverLineHighlight(lineObj);
      }
    } else if (item.kind === "constraint") {
      applyConstraintHoverHighlight(item.shapeIndices, item.constraintColor);
    }
  };
  controls.clearMenuHighlight = () => {
    clearHoverLineHighlight();
    clearHoverPointIndicator();
    clearConstraintHoverHighlight();
  };
  controls.selectMenuItem = (item) => {
    const selItem = itemsRef.current.find(
      (i) => i.id === selectedIdRef.current,
    );
    const sketchMesh = selItem ? objectsRef.current[selItem.id] : null;
    if (!selItem || !sketchMesh) return;
    clearAllSketchHover();
    if (item.kind === "point") {
      sketchSelectPoint(
        {
          x: item.localX,
          y: item.localY,
          shapeIdx: item.shapeIdx,
          pointKey: item.pointKey,
        },
        sketchMesh,
      );
    } else if (item.kind === "line") {
      const shape = (selItem.shapes || [])[item.shapeIdx];
      if (shape) sketchSelectLine(item.shapeIdx, shape, sketchMesh);
    } else if (item.kind === "constraint") {
      selectConstraint(item.constraintIdx);
    }
  };

  const {
    clearMarqueeRect,
    drawProjectMarquee,
    updateMarquee,
    marqueeBaseRef,
  } = createSketchMarquee(
    {
      scene,
      itemsRef,
      selectedIdRef,
      objectsRef,
      marqueeStartRef,
      multiSelectedRef,
    },
    { screenToSketchLocal, showMultiSelectOverlays },
  );

  const clearSketchSelection = () => {
    clearSketchSelectionOverlay();
    useStore.getState().setSelectedSketchElement(null);
    clearMultiSelectOverlays();
    multiSelectedRef.current = [];
  };

  // ── Mirror tool ────────────────────────────────────────────────────────────
  const sketchMirror = createSketchMirrorHelpers({
    scene,
    objectsRef,
    itemsRef,
    selectedIdRef,
    sketchShapesGroupRef,
    renderer,
  });
  const { clearMirrorPreview, updateMirrorPreview, handleMirrorClick } =
    sketchMirror;

  // ── Circular Pattern tool ──────────────────────────────────────────────────
  const sketchCircularPattern = createSketchCircularPatternHelpers({
    scene,
    objectsRef,
    itemsRef,
    selectedIdRef,
    sketchShapesGroupRef,
    cameraRef,
    renderer,
  });
  const {
    clearCircularPatternPreview,
    updateCircularPatternPreview,
    handleCircularPatternClick,
  } = sketchCircularPattern;

  // ── Rectangular Pattern tool ──────────────────────────────────────────────
  const sketchRectangularPattern = createSketchRectangularPatternHelpers({
    scene,
    objectsRef,
    itemsRef,
    selectedIdRef,
    sketchShapesGroupRef,
    renderer,
  });
  const {
    clearRectangularPatternPreview,
    updateRectangularPatternPreview,
    handleRectangularPatternClick,
  } = sketchRectangularPattern;

  // ── Centre tool ────────────────────────────────────────────────────────────
  const {
    clearCentrePreview,
    updateCentrePreview,
    centreHoverAt,
    handleCentreClick,
    resetCentreHover,
  } = createSketchCentreHelpers({
    scene,
    objectsRef,
    itemsRef,
    selectedIdRef,
    sketchShapesGroupRef,
    renderer,
  });
  const unsubCentre = useStore.subscribe((state, prev) => {
    if (
      state.activeSketchTool === prev.activeSketchTool &&
      state.sketchCentreState === prev.sketchCentreState &&
      state.items === prev.items
    )
      return;
    if (state.activeSketchTool === "centre") updateCentrePreview();
    else {
      resetCentreHover();
      clearCentrePreview();
    }
  });

  // ── Cog tool ───────────────────────────────────────────────────────────────
  const {
    clearCogPreview,
    updateCogPreview,
    cogHoverAt,
    handleCogClick,
    resetCogHover,
  } = createSketchCogHelpers({
    scene,
    objectsRef,
    itemsRef,
    selectedIdRef,
    renderer,
  });
  const unsubCog = useStore.subscribe((state, prev) => {
    if (
      state.activeSketchTool === prev.activeSketchTool &&
      state.sketchCogState === prev.sketchCogState &&
      state.items === prev.items
    )
      return;
    if (state.activeSketchTool === "cog") updateCogPreview();
    else {
      resetCogHover();
      clearCogPreview();
    }
  });

  // Whenever sketch shapes are mutated (any store items change while in sketch
  // mode), the selection overlay drawn at the old position becomes a ghost.
  // Clear it so the user sees the updated geometry without stale highlights.
  const unsubItems = useStore.subscribe(
    (state) => state.items,
    () => {
      if (!sketchModeRef.current) return;
      if (hasSketchSelectionOverlay()) clearSketchSelectionOverlay();
      if (hasMultiSelectOverlays()) {
        clearMultiSelectOverlays();
        multiSelectedRef.current = [];
      }
      clearConstraintHoverHighlight();
      clearConstraintSelection();
    },
  );

  // Rebuild / clear the mirror preview whenever the mirror tool's picked line
  // or shape selection changes, the tool is cancelled, or the underlying
  // geometry moves (drag of the original or mirror line).
  const unsubMirror = useStore.subscribe((state, prev) => {
    if (
      state.activeSketchTool === prev.activeSketchTool &&
      state.sketchMirrorState === prev.sketchMirrorState &&
      state.items === prev.items
    )
      return;
    if (state.activeSketchTool === "mirror") updateMirrorPreview();
    else clearMirrorPreview();
  });

  // Rebuild / clear the circular-pattern preview whenever the tool's picked
  // centre, shape selection, or count changes, the tool is cancelled, or the
  // underlying geometry moves (drag of the original or the centre point).
  const unsubCircularPattern = useStore.subscribe((state, prev) => {
    if (
      state.activeSketchTool === prev.activeSketchTool &&
      state.sketchCircularPatternState === prev.sketchCircularPatternState &&
      state.items === prev.items
    )
      return;
    if (state.activeSketchTool === "circularPattern")
      updateCircularPatternPreview();
    else clearCircularPatternPreview();
  });

  // Rebuild / clear the rectangular-pattern preview whenever the tool's shape
  // selection or counts/offsets change, the tool is cancelled, or the
  // underlying geometry moves (drag of the original).
  const unsubRectangularPattern = useStore.subscribe((state, prev) => {
    if (
      state.activeSketchTool === prev.activeSketchTool &&
      state.sketchRectangularPatternState ===
        prev.sketchRectangularPatternState &&
      state.items === prev.items
    )
      return;
    if (state.activeSketchTool === "rectangularPattern")
      updateRectangularPatternPreview();
    else clearRectangularPatternPreview();
  });

  const { trySelectSketchElement } = createSketchElementSelect(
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
  );

  // ── Sketch element dragging ───────────────────────────────────────────────
  const { tryTrimAt, trimHoverAt, trimSnapshotRef } = createSketchTrimTool(
    { renderer, itemsRef, selectedIdRef, objectsRef, sketchShapesGroupRef },
    {
      hitTestSketchLines,
      makeRay,
      screenToSketchLocal,
      clearHoverLineHighlight,
      applyHoverLineHighlight,
    },
  );

  const { buildLongPressItems } = createLongPressItems(
    {
      cameraRef,
      renderer,
      itemsRef,
      selectedIdRef,
      objectsRef,
      sketchShapesGroupRef,
    },
    { hitTestSketchLines },
  );

  const {
    sketchDragRef,
    updateSketchLineGeo,
    propagateConstraints,
    solveDrag,
    startSketchDrag,
    applySketchDragMove,
    commitSketchDrag,
  } = createSketchDragLifecycle(
    {
      cameraRef,
      renderer,
      itemsRef,
      selectedIdRef,
      objectsRef,
      sketchShapesGroupRef,
    },
    {
      screenToSketchLocal,
      findSnap,
      hitTestSketchLines,
      clearAllSketchHover,
      clearHoverFills,
      getRotationHandle,
      refreshRotationHandle,
      clearCoincidentFirstOverlay,
      clearMultiSelectOverlays,
      showMultiSelectOverlays,
      showDragIndicator,
      updateSelectionForDrag,
      reapplyConstraintSelectionVisual,
      multiSelectedRef,
    },
  );

  // Expose propagateConstraints so Viewport can enforce constraints immediately
  // after adding or editing them (outside a drag operation).
  if (propagateConstraintsRef)
    propagateConstraintsRef.current = propagateConstraints;

  // ── Chamfer / Bevel helpers ───────────────────────────────────────────────
  const sketchModify = createSketchModifyHelpers(
    { scene, renderer, objectsRef, itemsRef, selectedIdRef },
    { findSnap },
  );
  const { clearModifyPreview, applyModify, showModifyPreview } = sketchModify;

  // ── Sketch constraint click handlers (distance / coincident / on-line) ────
  const sketchConstraints = createSketchConstraintHandlers(
    {
      scene,
      renderer,
      cameraRef,
      objectsRef,
      itemsRef,
      selectedIdRef,
      sketchShapesGroupRef,
    },
    {
      findSnap,
      hitTestSketchLines,
      makeRay,
      propagateConstraints,
      makeRingOverlay,
      clearCoincidentFirstOverlay,
      clearSketchSelection,
      setCoincidentFirstOverlay,
      addConstraintPickLine,
    },
  );
  const {
    handleDistanceConstraintClick,
    handleCoincidentClick,
    handleMidpointClick,
  } = sketchConstraints;

  // ── Active sketch tool: preview + click commit ────────────────────────────
  const sketchDraw = createSketchDrawHelpers(
    {
      scene,
      renderer,
      objectsRef,
      itemsRef,
      selectedIdRef,
      sketchDrawRef,
      activeSketchToolRef,
      dimHintRef,
    },
    {
      screenToSketchLocal,
      findSnap,
      showSnapIndicator,
      clearSnapIndicator,
      clearSketchPreview,
      clearHoverFills,
      makePreviewLine2,
      setSketchDrawPhase,
    },
  );
  const {
    updateSketchPreview,
    handleSketchClick,
    refreshSketchDraw,
    commitSketchDraw,
  } = sketchDraw;
  controls.refreshSketchDraw = refreshSketchDraw;
  controls.commitSketchDraw = commitSketchDraw;

  // ── Sketch-mode pointer dispatch (return true when handled) ───────────────
  const {
    openLongPressMenuAt,
    onSketchMouseDown,
    onSketchMouseMove,
    onSketchMouseUp,
    cancelSketchDraw,
  } = createSketchPointerHandlers(
    {
      activeSketchToolRef,
      cameraRef,
      controls,
      dimHintRef,
      itemsRef,
      longPressMenuRef,
      marqueeActiveRef,
      marqueeBaseRef,
      marqueeStartRef,
      multiSelectedRef,
      objectsRef,
      renderer,
      scene,
      selectedIdRef,
      sketchDragRef,
      sketchDrawRef,
      sketchModeRef,
      sketchShapesGroupRef,
      svgDragRef,
      trimSnapshotRef,
      underlayDragRef,
    },
    {
      applyHoverLineHighlight,
      applyModify,
      applySketchDragMove,
      buildLongPressItems,
      centreHoverAt,
      clearAllSketchHover,
      clearConstraintSelection,
      clearDragIndicator,
      clearHoverFills,
      clearHoverLineHighlight,
      clearHoverPointIndicator,
      clearMarqueeRect,
      clearModifyPreview,
      clearMultiSelectOverlays,
      clearSketchPreview,
      clearSnapIndicator,
      cogHoverAt,
      commitSketchDrag,
      drawProjectMarquee,
      findSnap,
      handleCentreClick,
      handleCircularPatternClick,
      handleCogClick,
      handleCoincidentClick,
      handleDistanceConstraintClick,
      handleMidpointClick,
      handleMirrorClick,
      handleRectangularPatternClick,
      handleSketchClick,
      hitTestSketchLines,
      makeRay,
      screenToSketchLocal,
      selectConstraint,
      setSketchDrawPhase,
      showHoverPointIndicator,
      showModifyPreview,
      showMultiSelectOverlays,
      startSketchDrag,
      trimHoverAt,
      trySelectSketchElement,
      tryTrimAt,
      updateHoverFills,
      updateMarquee,
      updateSketchHover,
      updateSketchLineGeo,
      updateSketchPreview,
      updateSvgPreview,
    },
  );
  const { onKeyDown } = createSketchKeyboardHandler(
    {
      sketchModeRef,
      itemsRef,
      objectsRef,
      selectedIdRef,
      extrudeSelectModeRef,
      sketchPlacementModeRef,
      cameraControlsRef,
      sketchDrawRef,
      multiSelectedRef,
      longPressMenuRef,
      marqueeStartRef,
      marqueeActiveRef,
    },
    {
      isMac,
      solveDrag,
      refreshSketchSelectionOverlay,
      showMultiSelectOverlays,
      clearMultiSelectOverlays,
      clearCoincidentFirstOverlay,
      clearSketchSelection,
      sketchSelectLine,
      cancelSketchDraw,
      clearMarqueeRect,
      clearModifyPreview,
      clearMirrorPreview,
      clearCircularPatternPreview,
      clearRectangularPatternPreview,
      getSelectedConstraintIdx,
      clearConstraintSelection,
      clearStartHighlight,
      cancelExtrude,
    },
  );

  // Clears the lingering sketch overlays when the pointer moves in 3D view.
  controls.cancelSketchDraw = cancelSketchDraw;
  const clearSketchVisualsFor3D = () => {
    clearAllSketchHover();
    clearSketchSelectionOverlay();
    clearCoincidentFirstOverlay();
  };

  return {
    onSketchMouseDown,
    onSketchMouseMove,
    onSketchMouseUp,
    onKeyDown,
    openLongPressMenuAt,
    clearSketchVisualsFor3D,
    refreshSketchSelectionOverlay,
    unsubItems,
    unsubMirror,
    unsubCircularPattern,
    unsubRectangularPattern,
    unsubCentre,
    unsubCog,
  };
}
