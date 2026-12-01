import { describe, it, expect } from "vitest";
import * as THREE from "three";
import { keepLabelOnScreen } from "../dimensions.js";

// The visible 3D area: the canvas less a left panel covering its left
// eighth, as NDC bounds already shrunk by a label's half size.
const RECT = { xMin: -0.7, xMax: 0.9, yMin: -0.9, yMax: 0.9 };
const ndc = (cam, p) => p.clone().project(cam);
const inside = (v) =>
  v.x >= RECT.xMin - 1e-6 &&
  v.x <= RECT.xMax + 1e-6 &&
  v.y >= RECT.yMin - 1e-6 &&
  v.y <= RECT.yMax + 1e-6;

function camera() {
  const cam = new THREE.PerspectiveCamera(45, 1.5, 0.1, 1000);
  cam.position.set(0, 0, 10);
  cam.lookAt(0, 0, 0);
  cam.updateMatrixWorld();
  return cam;
}

describe("keepLabelOnScreen", () => {
  // Zoomed in on a long body, the edge runs off the left of the viewport and
  // its label (which sits past the far end) would be invisible.
  it("slides an off-screen label back along its edge to the screen's edge", () => {
    const cam = camera();
    const preferred = new THREE.Vector3(-40, 0, 0);
    const anchor = new THREE.Vector3(2, 0, 0);
    const got = keepLabelOnScreen(cam, preferred, anchor, RECT);
    const v = ndc(cam, got);
    expect(inside(v), `label at NDC ${v.x.toFixed(3)}, ${v.y.toFixed(3)}`).toBe(
      true,
    );
    // It must sit as far out as fits: on the panel's edge, not anywhere inside.
    expect(v.x, `label at NDC x ${v.x}`).toBeCloseTo(RECT.xMin, 3);
    // And still on the edge's line.
    const toAnchor = anchor.clone().sub(preferred).normalize();
    const offLine = got.clone().sub(preferred).cross(toAnchor).length();
    expect(offLine, "distance off the line").toBeLessThan(1e-9);
  });

  it("leaves a label that is already on screen where it is", () => {
    const cam = camera();
    const preferred = new THREE.Vector3(1, 1, 0);
    const got = keepLabelOnScreen(cam, preferred, new THREE.Vector3(), RECT);
    expect(got.toArray()).toEqual(preferred.toArray());
  });

  // A label hidden behind the left panel counts as off screen.
  it("treats the area under the left panel as off screen", () => {
    const cam = camera();
    const halfW = Math.tan((45 * Math.PI) / 360) * 10 * 1.5;
    const underPanel = new THREE.Vector3(-0.8 * halfW, 0, 0);
    const got = keepLabelOnScreen(cam, underPanel, new THREE.Vector3(), RECT);
    expect(ndc(cam, got).x).toBeCloseTo(RECT.xMin, 3);
  });

  // A point behind the camera projects to a mirrored, apparently on-screen
  // spot; it must not be taken for a visible one.
  it("does not count a point behind the camera as visible", () => {
    const cam = camera();
    const preferred = new THREE.Vector3(0, 0, 30);
    const anchor = new THREE.Vector3(0, 0, 0);
    const got = keepLabelOnScreen(cam, preferred, anchor, RECT);
    const depth = cam.position.z - got.z;
    expect(depth, `label ${got.toArray()} depth ${depth}`).toBeGreaterThan(
      cam.near,
    );
  });

  it("keeps the preferred spot when no part of the line is on screen", () => {
    const cam = camera();
    const preferred = new THREE.Vector3(-50, 30, 0);
    const anchor = new THREE.Vector3(-45, 30, 0);
    const got = keepLabelOnScreen(cam, preferred, anchor, RECT);
    expect(got.toArray()).toEqual(preferred.toArray());
  });
});
