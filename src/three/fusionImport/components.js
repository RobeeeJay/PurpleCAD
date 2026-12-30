// A Fusion design's components as PurpleCAD components (the tree's folders):
// one for each occurrence of a component other than the root, holding the
// bodies the import builds in it.  No occurrence places the root component,
// so its bodies stay at the top of the tree.  planComponents is pure, like
// plan.js; placeComponents builds what it planned.
//
// Fusion keeps a component's bodies in the component's own frame and places
// them by the occurrence's transform; every probe dump that exports all of
// its bodies to STEP puts them there (7 designs, to the bounding boxes'
// rounding), and a component placed twice is there twice.  A version 12
// dump says which component each feature is in, and plan.js builds the
// feature in that component's frame placed as its first occurrence places
// it (componentFrames), so its bodies are where Fusion shows them from the
// start, and a step in the root that uses one finds it there.  Whatever
// wasn't built that way is moved once every step is built: every body from
// an older dump, which doesn't say, and a body built in the root and later
// moved into a component.  A component's second placing gets copies.

import * as THREE from "three";
import { useStore } from "../../store";
import { nextFolderId } from "../../store/folderSlice.js";
import { MOVED_AND_TURNED } from "../../store/uiToolReset.js";
import { waitForSettled } from "../../api/settle.js";
import { duplicateBody } from "../duplicateBody.js";

// Each component's frame in Fusion's world: its first occurrence's transform,
// for components placed anywhere but where they were drawn.
export function componentFrames(probe) {
  const frames = new Map();
  for (const o of probe.occurrences ?? []) {
    if (frames.has(o.component) || !o.transform) continue;
    const m = new THREE.Matrix4().set(...o.transform);
    if (!m.equals(new THREE.Matrix4())) frames.set(o.component, m);
  }
  return frames;
}

// The frame each body was built in: that of the first step that wrote it
// (`steps` with their reads and writes, each tagged with its component).
export function builtFrames(steps, frames) {
  const builtIn = new Map();
  for (const s of steps) {
    // A pasted body keeps the place it was built in under its new name.
    for (const [from, to] of s.kind === "paste" ? s.pairs : [])
      if (builtIn.has(from) && !builtIn.has(to))
        builtIn.set(to, builtIn.get(from));
    for (const w of s.writes ?? [])
      if (w.startsWith("body:") && !builtIn.has(w.slice(5)))
        builtIn.set(w.slice(5), frames.get(s.component) ?? new THREE.Matrix4());
  }
  return builtIn;
}

// The moves that keep a body cut from one component and pasted into another
// with what is built on it: everything in a component is built where Fusion
// ends up placing it (above), and a hinge pasted into one that a joint later
// turned stayed where it was drawn, nowhere near the edges of its fillet.
// Returns them as [index of the paste, move step], and the frame each body
// ends in.  `steps` have their writes, as for builtFrames.
export function pastedMoves(steps, frames, toScene) {
  const inFrame = new Map();
  const moves = [];
  steps.forEach((s, k) => {
    const here = frames.get(s.component) ?? new THREE.Matrix4();
    for (const [from, to] of s.kind === "paste" ? s.pairs : [])
      inFrame.set(to, inFrame.get(from) ?? here);
    for (const w of s.writes ?? [])
      if (w.startsWith("body:") && !inFrame.has(w.slice(5)))
        inFrame.set(w.slice(5), here);
    // Bodies that came from one place go in one step: a pattern's copies are
    // one body here, and a step for each name would move it more than once.
    const from = new Map();
    for (const n of s.kind === "paste" ? s.into : []) {
      const was = inFrame.get(n);
      inFrame.set(n, here);
      if (!was || was.equals(here)) continue;
      const key = was.elements.join();
      from.set(key, { was, names: [...(from.get(key)?.names ?? []), n] });
    }
    for (const { was, names } of from.values()) {
      const matrix = toScene
        .clone()
        .multiply(here)
        .multiply(was.clone().invert())
        .multiply(toScene.clone().invert())
        .elements.slice();
      moves.push([k, { kind: "move", name: s.name, bodyNames: names, matrix }]);
    }
  });
  return { moves, endsIn: inFrame };
}

// Gives pasted bodies their new names (bodySteps.js#pasteStep); returns their
// ids.  Renamed backwards, so a pattern's copies, one body here, end with the
// first one's name.
export function pasteBodies(step, bodies, shown) {
  const ids = step.pairs.map(([from]) => bodies.get(from));
  for (const [from] of step.pairs) bodies.delete(from);
  step.pairs.forEach(([, to], i) => bodies.set(to, ids[i]));
  for (const [, to] of step.pairs.toReversed())
    useStore.getState().renameItem(bodies.get(to), shown(to));
  return ids;
}

