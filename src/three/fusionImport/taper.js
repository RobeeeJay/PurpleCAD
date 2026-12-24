// A tapered Fusion extrude, built as you would by hand: a plain extrude, the
// Draft tool on the faces round it with the profile's plane as neutral, then
// the join or cut.  PurpleCAD's extrude has no taper of its own.

import * as THREE from "three";
import { useStore } from "../../store";
import { waitForSettled } from "../../api/settle.js";
import { withLivePolygons } from "../csgUtils.js";
import { activePrecision } from "../resolution.js";
import { polyContainsPoint } from "../sceneObjects/polygonUtil.js";
import { commitDraftRecipe } from "../cameraControls/draft.js";
import { localSelection } from "./bodyEdits.js";
import { finishBody } from "./sweeps.js";

// Off an edge to see what is beside it, in cm: well under any real feature,
// well over the solver's noise.
const BESIDE = 1e-5;

const within = ({ polygon, holes }, p) =>
  polyContainsPoint(polygon, p) && !holes.some((h) => polyContainsPoint(h, p));

// A point on each side face of the prism the regions make together, with the
// way out of the material there, both in the sketch's plane.  One for each
// straight edge and one for each exact curve; an edge with material on both
// sides, where two regions meet, makes no face.
export function sidePoints(regions) {
  const out = [];
  for (const r of regions) {
    const loops = [r.polygon, ...r.holes].map((points, i) => ({
      points,
      runs: (i ? r.curves?.holes?.[i - 1] : r.curves?.outer) ?? [],
    }));
    for (const { points, runs } of loops) {
      const n = points.length;
      const at = (i) => points[((i % n) + n) % n];
      const curved = new Set(
        runs.flatMap((c) =>
          Array.from({ length: c.count }, (_, k) => (c.start + k) % n),
        ),
      );
      const picks = points
        .map((p, i) => ({
          p: { x: (p.x + at(i + 1).x) / 2, y: (p.y + at(i + 1).y) / 2 },
          from: p,
          to: at(i + 1),
          i,
        }))
        .filter(({ i }) => !curved.has(i));
      // A curve's own point: the vertex nearest its middle lies on it, and
      // the chord between that vertex's neighbours runs along it there.
      for (const c of runs) {
        const m = c.start + Math.max(1, Math.floor(c.count / 2));
        picks.push({ p: at(m), from: at(m - 1), to: at(m + 1) });
      }
      for (const { p, from, to } of picks) {
        const len = Math.hypot(to.x - from.x, to.y - from.y);
        if (len < 1e-9) continue;
        const u = { x: (to.y - from.y) / len, y: (from.x - to.x) / len };
        const beside = [1, -1].filter((s) => {
          const q = { x: p.x + s * BESIDE * u.x, y: p.y + s * BESIDE * u.y };
          return !regions.some((x) => within(x, q));
        });
        if (beside.length === 1)
          out.push({ p, normal: { x: beside[0] * u.x, y: beside[0] * u.y } });
      }
    }
  }
  return out;
}

// Tapers the plain prism `id` and joins or cuts with it.  `def` is one of the
// prisms it was made from, for the sketch's frame and the start.
export async function taperBody(step, id, { def, regions, depth }, bodies) {
  await waitForSettled();
  const { position: o, rotation: r } = def;
  const turn = new THREE.Euler(r.x, r.y, r.z);
  const z0 = def.startOffset ?? 0;
  const point = (x, y, z) =>
    new THREE.Vector3(x, y, z).applyEuler(turn).add(o).toArray();
  const along = (x, y, z) =>
    new THREE.Vector3(x, y, z).applyEuler(turn).toArray();
  const items = useStore.getState().items;
  const item = items.find((i) => i.id === id);
  const { faces } = localSelection(item, {
    edges: [],
    faces: [
      { point: point(0, 0, z0), normal: along(0, 0, Math.sign(depth)) },
      ...sidePoints(regions).map(({ p, normal }) => ({
        point: point(p.x, p.y, z0 + depth / 2),
        normal: along(normal.x, normal.y, 0),
      })),
    ],
  });
  const [neutral, ...sides] = faces;
  const printPrecision = activePrecision();
  const done = await commitDraftRecipe(
    {
      item,
      source: withLivePolygons({ ...item }, items, printPrecision),
      neutral,
      faces: sides.map((x) => ({ ...x, onFace: true })),
      angleDeg: Math.abs(step.taperDeg),
      flip: step.taperDeg > 0,
    },
    items,
    printPrecision,
  );
  if (!done) throw new Error(`${step.name}: its sides couldn't be tapered`);
  return finishBody(step, id, bodies);
}
