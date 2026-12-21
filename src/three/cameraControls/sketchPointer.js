// The sketch-mode pointer handlers: mouse down, move and up while a sketch is
// open (each returns true when it handled the event), the long-press element
// list, and cancelling a shape being drawn.  Split out of sketchInteraction.js,
// which creates the helpers these dispatch to and passes them in.
import { TEXT_PATH_TYPES } from "../textOnPath.js";
import { useStore } from "../../store";
import { DEFAULT_FONT_ID as TEXT_DEFAULT_FONT_ID } from "../sketchText.js";
import { MIRRORABLE_TYPES } from "../sketchMirror.js";
import { CIRCULAR_PATTERNABLE_TYPES } from "../sketchCircularPattern.js";
import { RECTANGULAR_PATTERNABLE_TYPES } from "../sketchRectangularPattern.js";
import { createSketchClickHandler } from "./sketchClickHandler.js";

export function createSketchPointerHandlers(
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
) {
  let longPressTimer = null;
  // Trim tool: while the button is held the tool keeps trimming any line under
  // the cursor.  `trimming` gates whether pointer-move trims or just hovers;
  // the per-drag undo snapshot lives in the trim tool module (trimSnapshotRef).
  let trimming = false;

  // The element list for a press held still: from a mouse held down, or a
  // finger held on the glass (touchInput.js, which never sends the press).
  const openLongPressMenuAt = (x, y) => {
    const items = buildLongPressItems(x, y);
    if (items.length === 0) return;
    sketchDragRef.current = null;
    renderer.domElement.style.cursor = "";
    longPressMenuRef.current = true;
    // Cancel the pending marquee armed on mouse-down — a long press opens
    // the element list, it must not also start a selection box if the
    // cursor drifts while held.
    marqueeStartRef.current = null;
    marqueeActiveRef.current = false;
    clearMarqueeRect();
    useStore.getState().setSketchLongPressMenu({ x, y, items });
  };

  const onSketchMouseDown = (e) => {
    if (!sketchModeRef.current || e.button !== 0) return false;
    // SVG placement: start dragging the pending import to move it.
    const svg = useStore.getState().svgImport;
    if (svg) {
      const sketchMesh = objectsRef.current[svg.sketchId];
      const local = sketchMesh
        ? screenToSketchLocal(e.clientX, e.clientY, sketchMesh)
        : null;
      svgDragRef.current = local
        ? {
            startLocal: local,
            startOffsetX: svg.offsetX,
            startOffsetY: svg.offsetY,
          }
        : null;
      controls.mouseDownX = e.clientX;
      controls.mouseDownY = e.clientY;
      return true;
    }
    // Underlay placement: drag the pending image to position it under the
    // geometry being traced.  Same gesture as the SVG placement above.
    const under = useStore.getState().underlayImport;
    if (under) {
      const sketchMesh = objectsRef.current[under.sketchId];
      const local = sketchMesh
        ? screenToSketchLocal(e.clientX, e.clientY, sketchMesh)
        : null;
      underlayDragRef.current = local
        ? {
            startLocal: local,
            startOffsetX: under.offsetX ?? 0,
            startOffsetY: under.offsetY ?? 0,
          }
        : null;
      controls.mouseDownX = e.clientX;
      controls.mouseDownY = e.clientY;
      return true;
    }
    // The mirror tool is a pick-mode, not a drawing tool: clicks are handled
    // on mouse-up by handleMirrorClick, not the draw helpers.
    if (
      activeSketchToolRef.current === "mirror" ||
      activeSketchToolRef.current === "circularPattern" ||
      activeSketchToolRef.current === "rectangularPattern" ||
      activeSketchToolRef.current === "centre" ||
      activeSketchToolRef.current === "cog"
    ) {
      controls.mouseDownX = e.clientX;
      controls.mouseDownY = e.clientY;
      return true;
    }
    // Project: arm a marquee so a drag box-selects edges, a click projects all
    // connected edges of the body under the cursor.
    if (activeSketchToolRef.current === "project") {
      controls.mouseDownX = e.clientX;
      controls.mouseDownY = e.clientY;
      marqueeStartRef.current = { x: e.clientX, y: e.clientY };
      return true;
    }
    // Trim: start trimming immediately and keep trimming on drag (no marquee).
    if (activeSketchToolRef.current === "trim") {
      controls.mouseDownX = e.clientX;
      controls.mouseDownY = e.clientY;
      trimming = true;
      trimSnapshotRef.current = false;
      tryTrimAt(e.clientX, e.clientY);
      return true;
    }
    if (activeSketchToolRef.current) {
      controls.mouseDownX = e.clientX;
      controls.mouseDownY = e.clientY;
      return true;
    }
    controls.mouseDownX = e.clientX;
    controls.mouseDownY = e.clientY;
    if (!useStore.getState().sketchModifyMode) {
      const downX = e.clientX,
        downY = e.clientY;
      longPressTimer = setTimeout(() => {
        longPressTimer = null;
        openLongPressMenuAt(downX, downY);
      }, 500);
      const didDrag = startSketchDrag(e.clientX, e.clientY, e.shiftKey);
      if (!didDrag) {
        // Shift keeps the current selection so a marquee/click adds to it.
        if (!e.shiftKey) {
          clearMultiSelectOverlays();
          multiSelectedRef.current = [];
        }
        marqueeBaseRef.current = e.shiftKey
          ? [...multiSelectedRef.current]
          : [];
        marqueeStartRef.current = { x: e.clientX, y: e.clientY };
      }
    }
    return true;
  };

  // Hover feedback while a mirror/circular/rectangular pattern tool is active:
  // highlight the geometry under the cursor that this tool/phase could actually
  // select (the mirror axis line, a pattern centre point, or a patternable
  // shape), so it's clear what a click would pick.
  const updateSketchToolHover = (screenX, screenY, tool) => {
    const selItem = itemsRef.current.find(
      (i) => i.id === selectedIdRef.current,
    );
    const sketchMesh = selItem ? objectsRef.current[selItem.id] : null;
    const group = sketchShapesGroupRef?.current;
    if (!selItem || !sketchMesh || !group) {
      clearHoverLineHighlight();
      clearHoverPointIndicator();
      renderer.domElement.style.cursor = "";
      return;
    }
    const shapes = selItem.shapes || [];
    const store = useStore.getState();
    const mirrorLineIdx =
      tool === "mirror" ? store.sketchMirrorState?.lineIdx : null;

    // Circular pattern's first phase picks a centre snap point — show the ring.
    if (
      tool === "circularPattern" &&
      store.sketchCircularPatternState?.centerShapeIdx == null
    ) {
      const snap = findSnap(screenX, screenY, shapes, sketchMesh);
      clearHoverLineHighlight();
      if (snap) {
        showHoverPointIndicator(snap, sketchMesh);
        renderer.domElement.style.cursor = "grab";
      } else {
        clearHoverPointIndicator();
        renderer.domElement.style.cursor = "";
      }
      return;
    }
    clearHoverPointIndicator();

    // Line/shape pick: hit-test the original (non-copy) shape lines.
    const lineObjs = group.children.filter(
      (c) =>
        c.userData.shapeIdx != null &&
        !c.userData.isOffset &&
        !c.userData.isMirror &&
        !c.userData.isCircularPattern &&
        !c.userData.isRectangularPattern &&
        !c.userData.isCornerBridge,
    );
    const hits = hitTestSketchLines(makeRay(screenX, screenY), lineObjs);
    const hitIdx = hits[0]?.object?.userData?.shapeIdx;
    if (hitIdx != null) {
      const type = shapes[hitIdx]?.type;
      const selectable =
        tool === "mirror"
          ? mirrorLineIdx == null
            ? type === "line" // phase 1: any line can be the mirror axis
            : hitIdx !== mirrorLineIdx && MIRRORABLE_TYPES.includes(type)
          : tool === "circularPattern"
            ? CIRCULAR_PATTERNABLE_TYPES.includes(type)
            : RECTANGULAR_PATTERNABLE_TYPES.includes(type);
      if (selectable) {
        applyHoverLineHighlight(hits[0].object);
        renderer.domElement.style.cursor = "pointer";
        return;
      }
    }
    clearHoverLineHighlight();
    renderer.domElement.style.cursor = "";
  };

  const onSketchMouseMove = (e) => {
    if (!sketchModeRef.current) return false;
    // SVG placement: drag moves the pending import's offset.
    const svgMove = useStore.getState().svgImport;
    if (svgMove) {
      if (svgDragRef.current) {
        const sketchMesh = objectsRef.current[svgMove.sketchId];
        const cur = sketchMesh
          ? screenToSketchLocal(e.clientX, e.clientY, sketchMesh)
          : null;
        if (cur) {
          useStore.getState().updateSvgImport({
            offsetX:
              svgDragRef.current.startOffsetX +
              (cur.x - svgDragRef.current.startLocal.x),
            offsetY:
              svgDragRef.current.startOffsetY +
              (cur.y - svgDragRef.current.startLocal.y),
          });
          updateSvgPreview();
        }
      }
      renderer.domElement.style.cursor = svgDragRef.current
        ? "grabbing"
        : "grab";
      return true;
    }
    // Underlay placement: drag moves the pending image's offset.  The scene
    // sync effect redraws the plane from the live store values, so there's no
    // preview call to make here.
    const underMove = useStore.getState().underlayImport;
    if (underMove) {
      if (underlayDragRef.current) {
        const sketchMesh = objectsRef.current[underMove.sketchId];
        const cur = sketchMesh
          ? screenToSketchLocal(e.clientX, e.clientY, sketchMesh)
          : null;
        if (cur) {
          useStore.getState().updateUnderlayImport({
            offsetX:
              underlayDragRef.current.startOffsetX +
              (cur.x - underlayDragRef.current.startLocal.x),
            offsetY:
              underlayDragRef.current.startOffsetY +
              (cur.y - underlayDragRef.current.startLocal.y),
          });
        }
      }
      renderer.domElement.style.cursor = underlayDragRef.current
        ? "grabbing"
        : "grab";
      return true;
    }
    // While the long-press element list is open, ignore canvas motion — no
    // marquee, no hover repaint underneath it.
    if (longPressMenuRef.current) return true;
    if (activeSketchToolRef.current === "project") {
      if (marqueeStartRef.current) {
        const dx = e.clientX - marqueeStartRef.current.x;
        const dy = e.clientY - marqueeStartRef.current.y;
        if (Math.hypot(dx, dy) > 5) {
          marqueeActiveRef.current = true;
          controls.clearProjectHover?.();
          drawProjectMarquee(e.clientX, e.clientY);
          return true;
        }
      }
      // Not dragging a box → highlight the edges under the cursor.
      controls.projectHoverAt?.(e.clientX, e.clientY);
      return true;
    }
    if (
      activeSketchToolRef.current === "mirror" ||
      activeSketchToolRef.current === "circularPattern" ||
      activeSketchToolRef.current === "rectangularPattern"
    ) {
      updateSketchToolHover(e.clientX, e.clientY, activeSketchToolRef.current);
      return true;
    }
    if (activeSketchToolRef.current === "cog") {
      clearAllSketchHover();
      cogHoverAt(e.clientX, e.clientY, findSnap, screenToSketchLocal);
      return true;
    }
    if (activeSketchToolRef.current === "centre") {
      clearAllSketchHover();
      centreHoverAt(
        e.clientX,
        e.clientY,
        hitTestSketchLines,
        makeRay,
        findSnap,
      );
      return true;
    }
    if (activeSketchToolRef.current === "trim") {
      clearAllSketchHover();
      if (trimming) tryTrimAt(e.clientX, e.clientY);
      else trimHoverAt(e.clientX, e.clientY);
      return true;
    }
    if (activeSketchToolRef.current) {
      clearAllSketchHover();
      updateSketchPreview(e.clientX, e.clientY, e.shiftKey);
      return true;
    }
    if (longPressTimer) {
      const ddx = e.clientX - (controls.mouseDownX ?? e.clientX);
      const ddy = e.clientY - (controls.mouseDownY ?? e.clientY);
      if (Math.hypot(ddx, ddy) >= 5) {
        clearTimeout(longPressTimer);
        longPressTimer = null;
      }
    }
    if (sketchDragRef.current) {
      applySketchDragMove(e.clientX, e.clientY, e.shiftKey);
    } else {
      const modifyMode = useStore.getState().sketchModifyMode;
      if (modifyMode) {
        clearAllSketchHover();
        showModifyPreview(e.clientX, e.clientY, modifyMode);
      } else if (marqueeStartRef.current) {
        clearAllSketchHover();
        clearModifyPreview();
        const dx = e.clientX - marqueeStartRef.current.x;
        const dy = e.clientY - marqueeStartRef.current.y;
        if (Math.hypot(dx, dy) > 5) {
          marqueeActiveRef.current = true;
          updateMarquee(e.clientX, e.clientY);
        }
      } else {
        clearModifyPreview();
        updateHoverFills(e.clientX, e.clientY);
        updateSketchHover(e.clientX, e.clientY);
      }
    }
    return true;
  };

  // Closest point on segment AB to P (all in sketch-local coords).
  const closestOnSegment = (px, py, ax, ay, bx, by) => {
    const dx = bx - ax,
      dy = by - ay;
    const len2 = dx * dx + dy * dy || 1e-12;
    let t = ((px - ax) * dx + (py - ay) * dy) / len2;
    t = Math.max(0, Math.min(1, t));
    return { x: ax + t * dx, y: ay + t * dy };
  };

  // "Point" tool: a single click drops a standalone point.  Clicking on a line
  // snaps the point onto it and adds an onLine constraint so the point rides
  // the line through later edits.
  const handlePointClick = (clientX, clientY) => {
    const selItem = itemsRef.current.find(
      (i) => i.id === selectedIdRef.current,
    );
    const sketchMesh = selItem ? objectsRef.current[selItem.id] : null;
    if (!selItem || !sketchMesh) return;
    let local = screenToSketchLocal(clientX, clientY, sketchMesh);
    if (!local) return;
    const shapes = selItem.shapes || [];

    const sketchGroup = sketchShapesGroupRef?.current;
    const lineObjs = sketchGroup
      ? sketchGroup.children.filter(
          (c) =>
            c.userData.shapeIdx != null &&
            !c.userData.isOffset &&
            !c.userData.isMirror &&
            !c.userData.isCircularPattern &&
            !c.userData.isRectangularPattern &&
            !c.userData.isCornerBridge,
        )
      : [];
    const hits = hitTestSketchLines(makeRay(clientX, clientY), lineObjs);
    const constraints = [];
    if (hits.length > 0) {
      const lineIdx = hits[0].object.userData.shapeIdx;
      const ln = shapes[lineIdx];
      if (ln?.type === "line") {
        // Snap exactly onto the segment so the onLine residual starts at zero.
        local = closestOnSegment(local.x, local.y, ln.x1, ln.y1, ln.x2, ln.y2);
        constraints.push({
          type: "onLine",
          pointShapeIdx: shapes.length, // index of the point we're appending
          pointKey: "p",
          lineShapeIdx: lineIdx,
        });
      }
    }
    useStore
      .getState()
      .addSketchShape(
        selItem.id,
        { type: "point", x: local.x, y: local.y },
        constraints,
      );
  };

  const { doClick } = createSketchClickHandler(
    {
      renderer,
      cameraRef,
      itemsRef,
      selectedIdRef,
      objectsRef,
      sketchShapesGroupRef,
      multiSelectedRef,
    },
    {
      makeRay,
      hitTestSketchLines,
      findSnap,
      applyModify,
      handleCoincidentClick,
      handleDistanceConstraintClick,
      handleMidpointClick,
      clearMultiSelectOverlays,
      showMultiSelectOverlays,
      selectConstraint,
      clearConstraintSelection,
      trySelectSketchElement,
    },
  );

  const onSketchMouseUp = (e) => {
    if (!sketchModeRef.current || e.button !== 0) return false;
    if (useStore.getState().svgImport) {
      svgDragRef.current = null;
      renderer.domElement.style.cursor = "grab";
      return true;
    }
    if (useStore.getState().underlayImport) {
      underlayDragRef.current = null;
      renderer.domElement.style.cursor = "grab";
      return true;
    }
    if (activeSketchToolRef.current === "point") {
      const dx = e.clientX - (controls.mouseDownX ?? e.clientX);
      const dy = e.clientY - (controls.mouseDownY ?? e.clientY);
      if (Math.hypot(dx, dy) < 5) handlePointClick(e.clientX, e.clientY);
      return true;
    }
    if (activeSketchToolRef.current === "project") {
      const dx = e.clientX - (controls.mouseDownX ?? e.clientX);
      const dy = e.clientY - (controls.mouseDownY ?? e.clientY);
      if (Math.hypot(dx, dy) >= 5 && marqueeStartRef.current) {
        controls.projectEdgesInBox({
          x1: marqueeStartRef.current.x,
          y1: marqueeStartRef.current.y,
          x2: e.clientX,
          y2: e.clientY,
        });
      } else {
        controls.projectEdgeAt(e.clientX, e.clientY);
      }
      clearMarqueeRect();
      controls.clearProjectHover?.();
      marqueeActiveRef.current = false;
      marqueeStartRef.current = null;
      return true;
    }
    if (activeSketchToolRef.current === "mirror") {
      const dx = e.clientX - (controls.mouseDownX ?? e.clientX);
      const dy = e.clientY - (controls.mouseDownY ?? e.clientY);
      if (Math.hypot(dx, dy) < 5)
        handleMirrorClick(e.clientX, e.clientY, hitTestSketchLines, makeRay);
      return true;
    }
    if (activeSketchToolRef.current === "cog") {
      const dx = e.clientX - (controls.mouseDownX ?? e.clientX);
      const dy = e.clientY - (controls.mouseDownY ?? e.clientY);
      if (Math.hypot(dx, dy) < 5)
        handleCogClick(e.clientX, e.clientY, findSnap, screenToSketchLocal);
      return true;
    }
    if (activeSketchToolRef.current === "centre") {
      const dx = e.clientX - (controls.mouseDownX ?? e.clientX);
      const dy = e.clientY - (controls.mouseDownY ?? e.clientY);
      if (Math.hypot(dx, dy) < 5)
        handleCentreClick(
          e.clientX,
          e.clientY,
          hitTestSketchLines,
          makeRay,
          findSnap,
        );
      return true;
    }
    if (activeSketchToolRef.current === "circularPattern") {
      const dx = e.clientX - (controls.mouseDownX ?? e.clientX);
      const dy = e.clientY - (controls.mouseDownY ?? e.clientY);
      if (Math.hypot(dx, dy) < 5)
        handleCircularPatternClick(
          e.clientX,
          e.clientY,
          hitTestSketchLines,
          makeRay,
        );
      return true;
    }
    if (activeSketchToolRef.current === "rectangularPattern") {
      const dx = e.clientX - (controls.mouseDownX ?? e.clientX);
      const dy = e.clientY - (controls.mouseDownY ?? e.clientY);
      if (Math.hypot(dx, dy) < 5)
        handleRectangularPatternClick(
          e.clientX,
          e.clientY,
          hitTestSketchLines,
          makeRay,
        );
      return true;
    }
    // Text tool: a click sets the anchor and opens the Text dialog (with a live
    // preview) rather than drawing directly.
    if (activeSketchToolRef.current === "text") {
      const dx = e.clientX - (controls.mouseDownX ?? e.clientX);
      const dy = e.clientY - (controls.mouseDownY ?? e.clientY);
      if (Math.hypot(dx, dy) < 5) {
        const selItem = itemsRef.current.find(
          (i) => i.id === selectedIdRef.current,
        );
        const sketchMesh = selItem ? objectsRef.current[selItem.id] : null;
        const local = sketchMesh
          ? screenToSketchLocal(e.clientX, e.clientY, sketchMesh)
          : null;
        if (local) {
          const store = useStore.getState();
          store.setActiveSketchTool(null);
          store.setTextDraft({
            x: local.x,
            y: local.y,
            text: "Text",
            heightMm: 10,
            font: TEXT_DEFAULT_FONT_ID,
            editIdx: null,
          });
        }
      }
      return true;
    }
    // Text on Path: a click on a line or curve opens the Text dialog laying
    // the text along it.
    if (activeSketchToolRef.current === "textPath") {
      const dx = e.clientX - (controls.mouseDownX ?? e.clientX);
      const dy = e.clientY - (controls.mouseDownY ?? e.clientY);
      const g = sketchShapesGroupRef?.current;
      if (Math.hypot(dx, dy) < 5 && g) {
        const hits = hitTestSketchLines(
          makeRay(e.clientX, e.clientY),
          g.children.filter((c) => c.userData.shapeIdx != null),
        );
        const idx = hits[0]?.object.userData.shapeIdx;
        const sketch = itemsRef.current.find(
          (i) => i.id === selectedIdRef.current,
        );
        if (TEXT_PATH_TYPES.includes(sketch?.shapes?.[idx]?.type)) {
          const store = useStore.getState();
          store.setActiveSketchTool(null);
          store.setTextDraft({
            pathIdx: idx,
            offsetMm: 0,
            align: "start",
            flip: false,
            spacing: 0,
            below: false,
            text: "Text",
            heightMm: 10,
            font: TEXT_DEFAULT_FONT_ID,
            editIdx: null,
          });
        }
      }
      return true;
    }
    if (activeSketchToolRef.current === "trim") {
      trimming = false;
      trimSnapshotRef.current = false;
      return true;
    }
    if (activeSketchToolRef.current) {
      const dx = e.clientX - (controls.mouseDownX ?? e.clientX);
      const dy = e.clientY - (controls.mouseDownY ?? e.clientY);
      if (Math.hypot(dx, dy) < 5)
        handleSketchClick(e.clientX, e.clientY, e.shiftKey);
      return true;
    }
    clearTimeout(longPressTimer);
    longPressTimer = null;
    if (longPressMenuRef.current) {
      longPressMenuRef.current = false;
      useStore.getState().setSketchLongPressMenu(null);
      sketchDragRef.current = null;
      renderer.domElement.style.cursor = "";
      marqueeStartRef.current = null;
      marqueeActiveRef.current = false;
      return true;
    }
    if (marqueeActiveRef.current) {
      marqueeActiveRef.current = false;
      marqueeStartRef.current = null;
      clearMarqueeRect();
      renderer.domElement.style.cursor = "";
      return true;
    }
    marqueeStartRef.current = null;
    if (sketchDragRef.current) {
      // Single drags stamp pendingShape; multi / rotate drags stamp
      // pendingShapes.  Either means a real drag happened (vs a bare click),
      // so it must commit — otherwise doClick() runs and clears the selection.
      const wasDrag =
        !!sketchDragRef.current.pendingShape ||
        !!sketchDragRef.current.pendingShapes;
      if (wasDrag) commitSketchDrag();
      sketchDragRef.current = null;
      clearDragIndicator();
      renderer.domElement.style.cursor = "";
      if (!wasDrag) doClick(e.clientX, e.clientY, e.shiftKey);
      return true;
    }
    const dx = e.clientX - (controls.mouseDownX ?? e.clientX);
    const dy = e.clientY - (controls.mouseDownY ?? e.clientY);
    if (Math.hypot(dx, dy) < 5) doClick(e.clientX, e.clientY, e.shiftKey);
    return true;
  };

  const cancelSketchDraw = () => {
    clearSketchPreview();
    clearSnapIndicator();
    clearHoverFills();
    sketchDrawRef.current = null;
    setSketchDrawPhase("first");
    if (dimHintRef.current) dimHintRef.current.style.display = "none";
    if (sketchDragRef.current) {
      const sketchGroup = sketchShapesGroupRef?.current;
      if (sketchDragRef.current.kind === "multi") {
        // Revert all shapes in the multi-drag back to their originals
        if (sketchGroup) {
          sketchDragRef.current.multiIndices.forEach((idx, i) => {
            const lineObj = sketchGroup.children.find(
              (c) => c.userData.shapeIdx === idx && c.geometry?.setPositions,
            );
            if (lineObj)
              updateSketchLineGeo(
                lineObj,
                sketchDragRef.current.multiOrigShapes[i],
                sketchDragRef.current.sketchMesh,
              );
          });
        }
      } else if (sketchGroup && sketchDragRef.current.origShape) {
        const lineObj = sketchGroup.children.find(
          (c) =>
            c.userData.shapeIdx === sketchDragRef.current.shapeIdx &&
            c.geometry?.setPositions,
        );
        if (lineObj)
          updateSketchLineGeo(
            lineObj,
            sketchDragRef.current.origShape,
            sketchDragRef.current.sketchMesh,
          );
      }
      sketchDragRef.current = null;
      clearDragIndicator();
      renderer.domElement.style.cursor = "";
    }
  };

  return {
    openLongPressMenuAt,
    onSketchMouseDown,
    onSketchMouseMove,
    onSketchMouseUp,
    cancelSketchDraw,
  };
}
