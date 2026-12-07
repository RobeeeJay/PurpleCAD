// Commit a Boolean of bodies as one new body: the Boolean dialog, the agent
// API's feature.boolean and the Fusion import's Combine all make it this way.

import { useStore } from "../store";
import { maxItemId } from "../store/internals.js";
import { performCsg, withCommitGuard } from "./occClient.js";
import { activePrecision } from "./resolution.js";

// `ordered` is the target first (for a cut, the body cut from), then the
// tools.  The result replaces the target -- it takes its name and material --
// and the inputs are hidden, except the tools when `keepTools` (Fusion's
// Combine can keep them as bodies of their own).  Returns the new id, or null
// when the Boolean produced nothing.  OCC's refusal is thrown.
export async function commitBoolean(ordered, operation, { keepTools } = {}) {
  const printPrecision = activePrecision();
  // Guarded: a preview superseding mid-commit calls cancelOcc, which would
  // abort the real op and hand back an empty mesh with no error.
  const result = await withCommitGuard(() =>
    performCsg({
      selectedItems: ordered,
      operation,
      printPrecision,
      allItems: useStore.getState().items,
    }),
  );
  if (!result?.geometryData?.positions?.length) return null;
  const s = useStore.getState();
  const id = maxItemId(s.history) + 1;
  const target = ordered[0];
  s.addItem({
    id,
    // Named after the body it replaces: "Cut 12" says nothing about which
    // part of the model it is.
    name: target.name,
    type: "csg",
    children: [],
    position: result.position,
    scale: { x: 1, y: 1, z: 1 },
    rotation: { x: 0, y: 0, z: 0 },
    geometryData: result.geometryData,
    ...(target.material && { material: target.material }),
    // Recipe for re-running this Boolean at another resolution.
    regenerator: {
      kind: "boolean",
      op: operation,
      inputIds: ordered.map((i) => i.id),
      originalCenter: result.position,
      regeneratedAt: printPrecision,
    },
  });
  useStore
    .getState()
    .consumeItems((keepTools ? [target] : ordered).map((i) => i.id));
  return id;
}

// The timeline Edit of a Boolean step: re-run it on `ordered` with
// `operation` and rewrite the step in place, keeping its body's id so later
// steps build on the edited result.  An input it no longer uses comes back;
// a Combine that kept its tools keeps them.  Returns the body's id, or null
// when the Boolean produced nothing.
export async function updateBoolean(entryId, ordered, operation) {
  const printPrecision = activePrecision();
  const result = await withCommitGuard(() =>
    performCsg({
      selectedItems: ordered,
      operation,
      printPrecision,
      allItems: useStore.getState().items,
    }),
  );
  if (!result?.geometryData?.positions?.length) return null;
  const s = useStore.getState();
  const entry = s.history.find((h) => h.id === entryId);
  const old = entry.instruction.item;
  const oldInputs = old.regenerator.inputIds;
  const hidden = new Set(entry.hiddenIds || []);
  const keptTools =
    oldInputs.length > 1 && oldInputs.slice(1).every((id) => !hidden.has(id));
  const target = ordered[0];
  s.updateCreatedEntry(entryId, {
    item: {
      position: result.position,
      geometryData: result.geometryData,
      regenerator: {
        kind: "boolean",
        op: operation,
        inputIds: ordered.map((i) => i.id),
        originalCenter: result.position,
        regeneratedAt: printPrecision,
      },
      // Named and coloured after the body it replaces, as when it was made;
      // a rename is kept unless that body is a different one now.
      ...(target.id !== oldInputs[0] && {
        name: target.name,
        material: target.material,
      }),
    },
    consumes: (keptTools ? [target] : ordered).map((i) => i.id),
    consumed: oldInputs,
  });
  return old.id;
}
