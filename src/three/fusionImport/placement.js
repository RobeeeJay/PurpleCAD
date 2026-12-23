// Where Fusion's sketches and canvases go in PurpleCAD's scene: Fusion's
// world turned to the scene's Y-up, a sketch's placement from its matrix,
// and a canvas picture placed as the underlay of the sketches on its plane.
import * as THREE from "three";

// Fusion world to PurpleCAD scene.
export function worldToScene(up) {
  return up === "Y"
    ? new THREE.Matrix4()
    : new THREE.Matrix4().set(1, 0, 0, 0, 0, 0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1);
}

// Sketch placement from Fusion's sketch-to-world matrix (row-major 4x4).
export function placement(transform, toScene) {
  const m = toScene.clone().multiply(new THREE.Matrix4().set(...transform));
  const position = new THREE.Vector3();
  const quaternion = new THREE.Quaternion();
  m.decompose(position, quaternion, new THREE.Vector3());
  const e = new THREE.Euler().setFromQuaternion(quaternion, "XYZ");
  return {
    position: { x: position.x, y: position.y, z: position.z },
    rotation: { x: e.x, y: e.y, z: e.z },
  };
}

// Browsers decode these; Fusion also takes TIFF, which they don't.
const IMAGE_DATA = /^data:image\/(jpeg|png|gif|webp|bmp);base64,/;

// A canvas as a picture spanning a parallelogram in Fusion's world: its
// centre and its two edge vectors.  Fusion's Matrix2D maps the image's unit
// square, bottom-left corner at (0, 0), onto the plane's (u, v) coordinates.
// Bottom-left was checked rather than assumed: the chess set's traced
// profiles sit on the pieces in the photo that way, and float above them
// with the top-left corner instead.
export function canvasImage(entry, report) {
  const e = entry.entity;
  const name = e?.name ?? entry.name;
  if (!e?.imageData) {
    report.push(
      `${name}: the picture isn't in this dump; version 4 of the probe includes it`,
    );
    return null;
  }
  if (!IMAGE_DATA.test(e.imageData)) {
    report.push(`${name}: the picture isn't a PNG or JPEG; left out`);
    return null;
  }
  const v3 = (a) => new THREE.Vector3(...a.array);
  const [a, b, tx, c, d, ty] = e.transform.array;
  const o = v3(e.plane.origin);
  const u = v3(e.plane.uDirection);
  const v = v3(e.plane.vDirection);
  const along = u.clone().multiplyScalar(a).addScaledVector(v, c);
  const up = u.clone().multiplyScalar(b).addScaledVector(v, d);
  const centre = o
    .addScaledVector(u, tx)
    .addScaledVector(v, ty)
    .addScaledVector(along, 0.5)
    .addScaledVector(up, 0.5);
  return {
    name,
    centre,
    along,
    up,
    dataUrl: e.imageData,
    opacity: Math.min(Math.max((e.opacity ?? 50) / 100, 0), 1),
  };
}

