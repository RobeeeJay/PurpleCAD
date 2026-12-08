// When a Plane's step is edited, the sketches drawn on it move with it, and
// so does everything made from them.  A sketch placed on a Plane records it
// as its hostSolidId, but takes a COPY of the frame where it was clicked; an
// extrude, a fused extrude's prisms, an emboss stamp and every snapshot a
// later step keeps of them copy the sketch's frame again (profile position,
// rotation and normalWorld).  None of these read the plane live, so an edited
// plane used to move alone and leave its sketches, and their bodies, where
// they were.  Each copy is given the same rigid move the plane made at the
// sketch's own step.  Revolve axes and pipe paths name the sketch by id and
// read it live, so they follow without being touched.

import * as THREE from "three";
import { replayUpTo } from "../store/internals.js";

const matrixOf = (frame) =>
  new THREE.Matrix4().compose(
    new THREE.Vector3(frame.position.x, frame.position.y, frame.position.z),
    new THREE.Quaternion().setFromEuler(
      new THREE.Euler(frame.rotation.x, frame.rotation.y, frame.rotation.z),
    ),
    new THREE.Vector3(1, 1, 1),
  );

const sameFrame = (a, b) =>
  ["x", "y", "z"].every(
    (k) =>
      Math.abs(a.position[k] - b.position[k]) < 1e-12 &&
      Math.abs(a.rotation[k] - b.rotation[k]) < 1e-12,
  );

// The move `d` applied to a frame: a point and an orientation.
function moveFrame(d, position, rotation) {
  const m = d
    .clone()
    .multiply(
      matrixOf({ position, rotation: rotation ?? { x: 0, y: 0, z: 0 } }),
    );
  const p = new THREE.Vector3();
  const q = new THREE.Quaternion();
  m.decompose(p, q, new THREE.Vector3());
  const e = new THREE.Euler().setFromQuaternion(q);
  return {
    position: { x: p.x, y: p.y, z: p.z },
    rotation: { x: e.x, y: e.y, z: e.z },
  };
}

const moveDirection = (d, v) => {
  const n = new THREE.Vector3(v.x, v.y, v.z).transformDirection(d);
  return { x: n.x, y: n.y, z: n.z };
};

// Big arrays that never hold a frame: skipped rather than walked.
const SKIP = new Set([
  "geometryData",
  "shapes",
  "constraints",
  "polygon2D",
  "holes",
  "curves2D",
  "contours",
  "brep",
]);

// Every object below `node` that copied sketch `sketchId`'s frame, moved: a
// profile (it names the sketch), and a body built on one (an extrude, a fused
// extrude's prism, a snapshot of either), whose own frame is the profile's.
function moveCopies(node, sketchId, d) {
  if (Array.isArray(node)) {
    let changed = false;
    const out = node.map((v) => {
      const m = moveCopies(v, sketchId, d);
      if (m !== v) changed = true;
      return m;
    });
    return changed ? out : node;
  }
  if (!node || typeof node !== "object") return node;
  let out = node;
  for (const [k, v] of Object.entries(node)) {
    if (SKIP.has(k) || !v || typeof v !== "object") continue;
    const m = moveCopies(v, sketchId, d);
    if (m !== v) out = out === node ? { ...node, [k]: m } : { ...out, [k]: m };
  }
  const copied =
    out.sketchId === sketchId || out.profile?.sketchId === sketchId;
  if (copied && out.position && out.rotation) {
    out = { ...out, ...moveFrame(d, out.position, out.rotation) };
    if (out.normalWorld)
      out = { ...out, normalWorld: moveDirection(d, out.normalWorld) };
  }
  return out;
}

// `oldHistory` before the plane's step at `planeIdx` was edited, `newHistory`
// after.  Returns newHistory with every sketch drawn on that plane, and every
// copy of its frame, moved as the plane moved.  A later move of the sketch or
// of an extrude from it (a transform step, stored as an absolute pose) moves
// too, or it would put the body back where it was.
export function carrySketchesWithPlane(oldHistory, newHistory, planeIdx) {
  const planeId = newHistory[planeIdx]?.instruction?.item?.id;
  let history = newHistory;
  for (let k = planeIdx + 1; k < history.length; k++) {
    const sketch = history[k].instruction?.item;
    if (
      history[k].instruction?.type !== "create" ||
      sketch?.type !== "sketch" ||
      sketch.hostSolidId !== planeId
    )
      continue;
    // The plane as the sketch saw it: moves made since its step count.
    const before = replayUpTo(oldHistory, k - 1).find((i) => i.id === planeId);
    const after = replayUpTo(history, k - 1).find((i) => i.id === planeId);
    if (!before || !after || sameFrame(before, after)) continue;
    const d = matrixOf(after).multiply(matrixOf(before).invert());

    // The bodies whose own frame is the sketch's: the sketch, a plain
    // extrude from it, or one prism of an extrude group.  moveCopies moves
    // the extrudes and every snapshot of them; a later move of one is moved
    // here.  A step built on one (a shell, a chamfer) needs nothing more: its
    // snapshot has moved, and the recalc re-anchors its position to that.
    const followers = new Set([sketch.id]);
    const fromSketch = (it) =>
      it?.type === "extrude" && it.profile?.sketchId === sketch.id;
    history = history.map((entry, i) => {
      if (i < k) return entry;
      const inst = entry.instruction;
      let next = moveCopies(inst, sketch.id, d);
      if (i === k)
        next = {
          ...next,
          item: {
            ...next.item,
            ...moveFrame(d, next.item.position, next.item.rotation),
          },
        };
      if (next.type === "create" && fromSketch(next.item))
        followers.add(next.item.id);
      if (next.type === "createGroup")
        for (const it of next.items || [])
          if (fromSketch(it)) followers.add(it.id);
      if (
        next.type === "transform" &&
        followers.has(next.itemId) &&
        next.position
      )
        next = {
          ...next,
          ...moveFrame(d, next.position, next.rotation),
          // A move that stored no rotation keeps taking it from the body.
          ...(next.rotation === undefined && { rotation: undefined }),
        };
      return next === inst ? entry : { ...entry, instruction: next };
    });
  }
  return history;
}
