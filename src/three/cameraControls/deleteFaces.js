// Delete Face: faces go and the faces round them are extended over the gap,
// as Fusion's Delete Face does on a solid (native DeleteFaces, occ_modify.cc).
// The commit is shared by the Fusion import; the result carries its recipe,
// so a recalc rebuilds it on its live source.

import { useStore } from "../../store";
import { withLivePolygons, withLiveDepth, UNIT_SCALE } from "../csgUtils.js";
import { chamferResultTransform } from "./chamferCommit.js";

// Deletes `faces` (picks in the item's local frame) from `item` and records
// a "Deleted faces" step.  Throws OCC's reason when the gap can't be closed.
export async function commitDeleteFaces({
  item,
  items,
  faces,
  printPrecision,
}) {
  const { deleteFacesItem, withCommitGuard } = await import("../occClient.js");
  const store = useStore.getState();
  const source = withLivePolygons(
    withLiveDepth({ ...item }, item.depth),
    items,
    printPrecision,
  );
  const result = await withCommitGuard(() =>
    deleteFacesItem({ source, faces, allItems: items, printPrecision }),
  );
  if (!result) return false;
  const { geometryData, centerOffset } = result;
  const { position, basePos } = chamferResultTransform(source, centerOffset);
  store.modifyItem(
    item.id,
    {
      type: "csg",
      position,
      // Built on the body as drawn, so its own scale is in the result.
      scale: { ...UNIT_SCALE },
      regenerator: {
        kind: "deleteFaces",
        drawnScale: true,
        source,
        faces,
        centerOffset,
        basePosition: basePos,
        regeneratedAt: printPrecision,
      },
      geometryData,
    },
    "Deleted faces",
  );
  return true;
}
