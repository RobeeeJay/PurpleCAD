// Shared helpers used by every slice in src/store/.
//
// Historically all of this lived inline at the top of store.js.  Pulling
// it into a separate file (and the slice files that compose into the
// final store) keeps each slice under the 800-line target without
// changing semantics: every helper here is pure or operates on the
// module-local singletons defined below.

// Persistence goes through the project-aware db facade (normalised SQLite in
// Electron, localStorage in a plain browser, in-memory under tests) rather than
// touching localStorage here.  Everything here operates on the active project.
import * as db from "./db.js";
import { packHistory } from "./geometryPack.js";
import { pruneNestedSourceGeometry } from "../three/textureDisplace.js";
import { backfillSplitRecipes } from "../three/splitRecipe.js";
import { backfillLoopShapes } from "../three/profileBackfill.js";
import { reachedEntries } from "./timelineDeps.js";

// ---------------------------------------------------------------------------
// Instruction application
// ---------------------------------------------------------------------------

export const applyInstruction = (items, instruction) => {
  switch (instruction.type) {
    case "scene_created":
      return [];
    case "create":
      return [...items, instruction.item];
    // A single timeline step that creates several items at once (e.g. the
    // prisms of a multi-area extrude, before they fuse into one union).
    case "createGroup":
      return [...items, ...(instruction.items || [])];
    case "delete":
      return items.filter((i) => i.id !== instruction.itemId);
    case "transform":
      return items.map((i) => {
        if (i.id !== instruction.itemId) return i;
        return Object.assign({}, i, {
          position:
            instruction.position !== undefined
              ? instruction.position
              : i.position,
          scale: instruction.scale !== undefined ? instruction.scale : i.scale,
          rotation:
            instruction.rotation !== undefined
              ? instruction.rotation
              : i.rotation,
        });
      });
    case "modify":
      return items.map((i) => {
        if (i.id !== instruction.itemId) return i;
        return Object.assign({}, i, instruction.patches);
      });
    default:
      return items;
  }
};

// Highest item id ever assigned across the whole history, including
// "createGroup" entries (multi-area extrude prisms) — `id + 1` is safe to
// hand out for a new item.  Missing the createGroup case lets a fresh item
// collide with an existing prism's id, and applyInstruction's id-keyed
// "transform"/"modify" .map then mutates BOTH items at once.
export const maxItemId = (history) => {
  let maxId = 0;
  history.forEach((entry) => {
    const inst = entry.instruction;
    if (inst?.type === "create" && inst.item?.id > maxId) maxId = inst.item.id;
    if (inst?.type === "createGroup")
      inst.items?.forEach((it) => {
        if (it.id > maxId) maxId = it.id;
      });
  });
  return maxId;
};

// ── Per-entry cache invalidation (JIT timeline model) ──────────────────────
// Each history entry owns its cache validity via a single `dirty` flag:
// `dirty === true` means the geometry this entry produced is stale for the
// current state/precision and must be recomputed before the entry's result is
// shown or fed to a later entry.  An edit sets it on the steps it reaches
// (dirtyReached, below); a new Resolution on every step.  The JIT evaluator
// clears it when it recomputes the entry.

// Mark every entry from index `from` (inclusive) onward dirty.  Returns the same
// array when nothing changed so callers can skip a store update.
export const dirtyEntriesFrom = (history, from) => {
  const start = Math.max(0, from);
  let changed = false;
  const out = history.map((e, i) => {
    if (i < start || e.dirty) return e;
    changed = true;
    return { ...e, dirty: true };
  });
  return changed ? out : history;
};

// Resolution toggle invalidates the whole timeline.
export const dirtyAllEntries = (history) => dirtyEntriesFrom(history, 0);

