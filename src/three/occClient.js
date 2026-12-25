// occClient — async, promise-based RPC layer around the OCC operations.
//
// Two execution paths, selected at runtime:
//
//  1. Electron renderer  — calls `window.electronAPI.invokeOcc(op, args)`
//     which routes through IPC to the native C++ addon in the main process.
//
//  2. Node / vitest — in-process native addon via dynamic import of occOps.js.
//     Only reached when window.electronAPI is absent and Worker is unavailable.
//
// Inputs/outputs are always plain JS so no special marshalling is needed.

import { useStore } from "../store";
import { resolveValue } from "./geometryParams.js";
import { variablesToMap } from "../utils/formulas.js";
import { withLivePolygons } from "./csgUtils.js";
import { applyInstruction } from "../store/internals.js";

const isElectron = typeof window !== "undefined" && window.electronAPI != null;

// The Electron main-process bridge can't evaluate variable formulas (it has no
// store), so an extrude depth like "height" parses to NaN there and falls back
// to 1 unit (10 mm).  Resolve every extrude depth to a concrete scene-unit
// number here — where the store and the formula evaluator live — before the
// args cross the IPC boundary, so the bridge only ever sees numbers.
export function deepResolveDepth(item, varsMap) {
  if (!item || typeof item !== "object") return item;
  let out = item;
  if (item.type === "extrude" && typeof item.depth === "string") {
    out = { ...item, depth: resolveValue(item.depth, 1.0, varsMap) };
  }
  const r = out.regenerator;
  if (r?.source) {
    const src = deepResolveDepth(r.source, varsMap);
    if (src !== r.source) out = { ...out, regenerator: { ...r, source: src } };
  }
  // A fused extrude (extrudeUnion / extrudeCut) carries its prism recipes in
  // regenerator.extrudeDefs — each an extrude with a possibly-formula depth.
  // When such an item is a HOST/nested input the bridge rebuilds it from these
  // defs, so they must be resolved too; otherwise "Height-WallThickness" reaches
  // the bridge as NaN and the whole body collapses to the 1-unit fallback.
  const rd = out.regenerator;
  if (Array.isArray(rd?.extrudeDefs)) {
    const defs = rd.extrudeDefs.map((d) => deepResolveDepth(d, varsMap));
    if (defs.some((d, i) => d !== rd.extrudeDefs[i]))
      out = { ...out, regenerator: { ...rd, extrudeDefs: defs } };
  }
  return out;
}

function resolveArgDepths(args) {
  if (!args || typeof args !== "object") return args;
  const varsMap = variablesToMap(useStore.getState().variables);
  const mapArr = (arr) =>
    Array.isArray(arr) ? arr.map((i) => deepResolveDepth(i, varsMap)) : arr;
  const out = { ...args };
  if (args.source) out.source = deepResolveDepth(args.source, varsMap);
  if (args.allItems) out.allItems = mapArr(args.allItems);
  if (args.selectedItems) out.selectedItems = mapArr(args.selectedItems);
  if (args.items) out.items = mapArr(args.items);
  return out;
}

// The Electron bridge can't re-derive an extrude's profile from its sketch (it
// can't import the ESM geometry helpers), so it builds from each item's STORED
// polygon2D.  That polygon goes stale whenever the source sketch is edited
// after the extrude was created — the renderer re-derives it live, but a raw
// item handed straight to performCsg (e.g. an extrude used as a boss HOST in
// runExtrudeUnion) reaches the bridge with the frozen polygon and rebuilds at
// the OLD profile, so the host "extrudes for no reason".  Pre-bake the live
// polygon into every item here, mirroring resolveArgDepths — the same reason
// depths are resolved before the boundary.  The in-process path (vitest) bakes
// too.  occOps re-derives each extrude's shape from its sketch, but places it
// by the polygon it was GIVEN (buildBrushTransform's centroid), so a stale
// polygon put a fused body's prisms elsewhere than the app does -- the cut on
// the Pi 3 base (pi3-base-fillet.pcad) 0.136 units off -- and vitest measured
// placements the app never made.
export function bakeArgPolygons(args) {
  if (!args || typeof args !== "object") return args;
  const allItems = Array.isArray(args.allItems) ? args.allItems : [];
  const precision = args.printPrecision ?? null;
  const bake = (i) => withLivePolygons(i, allItems, precision);
  const mapArr = (arr) => (Array.isArray(arr) ? arr.map(bake) : arr);
  const out = { ...args };
  if (args.source) out.source = bake(args.source);
  if (args.allItems) out.allItems = mapArr(args.allItems);
  if (args.selectedItems) out.selectedItems = mapArr(args.selectedItems);
  if (args.items) out.items = mapArr(args.items);
  return out;
}

