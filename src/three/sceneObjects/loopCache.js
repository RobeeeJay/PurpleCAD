// Region finding is pure in its inputs and, on a dense sketch, the slowest
// thing a recalculation does: every op re-bakes the live polygon of every
// prism built on the sketch, the copies frozen in step sources included, and
// each bake searched the sketch's regions again.  A Fusion import's sketch of
// nested rectangles crossed by lines took 100 ms a search, and 13 import steps
// made 860 of them -- 91% of the import.  Keyed by content, not identity, so a
// sketch changed in place can never be answered with its old regions.

const MAX_ENTRIES = 32;
const cache = new Map();

export function cachedLoops(search, shapes, curveSegments, precision) {
  const key = `${curveSegments}|${precision}|${JSON.stringify(shapes)}`;
  let loops = cache.get(key);
  if (loops) {
    // Most recently used goes last; the oldest is evicted first.
    cache.delete(key);
  } else {
    loops = search(shapes, curveSegments, precision);
    if (cache.size >= MAX_ENTRIES) cache.delete(cache.keys().next().value);
  }
  cache.set(key, loops);
  // A copy: callers key maps on the polygons and may reorder them.
  return structuredClone(loops);
}