export const replayUpTo = (history, upToIndex) => {
  let items = [];
  const end = Math.min(upToIndex, history.length - 1);
  for (let i = 0; i <= end; i++) {
    items = applyInstruction(items, history[i].instruction);
  }
  // A step still flagged dirty (an edit saved before its recalc ran) stores
  // the geometry it had before the edit, stamped as current: replay its
  // bodies as stale, or nothing tells the viewport to rebuild them.  Only
  // steps that build geometry count: a recalc leaves a sketch's or a move's
  // flag set, and marking from those would ask for a recalc forever.
  const stale = new Set();
  for (let i = 0; i <= end; i++) {
    const inst = history[i].instruction;
    if (!history[i].dirty) continue;
    // A plain extrude's create keeps its flag too, and a later emboss or
    // chamfer can make that same item a csg body.
    if (inst?.type === "create" && inst.item?.type === "csg")
      stale.add(inst.item.id);
    else if (inst?.type === "createGroup") {
      for (const it of inst.items || [])
        if (it.regenerator?.kind === "split") stale.add(it.id);
    } else if (
      inst?.type === "modify" &&
      (inst.patches?.geometryData !== undefined ||
        inst.patches?.regenerator !== undefined)
    )
      stale.add(inst.itemId);
  }
  if (stale.size > 0) items = markCsgDirty(items, stale);
  // Per-step visibility snapshot: hiddenIds can hide an item but never
  // un-hides one whose own snapshot already says visible:false (consumed
  // items recorded before this model existed).
  const hiddenIds = end >= 0 ? history[end]?.hiddenIds || [] : [];
  if (hiddenIds.length === 0) return items;
  return items.map((item) =>
    hiddenIds.includes(item.id)
      ? Object.assign({}, item, { visible: false })
      : item,
  );
};

// Re-derive the `regenerator.source` of each in-place op (chamfer/emboss/…) on
// `itemId` from the item's accumulated state just BEFORE that step, for every
// step at or after `fromIndex`.  Each op modifies the item in place, so its
// frozen source is a snapshot of the previous step's result — when a middle op
// is deleted, downstream sources still embed it (the emboss keeps rebuilding a
// removed chamfer).  Walking the surviving history and re-pointing each source
// at the live upstream state splices the deleted layer out of the whole chain
// (nested sources included, since each source is rebuilt from the corrected
// earlier state).  Marks the re-pointed steps dirty so the recalc rebuilds them,
// and `reanchor` so it places them afresh: an op's stored position was
// measured against its OLD source, and a relinked source can sit in another
// frame (a union anchored on its first prism where a fillet was centred on its
// bounding box), so shifting by how far the source "moved" shifts by the frame
// difference.
export const relinkSourceChain = (history, itemId, fromIndex = 0) => {
  let acc = null; // the item's accumulated state as we walk
  let changed = false;
  const out = history.map((entry, idx) => {
    const inst = entry.instruction;
    if (inst?.type === "create" && inst.item?.id === itemId) {
      acc = inst.item;
      return entry;
    }
    if (inst?.type === "createGroup") {
      const found = (inst.items || []).find((it) => it.id === itemId);
      if (found) acc = found;
      return entry;
    }
    if (inst?.type === "delete" && inst.itemId === itemId) {
      acc = null;
      return entry;
    }
    if (inst?.type === "transform" && inst.itemId === itemId && acc) {
      acc = applyInstruction([acc], inst)[0];
      return entry;
    }
    if (inst?.type === "modify" && inst.itemId === itemId) {
      const patches = inst.patches;
      if (idx >= fromIndex && acc && patches?.regenerator?.source) {
        const regen = patches.regenerator;
        const newPatches = {
          ...patches,
          regenerator: {
            ...regen,
            source: acc,
            regeneratedAt: "dirty",
            reanchor: true,
          },
        };
        acc = Object.assign({}, acc, newPatches);
        changed = true;
        return { ...entry, instruction: { ...inst, patches: newPatches } };
      }
      if (acc) acc = Object.assign({}, acc, patches);
      return entry;
    }
    return entry;
  });
  return changed ? out : history;
};

// After editing/retargeting one timeline entry (`entryId`), re-derive the
// sources of any LATER ops on that same item so a downstream op (an emboss on
// top of a chamfer, say) rebuilds against the EDITED upstream result instead of
// the stale snapshot it froze at creation.  A no-op when nothing downstream
// references the item.  Returns the same array when unchanged.
export const relinkAfterEntryEdit = (history, entryId) => {
  const idx = history.findIndex((h) => h.id === entryId);
  if (idx < 0) return history;
  const inst = history[idx].instruction;
  const itemId =
    inst?.type === "modify"
      ? inst.itemId
      : inst?.type === "create"
        ? inst.item?.id
        : null;
  if (itemId == null) return history;
  return relinkSourceChain(history, itemId, idx + 1);
};

