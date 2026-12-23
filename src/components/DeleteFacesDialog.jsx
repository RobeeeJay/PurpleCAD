import { useEffect } from "react";
import { useStore } from "../store";
import { activePrecision } from "../three/resolution.js";
import { commitDeleteFacesTool } from "../three/cameraControls/deleteFaces.js";
import { useEscapeKey, useDebouncedPreview } from "./inputs.jsx";
import ToolErrorLine from "./ToolErrorLine.jsx";
import { BAR_STYLE, barBtn, pickBtn } from "./viewport/overlayBar.js";

// Delete Face overlay.  Click the faces to delete, see the body with the gap
// closed, then Confirm.  The faces round them are extended over the gap, so
// the body stays a solid; a gap they can't close is refused on the error line.
const DeleteFacesDialog = () => {
  const tool = useStore((s) => s.deleteFacesTool);
  const items = useStore((s) => s.items);
  const printPrecision = useStore(activePrecision);
  const setPicking = useStore((s) => s.setDeleteFacesPicking);
  const cancelTool = useStore((s) => s.cancelDeleteFacesTool);

  const open = !!tool;
  const nFaces = tool?.faces?.length || 0;
  const ready = nFaces > 0;
  const editing = tool?.editEntryId != null;

  const cancel = () => {
    useStore.getState()._cameraControls?.clearDeleteFacesPreview?.();
    cancelTool();
  };
  useEscapeKey(open, cancel);

  useDebouncedPreview(
    ready,
    () => useStore.getState()._cameraControls?.updateDeleteFacesPreview?.(),
    () => useStore.getState()._cameraControls?.clearDeleteFacesPreview?.(),
    [ready, tool?.faces, items],
  );
  useEffect(
    () => () =>
      useStore.getState()._cameraControls?.clearDeleteFacesPreview?.(),
    [],
  );

  if (!open) return null;

  const hint = tool.picking
    ? "Click the faces to delete · click again to keep one · Esc to cancel"
    : "Pick the faces to delete, then Confirm · Esc to cancel";

  const confirm = async () => {
    if (!ready) return;
    await commitDeleteFacesTool({ items, printPrecision });
  };

  return (
    <>
      <div className="sketch-placement-hint">{hint}</div>
      <div className="sketch-distance-input-overlay" style={BAR_STYLE}>
        <button
          type="button"
          className="delete-faces-pick"
          style={pickBtn(!!tool.picking)}
          onClick={() => setPicking(!tool.picking)}
          data-tooltip="Pick the faces to delete (click one again to keep it)"
        >
          {`Faces (${nFaces})`}
        </button>
        <button
          type="button"
          onClick={cancel}
          data-tooltip="Cancel"
          style={{ ...barBtn(), marginLeft: 10 }}
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={confirm}
          disabled={!ready}
          data-tooltip={
            ready
              ? editing
                ? "Update the deleted faces"
                : "Delete the faces"
              : "Pick the faces to delete first"
          }
          style={barBtn(true, !ready)}
        >
          {editing ? "Update" : "Confirm"}
        </button>
      </div>
      <ToolErrorLine />
    </>
  );
};

export default DeleteFacesDialog;
