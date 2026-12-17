// The chamfer dialog's live preview, run on a bare scene.  Confirm commits the
// preview's result when its inputs match (`chamferPreviewKey`), so a preview
// that builds something else than the recipe it is keyed by is what gets
// committed -- and an e2e click on Confirm usually beats the debounced
// preview, so only a test of the preview itself sees it.
import { describe, it, expect, beforeAll, afterEach } from "vitest";
import * as THREE from "three";
import { ensureOcc } from "../occ/init.js";
import { useStore } from "../../store";
import { createChamferPreviewHelpers } from "../cameraControls/chamferPreview.js";

beforeAll(async () => {
  await ensureOcc();
}, 60000);

afterEach(() => {
  useStore.setState({
    chamferSelectMode: null,
    selectedSubGeometry: null,
    chamferEditTarget: null,
  });
});

const O = { x: 0, y: 0, z: 0 };
const cube = {
  id: 1,
  type: "cube",
  position: O,
  rotation: O,
  scale: { x: 1, y: 1, z: 1 },
};
// The cube's edge along x on its top (y = 1) and front (z = 1) faces.
const edge = { ax: -1, ay: 1, az: 1, bx: 1, by: 1, bz: 1, dir: [1, 0, 0] };

// How far the shown chamfer reaches across the top and down the front.
function shownReaches(scene) {
  const group = scene.children.find((c) => c.type === "Group");
  const p = group.children[0].geometry.attributes.position.array;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < p.length; i += 3) {
    maxY = Math.max(maxY, p[i + 1]);
    maxZ = Math.max(maxZ, p[i + 2]);
  }
  let topZ = -Infinity;
  let frontY = -Infinity;
  for (let i = 0; i < p.length; i += 3) {
    if (Math.abs(p[i + 1] - maxY) < 1e-6) topZ = Math.max(topZ, p[i + 2]);
    if (Math.abs(p[i + 2] - maxZ) < 1e-6) frontY = Math.max(frontY, p[i + 1]);
  }
  return [maxZ - topZ, maxY - frontY].sort();
}

describe("chamfer preview", () => {
  // Editing an imported two-distance chamfer: 2 mm and 5 mm, which the
  // preview has to build as two distances, not an equal 2 mm chamfer.
  it("shows a two-distance chamfer being edited with both distances", async () => {
    useStore.setState({
      chamferSelectMode: "chamfer",
      selectedSubGeometry: { itemId: 1, edges: [edge], faces: [] },
      chamferEditTarget: {
        itemId: 1,
        entryId: "e1",
        prior: { kind: "chamfer", amount: 0.2, amount2: 0.5, segments: 1 },
      },
    });
    const scene = new THREE.Scene();
    const { updateChamferPreview } = createChamferPreviewHelpers({
      scene,
      itemsRef: { current: [cube] },
      objectsRef: { current: {} },
    });
    await updateChamferPreview(2, 45, false, 5);
    expect(useStore.getState().toolError).toBeFalsy();
    const [short, long] = shownReaches(scene);
    expect(short, "the first distance").toBeCloseTo(0.2, 6);
    expect(long, "the second distance").toBeCloseTo(0.5, 6);
  }, 60000);
});