// Commit an entry edit: relink downstream frozen sources (so a later op rebuilds
// against the edited result) and flag every step the edit reaches, from the
// history before it (`prevHistory`), so a step the caller rewrote beside the
// edited one counts too.  The edited entry itself is NOT flagged — its own
// payload decides: a full-payload update (updateEmbossEntry,
// retargetPushPullEntry, …) carries freshly-computed geometry + regeneratedAt,
// so recomputing it would re-run the exact op Confirm just ran; a param-only
// edit (updateChamferParams, …) stamps regeneratedAt:"dirty" + clears
// geometryData, which already fails entryCacheValid and recomputes.  Flagging
// the entry regardless (the old behaviour) doubled every edit/retarget's OCC
// work.
export const commitEntryEdit = (prevHistory, history, entryId) =>
  dirtyReached(prevHistory, relinkAfterEntryEdit(history, entryId), {
    keepClean: [entryId],
  }).history;

// The set of hidden item ids a freshly-inserted entry should start from —
// inherited from the entry it's being inserted after.
export const inheritedHiddenIds = (history, insertIdx) =>
  insertIdx > 0 ? history[insertIdx - 1].hiddenIds || [] : [];

// Add `ids` to hiddenIds for every entry from `fromIdx` onward (inclusive) —
// used when a step consumes inputs into a result, or the user hides an item
// from this point in the timeline forward.
export const hideIdsFrom = (history, fromIdx, ids) => {
  if (!ids.length) return history;
  return history.map((entry, idx) => {
    if (idx < fromIdx) return entry;
    const hidden = new Set(entry.hiddenIds || []);
    let changed = false;
    ids.forEach((id) => {
      if (!hidden.has(id)) {
        hidden.add(id);
        changed = true;
      }
    });
    return changed ? { ...entry, hiddenIds: [...hidden] } : entry;
  });
};

// Inverse of hideIdsFrom — removes `ids` from hiddenIds from `fromIdx` onward.
export const showIdsFrom = (history, fromIdx, ids) => {
  if (!ids.length) return history;
  return history.map((entry, idx) => {
    if (idx < fromIdx) return entry;
    const hidden = new Set(entry.hiddenIds || []);
    let changed = false;
    ids.forEach((id) => {
      if (hidden.delete(id)) changed = true;
    });
    return changed ? { ...entry, hiddenIds: [...hidden] } : entry;
  });
};

export const withOrphanFlags = (history) => {
  let items = [];
  return history.map((entry) => {
    const inst = entry.instruction;
    const orphaned =
      (inst.type === "transform" || inst.type === "delete") &&
      !items.find((i) => i.id === inst.itemId);
    items = applyInstruction(items, inst);
    return Object.assign({}, entry, { _orphaned: orphaned });
  });
};

// ---------------------------------------------------------------------------
// Persistence helpers + history-id generator
// ---------------------------------------------------------------------------

export const getSystemTheme = () => {
  if (typeof window !== "undefined") {
    return window.matchMedia("(prefers-color-scheme: light)").matches
      ? "light"
      : "dark";
  }
  return "dark";
};

// Module-local counter shared by every slice that mints history entries.
let _historyId = 1;
export const nextHistoryId = () => _historyId++;
// Slices that bulk-import a saved document need to reset / advance this.
export const setNextHistoryId = (id) => {
  _historyId = id;
};

export const makeEntry = (label, itemId, instruction) => ({
  id: nextHistoryId(),
  label,
  itemId,
  instruction,
});

export const saveTimeline = (history, activeHistoryId) => {
  try {
    // `dirty` is saved with the entry: it is the only record of an edit whose
    // recalc hasn't run yet (one is deferred while a sketch is open), since
    // the entry still says it was built at this resolution.  Stripping it let
    // a reload trust the old geometry for good.
    db.saveTimeline({ history: packHistory(history), activeHistoryId });
  } catch (e) {
    console.warn("Failed to save timeline to storage:", e);
  }
};

