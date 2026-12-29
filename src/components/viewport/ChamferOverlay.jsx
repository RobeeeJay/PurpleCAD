// Select-mode + confirmation overlay for chamfer/fillet, mirroring the
// extrude profile/depth overlay in SketchOverlays.jsx.  Toggled by
// BevelSection's Chamfer/Bevel toolbar buttons via chamferSelectMode.  The
// selectedSubGeometry highlight shows which faces/edges are picked; a
// debounced call into chamferPreview.js additionally swaps in a translucent
// preview of the actual chamfer/fillet result as the selection or
// distance/angle changes.
//
// Inputs accept variable formulas, may be cleared to blank while typing, and
// gate the live preview + Confirm on a valid value (see ../inputs.js).

import { useEffect, useMemo, useState } from "react";
import { useStore } from "../../store";
import { MM_PER_UNIT } from "../../three/sceneObjects.js";
import { chamferOrFilletItem, withCommitGuard } from "../../three/occClient.js";
import { activePrecision } from "../../three/resolution.js";
import {
  buildChamferSourceAndSubGeo,
  commitChamferResult,
  chamferPreviewKey,
  moreRadii,
  takeChamferPreview,
} from "../../three/cameraControls/chamferCommit.js";
import FormulaInput from "../FormulaInput";
import ToolErrorLine from "../ToolErrorLine.jsx";
import { rimBevelLimit } from "../../three/bevelLimit.js";
import { withLivePolygons } from "../../three/csgUtils.js";
import { evalValue, useDebouncedPreview } from "../inputs.jsx";
import { pickBtn } from "./overlayBar.js";

const fieldStyle = (ok) => ({
  width: 64,
  marginRight: 8,
  border: `1px solid ${ok ? "var(--border-color)" : "#e87575"}`,
});

