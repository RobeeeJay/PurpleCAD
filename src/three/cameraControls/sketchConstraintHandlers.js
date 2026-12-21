// Click handlers for the sketch constraint tools.
//   • handleDistanceConstraintClick   — distance / radius / length
//   • handleCoincidentClick           — coincident + on-line constraints
// Both run off the sketch-mode click handler and read snap info from
// `findSnap`; on success they kick the React layer via store actions
// (setSketchDistanceInput, addSketchConstraints, …).

import * as THREE from "three";
import { useStore } from "../../store";
import { projectOntoCurve, isOnCurveTarget } from "../sketchGeometry.js";
import {
  fieldValue,
  solveConstraints,
  solveJoinPoints,
  varFields,
} from "../sketchSolver.js";
import {
  getShapePoint,
  getSnapPoints,
  moveShapePoint,
} from "../sceneObjects.js";
import { SKETCH_SELECTION_GREEN } from "../theme.js";
import { lineGapInput, parallelGap } from "../sketchModifyActions.js";

export function createSketchConstraintHandlers(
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
) {
  const handleDistanceConstraintClick = (screenX, screenY) => {
    const selItem = itemsRef.current.find(
      (i) => i.id === selectedIdRef.current,
    );
    const sketchMesh = selItem ? objectsRef.current[selItem.id] : null;
    if (!selItem || !sketchMesh) return;
    const shapes = selItem.shapes || [];
    const store = useStore.getState();
    // Offset-result geometry is positioned by its offset constraint; a dimension
    // on it would over-constrain and fight that.  Reject any pick on an offset
    // copy (the original it was offset from stays dimensionable).
    const constraints = selItem.constraints || [];
    const isOffsetCopy = (idx) =>
      constraints.some((c) => c.type === "offset" && c.shapeIdx === idx);
    const snap = findSnap(screenX, screenY, shapes, sketchMesh);

    if (!snap) {
      // No snap point nearby — try a line hit-test for a line-length constraint
      const sketchGroup = sketchShapesGroupRef?.current;
      if (!sketchGroup) return;
      const rect = renderer.domElement.getBoundingClientRect();
      const nx = ((screenX - rect.left) / rect.width) * 2 - 1;
      const ny = -((screenY - rect.top) / rect.height) * 2 + 1;
      const ray = new THREE.Raycaster();
      ray.setFromCamera({ x: nx, y: ny }, cameraRef.current);
      const lineObjs = sketchGroup.children.filter(
        (c) => c.userData.shapeIdx != null,
      );
      const hits = hitTestSketchLines(ray, lineObjs);
      if (hits.length === 0 || hits[0].object.userData.shapeIdx == null) return;
      const lineIdx = hits[0].object.userData.shapeIdx;
      const shape = shapes[lineIdx];
      if (!shape || isOffsetCopy(lineIdx)) return;

      // Two parallel lines → perpendicular distance between them.  The first
      // line click opened a line-length input; clicking a SECOND line held
      // or drawn parallel to it switches to a line-to-line gap.
      const pending = store.sketchDistanceInput;
      const isPendingLen =
        pending &&
        pending.constraintIdx == null &&
        pending.shapeAIdx != null &&
        pending.shapeAIdx === pending.shapeBIdx &&
        pending.pointA === "start" &&
        pending.pointB === "end" &&
        shapes[pending.shapeAIdx]?.type === "line";
      const gap =
        isPendingLen &&
        shape.type === "line" &&
        lineIdx !== pending.shapeAIdx &&
        parallelGap(shapes, constraints, pending.shapeAIdx, lineIdx);
      if (gap) {
        const A = pending.shapeAIdx;
        store.setSketchDistanceInput(
          lineGapInput(shapes, A, lineIdx, gap.holdParallel),
        );
        store.setSketchConstraintFirstPoint(null);
        // Highlight BOTH picked lines as selected.
        clearCoincidentFirstOverlay();
        addConstraintPickLine(shapes[A], sketchMesh);
        addConstraintPickLine(shape, sketchMesh);
        return;
      }

      // A point already picked + a line body: point-to-line perpendicular
      // distance (a point on the line itself stays a same-line pick).
      const firstPt0 = store.sketchConstraintFirstPoint;
      if (firstPt0 && shape.type === "line" && firstPt0.shapeIdx !== lineIdx) {
        const p = getShapePoint(shapes[firstPt0.shapeIdx], firstPt0.pointKey);
        if (p) {
          const dx = shape.x2 - shape.x1,
            dy = shape.y2 - shape.y1;
          const len = Math.hypot(dx, dy) || 1e-9;
          store.setSketchDistanceInput({
            pointLine: {
              pointShapeIdx: firstPt0.shapeIdx,
              pointKey: firstPt0.pointKey,
              lineShapeIdx: lineIdx,
            },
            defaultDistance: Math.abs(
              ((p.x - shape.x1) * dy - (p.y - shape.y1) * dx) / len,
            ),
          });
          store.setSketchConstraintFirstPoint(null);
          // Keep the point ring, add the line highlight (the picked pair).
          const ptShape = shapes[firstPt0.shapeIdx];
          const ptPos = ptShape
            ? getShapePoint(ptShape, firstPt0.pointKey)
            : null;
          clearCoincidentFirstOverlay();
          if (ptPos) {
            const ring = makeRingOverlay(
              ptPos,
              sketchMesh,
              SKETCH_SELECTION_GREEN,
            );
            setCoincidentFirstOverlay(ring);
            scene.add(ring);
          }
          addConstraintPickLine(shape, sketchMesh);
          return;
        }
      }
      store.setSketchConstraintFirstPoint(null);
      clearCoincidentFirstOverlay();
      if (shape.type === "circle") {
        store.setSketchDistanceInput({
          shapeAIdx: lineIdx,
          pointA: "center",
          shapeBIdx: lineIdx,
          pointB: "edge",
          defaultDistance: shape.r,
        });
        addConstraintPickLine(shape, sketchMesh);
      } else if (shape.type === "line") {
        store.setSketchDistanceInput({
          shapeAIdx: lineIdx,
          pointA: "start",
          shapeBIdx: lineIdx,
          pointB: "end",
          defaultDistance: Math.hypot(shape.x2 - shape.x1, shape.y2 - shape.y1),
        });
        // Highlight the picked line so the pending length dim reads clearly and
        // the user can add a second parallel line for a gap.
        addConstraintPickLine(shape, sketchMesh);
      }
      return;
    }

    if (isOffsetCopy(snap.shapeIdx)) return;
    const firstPt = store.sketchConstraintFirstPoint;
    if (!firstPt) {
      store.setSketchConstraintFirstPoint({
        shapeIdx: snap.shapeIdx,
        pointKey: snap.pointKey,
      });
      clearCoincidentFirstOverlay();
      const overlay = makeRingOverlay(
        { x: snap.x, y: snap.y },
        sketchMesh,
        SKETCH_SELECTION_GREEN,
      );
      setCoincidentFirstOverlay(overlay);
      scene.add(overlay);
    } else {
      if (
        firstPt.shapeIdx === snap.shapeIdx &&
        firstPt.pointKey === snap.pointKey
      )
        return;
      const firstShape = shapes[firstPt.shapeIdx];
      const firstPos = firstShape
        ? getShapePoint(firstShape, firstPt.pointKey)
        : null;
      const secondPos = { x: snap.x, y: snap.y };
      if (firstPos) {
        const defaultDist = Math.hypot(
          secondPos.x - firstPos.x,
          secondPos.y - firstPos.y,
        );
        store.setSketchDistanceInput({
          shapeAIdx: firstPt.shapeIdx,
          pointA: firstPt.pointKey,
          shapeBIdx: snap.shapeIdx,
          pointB: snap.pointKey,
          defaultDistance: defaultDist,
        });
        clearCoincidentFirstOverlay();
        store.setSketchConstraintFirstPoint(null);
      }
    }
  };

  const holdsOnOrigin = (c, pt) =>
    c.type === "atOrigin" &&
    c.pointShapeIdx === pt.shapeIdx &&
    c.pointKey === pt.pointKey;

  // Does a change take a point held on the origin off it?  The propagation
  // rules don't know the origin, so a change that does goes to the solver.
  const leavesOrigin = (updates, shapes, constraints) =>
    constraints.some((c) => {
      if (c.type !== "atOrigin") return false;
      const s = updates.get(c.pointShapeIdx) ?? shapes[c.pointShapeIdx];
      const p = s ? getShapePoint(s, c.pointKey) : null;
      return p && Math.hypot(p.x, p.y) > 1e-6;
    });

  const changedShapes = (before, after) => {
    const changed = new Map();
    after.forEach((s, i) => {
      if (
        varFields(s).some((f) => fieldValue(s, f) !== fieldValue(before[i], f))
      )
        changed.set(i, s);
    });
    return changed;
  };

  const handleCoincidentClick = (screenX, screenY) => {
    const selItem = itemsRef.current.find(
      (i) => i.id === selectedIdRef.current,
    );
    const sketchMesh = selItem ? objectsRef.current[selItem.id] : null;
    if (!selItem || !sketchMesh) return;
    const shapes = selItem.shapes || [];
    const constraints = selItem.constraints || [];
    const store = useStore.getState();
    const firstPt = store.sketchConstraintFirstPoint;
    // Where a shape point sits on the origin, the first click there picks the
    // origin and the second the point, so clicking there twice holds it.
    const snap = findSnap(
      screenX,
      screenY,
      shapes,
      sketchMesh,
      14,
      firstPt ? "behind" : "ahead",
    );
    const finish = () => {
      store.setSketchConstraintMode(null);
      store.setSketchConstraintFirstPoint(null);
      clearCoincidentFirstOverlay();
      clearSketchSelection();
    };
    // Hold a point on the origin, moving the rest of the sketch as little as
    // the other constraints allow.
    const holdOnOrigin = (pt) => {
      if (!constraints.some((c) => holdsOnOrigin(c, pt))) {
        const joined = solveJoinPoints(shapes, constraints, pt, {
          origin: true,
        });
        if (!joined) {
          useStore.setState({
            notification:
              "Can't hold that point on the origin — it would break another constraint",
          });
          finish();
          return;
        }
        if (joined.size > 0)
          store.updateSketchShapes(selectedIdRef.current, joined);
        store.addSketchConstraints(selectedIdRef.current, [
          {
            type: "atOrigin",
            pointShapeIdx: pt.shapeIdx,
            pointKey: pt.pointKey,
          },
        ]);
      }
      finish();
    };

    if (snap?.origin) {
      if (firstPt?.origin) return;
      if (firstPt) {
        holdOnOrigin(firstPt);
        return;
      }
      store.setSketchConstraintFirstPoint({ origin: true });
      clearCoincidentFirstOverlay();
      const overlay = makeRingOverlay(
        { x: 0, y: 0 },
        sketchMesh,
        SKETCH_SELECTION_GREEN,
      );
      setCoincidentFirstOverlay(overlay);
      scene.add(overlay);
      return;
    }
    if (firstPt?.origin) {
      if (snap)
        holdOnOrigin({ shapeIdx: snap.shapeIdx, pointKey: snap.pointKey });
      return;
    }

    if (!snap) {
      // No nearby point — if a first point is already selected, try a hit on
      // a line, circle or arc to hold the point on it.
      if (!firstPt) return;
      const sketchGroup = sketchShapesGroupRef?.current;
      if (!sketchGroup) return;
      const ray = makeRay(screenX, screenY);
      const lineObjs = sketchGroup.children.filter(
        (c) => c.userData.shapeIdx != null,
      );
      const hits = hitTestSketchLines(ray, lineObjs);
      if (hits.length === 0 || hits[0].object.userData.shapeIdx == null) return;
      const lineIdx = hits[0].object.userData.shapeIdx;
      const lineShape = shapes[lineIdx];
      if (!isOnCurveTarget(lineShape)) return;
      const ptShape = shapes[firstPt.shapeIdx];
      const ptPos = ptShape ? getShapePoint(ptShape, firstPt.pointKey) : null;
      if (!ptPos) return;
      const onLine = {
        type: "onLine",
        pointShapeIdx: firstPt.shapeIdx,
        pointKey: firstPt.pointKey,
        lineShapeIdx: lineIdx,
      };
      // Project the point onto the curve and commit
      const projected = projectOntoCurve(ptPos, lineShape);
      const newPtShape = moveShapePoint(ptShape, firstPt.pointKey, projected);
      if (newPtShape) {
        const propagated = propagateConstraints(
          selectedIdRef.current,
          firstPt.shapeIdx,
          newPtShape,
          firstPt.pointKey,
        );
        if (leavesOrigin(propagated, shapes, constraints)) {
          // The point is held on the origin, so the curve has to come to it
          // instead, which only the solver can work out.
          const res = solveConstraints(shapes, constraints.concat([onLine]));
          if (!res.ok) {
            useStore.setState({
              notification:
                "Can't hold that point on it — it would break another constraint",
            });
            finish();
            return;
          }
          store.updateSketchShapes(
            selectedIdRef.current,
            changedShapes(shapes, res.shapes),
          );
        } else if (propagated.size > 1)
          store.updateSketchShapes(selectedIdRef.current, propagated);
        else
          store.updateSketchShape(
            selectedIdRef.current,
            firstPt.shapeIdx,
            newPtShape,
          );
      }
      store.addSketchConstraints(selectedIdRef.current, [onLine]);
      finish();
      return;
    }

    if (!firstPt) {
      store.setSketchConstraintFirstPoint({
        shapeIdx: snap.shapeIdx,
        pointKey: snap.pointKey,
      });
      clearCoincidentFirstOverlay();
      const overlay = makeRingOverlay(
        { x: snap.x, y: snap.y },
        sketchMesh,
        SKETCH_SELECTION_GREEN,
      );
      setCoincidentFirstOverlay(overlay);
      scene.add(overlay);
    } else {
      if (
        firstPt.shapeIdx === snap.shapeIdx &&
        firstPt.pointKey === snap.pointKey
      )
        return;
      // A point held on the origin stays there: the other pick comes to it.
      const pick = { shapeIdx: snap.shapeIdx, pointKey: snap.pointKey };
      const held = (p) => constraints.some((c) => holdsOnOrigin(c, p));
      const [a, b] =
        held(firstPt) && !held(pick) ? [pick, firstPt] : [firstPt, pick];
      // Minimise movement: the FIRST-picked point travels to the second
      // pick's location (the second pick and everything hanging off it stay
      // put); coincident chains on the first point ride along via
      // propagation.
      const firstShape = shapes[a.shapeIdx];
      const secondShape = shapes[b.shapeIdx];
      const firstPos = secondShape
        ? getShapePoint(secondShape, b.pointKey)
        : null;
      if (firstPos) {
        const newFirstShape = firstShape
          ? moveShapePoint(firstShape, a.pointKey, firstPos)
          : null;
        let currentShapes = shapes; // shapes after propagation, for coincident scan
        if (newFirstShape) {
          const propagated = propagateConstraints(
            selectedIdRef.current,
            a.shapeIdx,
            newFirstShape,
            a.pointKey,
          );
          // Did the first point actually get there? The propagation rules put
          // a point that is pinned to its OWN shape -- a midpoint -- straight
          // back where it was. Writing the moved point regardless tore it off
          // that shape and left the sketch breaking its own midpoint
          // constraint, so hand those to the solver, which moves the shape
          // along with the point.
          const landed = getShapePoint(
            propagated.get(a.shapeIdx) ?? newFirstShape,
            a.pointKey,
          );
          const arrived =
            landed &&
            Math.hypot(landed.x - firstPos.x, landed.y - firstPos.y) <= 1e-6 &&
            !leavesOrigin(propagated, shapes, constraints);
          const joined = arrived
            ? null
            : solveJoinPoints(
                shapes,
                selItem.constraints || [],
                { shapeIdx: a.shapeIdx, pointKey: a.pointKey },
                { shapeIdx: b.shapeIdx, pointKey: b.pointKey },
              );
          if (!arrived && (!joined || joined.size === 0)) {
            // Nothing can satisfy the join: say so and leave the sketch as it
            // was, rather than moving the point somewhere that lies about it.
            useStore.setState({
              notification:
                "Can't make those points coincident — it would break another constraint",
            });
            store.setSketchConstraintMode(null);
            store.setSketchConstraintFirstPoint(null);
            clearCoincidentFirstOverlay();
            clearSketchSelection();
            return;
          }
          const updates = joined ?? propagated;
          if (updates.size > 1)
            store.updateSketchShapes(selectedIdRef.current, updates);
          else if (joined)
            store.updateSketchShapes(selectedIdRef.current, updates);
          else
            store.updateSketchShape(
              selectedIdRef.current,
              a.shapeIdx,
              newFirstShape,
            );
          // Build updated snapshot so we can detect which points landed at the junction
          currentShapes = shapes.slice();
          updates.forEach((s, i) => {
            currentShapes[i] = s;
          });
        }

        // Primary constraint: A → B
        const newConstraints = [
          {
            type: "coincident",
            shapeAIdx: a.shapeIdx,
            pointA: a.pointKey,
            shapeBIdx: b.shapeIdx,
            pointB: b.pointKey,
          },
        ];

        // Auto-link every other point that is now sitting at firstPos (including
        // those that arrived there because they were coincident with B and moved
        // during propagation). This ensures a multi-line junction gets all of its
        // constraints in one operation.
        const EPS_COINCI = 1e-3;
        const existingConstraints = selItem.constraints || [];
        getSnapPoints(currentShapes).forEach((sp) => {
          if (sp.shapeIdx === a.shapeIdx && sp.pointKey === a.pointKey) return; // A itself
          if (sp.shapeIdx === b.shapeIdx && sp.pointKey === b.pointKey) return; // B (already primary)
          const spPos = getShapePoint(currentShapes[sp.shapeIdx], sp.pointKey);
          if (!spPos) return;
          if (
            Math.hypot(spPos.x - firstPos.x, spPos.y - firstPos.y) > EPS_COINCI
          )
            return;
          // Already linked to A?
          const linked =
            existingConstraints.some(
              (c) =>
                c.type === "coincident" &&
                ((c.shapeAIdx === a.shapeIdx &&
                  c.pointA === a.pointKey &&
                  c.shapeBIdx === sp.shapeIdx &&
                  c.pointB === sp.pointKey) ||
                  (c.shapeBIdx === a.shapeIdx &&
                    c.pointB === a.pointKey &&
                    c.shapeAIdx === sp.shapeIdx &&
                    c.pointA === sp.pointKey)),
            ) ||
            newConstraints.some(
              (c) =>
                c.shapeAIdx === a.shapeIdx &&
                c.pointA === a.pointKey &&
                c.shapeBIdx === sp.shapeIdx &&
                c.pointB === sp.pointKey,
            );
          if (!linked) {
            newConstraints.push({
              type: "coincident",
              shapeAIdx: a.shapeIdx,
              pointA: a.pointKey,
              shapeBIdx: sp.shapeIdx,
              pointB: sp.pointKey,
            });
          }
        });

        store.addSketchConstraints(selectedIdRef.current, newConstraints);
      }
      finish();
    }
  };

  // Guided midpoint flow: collect a point (a standalone point shape, or any
  // snappable point of another shape — endpoint / centre) and a
  // line/arc/bezier target in either order (each pick ringed), then apply
  // and leave the mode — mirrors the coincident tool's UX.
  const MIDPOINT_TARGETS = ["line", "arc", "bezier"];
  const handleMidpointClick = (screenX, screenY) => {
    const selItem = itemsRef.current.find(
      (i) => i.id === selectedIdRef.current,
    );
    const sketchMesh = selItem ? objectsRef.current[selItem.id] : null;
    if (!selItem || !sketchMesh) return;
    const shapes = selItem.shapes || [];
    const store = useStore.getState();
    const first = store.sketchMidpointFirst;

    // idxA/idxB go to the store in PICK order — the staged solve moves the
    // first-picked shape before it considers touching the second.
    const finish = (pointIdx, pointKey, targetIdx, targetFirst) => {
      clearCoincidentFirstOverlay();
      store.setSketchMidpointFirst(null);
      store.setSketchConstraintMode(null);
      const [ia, ib] = targetFirst
        ? [targetIdx, pointIdx]
        : [pointIdx, targetIdx];
      store.applySketchPairConstraint(
        selectedIdRef.current,
        ia,
        ib,
        "midpoint",
        {
          pointIdx,
          pointKey,
        },
      );
    };
    const ringAt = (x, y) => {
      clearCoincidentFirstOverlay();
      const overlay = makeRingOverlay(
        { x, y },
        sketchMesh,
        SKETCH_SELECTION_GREEN,
      );
      setCoincidentFirstOverlay(overlay);
      scene.add(overlay);
    };

    // A snapped point wins over a line-body hit: a standalone point shape or
    // any keyed point (line/arc endpoint, circle/arc centre, bezier end).
    const snap = findSnap(screenX, screenY, shapes, sketchMesh);
    if (snap) {
      const pointShape = shapes[snap.shapeIdx];
      const key = pointShape?.type === "point" ? null : (snap.pointKey ?? null);
      if (pointShape?.type === "point" || key) {
        if (first?.kind === "target") {
          finish(snap.shapeIdx, key, first.shapeIdx, true);
        } else {
          store.setSketchMidpointFirst({
            kind: "point",
            shapeIdx: snap.shapeIdx,
            pointKey: key,
          });
          ringAt(snap.x, snap.y);
        }
        return;
      }
    }

    const sketchGroup = sketchShapesGroupRef?.current;
    if (!sketchGroup) return;
    const hits = hitTestSketchLines(
      makeRay(screenX, screenY),
      sketchGroup.children.filter((c) => c.userData.shapeIdx != null),
    );
    const idx = hits[0]?.object?.userData?.shapeIdx;
    if (idx == null) return;
    const shape = shapes[idx];
    if (!MIDPOINT_TARGETS.includes(shape?.type)) return;
    if (first?.kind === "point") {
      finish(first.shapeIdx, first.pointKey ?? null, idx, false);
    } else {
      store.setSketchMidpointFirst({ kind: "target", shapeIdx: idx });
      // Highlight the whole target (line/arc/bezier) as selected.
      clearCoincidentFirstOverlay();
      addConstraintPickLine(shape, sketchMesh);
    }
  };

  return {
    handleDistanceConstraintClick,
    handleCoincidentClick,
    handleMidpointClick,
  };
}
