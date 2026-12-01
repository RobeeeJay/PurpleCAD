import { describe, it, expect, vi } from "vitest";
import * as THREE from "three";

// The size labels draw on a canvas, which node lacks.
vi.mock("../../sceneObjects/dimensions.js", async (importOriginal) => ({
  ...(await importOriginal()),
  makeDimSprite: () => ({ sprite: new THREE.Sprite(), mat: {} }),
  placeDimLabels: () => {},
}));

const { buildTransformHandles } =
  await import("../../sceneObjects/transformHandles.js");
const { createTransformHandleDrag } = await import("../transformHandleDrag.js");
const { gizmoHoverColor } = await import("../../theme.js");

const W = 800,
  H = 600;

function setup() {
  const body = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2));
  const { handles } = buildTransformHandles(
    1,
    [{ id: 1, type: "box" }],
    { current: { 1: body } },
    "dark",
  );
  handles.forEach(({ mesh }) => mesh.updateMatrixWorld());
  const cam = new THREE.PerspectiveCamera(45, W / H, 0.1, 1000);
  cam.position.set(6, 5, 9);
  cam.lookAt(0, 0, 0);
  cam.updateMatrixWorld();
  const controls = {};
  createTransformHandleDrag({
    renderer: {
      domElement: {
        getBoundingClientRect: () => ({ left: 0, top: 0, width: W, height: H }),
      },
    },
    cameraRef: { current: cam },
    objectsRef: { current: { 1: body } },
    itemsRef: { current: [{ id: 1, type: "box" }] },
    handlesRef: { current: handles },
    handleDragRef: { current: null },
    boundingBoxRef: { current: null },
    transformDebounceRef: { current: null },
    raycasterRef: { current: new THREE.Raycaster() },
    selectedIdRef: { current: 1 },
    cameraControlsRef: { current: controls },
  });
  // Client pixel of a point in a handle's own frame.
  const screenOf = (type, local) => {
    const { mesh } = handles.find((h) => h.type === type);
    const v = local.clone().applyMatrix4(mesh.matrixWorld).project(cam);
    return [((v.x + 1) / 2) * W, ((1 - v.y) / 2) * H];
  };
  const colourOf = (type) =>
    handles.find((h) => h.type === type).mesh.material.color.getHex();
  return { controls, screenOf, colourOf };
}

describe("gizmo hover", () => {
  // Pointing at a ring or a handle should show what a press will grab.
  it("lights the rotation ring under the cursor and restores it after", () => {
    const { controls, screenOf, colourOf } = setup();
    const base = colourOf("rotX");
    // A point on the ring's centre line, a quarter of the way round, clear of
    // the move handles.
    const R = 1.85;
    const [x, y] = screenOf(
      "rotX",
      new THREE.Vector3(R * 0.7071, R * 0.7071, 0),
    );

    expect(controls.hoverHandle(x, y), `nothing under ${x}, ${y}`).toBe(true);
    expect(controls.hoveredHandle()).toBe("rotX");
    expect(colourOf("rotX").toString(16)).toBe(
      gizmoHoverColor(base).toString(16),
    );

    expect(controls.hoverHandle(2, 2), "corner of the canvas").toBe(false);
    expect(controls.hoveredHandle()).toBe(null);
    expect(colourOf("rotX").toString(16)).toBe(base.toString(16));
  });

  it("moves the highlight from one handle to the next", () => {
    const { controls, screenOf, colourOf } = setup();
    const ringBase = colourOf("rotX");
    const R = 1.85;
    controls.hoverHandle(
      ...screenOf("rotX", new THREE.Vector3(R * 0.7071, R * 0.7071, 0)),
    );
    const moveBase = colourOf("axisX");
    controls.hoverHandle(...screenOf("axisX", new THREE.Vector3()));
    expect(controls.hoveredHandle()).toBe("axisX");
    expect(colourOf("axisX")).toBe(gizmoHoverColor(moveBase));
    expect(colourOf("rotX"), "previous ring back to its colour").toBe(ringBase);
  });

  // Lifted toward white but not to it, so the axis is still recognisable.
  it("hover colour is lighter than the handle but not white", () => {
    for (const c of [0xff6ad5, 0x7b78ff, 0xc4a8ff, 0x312ba0]) {
      const h = gizmoHoverColor(c);
      const lum = (n) => ((n >> 16) & 255) + ((n >> 8) & 255) + (n & 255);
      expect(lum(h), c.toString(16)).toBeGreaterThan(lum(c));
      expect(h, c.toString(16)).not.toBe(0xffffff);
    }
  });
});
