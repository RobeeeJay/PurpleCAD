// A Fusion Sweep as PurpleCAD's Pipe tool makes one, in place: a closed
// region carried along a chain of sketch curves from where the region is
// drawn (sweep.js#inPlaceOf).  Split out of features.js.

import * as THREE from "three";
import { placement } from "./placement.js";
import {
  OFF_PLANE,
  OPERATIONS,
  items,
  kind,
  offPlane,
  shortOf,
} from "./features.js";

// How far from the profile's plane a path's end may be and still be where
// the sweep starts: 0.1 um, as for a profile on its sketch.
const ON_PLANE = OFF_PLANE;

// Two path ends within this are one point (occOps.js#orderPath joins them).
const JOIN = 1e-4;

// The shapes a sketch's chain runs through from `start`, as the Pipe tool
// walks them: lines, arcs and beziers joined end to end, both ways.  A
// circle is a chain on its own.  Each entry is [index, start point, end
// point] in path order.
function chainFrom(shapes, start) {
  const ends = shapeEnds;
  if (shapes[start]?.type === "circle") return { used: [start], closed: true };
  const first = ends(shapes[start] ?? {});
  if (!first) return null;
  const near = (p, q) => Math.hypot(p.x - q.x, p.y - q.y) < JOIN;
  const used = [start];
  let [a, b] = first;
  for (const atEnd of [true, false])
    for (let grew = true; grew;) {
      grew = false;
      const tip = atEnd ? b : a;
      for (const [i, s] of shapes.entries()) {
        const e = !used.includes(i) && s.type !== "circle" && ends(s);
        if (!e) continue;
        const other = near(e[0], tip) ? e[1] : near(e[1], tip) ? e[0] : null;
        if (!other) continue;
        used.push(i);
        if (atEnd) b = other;
        else a = other;
        grew = true;
        break;
      }
    }
  return { used, closed: near(a, b), ends: [a, b] };
}

// A shape's two ends in the direction it is drawn, for a chain to join.
function shapeEnds(s) {
  if (s.type === "line")
    return [
      { x: s.x1, y: s.y1 },
      { x: s.x2, y: s.y2 },
    ];
  if (s.type === "bezier") return [s.p0, s.p3];
  if (s.type === "arc")
    return [s.startAngle, s.endAngle].map((a) => ({
      x: s.cx + s.r * Math.cos(a),
      y: s.cy + s.r * Math.sin(a),
    }));
  return null;
}

// A sweep's or pipe's path: Fusion's curves, found among the planned
// sketches' shapes, and the chain the Pipe tool would follow from them.
function findPath(f, sketchPieces, steps) {
  const tokens = items(f.path).map((x) => x.entity?.entityToken);
  if (!tokens.length || tokens.some((t) => !t))
    return { why: "the dump doesn't name the curves of its path" };
  // The Flower Watering Bud's pipes name splines no sketch lists.  Their
  // curves can't be matched by geometry instead: the probe writes only a
  // list's first 25 items, and they have 55 to 75 control points.
  const pathSketch = [...sketchPieces.keys()].find((s) =>
    tokens.every((t) => sketchPieces.get(s).has(t)),
  );
  if (!pathSketch)
    return { why: "its path's curves aren't all in one sketch the dump has" };
  const pieces = tokens.map((t) => sketchPieces.get(pathSketch).get(t));
  const own = new Set(
    pieces.flatMap((p) => [...Array(p.count).keys()].map((k) => p.start + k)),
  );
  const shapes = steps.findLast(
    (s) => s.kind === "sketch" && s.name === pathSketch,
  ).shapes;
  const chain = chainFrom(shapes, pieces[0].start);
  if (!chain)
    return { why: "its path starts on a curve PurpleCAD's sweep can't follow" };
  // The Pipe tool follows every curve joined end to end with the one it is
  // given, so a path that stops where Fusion's sketch carries on would be
  // swept further here.
  if (chain.used.length !== own.size || chain.used.some((i) => !own.has(i)))
    return {
      why: "its path runs on into other curves of its sketch, which PurpleCAD's sweep would follow too",
    };
  return { pathSketch, pieces, chain, shapes };
}

// Why a sweep or pipe that goes only part of the way along its path isn't
// imported, or null.
function partWay(f) {
  const one = f.distanceOne?.value;
  const two = f.distanceTwo?.value ?? 0;
  if (Math.abs((one ?? 1) - 1) > 1e-9 || Math.abs(two) > 1e-9)
    return "it runs only part of the way along its path";
  return null;
}