// One-time migration for saved documents from before the emboss authored-frame
// record existed: derive sourceCenterOffset from the STILL-FROZEN source (at
// load time it is the authored one — a later relink would replace it, which is
// exactly why this must run at load).  Without it, reordering/deleting a step
// around an old emboss shifts the relief by the source-frame delta.
export const backfillEmbossFrames = (history) =>
  history.map((e) => {
    const inst = e.instruction;
    const holder =
      inst?.type === "modify"
        ? inst.patches
        : inst?.type === "create"
          ? inst.item
          : null;
    const r = holder?.regenerator;
    if (!r || r.kind !== "emboss" || r.sourceCenterOffset) return e;
    const off = r.source?.regenerator?.centerOffset ?? { cx: 0, cy: 0, cz: 0 };
    const regenerator = { ...r, sourceCenterOffset: off };
    return inst.type === "modify"
      ? {
          ...e,
          instruction: {
            ...inst,
            patches: { ...inst.patches, regenerator },
          },
        }
      : {
          ...e,
          instruction: { ...inst, item: { ...inst.item, regenerator } },
        };
  });

const COMBINED_KINDS = new Set(["boolean", "extrudeUnion", "extrudeCut"]);
const ANCHOR_SKIP = new Set([
  "geometryData",
  "polygon2D",
  "holes",
  "curves2D",
  "shapes",
  "constraints",
  "contours",
  "contourCurves",
  "brep",
  "stamp",
]);
const anchorGap = (o) => {
  const c = o?.regenerator?.originalCenter;
  const p = o?.position;
  if (!COMBINED_KINDS.has(o?.regenerator?.kind) || !c || !p) return 0;
  return Math.hypot(c.x - p.x, c.y - p.y, c.z - p.z);
};

// `node` with every copy of a body in `stale` centred on its own position.
const recentreCopies = (node, stale, ownId) => {
  if (Array.isArray(node)) {
    const out = node.map((n) => recentreCopies(n, stale));
    return out.some((n, i) => n !== node[i]) ? out : node;
  }
  if (!node || typeof node !== "object") return node;
  let out = node;
  for (const [k, v] of Object.entries(node)) {
    if (ANCHOR_SKIP.has(k) || !v || typeof v !== "object") continue;
    const m = recentreCopies(v, stale);
    if (m === v) continue;
    if (out === node) out = { ...node };
    out[k] = m;
  }
  if (!stale.has(ownId ?? node.id) || anchorGap(out) === 0) return out;
  const { x, y, z } = out.position;
  return {
    ...out,
    regenerator: { ...out.regenerator, originalCenter: { x, y, z } },
  };
};

// Documents saved before the recalc kept a combined body's `originalCenter`
// on its anchor (regenerateItems.js) can hold one left behind, 0.136 units on
// the Pi 3 lid.  The bridge used to ignore it and localise by the position,
// so a stale one never showed; now both OCC implementations honour it, and
// it would move every op built on such a body.  Every step that BUILDS a
// combined body is made with the two equal, and moves are separate steps, so
// a building step that has them apart was left behind: all copies of that
// body, the frozen sources of later ops included, are centred on their
// position -- exactly where the app put them before.  Other bodies keep
// theirs, which is what carries a move made before an op on them.
export const backfillCombinedAnchors = (history) => {
  const stale = new Set();
  for (const e of history) {
    const inst = e.instruction;
    if (inst?.type === "create" && anchorGap(inst.item) > 1e-6)
      stale.add(inst.item.id);
    if (inst?.type === "createGroup")
      for (const i of inst.items || [])
        if (anchorGap(i) > 1e-6) stale.add(i.id);
    if (inst?.type === "modify" && anchorGap(inst.patches) > 1e-6)
      stale.add(inst.itemId);
  }
  if (stale.size === 0) return history;
  return history.map((e) => {
    const inst = e.instruction;
    if (!inst) return e;
    const next =
      inst.type === "modify" && inst.patches
        ? (() => {
            const patches = recentreCopies(inst.patches, stale, inst.itemId);
            return patches === inst.patches ? inst : { ...inst, patches };
          })()
        : recentreCopies(inst, stale);
    return next === inst ? e : { ...e, instruction: next };
  });
};