// A union or cut is rebuilt from its inputs, looked up in allItems -- the
// items as they are NOW.  A step after the union that changes an input (a
// fillet on the consumed Cut 14 after "Base" in the Pi 3 case) then reaches
// every rebuild of the union, though the union on screen never had it: a
// chamfer on Base's sharp corner found the corner rounded and bevelled only
// the strip the fillet missed.  Each such recipe carries `inputsAt`: the items
// a later step changed or deleted, as they were just before the step that
// built it.  Both OCC implementations build the inputs from allItems with
// these substituted (inputPool).
const INPUT_KINDS = new Set(["boolean", "extrudeUnion", "extrudeCut"]);
const SKIP_KEYS = new Set([
  "geometryData",
  "polygon2D",
  "holes",
  "curves2D",
  "shapes",
  "constraints",
  "contours",
  "contourCurves",
  "brep",
  "inputsAt",
]);

// The step that built recipe `r` on item `id`: the last create or modify of
// that item carrying a recipe of the same kind and inputs.
function producingIndex(history, id, r) {
  const same = (reg) =>
    reg?.kind === r.kind &&
    JSON.stringify(reg.inputIds) === JSON.stringify(r.inputIds);
  for (let k = history.length - 1; k >= 0; k--) {
    const inst = history[k].instruction;
    if (
      inst?.type === "create" &&
      inst.item?.id === id &&
      same(inst.item.regenerator)
    )
      return k;
    if (
      inst?.type === "modify" &&
      inst.itemId === id &&
      same(inst.patches?.regenerator)
    )
      return k;
  }
  return -1;
}

// Items a step after `k` replaced or removed, as they stood before step k.
function itemsChangedAfter(history, k) {
  let items = [];
  for (let j = 0; j < k; j++)
    items = applyInstruction(items, history[j].instruction);
  const before = new Map(items.map((i) => [i.id, i]));
  for (let j = k; j < history.length; j++)
    items = applyInstruction(items, history[j].instruction);
  const after = new Map(items.map((i) => [i.id, i]));
  const out = {};
  for (const [id, item] of before) if (after.get(id) !== item) out[id] = item;
  return out;
}

export function attachInputsAt(args, history = useStore.getState().history) {
  // No timeline (a test's stand-in store): no step to place a recipe at.
  if (!history?.length) return args;
  const liveItems = Array.isArray(args?.allItems) ? args.allItems : [];
  const precision = args?.printPrecision ?? null;
  const cache = new Map();
  const visit = (v, depth) => {
    if (depth > 40 || !v || typeof v !== "object" || ArrayBuffer.isView(v))
      return v;
    if (Array.isArray(v)) {
      let out = null;
      v.forEach((x, i) => {
        const y = visit(x, depth + 1);
        if (y !== x) (out ??= v.slice())[i] = y;
      });
      return out ?? v;
    }
    let out = null;
    for (const [key, x] of Object.entries(v)) {
      if (SKIP_KEYS.has(key)) continue;
      const y = visit(x, depth + 1);
      if (y !== x) (out ??= { ...v })[key] = y;
    }
    const r = (out ?? v).regenerator;
    if (v.id != null && INPUT_KINDS.has(r?.kind) && r.inputIds?.length) {
      const k = producingIndex(history, v.id, r);
      if (k >= 0) {
        if (!cache.has(k)) {
          const changed = itemsChangedAfter(history, k);
          cache.set(k, changed);
          // An input can itself be a union whose own inputs changed later.
          // Each takes its sketch's live profile, as bakeArgPolygons gives the
          // op's own items: the bridge builds from the stored polygon, and Cut
          // 14's was stale -- its port rebuilt off the wall, so filleting Base
          // filled the port in.
          for (const id of Object.keys(changed))
            changed[id] = withLivePolygons(
              visit(changed[id], depth + 1),
              liveItems,
              precision,
            );
        }
        const inputsAt = cache.get(k);
        if (Object.keys(inputsAt).length)
          out = { ...(out ?? v), regenerator: { ...r, inputsAt } };
      }
    }
    return out ?? v;
  };
  return visit(args, 0);
}

let inProcessOps = null;
async function getInProcessOps() {
  if (!inProcessOps) {
    const mod = await import(/* @vite-ignore */ "./occOps.js");
    inProcessOps = mod.ops;
  }
  return inProcessOps;
}