export function sweepStep(
  entry,
  bodies,
  sketchTransforms,
  sketchLevels,
  sketchPieces,
  steps,
  report,
) {
  const f = { ...entry.entity, ...entry.inputs };
  const name = entry.name;
  const op = OPERATIONS[f.operation];
  const skip = (why) => {
    report.push(`${name}: not imported yet, because ${why}`);
    return null;
  };
  if (!op) return skip("only new-body, join and cut sweeps are imported");
  if (f.isSolid === false) return skip("it makes a surface, not a solid");
  // adsk.fusion.SweepOrientationTypes: 1 keeps the profile square to the
  // path, as OCC's pipe does; 0 keeps it parallel to where it started.
  if (f.orientation !== 1)
    return skip("it keeps its profile parallel rather than square to the path");
  if (items(f.guideRail).length || f.guideRail?.type)
    return skip("it follows a guide rail");
  for (const [what, p] of [
    ["tapers", f.taperAngle],
    ["twists", f.twistAngle],
  ])
    if (Math.abs(p?.value ?? 0) > 1e-12) return skip(`it ${what}`);
  const cut =
    shortOf(f.profile, "profiles") ??
    shortOf(f.path, "path curves") ??
    shortOf(entry.entity.bodies, "bodies");
  if (cut) return skip(cut);
  const profiles = items(f.profile);
  const other = profiles.find((p) => kind(p.type) !== "Profile");
  if (!profiles.length || other)
    return skip(
      `it sweeps a ${kind(other?.type) || "nothing"} rather than profiles`,
    );
  const sketches = new Set(profiles.map((p) => p.sketch));
  if (sketches.size !== 1)
    return skip("its profiles are not all from one sketch");
  const [sketch] = sketches;
  if (!sketchTransforms.has(sketch))
    return skip(`its sketch ${sketch} wasn't imported`);
  const level = sketchLevels.get(sketch) ?? 0;
  if (profiles.some((p) => offPlane(p, level)))
    return skip("its profile lies off its sketch's plane");

  const path = findPath(f, sketchPieces, steps);
  if (path.why) return skip(path.why);
  const { pathSketch, pieces, chain } = path;
  // Along an open path the sweep runs from the end in the profile's plane
  // to the other; one that crosses the profile partway goes only part of
  // the way in Fusion, which this sweep doesn't.
  if (!chain.closed) {
    const toWorld = new THREE.Matrix4().set(
      ...sketchTransforms.get(pathSketch),
    );
    const plane = sketchTransforms.get(sketch);
    const n = new THREE.Vector3(plane[2], plane[6], plane[10]);
    const o = new THREE.Vector3(plane[3], plane[7], plane[11]);
    const pathLevel = sketchLevels.get(pathSketch) ?? 0;
    const off = chain.ends.map((p) =>
      Math.abs(
        new THREE.Vector3(p.x, p.y, pathLevel)
          .applyMatrix4(toWorld)
          .sub(o)
          .dot(n) - level,
      ),
    );
    if (Math.min(...off) > ON_PLANE)
      return skip("neither end of its path is on its profile's plane");
  }
  const part = partWay(f);
  if (part) return skip(part);
  const bodyNames = items(entry.entity.bodies).map((b) => b.name);
  const participants = Array.isArray(f.participantBodies)
    ? f.participantBodies.map((b) => b.name).filter(Boolean)
    : [];
  const targets = participants.length ? participants : bodyNames;
  if (op !== "new") {
    const missing = targets.filter((b) => !bodies.has(b));
    if (!targets.length || missing.length)
      return skip(`its body ${missing.join(", ")} was not imported`);
    if (targets.length !== 1)
      return skip(`it ${op}s ${targets.length} bodies at once`);
  } else if (bodyNames.length !== 1)
    return skip(`it makes ${bodyNames.length} bodies`);
  for (const b of bodyNames) bodies.add(b);
  const area = profiles.reduce((a, x) => a + x.area, 0);
  return {
    kind: "sweep",
    name,
    op,
    bodyNames,
    targets,
    sketch,
    // Each on its own too, for a sketch that offers only the pieces.
    profiles: profiles.map((x) => ({
      area: x.area,
      centroid: x.centroid.slice(0, 2),
    })),
    area,
    centroid: [0, 1].map(
      (k) => profiles.reduce((a, x) => a + x.area * x.centroid[k], 0) / area,
    ),
    pathSketch,
    pathIdx: pieces[0].start,
  };
}

// Which way a path leaves its start, in its sketch: into the shape that
// starts or ends there.
function startTangent(shapes, used, a) {
  const near = (p) => Math.hypot(p.x - a.x, p.y - a.y) < JOIN;
  for (const i of used) {
    const s = shapes[i];
    const e = shapeEnds(s);
    if (!e) continue;
    const atStart = near(e[0]);
    if (!atStart && !near(e[1])) continue;
    if (s.type === "line") {
      const [p, q] = atStart ? e : [e[1], e[0]];
      return { x: q.x - p.x, y: q.y - p.y };
    }
    if (s.type === "bezier") {
      const [p, q, r] = atStart ? [s.p0, s.p1, s.p2] : [s.p3, s.p2, s.p1];
      const d = { x: q.x - p.x, y: q.y - p.y };
      return Math.hypot(d.x, d.y) > 1e-12 ? d : { x: r.x - p.x, y: r.y - p.y };
    }
    // An arc runs anticlockwise from its start angle.
    const t = atStart ? s.startAngle : s.endAngle;
    const k = atStart ? 1 : -1;
    return { x: -k * Math.sin(t), y: k * Math.cos(t) };
  }
  return null;
}

