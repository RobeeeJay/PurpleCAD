// Fusion keeps a sketch's or a feature's name unique only within its
// component, and a body's not at all: two components can each have a Body1,
// a pattern can make a second Anchor beside the first, and a name comes back
// once its body is gone (one design has thirteen Body26s over its timeline).
// The importer knows each of them by name, so this gives every one a name of
// its own before anything is planned, and keeps Fusion's for what the user
// sees.  Pure, like plan.js.
//
// What tells them apart is the entityToken the probe writes on every body,
// sketch and profile: base64 of a short header and gzipped text that ends in
// the GUID of the component the entity is in and its number there.  Seen
// through an occurrence, a token has the occurrences' GUIDs before those, so
// the last GUID and the number name the entity either way.  Autodesk says a
// token's text may change and must not be compared, so only those are.  In
// the 201 sample dumps they change only when a body is cut and pasted into
// another component (see apart).

import {
  gunzipSync,
  strFromU8,
} from "three/examples/jsm/libs/fflate.module.js";

const GUID = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g;

// The GUID of the component an entity is in and the entity itself, read from
// its token; null for a token that isn't one of Fusion's.
export function tokenIdentity(token) {
  let text;
  try {
    const raw = Uint8Array.from(atob(token), (c) => c.charCodeAt(0));
    const gz = raw.findIndex((b, i) => b === 0x1f && raw[i + 1] === 0x8b);
    text = strFromU8(gunzipSync(raw.subarray(gz)), true);
  } catch {
    return null;
  }
  const component = text.match(GUID)?.at(-1);
  const number = /\d+$/.exec(text)?.[0];
  return component && number
    ? { component, entity: `${component}:${number}` }
    : null;
}

function eachObject(node, visit) {
  if (Array.isArray(node)) for (const v of node) eachObject(v, visit);
  else if (node && typeof node === "object") {
    visit(node);
    for (const v of Object.values(node)) eachObject(v, visit);
  }
}

const isA = (o, k) => typeof o.type === "string" && o.type.endsWith(`::${k}`);
const isSketch = (entry) => String(entry.entityType).endsWith("::Sketch");

// The things one name stands for, each with the entities that are it.  A
// body cut and pasted into another component comes back with a new token
// (the Enclosure's Left Hinge has three), so a body first used after another
// of its name was last used is that one carried on, as it was known by name
// before; two in use at once are two.  A sketch is never used up, and one in
// another component is always another.
function apart(kind, entities) {
  const out = [];
  for (const [entity, use] of entities) {
    const [carried] = out
      .filter((t) => kind === "BRepBody" && t.last < use.first)
      .sort((a, b) => b.last - a.last);
    if (carried) {
      carried.entities.push(entity);
      carried.last = Math.max(carried.last, use.last);
    } else out.push({ ...use, entities: [entity] });
  }
  return out;
}