function inc() {
  const s = useStore.getState();
  if (typeof s.beginOperation === "function") s.beginOperation();
}
function dec() {
  const s = useStore.getState();
  if (typeof s.endOperation === "function") s.endOperation();
}

const now = () =>
  typeof performance !== "undefined" ? performance.now() : Date.now();

// Wall-clock HH:MM:SS.mmm for the debug logs.
const clock = () => {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
};

// OCC calls are SERIALISED. Two ops must never be in flight at once: they
// share the native shape store and the item-keyed solid cache, and the
// preview-supersede path (inputs.jsx) calls cancelOcc + clearSolids, which
// releases cached shapes out from under whatever else is running. A live
// preview that outlives its debounce therefore used to pull the source shape
// away from the COMMIT that followed it, and the commit came back with an
// empty mesh -- no error, the item still recorded. It only showed up on ops
// slow enough to still be running at Confirm: a threaded M3 hole at 8mm did
// it every time, the same hole at 4mm never did.
let opChain = Promise.resolve();

async function callOp(op, args) {
  const run = opChain.then(
    () => invokeOp(op, args),
    () => invokeOp(op, args),
  );
  // Keep the chain alive regardless of this call's outcome.
  opChain = run.then(
    () => {},
    () => {},
  );
  return run;
}

export const ipcErrorMessage = (message) =>
  String(message ?? "").replace(
    /^Error invoking remote method '[^']*':\s*(?:Error:\s*)?/,
    "",
  );

async function invokeOp(op, args) {
  // Debug timing: log every OCC op's start + end wall-clock time + duration
  // (round-trip, including IPC to the worker).  Grep the console for "[OCC]".
  const t0 = now();
  /* eslint-disable no-console */
  console.log(`[OCC] ${op} start ${clock()}`);
  try {
    const result = isElectron
      ? await window.electronAPI.invokeOcc(
          op,
          resolveArgDepths(bakeArgPolygons(attachInputsAt(args))),
        )
      : await (async () => {
          const ops = await getInProcessOps();
          const fn = ops[op];
          if (typeof fn !== "function") throw new Error(`Unknown op "${op}"`);
          return fn(bakeArgPolygons(attachInputsAt(args)));
        })();
    console.log(`[OCC] ${op} end ${clock()} (${(now() - t0).toFixed(1)}ms)`);
    return result;
  } catch (e) {
    console.log(
      `[OCC] ${op} FAILED ${clock()} (${(now() - t0).toFixed(1)}ms): ${e.message}`,
    );
    // Electron wraps a worker error as "Error invoking remote method
    // 'occ:<op>': Error: <message>" -- the user needs only the message.
    const clean = ipcErrorMessage(e.message);
    if (clean !== e.message) throw new Error(clean);
    throw e;
  }
  /* eslint-enable no-console */
}

async function runOp(op, args) {
  inc();
  // Cancel has two layers: the worker's native op aborts via the shared cancel
  // flag (cancelOcc, frees the CPU), and this soft layer discards any result
  // that still lands (an op that finished before the flag was seen, or a
  // non-abortable op) so a stale result never reaches the UI.
  const epoch = useStore.getState().cancelEpoch;
  const cancelled = () => useStore.getState().cancelEpoch !== epoch;
  try {
    await new Promise((r) => setTimeout(r, 0));
    if (cancelled()) {
      // eslint-disable-next-line no-console
      console.log(`[OCC] ${op} CANCELLED before start (skipped)`);
      return null;
    }
    const result = await callOp(op, args);
    if (cancelled()) {
      // eslint-disable-next-line no-console
      console.log(
        `[OCC] ${op} CANCELLED after completion (result discarded; op still ran)`,
      );
      return null;
    }
    return result;
  } finally {
    dec();
  }
}

// Release a cached OCC solid (JIT-timeline solid cache).  Lightweight cleanup:
// bypasses the busy-counter / cancel machinery of runOp — it must always run,
// even mid-cancel, and shouldn't flash the spinner.
export function releaseShape(id) {
  if (id == null) return Promise.resolve(null);
  return callOp("releaseShape", { id });
}

// Sew a baked mesh into a retained solid (JIT cache input fallback).  Direct
// route (no busy/cancel wrapper) — it runs inside the recalc loop.
export function tessellateItem(args) {
  return runOp("tessellateItem", args);
}

