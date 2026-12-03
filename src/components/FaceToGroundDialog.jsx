import { useEffect } from "react";
import { useStore } from "../store";
import { LAID_ON_FACE } from "../store/uiToolReset.js";
import { useEscapeKey } from "./inputs.jsx";
import { BAR_STYLE, Field, barBtn, pickBtn } from "./viewport/overlayBar.js";

// Face to Ground overlay. Pick a body, then a face of it: the body turns so
// that face looks straight down, then drops onto the ground. The plain drop
// is the Drop to Ground entry beside it in the toolbar menu.
const FaceToGroundDialog = () => {
  const tool = useStore((s) => s.faceToGroundTool);
  const items = useStore((s) => s.items);
  const setPicking = useStore((s) => s.setFaceToGroundPicking);
  const cancel = useStore((s) => s.cancelFaceToGroundTool);

  const open = !!tool;
  useEscapeKey(open, cancel);

  const face = tool?.face;
  const faceKey = face ? JSON.stringify(face) : null;
  useEffect(() => {
    const cc = useStore.getState()._cameraControls;
    if (faceKey) cc?.updateFaceToGroundPreview?.();
    else cc?.clearFaceToGroundPreview?.();
    return () =>
      useStore.getState()._cameraControls?.clearFaceToGroundPreview?.();
  }, [faceKey]);

  if (!open) return null;

  const body = items.find((i) => i.id === tool.itemId);
  const toggle = (mode) => setPicking(tool.picking === mode ? null : mode);

  const confirm = () => {
    const pose = useStore.getState()._cameraControls?.faceToGroundItemPose?.();
    if (!pose) return;
    const s = useStore.getState();
    s.setItemsTransform([{ id: face.itemId, ...pose }]);
    s.recordTransformHistory(face.itemId, LAID_ON_FACE);
    cancel();
  };

  const hint =
    tool.picking === "object"
      ? "Click the body to lay on the ground · Esc to cancel"
      : tool.picking === "face"
        ? "Click the face to lay on the ground · Esc to cancel"
        : face
          ? "Confirm to lay the body on this face · Esc to cancel"
          : "Select a face of the body · Esc to cancel";

  return (
    <>
      <div className="sketch-placement-hint">{hint}</div>
      <div className="sketch-distance-input-overlay" style={BAR_STYLE}>
        <Field label="Object" hint="The body to lay on the ground.">
          <button
            type="button"
            style={pickBtn(tool.picking === "object")}
            onClick={() => toggle("object")}
            data-tooltip="Select object — pick the body to lay on the ground"
          >
            {body ? `${body.name} ✓` : "Select object"}
          </button>
        </Field>
        <Field
          label="Face"
          hint="The body turns so this face looks straight down, then drops until its lowest point touches the ground."
        >
          <button
            type="button"
            style={pickBtn(tool.picking === "face", !body)}
            disabled={!body}
            onClick={() => toggle("face")}
            data-tooltip={
              body
                ? "Select face — pick the face that goes on the ground"
                : "Select an object first"
            }
          >
            {face ? "Face ✓" : "Select face"}
          </button>
        </Field>
        <button
          type="button"
          onClick={cancel}
          data-tooltip="Cancel"
          style={barBtn()}
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={confirm}
          disabled={!face}
          data-tooltip={
            face ? "Lay the body on the face" : "Select a face first"
          }
          style={barBtn(true, !face)}
        >
          Confirm
        </button>
      </div>
    </>
  );
};

export default FaceToGroundDialog;