export function planComponents(
  probe,
  toScene,
  planned,
  endsIn,
  report,
  steps = [],
) {
  const occurrences = probe.occurrences ?? [];
  const bodies = probe.bodies ?? [];
  // The importer knows a body by its name alone, so a name used in two
  // components can't be put in either.
  const owners = new Map();
  for (const b of bodies)
    owners.set(b.name, new Set([...(owners.get(b.name) ?? []), b.component]));
  const uses = new Map();
  for (const o of occurrences)
    uses.set(o.component, (uses.get(o.component) ?? 0) + 1);
  const out = [];
  for (const o of occurrences) {
    const own = bodies.filter((b) => b.component === o.component);
    const built = own.filter((b) => planned.has(b.name));
    const shared = built.filter((b) => owners.get(b.name).size > 1);
    if (shared.length) {
      const names = shared.slice(0, 5).map((b) => b.name);
      if (shared.length > 5) names.push(`${shared.length - 5} more`);
      report.push(
        `${o.name}: ${names.join(", ")} ${shared.length > 1 ? "are names" : "is a name"} other components use too, so ${shared.length > 1 ? "they stay" : "it stays"} outside it`,
      );
    }
    const bodyNames = built
      .filter((b) => owners.get(b.name).size === 1)
      .map((b) => b.name);
    if (!bodyNames.length) {
      if (own.length && !built.length && planned.size)
        report.push(
          `${o.name}: none of ${o.component}'s bodies are imported, so it isn't made`,
        );
      continue;
    }
    // From the frame a body is in to this placing, in the scene.
    const place = new THREE.Matrix4();
    if (o.transform) place.set(...o.transform);
    const moves = bodyNames.map((n) => {
      const scene = toScene
        .clone()
        .multiply(place)
        .multiply((endsIn.get(n) ?? new THREE.Matrix4()).clone().invert())
        .multiply(toScene.clone().invert());
      const still = new THREE.Matrix4().elements;
      return scene.elements.some((v, i) => Math.abs(v - still[i]) > 1e-12)
        ? scene.elements.slice()
        : null;
    });
    // Its construction planes and axes, in its first placing only: they
    // were placed in that placing's frame (plan.js), and a copy of a plane
    // would host none of the sketches on it.
    const first = !out.some((c) => c.component === o.component);
    const refs = first
      ? steps
          .filter((s) => s.refComponent === o.component)
          .map((s) =>
            s.kind === "plane" ? { plane: s.token } : { sketch: s.name },
          )
      : [];
    out.push({
      name: uses.get(o.component) > 1 ? o.name : o.component,
      component: o.component,
      bodyNames,
      moves,
      ...(refs.length ? { refs } : {}),
    });
  }
  return out;
}

// A rigid motion applied to a body the way the gizmo would, as a transform
// step.  An item's world placement is T(position) R(rotation) of a frame
// fixed to it (an extrude's profile centroid rides inside that frame), so
// the motion M gives rotation M.R and position M.position.
export function moveBody(id, elements) {
  const store = useStore.getState();
  const item = store.items.find((i) => i.id === id);
  const m = new THREE.Matrix4().fromArray(elements);
  const turn = new THREE.Quaternion().setFromRotationMatrix(m);
  const r = item.rotation ?? { x: 0, y: 0, z: 0 };
  const q = turn
    .clone()
    .multiply(
      new THREE.Quaternion().setFromEuler(new THREE.Euler(r.x, r.y, r.z)),
    );
  const e = new THREE.Euler().setFromQuaternion(q, "XYZ");
  const p = new THREE.Vector3(
    item.position.x,
    item.position.y,
    item.position.z,
  ).applyMatrix4(m);
  const turned = Math.abs(turn.w) < 1 - 1e-12;
  store.setItemTransform(id, { x: p.x, y: p.y, z: p.z }, item.scale, {
    x: e.x,
    y: e.y,
    z: e.z,
  });
  store.recordTransformHistory(id, turned ? MOVED_AND_TURNED : "Moved");
}

// Each planned component (components.js) as a component of the tree, holding
// its bodies, each moved by its planned move (none when it was built where
// Fusion places it).  A component's later placings hold copies, made before
// the first placing's bodies move.  A body is put in one component only: a
// pattern's copies are one body here.
export async function placeComponents(components, bodies, notes, refId) {
  const store = () => useStore.getState();
  const taken = new Set();
  const first = new Map();
  const groups = [];
  for (const c of components) {
    // One move per body here, from the first of its names.
    const moves = new Map();
    c.bodyNames.forEach((n, k) => {
      const id = bodies.get(n);
      if (id !== undefined && !moves.has(id)) moves.set(id, c.moves[k]);
    });
    const of = first.get(c.component);
    if (of) {
      groups.push({ ...c, of, moves });
      continue;
    }
    for (const id of moves.keys()) if (taken.has(id)) moves.delete(id);
    if (!moves.size) continue;
    for (const id of moves.keys()) taken.add(id);
    first.set(c.component, moves);
    groups.push({ ...c, moves, placed: [...moves] });
  }
  for (const g of groups) {
    if (!g.of) continue;
    g.placed = [];
    for (const id of g.of.keys()) {
      const name = store().items.find((i) => i.id === id).name;
      const copy = await duplicateBody(id, name);
      await waitForSettled();
      // The copy moves as its source would to this placing.
      const source = [...g.moves].find(([sid]) => sid === id);
      g.placed.push([copy, source ? source[1] : null]);
    }
  }
  for (const g of groups) {
    const folder = nextFolderId(store().folders);
    store().addFolder(null);
    store().renameFolder(folder, g.name);
    for (const [id, move] of g.placed) {
      if (move) moveBody(id, move);
      store().reparentItem(id, folder);
    }
    for (const ref of g.refs ?? []) {
      const id = refId(ref);
      if (id !== undefined) store().reparentItem(id, folder);
    }
    await waitForSettled();
    if (g.of)
      notes.push(
        `${g.name}: a second placing of ${g.component}, so its bodies are copies`,
      );
  }
}