// The canvas becomes the underlay of every sketch on its plane, since an
// underlay shows only while its own sketch is selected, and that's the
// sketch traced over it.  With none, it gets an empty sketch of its own.
export function placeCanvas(canvas, steps, sketchTransforms, toScene, report) {
  const underlay = (offset, x, y) => {
    const ax = canvas.along.dot(x),
      ay = canvas.along.dot(y);
    return {
      name: canvas.name,
      dataUrl: canvas.dataUrl,
      imageAspect: canvas.up.length() / canvas.along.length(),
      widthMm: canvas.along.length() * 10,
      offsetX: offset.dot(x),
      offsetY: offset.dot(y),
      rotationDeg: (Math.atan2(ay, ax) * 180) / Math.PI,
      opacity: canvas.opacity,
    };
  };
  const normal = canvas.along.clone().cross(canvas.up).normalize();
  const on = [];
  for (const step of steps) {
    if (step.kind !== "sketch" || step.underlay) continue;
    const m = sketchTransforms.get(step.name);
    if (!m) continue;
    const x = new THREE.Vector3(m[0], m[4], m[8]);
    const y = new THREE.Vector3(m[1], m[5], m[9]);
    const n = new THREE.Vector3(m[2], m[6], m[10]);
    const offset = canvas.centre
      .clone()
      .sub(new THREE.Vector3(m[3], m[7], m[11]));
    if (Math.abs(n.dot(normal)) < 1 - 1e-9 || Math.abs(offset.dot(n)) > 1e-6)
      continue;
    // An underlay can turn and scale but not flip or shear: seen from this
    // sketch's side the picture must still read the right way round.
    const ux = canvas.up.dot(x),
      uy = canvas.up.dot(y);
    const ax = canvas.along.dot(x),
      ay = canvas.along.dot(y);
    if (ax * uy - ay * ux <= 0 || Math.abs(ax * ux + ay * uy) > 1e-6) {
      report.push(
        `${canvas.name}: left off ${step.name}, which sees the picture mirrored`,
      );
      continue;
    }
    step.underlay = underlay(offset, x, y);
    on.push(step.name);
  }
  if (on.length) {
    report.push(`${canvas.name}: the underlay of ${on.join(", ")}`);
    return;
  }
  // Its own sketch, framed on the picture: centred, x along its bottom edge.
  const x = canvas.along.clone().normalize();
  const y = canvas.up.clone().addScaledVector(x, -canvas.up.dot(x)).normalize();
  const n = x.clone().cross(y);
  const o = canvas.centre;
  const frame = [
    x.x,
    y.x,
    n.x,
    o.x,
    x.y,
    y.y,
    n.y,
    o.y,
    x.z,
    y.z,
    n.z,
    o.z,
    0,
    0,
    0,
    1,
  ];
  steps.splice(canvas.at, 0, {
    kind: "sketch",
    name: canvas.name,
    ...placement(frame, toScene),
    shapes: [],
    constraints: [],
    splineDeviationMm: 0,
    underlay: underlay(new THREE.Vector3(), x, y),
  });
  report.push(
    `${canvas.name}: no sketch is on its plane, so it is the underlay of an empty sketch of the same name`,
  );
}

// A construction plane as a PurpleCAD Plane, standing where Fusion's does,
// or null with a reason.  Only its place comes across, whatever Fusion
// defined it by: Fusion's plane follows its parent, PurpleCAD's stays put.
// An offset plane keeps its offset for the Plane Edit, from a base its
// offset back along its normal, which is where Fusion's parent lies (36 of
// the 38 sample planes whose parent's geometry is in the dump; why the
// other two don't is not yet found).
export function planeStep(entry, toScene, report) {
  const e = entry.entity;
  const [o, n, u, v] = ["origin", "normal", "uDirection", "vDirection"].map(
    (k) => e?.geometry?.[k]?.array,
  );
  if (!o || !n || !u || !v) {
    report.push(
      `${entry.name}: not imported yet, because the dump doesn't say where it is`,
    );
    return null;
  }
  // Shown where Fusion shows it, at the middle of its display bounds.
  const b = e.displayBounds;
  const [cx, cy] = b
    ? [0, 1].map((i) => (b.minPoint.array[i] + b.maxPoint.array[i]) / 2)
    : [0, 0];
  const at = o.map((x, i) => x + u[i] * cx + v[i] * cy);
  const frame = placement(
    [
      u[0],
      v[0],
      n[0],
      at[0],
      u[1],
      v[1],
      n[1],
      at[1],
      u[2],
      v[2],
      n[2],
      at[2],
      0,
      0,
      0,
      1,
    ],
    toScene,
  );
  const offset =
    e.definition?.type === "adsk::fusion::ConstructionPlaneOffsetDefinition"
      ? (e.definition.offset?.value ?? 0)
      : 0;
  const normal = new THREE.Vector3(...n).transformDirection(toScene);
  const p = frame.position;
  return {
    kind: "plane",
    name: entry.name,
    token: e.entityToken,
    refComponent: e.component?.name,
    ...frame,
    planeInputs: {
      base: {
        position: {
          x: p.x - normal.x * offset,
          y: p.y - normal.y * offset,
          z: p.z - normal.z * offset,
        },
        rotation: frame.rotation,
      },
      rot: { x: 0, y: 0, z: 0 },
      offset: Number((offset * 10).toPrecision(12)),
    },
    // Fusion's light bulb: most planes are hidden once they've been used.
    visible: e.isLightBulbOn !== false,
  };
}