// One-time migration for documents saved before texture commits pruned their
// frozen sources: stacked displacement maps nested every prior step's DENSE
// mesh inside the next source (O(k²) copies — a 300 MB document / renderer
// OOM).  Strip geometryData below level 1 of each texture source chain; the
// level-1 mesh (the displacement base) is kept.
export const pruneTextureSourceChains = (history) =>
  history.map((e) => {
    const inst = e.instruction;
    const holder = inst?.type === "modify" ? inst.patches : inst?.item;
    const r = holder?.regenerator;
    if (r?.kind !== "texture" || !r.source?.regenerator?.source) return e;
    const regenerator = {
      ...r,
      source: pruneNestedSourceGeometry(r.source),
    };
    return inst.type === "modify"
      ? {
          ...e,
          instruction: { ...inst, patches: { ...inst.patches, regenerator } },
        }
      : { ...e, instruction: { ...inst, item: { ...inst.item, regenerator } } };
  });

export const loadTimeline = () => {
  try {
    const parsed = db.getTimeline();
    if (parsed && Array.isArray(parsed.history) && parsed.history.length > 0) {
      if (
        parsed.history[0].items !== undefined ||
        parsed.history[0].hiddenIds === undefined
      ) {
        return null;
      }
      const maxId = Math.max(...parsed.history.map((h) => h.id));
      setNextHistoryId(maxId + 1);
      return {
        ...parsed,
        history: pruneTextureSourceChains(
          backfillLoopShapes(
            backfillSplitRecipes(
              backfillEmbossFrames(backfillCombinedAnchors(parsed.history)),
            ),
          ),
        ),
      };
    }
  } catch (e) {
    console.warn("Failed to load timeline from storage:", e);
  }
  return null;
};

export const saveVariables = (variables) => {
  try {
    db.saveVariables(variables);
  } catch (e) {
    console.warn("Failed to save variables to storage:", e);
  }
};

// Tree-view folders are purely organizational (no geometry, not part of the
// undo/redo timeline) so they're persisted separately from history.
export const loadFolders = () => {
  try {
    const parsed = db.getFolders();
    if (Array.isArray(parsed)) return parsed;
  } catch (e) {
    console.warn("Failed to load folders from storage:", e);
  }
  return [];
};

export const saveFolders = (folders) => {
  try {
    db.saveFolders(folders);
  } catch (e) {
    console.warn("Failed to save folders to storage:", e);
  }
};

// Default material (applied to newly-created objects) + user-saved presets.
export const loadMaterialSettings = () => {
  try {
    const parsed = db.getMaterial();
    if (parsed) {
      return {
        defaultMaterial: parsed.defaultMaterial ?? null,
        materialPresets: Array.isArray(parsed.materialPresets)
          ? parsed.materialPresets
          : [],
      };
    }
  } catch (e) {
    console.warn("Failed to load material settings from storage:", e);
  }
  return { defaultMaterial: null, materialPresets: [] };
};

export const saveMaterialSettings = (defaultMaterial, materialPresets) => {
  try {
    db.saveMaterial({ defaultMaterial, materialPresets });
  } catch (e) {
    console.warn("Failed to save material settings to storage:", e);
  }
};

// Mark every CSG/chamfer regenerator stale so the next regenerate pass rebuilds
// it from its (now-changed) inputs.  Called after a sketch edit so downstream
// extruded/cut/bevelled geometry recalculates to the current sketch.  Returns
// the same array reference when nothing changed (no regenerators present).
// Rewrite the stored CREATE record of a single item `id` in a history entry.
// `apply(item)` returns the replacement; non-matching entries pass through.
// (Multi-area groups are edited as a unit via dedicated group actions, so this
// only needs to cover the standalone `create` case.)
export const rewriteCreatedItem = (entry, id, apply) => {
  const inst = entry.instruction;
  if (inst?.type === "create" && inst.item?.id === id) {
    return { ...entry, instruction: { ...inst, item: apply(inst.item) } };
  }
  return entry;
};

// Mark live CSG bodies stale -- every one, or only those `ids` names.
export const markCsgDirty = (items, ids = null) => {
  let changed = false;
  const out = items.map((item) => {
    if (item.type !== "csg" || !item.regenerator) return item;
    if (ids && !ids.has(item.id)) return item;
    if (item.regenerator.regeneratedAt === "dirty") return item;
    changed = true;
    return {
      ...item,
      regenerator: { ...item.regenerator, regeneratedAt: "dirty" },
    };
  });
  return changed ? out : items;
};

