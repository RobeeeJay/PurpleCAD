// Finding the sketch region a Fusion profile stands for, by area and centroid
// (execute.js builds from it).
import { activePrecision } from "../resolution.js";
import {
  polyArea,
  polyAreaCentroid,
  polyContainsPoint,
} from "../sceneObjects/polygonUtil.js";
import { regionsWithShapes } from "../sceneObjects/closedLoops.js";
import { MM_PER_UNIT } from "../sceneObjects/dimensions.js";
import { regionsAmong } from "../csgUtils.js";

// How far a region's area may differ from the Fusion profile it stands for,
// on top of what sampling can change (below).
const AREA_TOLERANCE = 0.02;
// How far a region's centroid may sit from the profile's, as a fraction of
// the profile's size (the square root of its area).  A 32-segment polygon
// moves a centroid by far less; the medal's wrong match was 23% off.
const CENTROID_TOLERANCE = 0.05;
// Chord deviation the regions are sampled at for matching, in mm.  Fine
// sampling is not exact sampling: an outline within this of the curve can
// differ in area by up to its length times this, and that is no small part
// of a small profile -- a 3D scanner's 0.01 mm2 holes came out 17-sided and
// 2.3% short.  So the area may be off by that much more, and the centroid
// by this distance more.
const MATCH_PRECISION_MM = 0.001;
const MATCH_SAMPLING = MATCH_PRECISION_MM / MM_PER_UNIT;

// An area in scene units as mm2 for a message: tenths, or two figures for
// the small profiles that would all read 0.0.
const mm2 = (a) =>
  a * 100 >= 1 ? (a * 100).toFixed(1) : (a * 100).toPrecision(2);

const regionArea = (r) =>
  polyArea(r.polygon) - r.holes.reduce((s, h) => s + polyArea(h), 0);

// A region narrower on average than the union's fuzzy value (1e-5, scene
// units: BooleanOp in occ_modify.cc) can't come through a fuse, and spoils
// the rest of it: a 62 nm lens where a line dips into a circle took a
// filament clip's whole join down to nothing.  Fusion offers such lenses as
// profiles; they hold no volume to speak of.
const SLIVER_WIDTH = 1e-5;
const perimeter = (poly) =>
  poly.reduce((s, p, k) => {
    const q = poly[(k + 1) % poly.length];
    return s + Math.hypot(q.x - p.x, q.y - p.y);
  }, 0);
export const isSliver = (r) =>
  (2 * regionArea(r)) /
    [r.polygon, ...r.holes].reduce((s, h) => s + perimeter(h), 0) <
  SLIVER_WIDTH;

// The centroid of what a region leaves once its holes are out, as Fusion
// measures a profile's: the outline's alone sat a plate's bore-side centroid
// 1.68 mm from Fusion's, past the match tolerance.
function regionCentroid(r) {
  const c = polyAreaCentroid(r.polygon);
  let a = polyArea(r.polygon);
  let x = a * c.x;
  let y = a * c.y;
  for (const h of r.holes) {
    const ha = polyArea(h);
    const hc = polyAreaCentroid(h);
    a -= ha;
    x -= ha * hc.x;
    y -= ha * hc.y;
  }
  return { x: x / a, y: y / a };
}

// The sketch region Fusion extruded: the one with the profile's area AND its
// centroid, nearest centroid first.  Centroid alone picked wrong: concentric
// rings (the medal's) all have theirs at the centre.  Area alone picked
// wrong too: the medal's hook band had no region, and the hole inside it was
// within 2% of its area, 1.2 mm off its centroid, so the hole was extruded
// as a solid disc and the failure surfaced two steps later at a fillet.
// `within` looks only among those sketch shapes (csgUtils.js#regionsAmong).
export function matchRegion(sketch, profile, stepName, within = null) {
  const regionsAt = (precision) =>
    within
      ? regionsAmong(sketch.shapes, within, 32, precision)
      : regionsWithShapes(sketch.shapes, 32, precision);
  // Measured on finely sampled regions: at the document's resolution a
  // small circle is so few segments that a 4 mm bore reads 3% small.
  const fine = regionsAt(MATCH_PRECISION_MM).filter(
    (r) => r.polygon.length >= 3,
  );
  if (!fine.length)
    throw new Error(`${stepName}: the sketch has no closed region`);
  const [fx, fy] = profile.centroid;
  const scored = fine.map((r) => {
    const c = regionCentroid(r);
    const area = regionArea(r);
    const length = [r.polygon, ...r.holes].reduce(
      (s, h) => s + perimeter(h),
      0,
    );
    return {
      r,
      area,
      off: Math.abs(area - profile.area) / profile.area,
      sampling: (length * MATCH_SAMPLING) / profile.area,
      d: Math.hypot(c.x - fx, c.y - fy),
    };
  });
  const reach = CENTROID_TOLERANCE * Math.sqrt(profile.area) + MATCH_SAMPLING;
  const fits = scored
    .filter((x) => x.off <= AREA_TOLERANCE + x.sampling && x.d <= reach)
    .sort((a, b) => a.d - b.d);
  if (!fits.length) {
    // Nothing PurpleCAD built from the sketch is Fusion's profile, so
    // whatever is extruded instead would be wrong.  Say how near it came.
    const near = scored.sort((a, b) => a.off - b.off)[0];
    throw new Error(
      `${stepName}: no sketch region matches Fusion's profile of ${mm2(profile.area)} mm2; the nearest in area is ${mm2(near.area)} mm2 with its centre ${(near.d * 10).toFixed(2)} mm away`,
    );
  }
  // The extrude takes the region as the document samples it, which is the
  // same region when bounded by the same shapes.
  const key = (r) => JSON.stringify(r.loopShapes);
  const want = regionCentroid(fits[0].r);
  const same = regionsAt(activePrecision())
    .filter((r) => r.polygon.length >= 3 && key(r) === key(fits[0].r))
    .map((r) => {
      const c = regionCentroid(r);
      return { r, d: Math.hypot(c.x - want.x, c.y - want.y) };
    })
    .sort((a, b) => a.d - b.d);
  if (!same.length)
    throw new Error(
      `${stepName}: the matching region has no counterpart at the document's resolution`,
    );
  return same[0].r;
}

// The shapes among `indices` with one of `faces` on both sides of their
// middle: lines, arcs and circles only, which is what has needed it.
export function shapesBetween(shapes, indices, faces) {
  const inFace = (x, y) =>
    faces.some(
      (f) =>
        polyContainsPoint(f.polygon, { x, y }) &&
        !f.holes.some((h) => polyContainsPoint(h, { x, y })),
    );
  const D = 1e-3;
  return new Set(
    indices.filter((i) => {
      const s = shapes[i];
      let x, y, nx, ny;
      if (s.type === "line") {
        const len = Math.hypot(s.x2 - s.x1, s.y2 - s.y1);
        [x, y] = [(s.x1 + s.x2) / 2, (s.y1 + s.y2) / 2];
        [nx, ny] = [(s.y1 - s.y2) / len, (s.x2 - s.x1) / len];
      } else if (s.type === "arc" || s.type === "circle") {
        let a = 0;
        if (s.type === "arc") {
          let end = s.endAngle;
          while (end < s.startAngle) end += 2 * Math.PI;
          a = (s.startAngle + end) / 2;
        }
        [nx, ny] = [Math.cos(a), Math.sin(a)];
        [x, y] = [s.cx + s.r * nx, s.cy + s.r * ny];
      } else return false;
      return inFace(x + D * nx, y + D * ny) && inFace(x - D * nx, y - D * ny);
    }),
  );
}
