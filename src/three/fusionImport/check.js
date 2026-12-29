// Each step's bodies against the volumes Fusion gave them just after it
// (probe version 20).  A step can be built and still be wrong -- a fillet
// short of two edges, a cut that took one lump too few -- and everything
// after it then is too.

import { useStore } from "../../store";
import { unpackGeometryData } from "../../store/geometryPack.js";
import { itemVolume, limitTime } from "../occClient.js";
import { activePrecision } from "../resolution.js";
import { meshVolume } from "./meshes.js";
import { findSolids } from "./solids.js";

// How far a body's volume may be from Fusion's and still be the same body.
const SAME = 1e-3;
// A mesh this near Fusion's volume needs no exact measurement, which has to
// build the body again.
const MESH_SAME = 2e-4;

// The answer for a body whose volume took too long to work out.
const UNKNOWN = "unknown";

const apart = (a, b) => Math.abs(a - b) / b;
const sameVolume = (a, b) => apart(a, b) <= SAME;

async function volumeOf(item, fusion, seconds) {
  const mesh = unpackGeometryData(item.geometryData);
  const drawn = mesh?.positions && Math.abs(meshVolume(mesh));
  if (drawn && apart(drawn, fusion) <= MESH_SAME) return fusion;
  const s = useStore.getState();
  let volume = drawn;
  await limitTime(seconds);
  try {
    volume = await itemVolume({
      source: item,
      allItems: s.items,
      printPrecision: activePrecision(s),
    });
  } catch {
    // A body OCC can't build again is still as big as it is drawn.
  }
  return (await limitTime(0)) ? UNKNOWN : volume;
}

// The bodies of `measured` (names and Fusion's volumes) that differ here,
// each with its volume here: 0 for one that isn't here at all.  Names that
// share a body here are measured together, and left alone when Fusion hasn't
// measured them all -- unless the ones it has are as big as the whole body
// here: the rest were joined into them, and `joined` keeps their names so the
// body is checked from then on.  A lump's old name stays on the body it was
// joined to, and kept a keyboard case's top from being checked at all, so a
// fillet that missed it passed.  `slow` takes the names of any that took
// longer than `seconds` to measure: nothing is said against those, and they
// aren't measured at the steps after either.
async function bodiesOff(measured, bodies, seconds, slow, joined) {
  // Measured by name again, it is a body again.
  for (const b of measured) joined.delete(b.name);
  const fusion = new Map(measured.map((b) => [b.name, b.volume]));
  const off = [];
  const done = new Set();
  for (const { name, volume } of measured) {
    if (!(volume > 0) || done.has(name) || slow.has(name)) continue;
    const id = bodies.get(name);
    const item = useStore.getState().items.find((i) => i.id === id);
    if (!item) {
      off.push({ name, ours: 0, fusion: volume });
      continue;
    }
    const names = [...bodies]
      .filter(([n, i]) => i === id && !joined.has(n))
      .map(([n]) => n);
    for (const n of names) done.add(n);
    const here = names.filter((n) => fusion.has(n));
    const all = here.reduce((sum, n) => sum + fusion.get(n), 0);
    const ours = await volumeOf(item, all, seconds);
    if (ours === UNKNOWN) {
      for (const n of names) slow.add(n);
      continue;
    }
    if (here.length < names.length) {
      if (ours != null && sameVolume(ours, all))
        for (const n of names) if (!fusion.has(n)) joined.add(n);
      continue;
    }
    if (ours == null || !sameVolume(ours, all))
      for (const n of names)
        off.push({
          name: n,
          ours: ((ours ?? 0) * fusion.get(n)) / all,
          fusion: fusion.get(n),
        });
  }
  return off;
}

// How far the bodies a way of building a step made are from Fusion's volumes
// for it, as a share of theirs; null when one can't be compared.  Exact, not
// off the mesh: two ways can differ by a few parts in a million.
export const offFusion = (measured, bodies) => async (built) => {
  let off = 0;
  for (const id of new Set(built.map((b) => b.id))) {
    const names = [...bodies].filter(([, i]) => i === id).map(([n]) => n);
    const fusion = measured?.find((b) => b.name === names[0])?.volume;
    if (names.length !== 1 || !(fusion > 0)) return null;
    const s = useStore.getState();
    const ours = await itemVolume({
      source: s.items.find((i) => i.id === id),
      allItems: s.items,
      printPrecision: activePrecision(s),
    });
    off += apart(ours, fusion);
  }
  return off;
};

// Whether Fusion's bodies after a step are in the dump and its files are here.
export const canBring = (plan, entry, files) =>
  !!plan.fallbacks
    ?.get(entry)
    ?.every((s) => s.kind === "remove" || files?.has(s.file));

// "Lid came out 1.2% too big", for the import's alert.
function offBy({ ours, fusion }, name) {
  if (!ours) return `${name} wasn't made`;
  const percent = (100 * Math.abs(ours - fusion)) / fusion;
  return `${name} came out ${Number(percent.toPrecision(2))}% too ${ours > fusion ? "big" : "small"}`;
}

// Checks one step's bodies once every part of it is built.  A body that came
// out another size than Fusion's is brought from there when the dump has it,
// and is on the probe's list when it hasn't.  Fusion gives its volumes to
// about 0.6%, so the solid in the file has the last word.
export function stepCheck({
  plan,
  bodies,
  files,
  read,
  notes,
  shown,
  unbuilt,
  bringInstead,
  seconds,
}) {
  // Bodies already said to be wrong, and by how much: later steps on them are
  // wrong too, and only worth saying again when it has got much worse.  Said
  // once and never again, a speaker's back was reported 1.4% too small and
  // ended as a sliver of it.
  const wrong = new Map();
  const slow = new Set();
  const joined = new Set();
  const known = (b) =>
    wrong.has(b.name) && apart(b.ours, b.fusion) <= 3 * wrong.get(b.name);
  return async (step, entry) => {
    const measured = plan.measured?.get(entry);
    if (!measured || unbuilt.has(entry) || step.kind === "solids") return;
    const before = new Set(slow);
    let off = await bodiesOff(measured, bodies, seconds, slow, joined);
    const late = [...slow].filter((n) => !before.has(n));
    if (late.length)
      notes.push(
        `${step.name}: ${late.map(shown).join(", ")} not checked against Fusion's volume from here on, because working it out took longer than ${seconds} s`,
      );
    for (const b of measured)
      if (!off.some((o) => o.name === b.name) && !slow.has(b.name))
        wrong.delete(b.name);
    if (!off.length) return;
    if (canBring(plan, entry, files)) {
      const brought = plan.fallbacks.get(entry);
      const exact = new Map();
      for (const s of brought.filter((x) => x.kind === "solids"))
        (await findSolids(s, { files, read })).forEach((solid, k) => {
          // The file is in mm.
          if (solid) exact.set(s.bodies[k].name, solid.volume / 1000);
        });
      off = off
        .filter((b) => exact.has(b.name))
        .map((b) => ({ ...b, fusion: exact.get(b.name) }))
        .filter((b) => !sameVolume(b.ours, b.fusion));
      if (!off.length) return;
      const why = off.map((b) => offBy(b, shown(b.name))).join(", ");
      if (await bringInstead(step, entry, why)) {
        for (const b of off) wrong.delete(b.name);
        return;
      }
    }
    if (off.every(known)) return;
    for (const b of off) wrong.set(b.name, apart(b.ours, b.fusion));
    unbuilt.add(entry);
    notes.push(
      `${step.name}: ${off.map((b) => offBy(b, shown(b.name))).join(", ")}, against Fusion's`,
    );
  };
}