// The bodies the steps at the indices in `reached` build or reshape.
const bodiesBuiltBy = (history, reached) => {
  const ids = new Set();
  for (const i of reached) {
    const inst = history[i].instruction;
    if (inst?.type === "create" && inst.item) ids.add(inst.item.id);
    else if (inst?.type === "createGroup")
      for (const it of inst.items || []) ids.add(it.id);
    else if (inst?.type === "modify") ids.add(inst.itemId);
  }
  return ids;
};

// Mark stale only the live bodies the steps in `reached` build.
export const markCsgDirtyReached = (items, history, reached) =>
  reached.size ? markCsgDirty(items, bodiesBuiltBy(history, reached)) : items;

// Flag for the recalc the steps a change from `prev` to `next` reaches
// (timelineDeps.js): a step rewritten, inserted or moved, and every later step
// that builds on one of those -- not every step after the first change, which
// rebuilt a chamfer on another body as readily as one on this.  `roots` are
// indices reached whatever their contents; `keepClean` names entries that
// already carry fresh geometry (a step a tool has just built), which still
// count as changed for the steps after them.
export const dirtyReached = (prev, next, { roots, keepClean = [] } = {}) => {
  const reached = reachedEntries(prev, next, roots);
  let changed = false;
  const history = next.map((e, i) => {
    if (!reached.has(i) || e.dirty || keepClean.includes(e.id)) return e;
    changed = true;
    return { ...e, dirty: true };
  });
  return { history: changed ? history : next, reached };
};

// Invalidate what an edit can affect, and nothing else: flag the steps it
// reaches for the recalc and mark the bodies they build stale.
export const invalidateEdit = (prevHistory, newHistory, items) => {
  const { history, reached } = dirtyReached(prevHistory, newHistory);
  return { history, items: markCsgDirtyReached(items, history, reached) };
};

// Viewport + snap preferences (the Settings dialog).  `fov` is the perspective
// camera's vertical field of view in degrees — lower = flatter / less
// perspective.  Persisted alongside snap under the same `cad-snap` key.
// Viewport + snap preferences (the Settings dialog).  `fov` is the perspective
// camera's vertical field of view in degrees — lower = flatter / less
// perspective.  `curveDetectionAngleDeg` is the max bend between consecutive
// connected lines for them to be treated as one smooth curve when highlighting.
// Persisted alongside snap under the same `cad-snap` key.
// resolutionMm is the tessellation deviation (sagitta, mm) everything is built
// at -- lower = denser/smoother, more triangles.  It was previewPrecisionMm (the
// "Normal" of a Normal/High pair); a saved value of that carries over.
export const SNAP_DEFAULTS = {
  snapEnabled: false,
  snapDistanceMm: 5,
  snapAngleDeg: 9,
  fov: 35,
  // 30, not 5: a small rim turns more than 5 degrees per segment at the
  // default resolution, so a click on it picked one segment, not the circle.
  curveDetectionAngleDeg: 30,
  resolutionMm: 0.05,
  alwaysExtrudeSingleObject: true,
  axisVisible: false,
  // What the scroll wheel is: "auto" guesses per gesture (mouseNavigation.js),
  // "mouse" always zooms, "trackpad" always scrolls the view.
  wheelDevice: "auto",
  // Ask GitHub for a newer release at launch (UpdateNotice.jsx).
  checkForUpdates: true,
  // What Release projection holds of the geometry it frees: lines level or
  // upright (horizontal / vertical) and ends that meet (coincident).
  releaseAddsAxis: true,
  releaseAddsJoins: true,
};