// Gives up whatever OCC is still doing `seconds` from now (0: no limit), and
// says whether the limit before it was passed.  What was given up comes back
// empty or refused, so a caller has to ask.  Direct route: a cancel mustn't
// leave a limit standing.
export function limitTime(seconds) {
  return callOp("limitTime", { seconds });
}

// An item's exact volume, in scene units cubed.
export function itemVolume(args) {
  return runOp("itemVolume", args);
}

// The candidate bodies a set of new extrude prisms touches or overlaps.
export function touchingItems(args) {
  return runOp("touchingItems", args);
}

export function solidFromMesh(geometryData) {
  return callOp("solidFromMesh", geometryData);
}

// Weld a mesh by exact position and report its open / non-manifold edges.
// Direct route, like solidFromMesh: it runs on import and while a document
// loads, and must not be discarded by a cancel aimed at some other op.
export function weldMesh(geometryData) {
  return callOp("weldMesh", geometryData);
}

// Genuine cancel: ask the main process to flip the shared cancel flag, so the
// worker's in-flight native OCC op aborts (UserBreak) and frees the CPU — no
// process/worker kill, so nothing shared is corrupted.  Electron-only; a no-op
// elsewhere.  The op still rejects/returns null via the soft-cancel epoch, and
// the caller clears the solid cache (a half-built shape was never stored).
// A COMMIT must not be abortable by a preview supersede. Cancel is a shared
// native flag: the worker clears it between ops, so a cancel fired while an op
// is RUNNING aborts that op wherever it has got to -- and an abort during
// meshing returns an EMPTY tessellation rather than throwing. A tool's live
// preview debounce fires cancelOcc whenever something is in flight, so a
// commit slower than the debounce got shot in the back by its own preview and
// wrote an empty body, with no error and the timeline step still recorded.
// Measured: a threaded M3 hole at 8mm (~450ms) hit this every time, the same
// hole at 4mm (~200ms) never did.
let commitDepth = 0;

export async function withCommitGuard(fn) {
  commitDepth += 1;
  try {
    return await fn();
  } finally {
    commitDepth -= 1;
  }
}

export function cancelOcc() {
  if (!isElectron) return Promise.resolve(null);
  if (commitDepth > 0) {
    // eslint-disable-next-line no-console
    console.log("[OCC] cancel suppressed — a commit is in flight");
    return Promise.resolve(null);
  }
  // eslint-disable-next-line no-console
  console.log("[OCC] requesting cancel (worker abort)");
  return window.electronAPI.invokeOcc("cancel");
}

export function chamferOrFilletItem(args) {
  return runOp("chamferOrFilletItem", args);
}

export function pushPullFaces(args) {
  return runOp("pushPullFaces", args);
}

// One flat face's outline in the item's local frame (occOps.js#faceOutline).
export function faceOutline(args) {
  return runOp("faceOutline", args);
}

export function shellItem(args) {
  return runOp("shellItem", args);
}

// Simplify a mesh body's triangles, held to a measured deviation or a triangle
// count (occOps.js#simplifyMesh).
export function simplifyMesh(args) {
  return runOp("simplifyMesh", args);
}

// Which surfaces a mesh body is made of (occOps.js#recognizeSurfaces).
export function recognizeSurfaces(args) {
  return runOp("recognizeSurfaces", args);
}

// A mesh body rebuilt as exact faces (occOps.js#rebuildSurfaces).
export function rebuildSurfaces(args) {
  return runOp("rebuildSurfaces", args);
}

export function holeItem(args) {
  return runOp("holeItem", args);
}

export function embossItem(args) {
  return runOp("embossItem", args);
}

export function draftItem(args) {
  return runOp("draftItem", args);
}

export function deleteFacesItem(args) {
  return runOp("deleteFacesItem", args);
}

export function revolveItem(args) {
  return runOp("revolveItem", args);
}

export function pipeItem(args) {
  return runOp("pipeItem", args);
}

export function loftItem(args) {
  return runOp("loftItem", args);
}

export function performCsg(args) {
  return runOp("performCsg", args);
}

export function exportSTL(args) {
  return runOp("exportSTL", args);
}

export function exportSTEP(args) {
  return runOp("exportSTEP", args);
}

export function importStepSolids(args) {
  return runOp("importStepSolids", args);
}

export function importStep(args) {
  return runOp("importStep", args);
}

export function separateItem(args) {
  return runOp("separateItem", args);
}
export function splitItem(args) {
  return runOp("splitItem", args);
}

export function pattern3dItem(args) {
  return runOp("pattern3dItem", args);
}