// A Fusion Pipe: a circle of its section size (a ring when hollow) carried
// along a path, the way PurpleCAD's Pipe tool carries a profile it moves to
// the path's start.  Fusion makes no sketch for the section, so the plan
// adds one there, square to the path, for the tool to find a region in.
export function pipeSteps(
  entry,
  bodies,
  sketchTransforms,
  sketchLevels,
  sketchPieces,
  steps,
  here,
  report,
) {
  const f = { ...entry.entity, ...entry.inputs };
  const name = entry.name;
  const op = OPERATIONS[f.operation];
  const skip = (why) => {
    report.push(`${name}: not imported yet, because ${why}`);
    return [];
  };
  if (!op) return skip("only new-body, join and cut pipes are imported");
  // adsk.fusion.PipeSectionTypes: 0 circular, 1 square, 2 triangular.
  if (f.sectionType !== 0)
    return skip("its section is not a circle, which turns with the path");
  const size = f.sectionSize?.value;
  if (!(size > 0)) return skip("the dump doesn't give its section's size");
  const r = size / 2;
  const inner = f.isHollow ? r - (f.sectionThickness?.value ?? 0) : 0;
  if (f.isHollow && !(inner > 0 && inner < r))
    return skip("its wall is as thick as the pipe, or the dump doesn't say");
  const cut = shortOf(f.path, "path curves") ?? shortOf(f.bodies, "bodies");
  if (cut) return skip(cut);
  const path = findPath(f, sketchPieces, steps);
  if (path.why) return skip(path.why);
  const part = partWay(f);
  if (part) return skip(part);
  const { pathSketch, pieces, chain, shapes } = path;

  // The section's plane: at the path's start, its normal along the path,
  // its x axis the path sketch's normal (square to a flat path).
  // A closed path is a circle (which has no ends), or a chain whose ends
  // meet.
  const loop = shapes[pieces[0].start];
  const start =
    loop.type === "circle"
      ? { x: loop.cx + loop.r, y: loop.cy }
      : chain.ends[0];
  const t2 =
    loop.type === "circle"
      ? { x: 0, y: 1 }
      : startTangent(shapes, chain.used, start);
  if (!t2)
    return skip("its path starts on a curve PurpleCAD's sweep can't follow");
  const m = new THREE.Matrix4().set(...sketchTransforms.get(pathSketch));
  const level = sketchLevels.get(pathSketch) ?? 0;
  const o = new THREE.Vector3(start.x, start.y, level).applyMatrix4(m);
  const turn = new THREE.Matrix3().setFromMatrix4(m);
  const z = new THREE.Vector3(t2.x, t2.y, 0).applyMatrix3(turn).normalize();
  const x = new THREE.Vector3(0, 0, 1).applyMatrix3(turn).normalize();
  const y = z.clone().cross(x);
  const transform = [
    ...[x.x, y.x, z.x, o.x],
    ...[x.y, y.y, z.y, o.y],
    ...[x.z, y.z, z.z, o.z],
    ...[0, 0, 0, 1],
  ];

  const bodyNames = items(entry.entity.bodies).map((b) => b.name);
  const participants = Array.isArray(f.participantBodies)
    ? f.participantBodies.map((b) => b.name).filter(Boolean)
    : [];
  const targets = participants.length ? participants : bodyNames;
  if (op !== "new") {
    const missing = targets.filter((b) => !bodies.has(b));
    if (!targets.length || missing.length)
      return skip(`its body ${missing.join(", ")} was not imported`);
    if (targets.length !== 1)
      return skip(`it ${op}s ${targets.length} bodies at once`);
  } else if (bodyNames.length !== 1)
    return skip(`it makes ${bodyNames.length} bodies`);
  for (const b of bodyNames) bodies.add(b);

  const sketch = `${name} section`;
  const circle = (radius) => ({ type: "circle", cx: 0, cy: 0, r: radius });
  const area = Math.PI * (r * r - inner * inner);
  return [
    {
      kind: "sketch",
      name: sketch,
      ...placement(transform, here),
      shapes: inner > 0 ? [circle(r), circle(inner)] : [circle(r)],
      constraints: [],
    },
    {
      kind: "pipe",
      name,
      op,
      bodyNames,
      targets,
      sketch,
      profiles: [{ area, centroid: [0, 0] }],
      area,
      centroid: [0, 0],
      pathSketch,
      pathIdx: pieces[0].start,
    },
  ];
}
