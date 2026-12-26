// A Fusion probe dump's circular and rectangular patterns of bodies as
// PurpleCAD pattern steps.  Pure, like features.js, whose list helpers these
// share.

import * as THREE from "three";
import { items, kind, shortOf } from "./features.js";
import { planeStep } from "./placement.js";

// A circular pattern of one body, as the Pattern tool makes one: a body that
// holds the copies, beside the body it copies.  Fusion makes every copy a body
// of its own (the cookie cutter's Body3 to Body29); here they are one, so the
// plan lets each copy's name stand for it, and planFromProbe refuses a later
// step that takes only some of them.  What is patterned can only be read with
// the timeline rolled back, so it is in the probe's `inputs`.
export function patternStep(entry, bodies, toScene, report) {
  const f = { ...entry.entity, ...entry.inputs };
  const name = entry.name;
  const skip = (why) => {
    report.push(`${name}: not imported yet, because ${why}`);
    return null;
  };
  const cut = shortOf(entry.entity.bodies, "bodies");
  if (cut) return skip(cut);
  const sources = items(f.inputEntities);
  const other = sources.find((s) => kind(s.type) !== "BRepBody");
  if (other) return skip(`it patterns a ${kind(other.type)}, not a body`);
  if (sources.length !== 1)
    return skip(
      sources.length
        ? "it patterns more than one body, and the dump doesn't say which copy is which body's"
        : "the dump doesn't say what it patterns",
    );
  const source = sources[0].name;
  if (!bodies.has(source)) return skip(`its body ${source} was not imported`);
  if ((f.suppressedElementsIds ?? []).length)
    return skip("some of its instances are suppressed");
  const count = f.quantity?.value;
  const total = Math.abs(f.totalAngle?.value);
  const line = f.axis?.geometry;
  if (
    !Number.isInteger(count) ||
    count < 2 ||
    !(total > 0) ||
    !line?.origin?.array ||
    !line?.direction?.array
  )
    return skip("the dump doesn't give its count, angle and axis line");
  // PurpleCAD turns copy k by angle * k / count.  Fusion spaces a full turn
  // the same way, and a part turn from end to end, angle / (count - 1) apart.
  const full = Math.abs(total - 2 * Math.PI) < 1e-9;
  const spacing = total / (full ? count : count - 1);
  const o = new THREE.Vector3(...line.origin.array);
  const axis = new THREE.Vector3(...line.direction.array).normalize();
  const turn = (ang) =>
    new THREE.Matrix4()
      .makeTranslation(o.x, o.y, o.z)
      .multiply(new THREE.Matrix4().makeRotationAxis(axis, ang))
      .multiply(new THREE.Matrix4().makeTranslation(-o.x, -o.y, -o.z));
  // Which way round a part turn goes, and that the spacing above is Fusion's
  // (a symmetric pattern isn't), is read off the instances' own transforms.
  // The probe may list fewer instances than there are; each listed one must
  // be a copy this makes.
  const placed = items(f.patternElements)
    .filter((e) => e.transform?.array)
    .map((e) => new THREE.Matrix4().set(...e.transform.array));
  const fits = (sign) =>
    placed.every((m) =>
      Array.from({ length: count }, (_, k) => turn(sign * spacing * k)).some(
        (t) => t.elements.every((v, i) => Math.abs(v - m.elements[i]) < 1e-9),
      ),
    );
  if (!full && !placed.length)
    return skip("the dump doesn't say where its instances are");
  const sign = fits(1) ? 1 : fits(-1) ? -1 : 0;
  if (!sign)
    return skip("its instances aren't where a circular pattern puts them");
  const copies = items(entry.entity.bodies)
    .map((b) => b.name)
    .filter((n) => n !== source);
  if (copies.length !== count - 1)
    return skip(`it makes ${copies.length} bodies for ${count - 1} copies`);
  for (const c of copies) bodies.add(c);
  const origin = o.clone().applyMatrix4(toScene);
  const dir = axis.clone().transformDirection(toScene);
  return {
    kind: "pattern",
    name,
    source,
    copies,
    count,
    angleRad: sign * spacing * count,
    axisOrigin: { x: origin.x, y: origin.y, z: origin.z },
    axisDir: { x: dir.x, y: dir.y, z: dir.z },
  };
}

