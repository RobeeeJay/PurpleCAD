// Which timeline steps a change reaches.  A step only ever builds on what it
// names: an extrude its sketch (profile.sketchId), a Boolean its inputIds, a
// pattern or Split its sourceId, a mirror its planeId, a modify the body it
// changes (itemId), an op's frozen source the ids inside it.  So a step needs
// rebuilding when it was itself rewritten, or when something it names was
// last written by a step that needs rebuilding, or by a different step than
// before (a reorder, insert or delete).  Everything else keeps its cache.
// docs/dependency-recalc-plan.md has the measurements and the cases checked.

// Keys ending in Id/Ids that do not name a body this step builds on.  A
// sketch's host is left out on purpose: a sketch takes a COPY of the host's
// frame, and an extrude stores the body it joins or cuts as inputIds.  (A
// plane's sketches are moved by rewriting them, carrySketchesWithPlane.)
const NOT_A_READ = new Set(["id", "parentId", "editEntryId", "hostSolidId"]);

// Never holds an id a rebuild reads: meshes, outlines, BREP text, and a
// sketch's own shapes and constraints.  A projected shape names the body it
// was projected from, but the sketch is re-projected by the viewport (an edit
// of the sketch), never by a recalc.
const SKIP = new Set([
  "geometryData",
  "shapes",
  "constraints",
  "polygon2D",
  "holes",
  "curves2D",
  "contours",
  "contourCurves",
  "brep",
]);

// Instructions are immutable and an untouched one keeps its identity, so each
// is walked once per session, not once per edit.
const readsCache = new WeakMap();

// The ids of the bodies a step builds on.
export function entryReads(inst) {
  if (!inst || typeof inst !== "object") return new Set();
  let ids = readsCache.get(inst);
  if (ids) return ids;
  ids = new Set();
  const walk = (node) => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== "object") return;
    for (const [k, v] of Object.entries(node)) {
      if (SKIP.has(k)) continue;
      if (/Ids?$/.test(k) && !NOT_A_READ.has(k))
        for (const x of [].concat(v)) if (typeof x === "number") ids.add(x);
      walk(v);
    }
  };
  walk(inst);
  // A Split names its source body here; a piece without a re-cut recipe
  // carries no sourceId of its own.
  if (typeof inst.splitFrom === "number") ids.add(inst.splitFrom);
  // A step on an existing body reads that body as it stood.
  if (["modify", "transform", "delete"].includes(inst.type))
    ids.add(inst.itemId);
  readsCache.set(inst, ids);
  return ids;
}

// The ids of the bodies a step creates or changes.
export function entryWrites(inst) {
  if (inst?.type === "create") return inst.item ? [inst.item.id] : [];
  if (inst?.type === "createGroup") return (inst.items || []).map((i) => i.id);
  if (["modify", "transform", "delete"].includes(inst?.type))
    return [inst.itemId];
  return [];
}

// For each step, the step that last wrote each id it reads (null if none).
function writersBefore(history) {
  const last = new Map();
  const out = new Map();
  for (const e of history) {
    const seen = new Map();
    for (const r of entryReads(e.instruction)) seen.set(r, last.get(r) ?? null);
    out.set(e.id, seen);
    for (const w of entryWrites(e.instruction)) last.set(w, e.id);
  }
  return out;
}

// The indices of the steps in `next` that a change from `prev` reaches.
// Steps are matched by entry id, so a moved step is the same step.  `roots`
// are indices reached whatever their contents (a step naming a changed
// variable).
export function reachedEntries(prev, next, roots = []) {
  const before = new Map(prev.map((e) => [e.id, e]));
  const wasWrittenBy = writersBefore(prev);
  const rootSet = new Set(roots);
  const reached = new Set();
  const rebuilt = new Set(); // entry ids
  const last = new Map();
  next.forEach((e, j) => {
    const old = before.get(e.id);
    const was = wasWrittenBy.get(e.id);
    const hit =
      rootSet.has(j) ||
      !old ||
      old.instruction !== e.instruction ||
      [...entryReads(e.instruction)].some((r) => {
        const w = last.get(r) ?? null;
        return rebuilt.has(w) || w !== (was.get(r) ?? null);
      });
    if (hit) {
      reached.add(j);
      rebuilt.add(e.id);
    }
    for (const w of entryWrites(e.instruction)) last.set(w, e.id);
  });
  return reached;
}
