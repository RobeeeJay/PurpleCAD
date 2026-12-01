import { describe, it, expect } from "vitest";
import * as THREE from "three";
import { screenConstantScale } from "../dimensions.js";

const REF = 30;
const HEIGHT_PX = 800;

// On-screen height in pixels of an upright sprite of world height `h` at `pos`,
// projected through the camera the way the renderer draws it (a sprite faces
// the camera, so its height lies along the camera's up axis).
function pixelHeight(cam, pos, h) {
  const up = new THREE.Vector3(0, 1, 0).applyQuaternion(cam.quaternion);
  const top = pos
    .clone()
    .addScaledVector(up, h / 2)
    .project(cam);
  const bottom = pos
    .clone()
    .addScaledVector(up, -h / 2)
    .project(cam);
  return ((top.y - bottom.y) / 2) * HEIGHT_PX;
}

function perspective() {
  const cam = new THREE.PerspectiveCamera(45, 1.5, 0.1, 1000);
  cam.position.set(12, 9, 15);
  cam.lookAt(0, 0, 0);
  cam.updateMatrixWorld();
  return cam;
}

describe("screenConstantScale", () => {
  // The three size labels sit at different depths -- one near the camera, one
  // behind the box, one off to the side -- and must all read at the same text
  // size, and stay that size as the camera moves in and out.
  it("gives sprites the same on-screen size at any depth or screen position", () => {
    const cam = perspective();
    const spots = [
      new THREE.Vector3(0, 0, 0),
      new THREE.Vector3(6, 2, 5),
      new THREE.Vector3(-8, -3, -10),
      new THREE.Vector3(-4, 5, 2),
    ];
    const px = spots.map((p) =>
      pixelHeight(cam, p, 0.46 * screenConstantScale(cam, p, REF)),
    );
    for (const [i, h] of px.entries()) {
      expect(
        h,
        `spot ${spots[i].toArray()}: ${px.map((v) => v.toFixed(2))}`,
      ).toBeCloseTo(px[0], 1);
    }
  });

  it("keeps that size when the camera moves closer or farther", () => {
    const p = new THREE.Vector3(3, 1, -2);
    const sizes = [0.5, 1, 3].map((f) => {
      const cam = perspective();
      cam.position.multiplyScalar(f);
      cam.updateMatrixWorld();
      return pixelHeight(cam, p, 0.46 * screenConstantScale(cam, p, REF));
    });
    for (const h of sizes) {
      expect(h, sizes.map((v) => v.toFixed(2)).join(" ")).toBeCloseTo(
        sizes[1],
        1,
      );
    }
  });
});
