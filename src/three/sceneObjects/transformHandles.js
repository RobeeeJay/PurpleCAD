// Builds the rotation tori + axis sphere handles + the bounding-box
// frame and dimension sprites used by the transform-edit gizmo.

import * as THREE from "three";
import { LineSegments2 } from "three/addons/lines/LineSegments2.js";
import { LineSegmentsGeometry } from "three/addons/lines/LineSegmentsGeometry.js";
import { LineMaterial } from "three/addons/lines/LineMaterial.js";
import {
  HANDLE_CONFIGS,
  MM_PER_UNIT,
  getMeshDimensions,
  getMeshBBoxCenter,
  gizmoCenterFor,
  makeDimSprite,
  placeDimLabels,
} from "./dimensions.js";
import { axisColorFor, toCssHex } from "../theme.js";

// Fixed gizmo radius (scene units), used for the ring radius (ext + 0.85) and
// the axis/scale handle offset (ext + 0.5).  Object-size-independent so the
// widget doesn't grow/shrink as the object is resized.
const GIZMO_EXT = 1.0;

// Tube radius of the rotation rings; also the size of their click target.
const RING_TUBE_RADIUS = 0.063;

// Unit-box (±0.5) wireframe whose 12 edges are vertex-coloured by their axis:
// each set of 4 parallel edges in its axis colour.
function buildAxisColoredBoxEdges(theme) {
  const s = 0.5;
  const cX = new THREE.Color(axisColorFor("x", theme));
  const cY = new THREE.Color(axisColorFor("y", theme));
  const cZ = new THREE.Color(axisColorFor("z", theme));
  const positions = [];
  const colors = [];
  const edge = (ax, ay, az, bx, by, bz, c) => {
    positions.push(ax, ay, az, bx, by, bz);
    colors.push(c.r, c.g, c.b, c.r, c.g, c.b);
  };
  for (const y of [-s, s]) for (const z of [-s, s]) edge(-s, y, z, s, y, z, cX); // X edges
  for (const x of [-s, s]) for (const z of [-s, s]) edge(x, -s, z, x, s, z, cY); // Y edges
  for (const x of [-s, s]) for (const y of [-s, s]) edge(x, y, -s, x, y, s, cZ); // Z edges
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
  const box = new THREE.LineSegments(
    geo,
    new THREE.LineBasicMaterial({
      vertexColors: true,
      depthTest: false,
      transparent: true,
      opacity: 0.9,
    }),
  );
  box.add(buildMeasuredEdges(cX, cY, cZ));
  return box;
}

// The three edges the size labels measure, drawn thick so each label reads as
// belonging to one edge rather than to the four parallel ones. They must match
// placeDimLabels: X's label sits below the front (y-, z+), Y's at the right
// front (x+, z+), Z's at the right bottom (x+, y-). A child of the box, so it
// takes the box's scale and rotation. LineSegments2 because WebGL draws plain
// lines 1 px wide whatever linewidth says.
export const MEASURED_EDGE_WIDTH_PX = 3;
function buildMeasuredEdges(cX, cY, cZ) {
  const s = 0.5;
  const geo = new LineSegmentsGeometry();
  const edges = [
    [-s, -s, s, s, -s, s], // X: bottom front
    [s, -s, s, s, s, s], // Y: right front
    [s, -s, -s, s, -s, s], // Z: bottom right
  ];
  geo.setPositions(edges.flat());
  geo.setColors([cX, cX, cY, cY, cZ, cZ].flatMap((c) => [c.r, c.g, c.b]));
  const res =
    typeof window !== "undefined"
      ? new THREE.Vector2(window.innerWidth, window.innerHeight)
      : new THREE.Vector2(1280, 720);
  const line = new LineSegments2(
    geo,
    new LineMaterial({
      vertexColors: true,
      linewidth: MEASURED_EDGE_WIDTH_PX,
      depthTest: false,
      transparent: true,
      resolution: res,
    }),
  );
  line.renderOrder = 998;
  line.userData.measuredEdges = true;
  return line;
}

