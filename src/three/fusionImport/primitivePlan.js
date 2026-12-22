// Fusion's box, cylinder, sphere and torus features, as PurpleCAD's own
// primitives.  Pure, like plan.js.
//
// Fusion's API gives a primitive feature no size, place or operation, so
// version 17 of the probe writes the faces of the body it made, with their
// exact surfaces, and the shape is read back from those.  That works only for
// a body that is the primitive alone: one that joined or cut another body has
// that body's faces too, and nothing says which operation it was.

import * as THREE from "three";
import { kind } from "./features.js";

const TYPES = {
  BoxFeature: "cube",
  CylinderFeature: "cylinder",
  SphereFeature: "sphere",
  TorusFeature: "torus",
};
const WHAT = {
  cube: "box",
  cylinder: "cylinder",
  sphere: "sphere",
  torus: "torus",
};
// Normals this close to opposite or square are a box's.
const SQUARE = 1e-9;
// The volume worked out from the faces against Fusion's, relatively.
const VOLUME_FIT = 1e-6;

const AXES = [
  new THREE.Vector3(1, 0, 0),
  new THREE.Vector3(0, 1, 0),
  new THREE.Vector3(0, 0, 1),
];

// Euler XYZ of the turn taking the local axes onto x, y and z.
function rotationOf(x, y, z) {
  const m = new THREE.Matrix4().makeBasis(x, y, z);
  const e = new THREE.Euler().setFromRotationMatrix(m, "XYZ");
  return { x: e.x, y: e.y, z: e.z };
}

// A turn taking local +Y onto `axis`, with no turn when it is +Y already.
function alongY(axis) {
  const y = axis.clone();
  if (y.dot(AXES[1]) < 0) y.negate();
  // Local X goes along the scene axis least like the primitive's own, made
  // square to it, so an axis along X or Z gives a plain quarter turn.
  const least = AXES.reduce((a, b) =>
    Math.abs(b.dot(y)) < Math.abs(a.dot(y)) ? b : a,
  );
  const x = least.clone().addScaledVector(y, -least.dot(y)).normalize();
  return rotationOf(x, y, new THREE.Vector3().crossVectors(x, y));
}

// A box from its six flat faces: three pairs facing apart, square to each
// other.  Each pair goes to the local axis it lies nearest, so a box square
// to the scene isn't turned at all.
function box(faces) {
  if (faces.length !== 6 || faces.some((f) => f.surface !== "Plane"))
    return null;
  const pairs = [];
  const left = [...faces];
  while (left.length) {
    const f = left.shift();
    const j = left.findIndex((g) => f.n.dot(g.n) < -1 + SQUARE);
    if (j < 0) return null;
    const [g] = left.splice(j, 1);
    pairs.push({ n: f.n, size: Math.abs(f.c.clone().sub(g.c).dot(f.n)) });
  }
  for (let i = 0; i < 3; i++)
    for (let j = i + 1; j < 3; j++)
      if (Math.abs(pairs[i].n.dot(pairs[j].n)) > SQUARE) return null;
  const pick = (axis) => {
    const best = pairs.reduce((a, b) =>
      Math.abs(b.n.dot(axis)) > Math.abs(a.n.dot(axis)) ? b : a,
    );
    pairs.splice(pairs.indexOf(best), 1);
    const n = best.n.clone();
    if (n.dot(axis) < 0) n.negate();
    return { n, size: best.size };
  };
  const y = pick(AXES[1]);
  const x = pick(AXES[0]);
  const [z] = pairs;
  const centre = faces
    .reduce((s, f) => s.add(f.c), new THREE.Vector3())
    .divideScalar(6);
  return {
    type: "cube",
    dimensions: { width: x.size, height: y.size, depth: z.size },
    centre,
    rotation: rotationOf(x.n, y.n, new THREE.Vector3().crossVectors(x.n, y.n)),
    volume: x.size * y.size * z.size,
  };
}

// A cylinder from its side and its two flat ends, which are square to it.
function cylinder(faces) {
  const side = faces.filter((f) => f.surface === "Cylinder");
  const ends = faces.filter((f) => f.surface === "Plane");
  if (faces.length !== 3 || side.length !== 1 || ends.length !== 2) return null;
  const { axis, radius } = side[0];
  if (ends.some((f) => Math.abs(Math.abs(f.n.dot(axis)) - 1) > SQUARE))
    return null;
  const height = Math.abs(ends[0].c.clone().sub(ends[1].c).dot(axis));
  return {
    type: "cylinder",
    dimensions: { radius, height },
    centre: ends[0].c.clone().add(ends[1].c).multiplyScalar(0.5),
    rotation: alongY(axis),
    volume: Math.PI * radius * radius * height,
  };
}

function sphere(faces) {
  if (faces.length !== 1 || faces[0].surface !== "Sphere") return null;
  const { origin, radius } = faces[0];
  return {
    type: "sphere",
    dimensions: { radius },
    centre: origin,
    rotation: { x: 0, y: 0, z: 0 },
    volume: (4 / 3) * Math.PI * radius ** 3,
  };
}

function torus(faces) {
  if (faces.length !== 1 || faces[0].surface !== "Torus") return null;
  const { origin, axis, major, minor } = faces[0];
  return {
    type: "torus",
    dimensions: { major, minor },
    centre: origin,
    rotation: alongY(axis),
    volume: 2 * Math.PI ** 2 * major * minor ** 2,
  };
}

// A probed face in the scene: its centroid, its outward normal and its
// surface's own placement.
function sceneFace(f, toScene) {
  const point = (p) => new THREE.Vector3(...p).applyMatrix4(toScene);
  const dir = (d) => new THREE.Vector3(...d).transformDirection(toScene);
  const g = f.geometry ?? {};
  return {
    surface: f.surface,
    c: point(f.centroid),
    n: dir(f.normal),
    ...(g.origin && { origin: point(g.origin) }),
    ...(g.axis && { axis: dir(g.axis) }),
    radius: g.radius,
    major: g.majorRadius,
    minor: g.minorRadius,
  };
}

export function primitiveStep(entry, bodies, toScene, report) {
  const name = entry.name;
  const skip = (why) => {
    report.push(`${name}: not imported yet, because ${why}`);
    return null;
  };
  const type = TYPES[kind(entry.entityType)];
  const made = entry.primitive?.bodies;
  if (!made)
    return skip(
      "its size and place aren't in the dump, which version 17 of the probe writes",
    );
  if (made.length !== 1) return skip(`it makes ${made.length} bodies`);
  const [body] = made;
  if (bodies.has(body.name))
    return skip(
      `it changes ${body.name}, and Fusion doesn't say whether it joins, cuts or intersects`,
    );
  const faces = body.faces.map((f) => sceneFace(f, toScene));
  const shape = { cube: box, cylinder, sphere, torus }[type](faces);
  if (!shape || Math.abs(shape.volume - body.volume) > VOLUME_FIT * body.volume)
    return skip(
      `its body isn't the ${WHAT[type]} alone, so it joined or cut another, and Fusion doesn't say which`,
    );
  bodies.add(body.name);
  const { x, y, z } = shape.centre;
  return {
    kind: "primitive",
    name,
    op: "new",
    bodyNames: [body.name],
    targets: [],
    type: shape.type,
    dimensions: shape.dimensions,
    position: { x, y, z },
    rotation: shape.rotation,
  };
}