export const loadSnapSettings = () => {
  try {
    const raw = db.settingGet("snap");
    if (!raw) return { ...SNAP_DEFAULTS };
    const parsed = JSON.parse(raw);
    return {
      snapEnabled: !!parsed.snapEnabled,
      snapDistanceMm: parsed.snapDistanceMm > 0 ? parsed.snapDistanceMm : 5,
      snapAngleDeg: parsed.snapAngleDeg > 0 ? parsed.snapAngleDeg : 9,
      fov: parsed.fov > 0 ? parsed.fov : 35,
      curveDetectionAngleDeg:
        parsed.curveDetectionAngleDeg >= 0
          ? parsed.curveDetectionAngleDeg
          : SNAP_DEFAULTS.curveDetectionAngleDeg,
      resolutionMm:
        parsed.resolutionMm > 0
          ? parsed.resolutionMm
          : parsed.previewPrecisionMm > 0
            ? parsed.previewPrecisionMm
            : 0.05,
      // Default on (combine) — only an explicit false turns it off.
      alwaysExtrudeSingleObject: parsed.alwaysExtrudeSingleObject !== false,
      // Combined-axis indicator defaults off — only an explicit true shows it.
      axisVisible: parsed.axisVisible === true,
      wheelDevice: ["mouse", "trackpad"].includes(parsed.wheelDevice)
        ? parsed.wheelDevice
        : "auto",
      // Default on -- only an explicit false turns it off.
      checkForUpdates: parsed.checkForUpdates !== false,
      releaseAddsAxis: parsed.releaseAddsAxis !== false,
      releaseAddsJoins: parsed.releaseAddsJoins !== false,
    };
  } catch {
    return { ...SNAP_DEFAULTS };
  }
};

// The welcome dialog shows until it has been dismissed once on this machine.
// Never in an e2e build: every test launches a fresh profile, and a dialog
// over the viewport would swallow the clicks of every spec.
export const welcomeDue = () =>
  !(typeof __E2E__ !== "undefined" && __E2E__) &&
  db.settingGet("welcomeSeen") == null;
export const markWelcomeSeen = () => db.settingSet("welcomeSeen", "1");

// The Fusion import shows how to install the add-in first, until "Don't show
// this again" -- on this machine, whichever project is open.
export const fusionHelpWanted = () => db.settingGet("fusionHelpHidden") == null;
export const setFusionHelpWanted = (wanted) =>
  wanted
    ? db.settingRemove("fusionHelpHidden")
    : db.settingSet("fusionHelpHidden", "1");

// How the Projects dialog shows the projects: "thumbnails" or "list".
export const projectsView = () =>
  db.settingGet("projectsView") === "list" ? "list" : "thumbnails";
export const saveProjectsView = (view) => db.settingSet("projectsView", view);

// The release the user chose "Skip this version" for; a later one still shows.
export const skippedUpdateVersion = () => db.settingGet("skippedUpdate");
export const skipUpdateVersion = (version) =>
  db.settingSet("skippedUpdate", version);

export const saveSnapSettings = (snap) => {
  try {
    db.settingSet(
      "snap",
      JSON.stringify({
        snapEnabled: snap.snapEnabled,
        snapDistanceMm: snap.snapDistanceMm,
        snapAngleDeg: snap.snapAngleDeg,
        fov: snap.fov,
        curveDetectionAngleDeg: snap.curveDetectionAngleDeg,
        resolutionMm: snap.resolutionMm,
        alwaysExtrudeSingleObject: snap.alwaysExtrudeSingleObject,
        axisVisible: snap.axisVisible,
        wheelDevice: snap.wheelDevice,
        checkForUpdates: snap.checkForUpdates,
        releaseAddsAxis: snap.releaseAddsAxis,
        releaseAddsJoins: snap.releaseAddsJoins,
      }),
    );
  } catch (e) {
    console.warn("Failed to save snap settings to storage:", e);
  }
};

export const loadVariables = () => {
  try {
    const parsed = db.getVariables();
    if (Array.isArray(parsed)) return parsed;
  } catch (e) {
    console.warn("Failed to load variables from storage:", e);
  }
  return [];
};

// ---------------------------------------------------------------------------
// Undo bookkeeping (top-level + per-sketch)
// ---------------------------------------------------------------------------

export const UNDO_LIMIT = 50;

// Per-sketch undo/redo stacks — session-only, never persisted.
//   Map<sketchId, { undoStack, redoStack }>
export const sketchUndoStacks = new Map();

// Call at the START of every sketch-mutating set() callback (before the
// mutation) to snapshot current shapes/constraints onto the sketch's
// undo stack.
export const pushSketchSnapshot = (state, sketchId) => {
  const item = state.items.find((i) => i.id === sketchId);
  if (!item) return;
  const stacks = sketchUndoStacks.get(sketchId) ?? {
    undoStack: [],
    redoStack: [],
  };
  sketchUndoStacks.set(sketchId, stacks);
  stacks.undoStack = [
    ...stacks.undoStack,
    {
      shapes: (item.shapes || []).slice(),
      constraints: (item.constraints || []).slice(),
    },
  ].slice(-UNDO_LIMIT);
  stacks.redoStack = [];
};

