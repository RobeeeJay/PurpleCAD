// Which of Fusion's bodies is which of ours, where one extrude makes several.
// Fusion lists the names and not which profile made each.

import * as THREE from "three";

// Fusion's areas and volumes are exact, so a body unchanged since its
// extrude agrees with its prism far inside this.
const VOLUME_MATCH = 1e-4;
// Bodies nearer in volume than this aren't told apart by it.
const ALIKE = 1e-3;
// How far ours may be from the volume Fusion gave just after the step.
const MEASURED_MATCH = 1e-2;

// Given each of ours' volume and middle.  A dump from version 20 on has the
// volumes just after the step, so the bodies are paired in order of size and
// only those of one size are left to the finished bodies: named by those
// alone, 11 designs had a step's names swapped, since later steps had changed
// the sizes and middles they went by.
export function nameNewBodies(bodyNames, made, finished) {
  const after = new Map(
    (finished.measured ?? []).map((b) => [b.name, b.volume]),
  );
  const bySize = [...bodyNames].sort((a, b) => after.get(a) - after.get(b));
  const ours = made
    .map((_, i) => i)
    .sort((a, b) => made[a].volume - made[b].volume);
  const paired =
    bodyNames.length === made.length &&
    bySize.every(
      (n, k) =>
        Math.abs(after.get(n) - made[ours[k]].volume) <=
        MEASURED_MATCH * after.get(n),
    );
  if (!paired) return byFinished(bodyNames, made, finished);
  const names = new Array(made.length);
  for (let from = 0, to; from < bySize.length; from = to) {
    to = from + 1;
    while (
      to < bySize.length &&
      after.get(bySize[to]) - after.get(bySize[to - 1]) <=
        ALIKE * after.get(bySize[to])
    )
      to++;
    const which = ours.slice(from, to);
    // In Fusion's order, as the names are given.
    const alike = new Set(bySize.slice(from, to));
    byFinished(
      bodyNames.filter((n) => alike.has(n)),
      which.map((i) => made[i]),
      finished,
    ).forEach((n, k) => (names[which[k]] = n));
  }
  return names;
}

// By the finished bodies.  One no later step changes still has its volume, so
// that names it first; the rest take the nearest of Fusion's finished bodies.
// Nearest alone swapped the medal's spindle and ring: both prisms are centred
// where the finished ring is, and the spindle grows taller later.  When
// several have that volume the body takes the nearest of them: the first in
// Fusion's order took it, and a drum stick holder's two equal sticks swapped.
function byFinished(bodyNames, made, finished) {
  const names = new Array(made.length);
  const free = new Set(bodyNames);
  const centre = (n) =>
    new THREE.Vector3(...(finished.centres[n] ?? [0, 0, 0]));
  const byVolume = new Map();
  made.forEach(({ volume: v }, i) => {
    const same = bodyNames.filter(
      (n) => Math.abs(finished.volumes[n] - v) <= VOLUME_MATCH * v,
    );
    if (same.length === 1)
      byVolume.set(same[0], [...(byVolume.get(same[0]) ?? []), i]);
  });
  for (const [n, which] of byVolume) {
    const [i] = which.sort(
      (a, b) =>
        made[a].centre.distanceTo(centre(n)) -
        made[b].centre.distanceTo(centre(n)),
    );
    names[i] = n;
    free.delete(n);
  }
  made.forEach(({ centre: at }, i) => {
    if (names[i]) return;
    const [near] = [...free].sort(
      (a, b) => at.distanceTo(centre(a)) - at.distanceTo(centre(b)),
    );
    names[i] = near;
    free.delete(near);
  });
  return names;
}
