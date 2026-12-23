// The Delete Face tool through the store, as its dialog drives it: faces
// picked on one body, Confirm, and the timeline Edit, which reopens the tool
// on the step before (where the deleted faces still are) and rewrites the
// step in place.
import { describe, it, expect } from "vitest";
import { useStore } from "../../store";
import { commitDeleteFacesTool } from "../cameraControls/deleteFaces.js";
import { activePrecision } from "../resolution.js";
import { waitForSettled } from "../../api/settle.js";
import { flushWedgeMesh } from "../occ/__tests__/fixtures/flushWedge.js";

const state = () => useStore.getState();
const wedge = flushWedgeMesh();
const zExtent = (item) => {
  const p = item.geometryData.positions;
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = 2; i < p.length; i += 3) {
    lo = Math.min(lo, p[i]);
    hi = Math.max(hi, p[i]);
  }
  return hi - lo;
};

async function addWedgeBody() {
  state().newDocument();
  state().addItem({
    id: 1,
    name: "Wedge",
    type: "csg",
    children: [],
    geometryData: {
      positions: Array.from(wedge.pos),
      indices: Array.from(wedge.idx),
    },
    keepTriangles: Array.from(wedge.picks),
    position: { x: 0, y: 0, z: 0 },
    rotation: { x: 0, y: 0, z: 0 },
    scale: { x: 1, y: 1, z: 1 },
  });
  await waitForSettled();
}

const confirm = () =>
  commitDeleteFacesTool({
    items: state().items,
    printPrecision: activePrecision(),
  });

describe("Delete Face tool", () => {
  it("deletes the picked faces, and its Edit reopens on the step before and updates in place", async () => {
    await addWedgeBody();
    state().startDeleteFacesTool();
    for (const f of wedge.faces) state().toggleDeleteFace(f, 1);
    // A face of another body is ignored once the first pick named this one.
    state().toggleDeleteFace(wedge.faces[0], 2);
    expect(state().deleteFacesTool.faces.length).toBe(wedge.faces.length);

    expect(await confirm(), state().toolError).toBe(true);
    await waitForSettled();
    expect(state().deleteFacesTool, "the tool closes").toBe(null);
    const body = () => state().items.find((i) => i.id === 1);
    expect(body().regenerator.kind).toBe("deleteFaces");
    expect(zExtent(body()), "the wedge is gone").toBeCloseTo(1, 6);
    const entries = state().history.length;
    const entryId = state().history.at(-1).id;
    expect(state().history.at(-1).label).toBe("Deleted faces");

    state().beginDeleteFacesEdit(entryId);
    expect(state().activeHistoryId, "viewing the step before").toBe(
      state().history.at(-2).id,
    );
    expect(zExtent(body()), "the wedge is back to pick from").toBeCloseTo(
      1.5,
      6,
    );
    const tool = state().deleteFacesTool;
    expect(tool.faces.length).toBe(wedge.faces.length);
    expect(tool.editEntryId).toBe(entryId);

    expect(await confirm(), state().toolError).toBe(true);
    await waitForSettled();
    expect(state().history.length, "updated in place").toBe(entries);
    expect(state().activeHistoryId, "back on the edited step").toBe(null);
    expect(zExtent(body())).toBeCloseTo(1, 6);
  }, 60000);

  it("puts the user back on the step when an edit is cancelled", async () => {
    await addWedgeBody();
    state().startDeleteFacesTool();
    for (const f of wedge.faces) state().toggleDeleteFace(f, 1);
    await confirm();
    await waitForSettled();
    const entryId = state().history.at(-1).id;
    state().beginDeleteFacesEdit(entryId);
    state().cancelDeleteFacesTool();
    expect(state().deleteFacesTool).toBe(null);
    expect(state().activeHistoryId).toBe(null);
    expect(zExtent(state().items.find((i) => i.id === 1))).toBeCloseTo(1, 6);
  }, 60000);

  it("refuses a gap it can't close on the tool's error line", async () => {
    await addWedgeBody();
    state().startDeleteFacesTool();
    // One end of the wedge alone: the slope and the wall beside it meet in a
    // line, and nothing round it can be extended over the gap.
    state().toggleDeleteFace(wedge.faces[4], 1);
    expect(await confirm()).toBe(false);
    expect(state().toolError).toMatch(/can't be extended/);
    expect(state().deleteFacesTool, "the tool stays open").not.toBe(null);
    state().cancelDeleteFacesTool();
  }, 60000);
});
