// applyHiddenSelectionVisibility: a hidden object reveals at 25% opacity while
// selected, and hides again when unselected.

import { describe, it, expect } from "vitest";
import {
  applyHiddenSelectionVisibility,
  finalizeVisibility,
} from "../objectMaterials.js";

const mkMesh = (id) => ({
  userData: { itemId: id },
  visible: false,
  material: {
    opacity: 1,
    transparent: false,
    depthWrite: true,
    needsUpdate: false,
  },
});

describe("applyHiddenSelectionVisibility", () => {
  it("reveals a hidden selected object at 25% opacity, hides when unselected", () => {
    const meshes = { 1: mkMesh(1), 2: mkMesh(2) };
    const objectsRef = { current: meshes };
    const itemsRef = {
      current: [
        { id: 1, visible: false, type: "csg" },
        { id: 2, visible: false, type: "csg" },
      ],
    };

    applyHiddenSelectionVisibility(objectsRef, itemsRef, [1]);
    expect(meshes[1].visible).toBe(true);
    expect(meshes[1].material.opacity).toBe(0.25);
    expect(meshes[1].material.transparent).toBe(true);
    expect(meshes[2].visible).toBe(false);

    applyHiddenSelectionVisibility(objectsRef, itemsRef, []);
    expect(meshes[1].visible).toBe(false);
  });

  it("leaves visible objects and sketches untouched", () => {
    const meshes = { 1: mkMesh(1), 2: mkMesh(2) };
    meshes[1].visible = true; // a visible object
    const objectsRef = { current: meshes };
    const itemsRef = {
      current: [
        { id: 1, visible: true, type: "csg" },
        { id: 2, visible: false, type: "sketch" }, // hidden sketch
      ],
    };

    applyHiddenSelectionVisibility(objectsRef, itemsRef, [1, 2]);
    expect(meshes[1].visible).toBe(true);
    expect(meshes[1].material.opacity).toBe(1);
    expect(meshes[2].visible).toBe(false); // sketch skipped
  });
});

describe("finalizeVisibility (solo)", () => {
  const setup = () => {
    const meshes = { 1: mkMesh(1), 2: mkMesh(2), 3: mkMesh(3) };
    meshes[1].visible = true;
    meshes[2].visible = true;
    meshes[3].visible = false; // a hidden item
    return {
      objectsRef: { current: meshes },
      itemsRef: {
        current: [
          { id: 1, visible: true, type: "csg" },
          { id: 2, visible: true, type: "csg" },
          { id: 3, visible: false, type: "csg" },
        ],
      },
      meshes,
    };
  };

  it("shows only the soloed item (even if hidden) and hides the rest", () => {
    const { objectsRef, itemsRef, meshes } = setup();
    finalizeVisibility(objectsRef, itemsRef, [], 3);
    expect(meshes[3].visible).toBe(true); // soloed, despite being hidden
    expect(meshes[1].visible).toBe(false);
    expect(meshes[2].visible).toBe(false);
  });

  it("falls back to normal visibility when no item is soloed", () => {
    const { objectsRef, itemsRef, meshes } = setup();
    finalizeVisibility(objectsRef, itemsRef, [], null);
    // Non-solo: the hidden-selection pass only touches hidden items.
    expect(meshes[3].visible).toBe(false);
  });

  it("ignores a stale solo id whose mesh is gone (scene not left blank)", () => {
    const { objectsRef, itemsRef, meshes } = setup();
    finalizeVisibility(objectsRef, itemsRef, [], 99);
    // No mesh matches 99 → behaves like non-solo, visible items stay visible.
    expect(meshes[1].visible).toBe(true);
    expect(meshes[2].visible).toBe(true);
  });
});

// A component's eye and Solo act on the meshes of everything inside it, at
// any depth, and never on the items' own `visible`: a body a boolean consumed
// stays hidden when its component is soloed or shown again.
describe("finalizeVisibility (components)", () => {
  const setup = () => {
    const meshes = {};
    for (const id of [1, 2, 3, 4, 5]) {
      meshes[id] = mkMesh(id);
      meshes[id].visible = id !== 3;
    }
    return {
      objectsRef: { current: meshes },
      itemsRef: {
        current: [
          { id: 1, visible: true, type: "csg", parentId: "folder-1" },
          // A sketch inside a body inside the component.
          { id: 2, visible: true, type: "sketch", parentId: 1 },
          // Consumed by a boolean: hidden itself.
          { id: 3, visible: false, type: "csg", parentId: "folder-1" },
          { id: 4, visible: true, type: "csg", parentId: "folder-2" },
          { id: 5, visible: true, type: "csg", parentId: null },
        ],
      },
      meshes,
    };
  };
  const folders = (hidden1, hidden2) => [
    { id: "folder-1", parentId: null, hidden: hidden1 },
    { id: "folder-2", parentId: "folder-1", hidden: hidden2 },
  ];
  const shown = (meshes) =>
    Object.values(meshes)
      .filter((m) => m.visible)
      .map((m) => m.userData.itemId);

  it("hides everything inside a hidden component, nested components too", () => {
    const { objectsRef, itemsRef, meshes } = setup();
    finalizeVisibility(objectsRef, itemsRef, [], null, folders(true, false));
    expect(shown(meshes)).toEqual([5]);
    expect(itemsRef.current.map((i) => i.visible)).toEqual([
      true,
      true,
      false,
      true,
      true,
    ]);
  });

  it("reveals a selected body of a hidden component at 25%, as a hidden one", () => {
    const { objectsRef, itemsRef, meshes } = setup();
    finalizeVisibility(objectsRef, itemsRef, [4], null, folders(true, false));
    expect(shown(meshes)).toEqual([4, 5]);
    expect(meshes[4].material.opacity).toBe(0.25);
  });

  it("solos a component's shown members, even when it is hidden itself", () => {
    const { objectsRef, itemsRef, meshes } = setup();
    finalizeVisibility(
      objectsRef,
      itemsRef,
      [],
      "folder-1",
      folders(true, false),
    );
    expect(shown(meshes)).toEqual([1, 2, 4]);
  });

  it("leaves out a hidden component inside a soloed one", () => {
    const { objectsRef, itemsRef, meshes } = setup();
    finalizeVisibility(
      objectsRef,
      itemsRef,
      [],
      "folder-1",
      folders(false, true),
    );
    expect(shown(meshes)).toEqual([1, 2]);
  });
});
