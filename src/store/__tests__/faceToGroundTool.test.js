import { describe, it, expect } from "vitest";
import { create } from "zustand";
import { createUiConstructToolsSlice } from "../uiConstructToolsSlice.js";
import { effectiveSelectionTypes } from "../selectionMode.js";

const makeStore = (selectedId) =>
  create((set) => ({
    items: [
      { id: 1, type: "cube", name: "Block" },
      { id: 2, type: "cube", name: "Lid" },
      { id: 3, type: "sketch", name: "Sketch" },
    ],
    selectedId,
    selectedIds: selectedId != null ? [selectedId] : [],
    faceToGroundTool: null,
    ...createUiConstructToolsSlice(set),
  }));

describe("Face to Ground tool", () => {
  // With a body already selected there is nothing to ask: go to its faces.
  it("starts on the selected body, picking its face", () => {
    const store = makeStore(2);
    store.getState().startFaceToGroundTool();
    expect(store.getState().faceToGroundTool).toEqual({
      picking: "face",
      itemId: 2,
      face: null,
    });
  });

  // Nothing (or only a sketch) selected: there is no body yet, so ask for one.
  it("asks for a body first when no body is selected", () => {
    for (const sel of [null, 3]) {
      const store = makeStore(sel);
      store.getState().startFaceToGroundTool();
      expect(store.getState().faceToGroundTool, `selected ${sel}`).toEqual({
        picking: "object",
        itemId: null,
        face: null,
      });
    }
  });

  // Picking another body moves the selection with it, and a face picked on
  // the old body no longer applies.
  it("selecting an object selects it and clears the old face", () => {
    const store = makeStore(1);
    const s = store.getState();
    s.startFaceToGroundTool();
    s.setFaceToGroundFace(1, { x: 0, y: 1, z: 0 }, { x: 0, y: 0.5, z: 0 });
    store.getState().setFaceToGroundObject(2);
    const st = store.getState();
    expect(st.faceToGroundTool).toEqual({
      picking: "face",
      itemId: 2,
      face: null,
    });
    expect([st.selectedId, st.selectedIds]).toEqual([2, [2]]);
  });

  it("a picked face ends the pick and is kept for Confirm", () => {
    const store = makeStore(1);
    store.getState().startFaceToGroundTool();
    store
      .getState()
      .setFaceToGroundFace(1, { x: 0, y: 1, z: 0 }, { x: 0, y: 0.5, z: 0 });
    expect(store.getState().faceToGroundTool).toEqual({
      picking: null,
      itemId: 1,
      face: {
        itemId: 1,
        normal: { x: 0, y: 1, z: 0 },
        point: { x: 0, y: 0.5, z: 0 },
      },
    });
  });

  // The selection widget follows the step: whole bodies, then faces.
  it("locks selection to objects, then to faces", () => {
    const lock = (picking) =>
      effectiveSelectionTypes({ faceToGroundTool: { picking } });
    expect(lock("object")).toMatchObject({ object: true, face: false });
    expect(lock("face")).toMatchObject({ object: false, face: true });
    expect(lock(null).overridden, "no lock between picks").toBe(false);
  });
});