export function buildTransformHandles(selectedId, items, objectsRef, theme) {
  const mesh = objectsRef.current[selectedId];
  if (!mesh) return null;
  const item = items.find((i) => i.id === selectedId);
  if (!item || item.type === "sketch") return null;

  const handles = [];
  // Fixed gizmo radius (scene units) so the rotation/resize/drag widget stays
  // a constant on-screen size regardless of how large the object is or how it
  // is resized.  (It is still scaled per-frame for zoom + the GIZMO_SCALE
  // factor in animateLoop.)  Only its CENTRE tracks the object.
  const ext = GIZMO_EXT;
  // The rotation/move/scale handle cluster sits on the object's pivot — its
  // custom origin when set, else the bbox centre.  The bounding box + dimension
  // labels stay around the geometry (bbox centre) regardless.
  const center = gizmoCenterFor(item, mesh);
  const bboxCenter = getMeshBBoxCenter(mesh);

  // `transparent: true` is REQUIRED (alongside depthTest:false +
  // renderOrder) so the gizmo lands in three.js's transparent render
  // queue.  In Transparent render mode every solid mesh becomes
  // `transparent: true`, and three.js renders the ENTIRE opaque queue
  // before the transparent queue — so an opaque handle (the default
  // for MeshBasicMaterial) draws BEFORE the transparent solid and gets
  // overdrawn by it.  Marking the handle transparent puts it in the
  // same queue, where its renderOrder (998/999) keeps it on top.
  HANDLE_CONFIGS.forEach(({ type, axis, color, dir }) => {
    const geo = new THREE.SphereGeometry(0.24, 12, 12);
    const mat = new THREE.MeshBasicMaterial({
      color: axis ? axisColorFor(axis, theme) : color,
      depthTest: false,
      transparent: true,
    });
    const hMesh = new THREE.Mesh(geo, mat);
    hMesh.renderOrder = 999;
    hMesh.userData.isHandle = true;
    // Authored offset distance from the gizmo centre.  The per-frame scaler
    // multiplies this by the on-screen-size factor so the handles ride on the
    // (also-scaled) rotation rings at every zoom instead of drifting off them.
    hMesh.userData.baseOffsetDist = ext + 0.5;
    hMesh.position.copy(center).addScaledVector(dir, ext + 0.5);
    handles.push({ mesh: hMesh, type, dir: dir.clone() });
  });

  const torusRadius = ext + 0.85;
  [
    {
      type: "rotX",
      color: axisColorFor("x", theme),
      rx: 0,
      ry: Math.PI / 2,
      rz: 0,
    },
    {
      type: "rotY",
      color: axisColorFor("y", theme),
      rx: Math.PI / 2,
      ry: 0,
      rz: 0,
    },
    { type: "rotZ", color: axisColorFor("z", theme), rx: 0, ry: 0, rz: 0 },
  ].forEach(({ type, color, rx, ry, rz }) => {
    const geo = new THREE.TorusGeometry(torusRadius, RING_TUBE_RADIUS, 8, 64);
    const mat = new THREE.MeshBasicMaterial({
      color,
      depthTest: false,
      transparent: true,
      side: THREE.DoubleSide,
    });
    const torus = new THREE.Mesh(geo, mat);
    torus.renderOrder = 998;
    torus.userData.isHandle = true;
    torus.position.copy(center);
    torus.rotation.set(rx, ry, rz);
    handles.push({ mesh: torus, type, dir: null });
  });

  const dim = getMeshDimensions(mesh);
  // Colour each unit-box edge by the axis it runs along
  // so every dimension of the surrounding box is highlighted in its axis colour.
  const boxMesh = buildAxisColoredBoxEdges(theme);
  boxMesh.renderOrder = 998;
  boxMesh.scale.set(dim.w, dim.h, dim.d);
  boxMesh.position.copy(bboxCenter);
  // Orient the box with the object so it hugs a rotated body instead of drawing
  // a larger axis-aligned box around it.
  boxMesh.quaternion.copy(mesh.quaternion);

  const mmX = Math.round(dim.w * MM_PER_UNIT);
  const mmY = Math.round(dim.h * MM_PER_UNIT);
  const mmZ = Math.round(dim.d * MM_PER_UNIT);
  const labelX = makeDimSprite(mmX + "mm", toCssHex(axisColorFor("x", theme)));
  const labelY = makeDimSprite(mmY + "mm", toCssHex(axisColorFor("y", theme)));
  const labelZ = makeDimSprite(mmZ + "mm", toCssHex(axisColorFor("z", theme)));

  const boundingBox = { boxMesh, labelX, labelY, labelZ };
  placeDimLabels(boundingBox, bboxCenter, dim);

  return { handles, boundingBox };
}
