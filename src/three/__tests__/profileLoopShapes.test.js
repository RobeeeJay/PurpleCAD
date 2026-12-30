// An extrusion re-derived from an edited sketch must take the same region it
// was made from.  Matching went by the click anchor, then centroid, then area
// against the stored (pre-edit) outline: concentric rings share an anchor and a
// centroid, and once grown a ring's old area can be nearer its neighbour's than
// its own -- in test-files/recalc-overload.pcad, growing Sketch 4's rings 20 %
// gave Extruded 5 the INNER ring twice (narrower, where it had grown).  A
// profile now records which sketch shapes bound it (loopShapes), matched
// first; older documents get it at load where the sketch still matches.
import { describe, it, expect, beforeAll } from "vitest";
import fs from "fs";
import { ensureOcc } from "../occ/init.js";
import { useStore } from "../../store";
import { recalculateTimeline } from "../regenerateOrchestrator.js";
import { regionsWithShapes } from "../sceneObjects/closedLoops.js";
import { extrudeWithLivePolygon, regionsAmong } from "../csgUtils.js";
import { polyArea, polyCentroid } from "../sceneObjects/polygonUtil.js";
import { backfillLoopShapes } from "../profileBackfill.js";

beforeAll(async () => {
  await ensureOcc();
}, 60000);

const ring = (r) =>
  [0, 1, 2].map((i) => ({ type: "circle", cx: 0, cy: 0, r: r[i] }));
const maxRadius = (poly) => Math.max(...poly.map((p) => Math.hypot(p.x, p.y)));

describe("re-finding a profile after its sketch is edited", () => {
  // The solver leaves shapes that share a centre a few 1e-9 apart.  Taken for a
  // real difference in distance, that rounding picked the ring: a lid's ridge
  // came out as the ring round it, and nothing said so.
  it.each([
    ["left", -1],
    ["right", 1],
  ])("tells concentric rings apart with the outer a hair %s", (_, way) => {
    const rect = (inset, by) => {
      const [x0, y0, x1, y1] = [inset + by, inset, 6 - inset + by, 4 - inset];
      const at = [
        [x0, y0],
        [x1, y0],
        [x1, y1],
        [x0, y1],
      ];
      return at.map(([x, y], k) => {
        const [x2, y2] = at[(k + 1) % 4];
        return { type: "line", x1: x, y1: y, x2, y2 };
      });
    };
    const corners = (lines) => lines.map((l) => ({ x: l.x1, y: l.y1 }));
    const shapes = [
      ...rect(0, way * 3e-7),
      ...rect(0.4, 0),
      ...rect(0.55, -way * 3e-7),
    ];
    const live = extrudeWithLivePolygon(
      {
        id: 122,
        type: "extrude",
        profile: {
          type: "sketchLoop",
          sketchId: 130,
          // Clicked off the rings' shared centre.
          profileCentroid: { x: 4.5, y: 3 },
          polygon2D: corners(rect(0.4, 0)),
          holes: [corners(rect(0.55, 0))],
        },
      },
      [{ id: 130, type: "sketch", shapes }],
      null,
    );
    expect(polyArea(live.profile.polygon2D)).toBeCloseTo(5.2 * 3.2, 4);
    expect(polyArea(live.profile.holes[0])).toBeCloseTo(4.9 * 2.9, 4);
  });

  it("keeps the outer of two concentric rings when they grow", () => {
    const before = ring([0.197, 0.401, 0.553]);
    const outer = regionsWithShapes(before, 32, null).find(
      (g) => g.holes.length === 1 && maxRadius(g.polygon) > 0.5,
    );
    expect(outer.loopShapes).toEqual({ outer: [2], holes: [[1]] });
    const sketch = {
      id: 4,
      type: "sketch",
      shapes: ring([0.236, 0.481, 0.664]),
    };
    const extrude = {
      id: 9,
      type: "extrude",
      profile: {
        type: "sketchLoop",
        sketchId: 4,
        profileCentroid: { x: 0, y: 0 },
        polygon2D: outer.polygon,
        holes: outer.holes,
        loopShapes: outer.loopShapes,
      },
    };
    const live = extrudeWithLivePolygon(extrude, [sketch], null);
    expect(maxRadius(live.profile.polygon2D)).toBeCloseTo(0.664, 2);
    // Without loopShapes the old area rule takes the inner ring.
    const { loopShapes, ...noShapes } = extrude.profile;
    const old = extrudeWithLivePolygon(
      { ...extrude, profile: noShapes },
      [sketch],
      null,
    );
    expect(maxRadius(old.profile.polygon2D)).toBeCloseTo(0.481, 2);
  });

  it("stamps an older document's profiles at load, only where the sketch still matches", () => {
    const shapes = ring([0.197, 0.401, 0.553]);
    const outer = regionsWithShapes(shapes, 32, null).find(
      (g) => g.holes.length === 1 && maxRadius(g.polygon) > 0.5,
    );
    const profile = {
      type: "sketchLoop",
      sketchId: 4,
      polygon2D: outer.polygon,
      holes: outer.holes,
    };
    const history = (sketchShapes) => [
      {
        id: 1,
        instruction: {
          type: "create",
          item: { id: 4, type: "sketch", shapes: sketchShapes },
        },
      },
      {
        id: 2,
        instruction: {
          type: "create",
          item: { id: 9, type: "extrude", profile },
        },
      },
    ];
    const stamped = backfillLoopShapes(history(shapes));
    expect(stamped[1].instruction.item.profile.loopShapes).toEqual({
      outer: [2],
      holes: [[1]],
    });
    // A sketch already edited away from the outline: no guess.
    const edited = backfillLoopShapes(history(ring([0.3, 0.6, 0.9])));
    expect(edited[1].instruction.item.profile.loopShapes).toBeUndefined();
  });

  it("recalc-overload.pcad: Extruded 5 grows with its rings", async () => {
    useStore
      .getState()
      .loadDocument(
        JSON.parse(fs.readFileSync("test-files/recalc-overload.pcad", "utf8")),
      );
    const defs = () =>
      useStore.getState().items.find((i) => i.id === 5).regenerator.extrudeDefs;
    useStore.getState().restoreToHistory(5);
    await recalculateTimeline();
    // Each boss's two rings, by the circles bounding them (prism order aside).
    expect(
      defs()
        .map((d) => JSON.stringify(d.profile.loopShapes))
        .sort(),
    ).toEqual(
      [
        { outer: [1], holes: [[0]] },
        { outer: [2], holes: [[1]] },
        { outer: [4], holes: [[3]] },
        { outer: [5], holes: [[4]] },
      ]
        .map((x) => JSON.stringify(x))
        .sort(),
    );
    const extent = () => {
      const p = useStore.getState().items.find((i) => i.id === 5)
        .geometryData.positions;
      let mn = Infinity;
      let mx = -Infinity;
      for (let i = 0; i < p.length; i += 3) {
        mn = Math.min(mn, p[i]);
        mx = Math.max(mx, p[i]);
      }
      return mx - mn;
    };
    const before = extent();
    for (let i = 0; i < 6; i++) {
      const s = useStore.getState().items.find((it) => it.id === 4).shapes[i];
      useStore.getState().updateSketchShape(4, i, { ...s, r: s.r * 1.2 });
    }
    await recalculateTimeline();
    // Each boss's outer ring (0.553) is 20 % bigger on its far side.
    expect(extent() - before, `extent ${before} -> ${extent()}`).toBeCloseTo(
      2 * 0.553 * 0.2,
      2,
    );
  }, 300000);
});