export default function ChamferOverlay() {
  const chamferSelectMode = useStore((s) => s.chamferSelectMode);
  const setChamferSelectMode = useStore((s) => s.setChamferSelectMode);
  const selectedSubGeometry = useStore((s) => s.selectedSubGeometry);
  const clearSelectedSubGeometry = useStore((s) => s.clearSelectedSubGeometry);
  const items = useStore((s) => s.items);
  const variables = useStore((s) => s.variables);
  const printPrecision = useStore(activePrecision);
  const setToolError = useStore((s) => s.setToolError);
  const chamferEditTarget = useStore((s) => s.chamferEditTarget);
  const setChamferEditTarget = useStore((s) => s.setChamferEditTarget);

  // Raw strings so the field can be cleared while typing and so variable
  // formulas (resolved against `variables`) are accepted.
  const [distanceMm, setDistanceMm] = useState("0.5");
  const [angleDeg, setAngleDeg] = useState("45");
  const [secondMm, setSecondMm] = useState("0.5");
  // The further radii of a fillet that has several (imported from Fusion).
  const [moreMm, setMoreMm] = useState([]);
  // A full round replaces the picked faces (a wall's top) with a half-round
  // whose radius is half their width, so there is no distance to type.
  const [fullRoundOn, setFullRound] = useState(false);

  const isChamfer = chamferSelectMode === "chamfer";
  // A chamfer of two distances (imported from Fusion) edits as two distances;
  // the tool makes none of its own, so the angle field stands in otherwise.
  const twoDistances =
    isChamfer &&
    chamferEditTarget?.prior?.kind === "chamfer" &&
    chamferEditTarget.prior.amount2 != null;
  const fullRound = !isChamfer && fullRoundOn;
  // Like two distances, the tool edits these and makes none of its own.
  const severalRadii =
    !isChamfer && !fullRound && !!chamferEditTarget?.prior?.more;
  const moreVals = severalRadii
    ? moreMm.map((v) => evalValue(v, variables))
    : null;
  const moreValid =
    !moreVals ||
    (moreVals.length === chamferEditTarget.prior.more.length &&
      moreVals.every((v) => v > 0));
  const hasSelection =
    selectedSubGeometry &&
    ((selectedSubGeometry.edges?.length ?? 0) > 0 ||
      (selectedSubGeometry.faces?.length ?? 0) > 0);

  const distVal = evalValue(distanceMm, variables); // mm
  const angVal = evalValue(angleDeg, variables); // degrees
  const secondVal = evalValue(secondMm, variables); // mm
  const distValid = fullRound || (Number.isFinite(distVal) && distVal > 0);
  // A full round works on faces; an edge has no width to round across.
  const edgesPicked = (selectedSubGeometry?.edges?.length ?? 0) > 0;
  const angValid = twoDistances
    ? Number.isFinite(secondVal) && secondVal > 0
    : !isChamfer || (Number.isFinite(angVal) && angVal > 0 && angVal < 90);
  const valid =
    distValid && angValid && moreValid && !(fullRound && edgesPicked);

  // beginChamferEdit pre-selects the entry's subGeo and arms chamferEditTarget
  // (carrying the entry's recipe — the timeline is restored to the pre-chamfer
  // step, so the live item no longer has it).  Seed the fields from that recipe
  // so the overlay opens showing exactly what was committed.
  useEffect(() => {
    const prior = chamferEditTarget?.prior;
    if (!prior || prior.kind !== "chamfer") return;
    setDistanceMm(String(prior.amount * MM_PER_UNIT));
    setAngleDeg(
      prior.angleRad != null ? String((prior.angleRad * 180) / Math.PI) : "45",
    );
    if (prior.amount2 != null) setSecondMm(String(prior.amount2 * MM_PER_UNIT));
    setFullRound(!!prior.fullRound);
    setMoreMm((prior.more ?? []).map((m) => String(m.amount * MM_PER_UNIT)));
  }, [chamferEditTarget]); // eslint-disable-line react-hooks/exhaustive-deps

  // Live preview: debounced re-run while a valid distance/angle and a selection
  // exist; cleared the moment the value goes blank/invalid.
  useDebouncedPreview(
    !!chamferSelectMode && !!hasSelection && valid,
    () =>
      useStore
        .getState()
        ._cameraControls?.updateChamferPreview?.(
          distVal,
          isChamfer && !twoDistances ? angVal : 45,
          fullRound,
          twoDistances ? secondVal : null,
          moreVals,
        ),
    () => useStore.getState()._cameraControls?.clearChamferPreview?.(),
    [
      distVal,
      angVal,
      secondVal,
      twoDistances,
      isChamfer,
      fullRound,
      moreVals?.join(),
      selectedSubGeometry,
    ],
  );

  // Clear any preview mesh on unmount (mode toggled off, item deselected).
  useEffect(() => {
    return () => useStore.getState()._cameraControls?.clearChamferPreview?.();
  }, []);

  // The largest bevel the selected face could take, when the selection is the
  // flat top or bottom of an extrude (whose outline we know): an upper bound
  // only -- anything bigger cannot exist, smaller is not promised to work.
  // Computed before the early return below: it is a hook, so it must run on
  // every render, open or closed.
  const limitMm = useMemo(() => {
    if (!chamferSelectMode) return null;
    const faces = selectedSubGeometry?.faces || [];
    if (!faces.length || (selectedSubGeometry?.edges?.length ?? 0) > 0)
      return null;
    if (!faces.every((f) => Math.abs(f.nz ?? 0) > 0.999)) return null;
    const item = items.find((i) => i.id === selectedSubGeometry.itemId);
    // Re-opening a committed bevel edits the chamfered item, whose recipe
    // still carries the extrude it was cut from.
    const extrude =
      item?.type === "extrude"
        ? item
        : item?.regenerator?.source?.type === "extrude"
          ? item.regenerator.source
          : null;
    if (!extrude) return null;
    const live = withLivePolygons(extrude, items, printPrecision);
    const outer = live?.profile?.polygon2D;
    if (!outer?.length) return null;
    const limit = rimBevelLimit(outer, live.profile.holes || []);
    return Number.isFinite(limit) ? limit * MM_PER_UNIT : null;
  }, [chamferSelectMode, selectedSubGeometry, items, printPrecision]);
  if (!chamferSelectMode) return null;

  const cancel = () => {
    useStore.getState()._cameraControls?.clearChamferPreview?.();
    clearSelectedSubGeometry();
    setChamferSelectMode(null);
    // Editing viewed the pre-chamfer step — put the user back on the entry.
    if (chamferEditTarget)
      useStore.getState().restoreToHistory(chamferEditTarget.entryId);
    setChamferEditTarget(null);
  };

  // `segments` here is preserved from the old (custom-mesh) chamfer API:
  // segments=1 → chamfer (flat); segments>1 → bevel (rounded).
  const applyChamfer = async () => {
    if (!valid || !hasSelection) return;
    const segments = isChamfer ? 1 : 3;
    const item = items.find((i) => i.id === selectedSubGeometry.itemId);
    if (!item) return;
    const editEntryId =
      chamferEditTarget?.itemId === item.id ? chamferEditTarget.entryId : null;

    try {
      // 0: the op takes half the faces' width.
      const amount = fullRound ? 0 : distVal / MM_PER_UNIT;
      // Only chamfer (segments=1) uses the angle; fillet is purely
      // radius-driven.  Treat angle ≈ 45° as "symmetric" and skip the AddDA
      // path.
      const amount2 =
        twoDistances && editEntryId ? secondVal / MM_PER_UNIT : null;
      const angleRad =
        segments === 1 && amount2 == null && Math.abs(angVal - 45) > 0.1
          ? (angVal * Math.PI) / 180
          : null;
      // An imported chamfer keeps Fusion's angle rule through an Edit.
      const fusionAngle =
        angleRad != null &&
        !!editEntryId &&
        !!chamferEditTarget.prior?.fusionAngle;

      const more = moreRadii(editEntryId && chamferEditTarget.prior, moreVals);

      const { source, subGeo } = buildChamferSourceAndSubGeo({
        item,
        items,
        selectedSubGeometry,
        amount,
        segments,
        printPrecision,
        editing: !!editEntryId,
      });
      if (subGeo.edges.length === 0 && subGeo.faces.length === 0) return;

      // Reuse the live preview's already-computed geometry when its inputs
      // match — Confirm then commits instantly with zero OCC work.  Any
      // mismatch (params changed after the last preview settled, or no
      // preview ran) recomputes as before.
      const key = chamferPreviewKey({
        source,
        subGeo,
        amount,
        angleRad,
        fusionAngle,
        amount2,
        segments,
        fullRound,
        more,
        printPrecision,
      });
      // Guarded: this overlay previews on a debounce, and a preview that
      // supersedes mid-commit calls cancelOcc, which aborts the REAL op. The
      // chamfer then comes back empty and the dialog just sits there -- the
      // medal's bevel timed out that way in the container, dialog still open
      // and no chamfer step in the timeline.
      // The preview already tried these exact values and OCC refused them:
      // report that now rather than spending the same run to fail again.
      const stashed = takeChamferPreview(key);
      if (stashed?.error) {
        setToolError(stashed.error);
        return;
      }
      const result =
        stashed ??
        (await withCommitGuard(() =>
          chamferOrFilletItem({
            source,
            subGeo,
            amount,
            angleRad,
            fusionAngle,
            amount2,
            segments,
            fullRound,
            more,
            allItems: items,
            printPrecision,
          }),
        ));
      if (!result) {
        // A null result from a user-cancelled op isn't a failure — stay quiet.
        if (!useStore.getState().operationCancelled)
          setToolError(
            "Could not apply — the distance may be too large for the selected geometry.",
          );
        return;
      }
      useStore.getState()._cameraControls?.clearChamferPreview?.();
      commitChamferResult(
        item,
        source,
        result,
        subGeo,
        {
          kind: "chamfer",
          amount,
          segments,
          angleRad,
          ...(fusionAngle && { fusionAngle: true }),
          ...(amount2 != null && { amount2 }),
          ...(fullRound && { fullRound: true }),
          ...(more && { more }),
          regeneratedAt: printPrecision,
        },
        segments === 1 ? "Chamfered" : fullRound ? "Rounded off" : "Filleted",
        editEntryId,
      );
      setChamferSelectMode(null);
      if (editEntryId) setChamferEditTarget(null);
    } catch (err) {
      console.error("Chamfer operation failed:", err);
      setToolError(err.message);
    }
  };

  const handleKeyDown = (e) => {
    e.stopPropagation();
    if (e.key === "Enter") {
      if (valid && hasSelection) applyChamfer();
    } else if (e.key === "Escape") cancel();
  };

  const selCount =
    (selectedSubGeometry?.faces?.length ?? 0) +
    (selectedSubGeometry?.edges?.length ?? 0);

  const confirmOk = valid && hasSelection;

  // Kept short: the hint line is centred at the top and runs under the view
  // buttons when it's long.
  const limitHint =
    limitMm == null
      ? null
      : distValid && distVal > limitMm
        ? `${+distVal.toFixed(3)} mm won't fit this face — at most ${limitMm.toFixed(2)} mm`
        : `This face takes at most ${limitMm.toFixed(2)} mm`;

  return (
    <>
      <div className="sketch-placement-hint">
        {fullRound && edgesPicked
          ? "A full round takes faces, not edges: Alt+click the top of the wall · Esc to cancel"
          : fullRound
            ? hasSelection
              ? "The round's radius is half the faces' width · Esc to cancel"
              : "Alt+click the faces along the top of a wall to round it off · Esc to cancel"
            : hasSelection
              ? limitHint
                ? `${limitHint} · Esc to cancel`
                : "Set the distance below, then Confirm · Esc to cancel"
              : "Alt+click faces (chained) or Ctrl+click edges to select geometry to chamfer/fillet · Esc to cancel"}
      </div>
      <div className="sketch-distance-input-overlay">
        <button
          type="button"
          onClick={() => clearSelectedSubGeometry()}
          data-tooltip="Pick geometry — Alt+click faces, Ctrl+click edges (click to clear + re-pick)"
          style={{ ...pickBtn(!hasSelection), marginRight: 8 }}
        >
          {hasSelection ? `Geometry: ${selCount}` : "Select geometry"}
        </button>
        {!fullRound && (
          <>
            <span
              data-tooltip="Size of the chamfer or fillet on each selected edge. Bigger eats further into the body; larger than the adjacent face and the operation is rejected."
              style={{ fontSize: 11, color: "#aaa", marginRight: 4 }}
            >
              Distance (mm):
            </span>
            <FormulaInput
              data-tooltip="Size of the chamfer or fillet on each selected edge. Bigger eats further into the body; larger than the adjacent face and the operation is rejected."
              aria-label="Size of the chamfer or fillet on each selected edge. Bigger eats further into the body; larger than the adjacent face and the operation is rejected."
              variables={variables}
              autoFocus
              value={distanceMm}
              onChange={(e) => {
                setDistanceMm(e.target.value);
                setToolError(null);
              }}
              onKeyDown={handleKeyDown}
              style={fieldStyle(distValid)}
            />
          </>
        )}
        {severalRadii &&
          moreMm.map((v, k) => {
            const { edges, faces } = chamferEditTarget.prior.more[k].subGeo;
            const n = edges.length || faces.length;
            const kind = edges.length ? "edge" : "face";
            const what = `Radius of this fillet's set ${k + 2}, on ${n} ${kind}${n === 1 ? "" : "s"} of its own.`;
            return (
              <span key={k}>
                <span
                  data-tooltip={what}
                  style={{ fontSize: 11, color: "#aaa", marginRight: 4 }}
                >
                  Radius {k + 2} (mm):
                </span>
                <FormulaInput
                  data-tooltip={what}
                  aria-label={what}
                  variables={variables}
                  value={v}
                  onChange={(e) => {
                    setMoreMm(moreMm.with(k, e.target.value));
                    setToolError(null);
                  }}
                  onKeyDown={handleKeyDown}
                  style={fieldStyle(moreVals[k] > 0)}
                />
              </span>
            );
          })}
        {!isChamfer && (
          <label
            data-tooltip="Round the picked faces off completely: the top of a wall becomes a half-round, its radius half the wall's width"
            style={{ fontSize: 11, color: "#aaa", marginRight: 8 }}
          >
            <input
              type="checkbox"
              aria-label="Full round"
              checked={fullRoundOn}
              onChange={(e) => {
                setFullRound(e.target.checked);
                setToolError(null);
              }}
              style={{ marginRight: 4, verticalAlign: "middle" }}
            />
            Full round
          </label>
        )}
        {twoDistances && (
          <>
            <span
              data-tooltip="How far the chamfer reaches across the other face."
              style={{ fontSize: 11, color: "#aaa", marginRight: 4 }}
            >
              Second distance (mm):
            </span>
            <FormulaInput
              data-tooltip="How far the chamfer reaches across the other face."
              aria-label="How far the chamfer reaches across the other face."
              variables={variables}
              value={secondMm}
              onChange={(e) => {
                setSecondMm(e.target.value);
                setToolError(null);
              }}
              onKeyDown={handleKeyDown}
              style={fieldStyle(angValid)}
            />
          </>
        )}
        {isChamfer && !twoDistances && (
          <>
            <span
              data-tooltip="Slope of the chamfer. 45 gives an equal cut on both faces; other angles bias it towards one of them."
              style={{ fontSize: 11, color: "#aaa", marginRight: 4 }}
            >
              Angle (°):
            </span>
            <FormulaInput
              data-tooltip="Slope of the chamfer. 45 gives an equal cut on both faces; other angles bias it towards one of them."
              aria-label="Slope of the chamfer. 45 gives an equal cut on both faces; other angles bias it towards one of them."
              variables={variables}
              value={angleDeg}
              onChange={(e) => {
                setAngleDeg(e.target.value);
                setToolError(null);
              }}
              onKeyDown={handleKeyDown}
              style={fieldStyle(angValid)}
            />
          </>
        )}
        <button
          type="button"
          onClick={cancel}
          data-tooltip="Cancel"
          style={{
            fontSize: 11,
            padding: "3px 10px",
            marginLeft: 8,
            borderRadius: 3,
            border: "1px solid var(--border-color)",
            background: "var(--bg-tertiary)",
            color: "var(--text-primary)",
            cursor: "pointer",
          }}
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={applyChamfer}
          disabled={!confirmOk}
          data-tooltip={
            confirmOk
              ? `Confirm — apply the ${isChamfer ? "chamfer" : "fillet"}`
              : hasSelection
                ? "Enter a valid value to confirm"
                : "Select geometry first"
          }
          style={{
            fontSize: 11,
            padding: "3px 10px",
            marginLeft: 8,
            borderRadius: 3,
            border: "1px solid var(--accent, #4488ff)",
            background: "var(--accent, #4488ff)",
            color: "#fff",
            cursor: confirmOk ? "pointer" : "not-allowed",
            opacity: confirmOk ? 1 : 0.5,
          }}
        >
          Confirm
        </button>
      </div>
      <ToolErrorLine />
    </>
  );
}