// Whether a sketch placed at `sketch` lies on the plane step `plane`: the
// same normal either way, and its origin on the plane.
export function liesOnPlane(sketch, plane) {
  const normalOf = (r) =>
    new THREE.Vector3(0, 0, 1).applyEuler(new THREE.Euler(r.x, r.y, r.z));
  const n = normalOf(plane.rotation);
  const off = new THREE.Vector3(
    sketch.position.x - plane.position.x,
    sketch.position.y - plane.position.y,
    sketch.position.z - plane.position.z,
  ).dot(n);
  return (
    Math.abs(Math.abs(normalOf(sketch.rotation).dot(n)) - 1) < 1e-9 &&
    Math.abs(off) < 1e-6
  );
}

// A construction axis as a sketch of its own holding one dashed line along
// it, which PurpleCAD's Revolve and Circular Pattern take as an axis; there
// is no axis object.  Fusion's axis is an infinite line, so the line spans
// the finished bodies' extent along it, a tenth longer at each end (5 cm
// each way with no bodies).  Its sketch's plane holds the axis, square to
// whichever of Fusion's axes the axis runs least along.
export function axisStep(entry, toScene, bodies, report) {
  const e = entry.entity;
  const o = e?.geometry?.origin?.array;
  const d = e?.geometry?.direction?.array;
  if (!o || !d || Math.hypot(...d) < 1e-12) {
    report.push(
      `${entry.name}: not imported yet, because the dump doesn't say where it is`,
    );
    return null;
  }
  const origin = new THREE.Vector3(...o);
  const x = new THREE.Vector3(...d).normalize();
  const least = [0, 1, 2].reduce((a, i) =>
    Math.abs(x.getComponent(i)) < Math.abs(x.getComponent(a)) ? i : a,
  );
  const y = new THREE.Vector3()
    .setComponent(least, 1)
    .addScaledVector(x, -x.getComponent(least))
    .normalize();
  const z = x.clone().cross(y);
  let [t0, t1] = [Infinity, -Infinity];
  for (const b of bodies ?? []) {
    if (!b.min || !b.max) continue;
    for (let c = 0; c < 8; c++) {
      const corner = new THREE.Vector3(
        ...[0, 1, 2].map((i) => (c & (1 << i) ? b.max[i] : b.min[i])),
      );
      const t = corner.sub(origin).dot(x);
      [t0, t1] = [Math.min(t0, t), Math.max(t1, t)];
    }
  }
  if (!(t1 > t0)) [t0, t1] = [-5, 5];
  const margin = (t1 - t0) / 10;
  const frame = placement(
    [x.x, y.x, z.x, o[0], x.y, y.y, z.y, o[1], x.z, y.z, z.z, o[2], 0, 0, 0, 1],
    toScene,
  );
  return {
    kind: "sketch",
    name: entry.name,
    ...frame,
    shapes: [
      {
        type: "line",
        x1: t0 - margin,
        y1: 0,
        x2: t1 + margin,
        y2: 0,
        dashed: true,
      },
    ],
    constraints: [],
    hideAtEnd: e.isLightBulbOn === false,
    refComponent: e.component?.name,
  };
}
