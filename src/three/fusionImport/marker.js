// A design saved with Fusion's timeline marker rolled back: the steps after
// the marker are in the dump, but not in the design or in its STEP file.  The
// probe reads each step with the marker moved to it, so nothing it writes says
// where the marker stood, and the volumes have to.

// Fusion gives the same body the same volume to the last digits each time.
const SAME = 1e-6;

// The entries after the marker: none unless the design's own bodies differ
// from what the last step left and match, every one, what an earlier did.
export function entriesPastMarker(probe) {
  const timeline = probe.timeline ?? [];
  const final = new Map();
  for (const b of probe.bodies ?? [])
    if (b.volume > 0) final.set(b.name, b.volume);
  const now = new Map();
  const differs = ([name, volume]) =>
    final.has(name) &&
    Math.abs(final.get(name) - volume) > SAME * final.get(name);
  // How many of the design's bodies each entry leaves at another volume.
  const off = timeline.map((entry) => {
    for (const b of entry.volumes ?? []) now.set(b.name, b.volume);
    return [...now].filter(differs).length;
  });
  if (!off.length || !off.at(-1)) return [];
  const at = off.lastIndexOf(0);
  const made = new Set();
  for (const entry of timeline.slice(0, at + 1))
    for (const b of entry.volumes ?? []) made.add(b.name);
  // Every body measured at any step has to be there by the marker, or it is
  // only that nothing had been built yet.
  const later = [...now.keys()].filter((n) => final.has(n) && !made.has(n));
  return at < 0 || !made.size || later.length ? [] : timeline.slice(at + 1);
}