// The dump with every name that stands for more than one thing made unique,
// and each new name's Fusion name.  A name that repeats across components is
// labelled with its component ("Body1 [Lid]"); one that repeats within a
// component is numbered from its second ("Anchor [2]").  A dump with no
// repeated name comes back as it was.
export function uniqueNames(probe) {
  const memo = new Map();
  const identity = (token) => {
    if (typeof token !== "string") return null;
    if (!memo.has(token)) memo.set(token, tokenIdentity(token));
    return memo.get(token);
  };
  const tokenOf = (o) => o.entityToken ?? o.token;
  // Mesh bodies only where no timeline names them again: a mesh step names
  // the one it takes without a token, which couldn't be told apart.
  const KINDS = probe.timeline?.length
    ? ["BRepBody", "Sketch"]
    : ["BRepBody", "Sketch", "MeshBody"];

  // Per kind, each name with the entities it stands for in the order they
  // are first seen: each entity's component GUID and the first and last place
  // it is used.  A feature's inputs come just before it (they were read with
  // the timeline rolled back), and the finished bodies after everything.
  const seen = Object.fromEntries(KINDS.map((k) => [k, new Map()]));
  const note = (k, name, id, at) => {
    if (!seen[k].has(name)) seen[k].set(name, new Map());
    const use = seen[k].get(name).get(id.entity);
    if (use) use.last = Math.max(use.last, at);
    else
      seen[k]
        .get(name)
        .set(id.entity, { component: id.component, first: at, last: at });
  };
  const visitAt = (at) => (o) => {
    for (const k of KINDS) {
      const id =
        isA(o, k) && typeof o.name === "string" && identity(tokenOf(o));
      if (id) note(k, o.name, id, at);
    }
  };
  (probe.timeline ?? []).forEach((e, i) => {
    eachObject(e.inputs ?? [], visitAt(2 * i));
    eachObject({ ...e, inputs: null }, visitAt(2 * i + 1));
    const id = isSketch(e) && e.entity && identity(tokenOf(e.entity));
    if (id) note("Sketch", e.entity.name, id, 2 * i + 1);
  });
  const componentName = new Map();
  for (const b of probe.bodies ?? []) {
    const id = identity(b.token);
    if (!id) continue;
    note("BRepBody", b.name, id, Infinity);
    componentName.set(id.component, b.component);
  }
  if (seen.MeshBody)
    for (const b of probe.meshBodies ?? []) {
      const id = identity(b.entityToken);
      if (!id) continue;
      note("MeshBody", b.name, id, Infinity);
      componentName.set(id.component, b.component);
    }
  for (const e of probe.timeline ?? []) {
    const id = e.component && e.entity && identity(tokenOf(e.entity));
    if (id) componentName.set(id.component, e.component);
  }

  const names = {};
  const keyOf = Object.fromEntries(KINDS.map((k) => [k, new Map()]));
  // A profile says its sketch by name; its token says which component.
  const sketchIn = new Map();
  for (const k of KINDS)
    for (const [name, entities] of seen[k]) {
      const things = apart(k, entities);
      if (things.length < 2) continue;
      const components = [...new Set(things.map((t) => t.component))];
      const count = new Map();
      for (const { component, entities: same } of things) {
        const n = (count.get(component) ?? 0) + 1;
        count.set(component, n);
        const where =
          components.length > 1
            ? (componentName.get(component) ??
              `component ${components.indexOf(component) + 1}`)
            : null;
        const label = [where, n > 1 ? n : null].filter((x) => x != null);
        if (!label.length) continue;
        const key = `${name} [${label.join(" ")}]`;
        for (const entity of same) keyOf[k].set(`${name}\n${entity}`, key);
        if (k === "Sketch") sketchIn.set(`${component}\n${name}`, key);
        names[key] = name;
      }
    }
  // A feature named as one in another component takes its component's name.
  const featureIn = new Map();
  for (const e of probe.timeline ?? [])
    if (e.component && !isSketch(e))
      featureIn.set(
        e.name,
        new Set([...(featureIn.get(e.name) ?? []), e.component]),
      );
  const repeated = new Set(
    [...featureIn].filter(([, c]) => c.size > 1).map(([n]) => n),
  );
  if (!Object.keys(names).length && !repeated.size) return { probe, names };

  const out = structuredClone(probe);
  const rename = (k, o) => {
    const id = identity(tokenOf(o));
    const key = id && keyOf[k].get(`${o.name}\n${id.entity}`);
    if (!key) return;
    o.fusionName = o.name;
    o.name = key;
  };
  eachObject(out.timeline ?? [], (o) => {
    for (const k of KINDS)
      if (isA(o, k) && typeof o.name === "string") rename(k, o);
    if (isA(o, "Profile") && typeof o.sketch === "string") {
      const id = identity(o.entityToken);
      const key = id && sketchIn.get(`${id.component}\n${o.sketch}`);
      if (key) o.sketch = key;
    }
  });
  for (const b of out.bodies ?? []) rename("BRepBody", b);
  if (keyOf.MeshBody)
    for (const b of out.meshBodies ?? []) rename("MeshBody", b);
  for (const e of out.timeline ?? []) {
    if (isSketch(e) && e.entity) {
      rename("Sketch", e.entity);
      if (e.entity.fusionName) e.name = e.entity.name;
    } else if (repeated.has(e.name)) {
      const key = `${e.name} [${e.component}]`;
      names[key] = e.name;
      if (e.entity?.name === e.name) e.entity.name = key;
      e.name = key;
    }
  }
  return { probe: out, names };
}