// A rectangular pattern of bodies, as the Pattern tool makes one: a grid
// along the scene's axes, so each of Fusion's two directions has to lie along
// one.  A pattern of several bodies is one step per body here; which copies
// are whose is read from Fusion's names for them ("Base (3)" is a copy of
// Base), and the pattern is skipped if they don't say.  The spacing is
// Fusion's distance over the gaps when the distance is the pattern's extent
// (patternDistanceType 0), and checked against the instances' transforms.
export function rectangularPatternSteps(entry, bodies, toScene, report) {
  const f = { ...entry.entity, ...entry.inputs };
  const name = entry.name;
  const skip = (why) => {
    report.push(`${name}: not imported yet, because ${why}`);
    return [];
  };
  const cut = shortOf(entry.entity.bodies, "bodies");
  if (cut) return skip(cut);
  const sources = items(f.inputEntities);
  const other = sources.find((s) => kind(s.type) !== "BRepBody");
  if (other) return skip(`it patterns a ${kind(other.type)}, not a body`);
  if (!sources.length) return skip("the dump doesn't say what it patterns");
  const missing = sources.find((s) => !bodies.has(s.name));
  if (missing) return skip(`its body ${missing.name} was not imported`);
  if ((f.suppressedElementsIds ?? []).length)
    return skip("some of its instances are suppressed");
  if (f.isSymmetricInDirectionOne || f.isSymmetricInDirectionTwo)
    return skip("it spreads both ways from its bodies");
  const dirs = [
    [f.quantityOne, f.distanceOne, f.directionOne],
    [f.quantityTwo, f.distanceTwo, f.directionTwo],
  ]
    .map(([q, d, u]) => ({ q: q?.value ?? 1, d: d?.value, u: u?.array }))
    .filter((x) => x.q !== 1);
  if (
    !dirs.length ||
    dirs.some((x) => !Number.isInteger(x.q) || x.q < 1 || !x.d || !x.u) ||
    ![0, 1].includes(f.patternDistanceType)
  )
    return skip("the dump doesn't give its counts, distances and directions");
  // Each direction's step from one instance to the next, in Fusion's frame.
  const steps = dirs.map(({ q, d, u }) =>
    new THREE.Vector3(...u)
      .normalize()
      .multiplyScalar(f.patternDistanceType === 0 ? d / (q - 1) : d),
  );
  const near = (a, b) => a.distanceTo(b) < 1e-9;
  const grid = (sign) =>
    dirs.reduce(
      (at, { q }, k) =>
        at.flatMap((p) =>
          Array.from({ length: q }, (_, i) =>
            p.clone().addScaledVector(steps[k], sign[k] * i),
          ),
        ),
      [new THREE.Vector3()],
    );
  // The probe may list fewer instances than there are; each listed one must
  // be a move this makes, and the instances say which way each direction goes.
  const placed = items(f.patternElements)
    .filter((e) => e.transform?.array)
    .map((e) => new THREE.Matrix4().set(...e.transform.array));
  const moves = placed.map((m) => new THREE.Vector3().setFromMatrixPosition(m));
  if (
    placed.some(
      (m) =>
        !near(
          new THREE.Vector3(m.elements[0], m.elements[5], m.elements[10]),
          new THREE.Vector3(1, 1, 1),
        ),
    )
  )
    return skip("its instances are turned, not only moved");
  const signs =
    dirs.length === 1
      ? [[1], [-1]]
      : [
          [1, 1],
          [1, -1],
          [-1, 1],
          [-1, -1],
        ];
  const sign = signs.find((g) => {
    const at = grid(g);
    return moves.every((v) => at.some((p) => near(p, v)));
  });
  if (!sign)
    return skip("its instances aren't where a rectangular pattern puts them");
  // PurpleCAD's grid runs along the scene's x, y and z.
  const linear = new THREE.Matrix3().setFromMatrix4(toScene);
  const grid3 = { countX: 1, countY: 1, countZ: 1, dx: 0, dy: 0, dz: 0 };
  for (const [k, { q }] of dirs.entries()) {
    const v = steps[k].clone().multiplyScalar(sign[k]).applyMatrix3(linear);
    const axis = [0, 1, 2].find(
      (a) =>
        Math.hypot(...v.toArray().filter((_, b) => b !== a)) <=
        1e-9 * v.length(),
    );
    const key = ["X", "Y", "Z"][axis];
    if (axis === undefined || grid3[`count${key}`] !== 1)
      return skip("its directions don't lie along two different axes");
    grid3[`count${key}`] = q;
    grid3[`d${key.toLowerCase()}`] = v.getComponent(axis);
  }
  const count = dirs.reduce((n, { q }) => n * q, 1);
  const names = new Set(sources.map((s) => s.name));
  let made = items(entry.entity.bodies).map((b) => b.name);
  // Fusion can list the sources alone, and the probe then has the copies
  // among the bodies it wrote out after the step (version 19).
  if (made.every((n) => names.has(n)))
    made = (entry.solids?.files ?? [])
      .flatMap((f) => f.bodies.map((b) => b.name))
      .filter((n) => !bodies.has(n));
  // By Fusion's names, which uniqueNames.js may have changed.
  const fusion = new Map(
    [...sources, ...items(entry.entity.bodies)].map((b) => [
      b.name,
      b.fusionName ?? b.name,
    ]),
  );
  const copiesOf = (source) =>
    made.filter(
      (n) =>
        fusion.get(n).startsWith(`${source} (`) &&
        /^ \(\d+\)$/.test(fusion.get(n).slice(source.length)),
    );
  // One body's copies need no telling apart, whatever Fusion called them.
  const groups =
    sources.length > 1
      ? sources.map((s) => copiesOf(fusion.get(s.name)))
      : [made.filter((n) => !names.has(n))];
  if (
    groups.some((g) => g.length !== count - 1) ||
    made.some((n) => !names.has(n) && !groups.some((g) => g.includes(n)))
  )
    return skip(
      sources.length > 1
        ? "Fusion's names for its copies don't say which body each copies"
        : `it makes ${made.length - 1} bodies for ${count - 1} copies`,
    );
  return sources.map(({ name: source }, k) => {
    for (const c of groups[k]) bodies.add(c);
    return {
      kind: "pattern",
      patternType: "rectangular",
      name,
      bodyName: sources.length > 1 ? `${name} (${source})` : name,
      source,
      copies: groups[k],
      count,
      grid: grid3,
    };
  });
}

