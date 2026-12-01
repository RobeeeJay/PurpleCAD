import { describe, it, expect, vi } from "vitest";
import * as THREE from "three";

// The dimension labels draw on a canvas, which node lacks; the rest of the
// gizmo is plain three.js.
vi.mock("../dimensions.js", async (importOriginal) => ({
  ...(await importOriginal()),
  makeDimSprite: () => ({ sprite: new THREE.Sprite(), mat: {} }),
  placeDimLabels: () => {},
}));

const { buildTransformHandles } = await import("../transformHandles.js");
const { axisColorFor } = await import("../../theme.js");
const { placeDimLabels: realPlaceDimLabels } =
  await vi.importActual("../dimensions.js");

function gizmo(theme) {
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(2, 3, 4));
  const items = [{ id: 1, type: "box" }];
  return buildTransformHandles(1, items, { current: { 1: mesh } }, theme);
}
const rings = (g) => g.handles.filter(({ type }) => type.startsWith("rot"));

describe("transform gizmo", () => {
  // The rings were thinned by 30% from a 0.09 tube so they cover less of the
  // model they surround.
  it("draws rotation rings 30% thinner than the original 0.09 tube", () => {
    for (const { mesh } of rings(gizmo("dark"))) {
      const tube = mesh.geometry.parameters.tube;
      expect(tube, `ring tube radius ${tube}`).toBeCloseTo(0.09 * 0.7, 6);
    }
  });

  // Every "which axis is this" cue has to agree with the axis indicator, in
  // whichever theme the viewport is drawn.
  it("colours each rotation ring by its axis in the current theme", () => {
    for (const theme of ["dark", "light"]) {
      const byType = Object.fromEntries(
        rings(gizmo(theme)).map(({ type, mesh }) => [
          type,
          mesh.material.color.getHex(),
        ]),
      );
      for (const axis of ["x", "y", "z"]) {
        const want = axisColorFor(axis, theme);
        const got = byType["rot" + axis.toUpperCase()];
        expect(
          got,
          `${theme} rot${axis}: ${got?.toString(16)} vs ${want.toString(16)}`,
        ).toBe(want);
      }
    }
  });

  // A label names ONE of the four parallel edges of its axis; that edge is
  // drawn thick, and the label sits on its line just past its free end (the
  // three edges share the bottom-front-right corner, where labels would pile
  // up), so the reader can see which length the number measures.
  it("draws one thick edge per size label, with the label past its free end", () => {
    const g = gizmo("dark");
    const thick = g.boundingBox.boxMesh.children.find(
      (c) => c.userData.measuredEdges,
    );
    expect(thick, "no measured-edge child on the box").toBeTruthy();
    expect(thick.material.linewidth).toBeGreaterThan(1);

    // Interleaved attributes: start and end share one buffer, so read them
    // through the accessors rather than .array.
    const { instanceStart, instanceEnd, instanceColorStart } =
      thick.geometry.attributes;
    const at = (attr, i) =>
      new THREE.Vector3(attr.getX(i), attr.getY(i), attr.getZ(i));
    expect(instanceStart.count, "segment count").toBe(3);

    // Where placeDimLabels puts each label around a unit box at the origin.
    const sprite = () => ({ sprite: { position: new THREE.Vector3() } });
    const bb = { labelX: sprite(), labelY: sprite(), labelZ: sprite() };
    realPlaceDimLabels(bb, new THREE.Vector3(), { w: 1, h: 1, d: 1 });
    const corner = new THREE.Vector3(0.5, -0.5, 0.5);

    ["x", "y", "z"].forEach((axis, i) => {
      const a = at(instanceStart, i);
      const b = at(instanceEnd, i);
      const along = b.clone().sub(a)[axis];
      expect(Math.abs(along), `${axis} edge runs along ${axis}`).toBeCloseTo(1);
      const atCorner = [a, b].filter((p) => p.distanceTo(corner) < 1e-9);
      expect(atCorner.length, `${axis} edge touches the shared corner`).toBe(1);
      const free = a.distanceTo(corner) < 1e-9 ? b : a;

      const label = bb["label" + axis.toUpperCase()].sprite.position;
      const where = `${axis} label at ${label.toArray()}, free end ${free.toArray()}`;
      for (const k of ["x", "y", "z"]) {
        if (k !== axis) expect(label[k], where).toBeCloseTo(free[k]);
      }
      const outward = free.clone().sub(corner)[axis];
      const beyond = (label[axis] - free[axis]) * Math.sign(outward);
      expect(beyond, where).toBeGreaterThan(0);

      const want = new THREE.Color(axisColorFor(axis, "dark"));
      const c = at(instanceColorStart, i);
      expect(new THREE.Color(c.x, c.y, c.z).getHex(), `${axis} colour`).toBe(
        want.getHex(),
      );
    });
  });
});