// Push current { history, activeHistoryId } onto the undo stack (capped
// at UNDO_LIMIT) and clear the redo stack — call this before every
// mutating action that should be undoable.
export const withUndo = (state) => ({
  undoStack: [
    ...state.undoStack,
    {
      history: state.history,
      activeHistoryId: state.activeHistoryId,
      // Variables ride in the snapshot so a variable edit (and any change that
      // recalculates against variables) is undoable as one step.
      variables: state.variables,
    },
  ].slice(-UNDO_LIMIT),
  redoStack: [],
});

// ---------------------------------------------------------------------------
// Initial state factory
// ---------------------------------------------------------------------------

export const defaultHistory = [
  {
    id: 0,
    label: "Scene created",
    itemId: null,
    instruction: { type: "scene_created" },
    hiddenIds: [],
    _orphaned: false,
  },
];

// Read once at module-load.  Slices that need to know whether anything
// was persisted re-read this from inside `getInitialState`.
export const persisted = loadTimeline();

export const getInitialItems = () => {
  if (!persisted) return [];
  const targetIdx =
    persisted.activeHistoryId != null
      ? persisted.history.findIndex((h) => h.id === persisted.activeHistoryId)
      : persisted.history.length - 1;
  return replayUpTo(
    persisted.history,
    targetIdx !== -1 ? targetIdx : persisted.history.length - 1,
  );
};

// Every field on a constraint that references a shape by index, across all
// constraint types (coincident/distance/angle use A/B; onLine uses
// point/line; H/V and the copy ops use shapeIdx; mirror/offset/pattern carry
// a source origIdx; mirror adds lineIdx; circularPattern adds centerShapeIdx).
// `i`, `j`, `index`, `count`, `offsetGroup` are NOT shape indices.
export const SHAPE_INDEX_FIELDS = [
  "shapeAIdx",
  "shapeBIdx",
  "shapeIdx",
  "origIdx",
  "pointShapeIdx",
  "lineShapeIdx",
  "lineIdx",
  "centerShapeIdx",
  "pathIdx",
];

// Fields holding a LIST of shape indices: a centre constraint names each of
// its two shapes as every piece of connected geometry that makes it up.
export const SHAPE_INDEX_LIST_FIELDS = ["shapesA", "shapesB"];

// The constraints of `types` that tie the shapes at `indices` only to each other,
// renumbered to positions within `indices` -- what a copy of those shapes
// carries.  One that reaches a shape outside the set is left behind.
export const constraintsAmong = (constraints, indices, types) => {
  const indexMap = new Map(indices.map((orig, i) => [orig, i]));
  return constraints
    .filter((c) => types.has(c.type))
    .map((c) => remapConstraintShapeIndices(c, indexMap))
    .filter(Boolean);
};

// Remap a constraint's shape-index fields through `indexMap` (old index → new
// index, or -1 for a removed shape).  Returns null when the constraint
// references any removed shape, so the caller can drop it.  Used when deleting
// shapes (e.g. replacing a rectangular pattern's copies) so every surviving
// constraint keeps pointing at the right geometry.
export const remapConstraintShapeIndices = (constraint, indexMap) => {
  const out = { ...constraint };
  for (const f of SHAPE_INDEX_FIELDS) {
    if (typeof constraint[f] === "number") {
      const next = indexMap.get(constraint[f]);
      if (next == null || next === -1) return null;
      out[f] = next;
    }
  }
  // A list names a whole shape, so losing one of its pieces leaves the rest of
  // the shape -- still worth keeping.  Only a list emptied entirely takes the
  // constraint with it.
  for (const f of SHAPE_INDEX_LIST_FIELDS) {
    if (!Array.isArray(constraint[f])) continue;
    const kept = constraint[f]
      .map((i) => indexMap.get(i))
      .filter((i) => i != null && i !== -1);
    if (kept.length === 0) return null;
    out[f] = kept;
  }
  return out;
};