// A mirrored body, as the Mirror tool makes one: a body that follows its
// source and the Plane it is mirrored in.  Fusion mirrors in a construction
// plane, one of the origin's or a flat face; `planeAt` gives the token of an
// imported Plane lying where one of its own would, and with none the mirror
// brings a hidden Plane, so its Edit has one to show.  Fusion can join the
// two halves in the same step, which is a Boolean after it here.
export function mirrorSteps(entry, bodies, toScene, report, planeAt) {
  const f = { ...entry.entity, ...entry.inputs };
  const name = entry.name;
  const skip = (why) => {
    report.push(`${name}: not imported yet, because ${why}`);
    return [];
  };
  const sources = items(f.inputEntities);
  const other = sources.find((s) => kind(s.type) !== "BRepBody");
  if (other) return skip(`it mirrors a ${kind(other.type)}, not a body`);
  if (sources.length !== 1)
    return skip(
      sources.length
        ? "it mirrors more than one body, and the dump doesn't say which mirror is which body's"
        : "the dump doesn't say what it mirrors",
    );
  const source = sources[0].name;
  if (!bodies.has(source)) return skip(`its body ${source} was not imported`);
  const joined = !!entry.entity.isCombine;
  const made = items(entry.entity.bodies)
    .map((b) => b.name)
    .filter((b) => b !== source);
  if (made.length !== (joined ? 0 : 1))
    return skip(
      `it makes ${made.length || "no"} other bodies, where a mirror ${joined ? "joined to its source makes none" : "makes one"}`,
    );
  // A face's plane can only be read rolled back, so the one with a position
  // is used, whichever half of the dump it is in.
  const [at] = [entry.inputs?.mirrorPlane, entry.entity.mirrorPlane]
    .map((p) => ({
      token: p?.entityToken,
      origin: p?.geometry?.origin?.array ?? p?.centroid,
      normal: p?.geometry?.normal?.array ?? p?.normal,
    }))
    .filter((p) => p.origin && p.normal);
  if (!at) return skip("the dump doesn't say which plane it mirrors in");
  const n = new THREE.Vector3(...at.normal).normalize();
  const u = new THREE.Vector3(...(Math.abs(n.x) < 0.9 ? [1, 0, 0] : [0, 1, 0]))
    .cross(n)
    .normalize();
  const own = planeStep(
    {
      name: `${name} plane`,
      entity: {
        entityToken: `mirror plane of ${entry.entity.entityToken ?? name}`,
        component: { name: entry.component },
        isLightBulbOn: false,
        geometry: {
          origin: { array: at.origin },
          normal: { array: n.toArray() },
          uDirection: { array: u.toArray() },
          vDirection: { array: n.clone().cross(u).toArray() },
        },
      },
    },
    toScene,
    report,
  );
  const plane = planeAt(at.token, own);
  const to = joined ? `${source} (mirror)` : made[0];
  if (!joined) bodies.add(to);
  return [
    ...(plane ? [] : [own]),
    { kind: "mirror", name, source, to, plane: plane ?? own.token },
    ...(joined
      ? [
          {
            kind: "combine",
            name,
            op: "union",
            target: source,
            tools: [to],
            keepTools: false,
          },
        ]
      : []),
  ];
}