// A Fusion loft can take several adjacent regions as one section.  A sketch
// with more cycles than the region finder will list (closedLoops.js
// #MAX_ENUMERATED_CYCLES) offers only its smallest regions, so such a section
// is no region of it at all.  Among just the shapes that bound its pieces it
// is one (regionsAmong), and the profile records those shapes (withinShapes)
// so a rebuild looks there again rather than taking the piece its anchor
// lands in: the Glow Worm holder's back loft section, 5 profiles in a sketch
// of 31 shapes, was refused at the import before this.
describe("a profile that is several regions of a dense sketch", () => {
  // A 3 x 3 grid of unit squares: 213 simple cycles, past the limit.
  const grid = (x2 = 2) =>
    [0, 1, 2, 3].flatMap((k) => [
      { type: "line", x1: 0, y1: k, x2: 3, y2: k },
      {
        type: "line",
        x1: k === 2 ? x2 : k,
        y1: 0,
        x2: k === 2 ? x2 : k,
        y2: 3,
      },
    ]);
  // The lines y = 0 and 1 and x = 0, 1 and 2: the two bottom-left squares.
  const within = [0, 1, 2, 3, 5];
  const area = (poly) => Math.abs(polyArea(poly));
  const domino = () =>
    regionsAmong(grid(), within, 32, null).find(
      (r) => Math.abs(area(r.polygon) - 2) < 1e-9,
    );
  const extrudeOf = (profile) => ({ id: 9, type: "extrude", profile });
  const profileOf = (r) => ({
    type: "sketchLoop",
    sketchId: 4,
    profileCentroid: polyCentroid(r.polygon),
    polygon2D: r.polygon,
    holes: [],
    loopShapes: r.loopShapes,
    withinShapes: within,
  });

  it("is no region of the whole sketch, but is one among the shapes bounding it", () => {
    const whole = regionsWithShapes(grid(), 32, null).map((r) =>
      area(r.polygon),
    );
    expect(whole, `region areas of the grid: ${whole}`).not.toContain(2);
    const r = domino();
    expect(r, "two squares among their bounding lines").toBeTruthy();
    // Numbered as in the whole sketch: y = 0, x = 0, y = 1, x = 2.
    expect(r.loopShapes).toEqual({ outer: [0, 1, 2, 5], holes: [] });
  });

  it("is found again on a rebuild, and follows its lines when they move", () => {
    const profile = profileOf(domino());
    const sketch = { id: 4, type: "sketch", shapes: grid() };
    const live = extrudeWithLivePolygon(extrudeOf(profile), [sketch], null);
    expect(area(live.profile.polygon2D)).toBeCloseTo(2, 9);
    // Without them the rebuild takes one square, where its anchor lies.
    const { withinShapes, ...plain } = profile;
    const piece = extrudeWithLivePolygon(extrudeOf(plain), [sketch], null);
    expect(area(piece.profile.polygon2D)).toBeCloseTo(1, 9);
    // The line x = 2 moved to 2.5 widens the section with it.
    const moved = { ...sketch, shapes: grid(2.5) };
    const wider = extrudeWithLivePolygon(extrudeOf(profile), [moved], null);
    expect(area(wider.profile.polygon2D)).toBeCloseTo(2.5, 9);
  });

  it("is looked for in the whole sketch once a recorded shape is gone", () => {
    const profile = { ...profileOf(domino()), withinShapes: [0, 1, 2, 3, 99] };
    const sketch = { id: 4, type: "sketch", shapes: grid() };
    expect(regionsAmong(sketch.shapes, profile.withinShapes, 32, null)).toBe(
      null,
    );
    const live = extrudeWithLivePolygon(extrudeOf(profile), [sketch], null);
    expect(area(live.profile.polygon2D)).toBeCloseTo(1, 9);
  });
});
