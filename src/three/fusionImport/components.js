// A Fusion design's components as PurpleCAD components (the tree's folders):
// one for each occurrence of a component other than the root, holding the
// bodies the import builds in it.  No occurrence places the root component,
// so its bodies stay at the top of the tree.  Pure, like plan.js.
//
// Fusion keeps a component's bodies in the component's own frame and places
// them by the occurrence's transform; every probe dump that exports all of
// its bodies to STEP puts them there (7 designs, to the bounding boxes'
// rounding), and a component placed twice is there twice.  The import builds
// each body where its sketches put it, in the component's frame, so the
// component's bodies are moved by the transform once they are built, and a
// second occurrence gets copies.  A design whose root uses a moved
// component's body would have that step built before the move; the dump
// doesn't say which component a feature is in, so that isn't caught.

import * as THREE from "three";

export function planComponents(probe, toScene, planned, report) {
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
    let matrix = null;
    if (o.transform) {
      const scene = toScene
        .clone()
        .multiply(new THREE.Matrix4().set(...o.transform))
        .multiply(toScene.clone().invert());
      const still = new THREE.Matrix4().elements;
      if (scene.elements.some((v, i) => Math.abs(v - still[i]) > 1e-12))
        matrix = scene.elements.slice();
    }
    out.push({
      name: uses.get(o.component) > 1 ? o.name : o.component,
      component: o.component,
      bodyNames,
      matrix,
    });
  }
  return out;
}
