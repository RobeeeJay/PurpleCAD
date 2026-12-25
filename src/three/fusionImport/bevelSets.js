// Fusion rounds all of a fillet's edge sets at once, whatever their radii; a
// PurpleCAD fillet has one radius, so they are built one after the other, and
// where they meet, the order decides whether OCC can build them at all.
import { useStore } from "../../store";
import { waitForSettled } from "../../api/settle.js";
import { addBevel, bevelParts } from "./bodyEdits.js";

// The orders worth trying, each a list of steps: Fusion's own; the sets of one
// radius as one fillet, the largest radius first, so a smaller round rolls
// along an edge that is already rounded (a frame's rim after its uprights);
// and Fusion's backwards.
export function bevelOrders(sets) {
  const bySize = new Map();
  for (const s of sets) {
    const same = bySize.get(s.size);
    bySize.set(
      s.size,
      same
        ? {
            ...same,
            edges: [...same.edges, ...s.edges],
            faces: [...same.faces, ...s.faces],
          }
        : s,
    );
  }
  const largestFirst = [...bySize.values()].sort((a, b) => b.size - a.size);
  const orders = [sets, largestFirst, [...sets].reverse()];
  const alike = (a, b) =>
    a.length === b.length && a.every((s, k) => s === b[k]);
  return orders.filter(
    (o, k) => !orders.slice(0, k).some((earlier) => alike(earlier, o)),
  );
}

// Builds the sets in the first of those orders OCC takes whole, leaving no
// trace of the others.  Returns what was built, or throws the first order's
// refusal.
export async function addBevelSets(sets, bodies) {
  let refusal = null;
  for (const order of bevelOrders(sets)) {
    const built = [];
    try {
      for (const step of order)
        for (const [id, part] of bevelParts(step, bodies)) {
          await addBevel(part, id, true);
          built.push({ step: step.name, id });
        }
      return built;
    } catch (err) {
      refusal ??= err;
      await waitForSettled();
      for (let k = 0; k < built.length; k++) useStore.getState().undo();
      await waitForSettled();
    }
  }
  throw refusal;
}
