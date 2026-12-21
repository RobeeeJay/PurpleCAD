// Release projection can keep what made the projected geometry a shape: its
// lines level or upright, its ends joined.  Without those, the freed lines
// drift apart at the first drag and the region they bounded can no longer be
// extruded.  Projected edges are float copies of a body's edges, so "level"
// and "joined" are judged to a tolerance and then solved to hold exactly.

import { describe, it, expect, vi } from "vitest";
import { create } from "zustand";

vi.mock("../../store.js", () => ({
  useStore: { getState: () => ({ variables: [] }) },
}));

import { createSketchSlice } from "../sketchSlice.js";
import * as db from "../db.js";
import { loadSnapSettings, saveSnapSettings } from "../internals.js";
import { findClosedLoopsWithShapes } from "../../three/sceneObjects/closedLoops.js";

const makeStore = (items) =>
  create((set) => ({
    items,
    history: [],
    activeHistoryId: null,
    undoStack: [],
    redoStack: [],
    ...createSketchSlice(set),
  }));

const P = (key) => ({ projection: { sourceId: 9, edgeKey: key, key } });
const L = (x1, y1, x2, y2, key = "p") => ({
  type: "line",
  x1,
  y1,
  x2,
  y2,
  ...P(key),
});

// A projected 10 x 4 rectangle as a body's float edges arrive: each side a
// few 1e-9 of its length off its axis, and each corner's ends 2e-5 apart.
const projectedRect = () => [
  L(0, 0, 10, 3e-8),
  L(10 + 2e-5, 0, 10 + 2e-5 + 1e-8, 4),
  L(10, 4 + 2e-5, 0, 4 + 2e-5 + 2e-8),
  L(-1e-5, 4, -1e-5, 1e-5),
];

const sketchOf = (shapes, constraints = []) => ({
  id: 1,
  type: "sketch",
  shapes,
  constraints,
});

const released = (store) => store.getState().items.find((i) => i.id === 1);

describe("releasing a projection", () => {
  it("holds a projected rectangle's sides level and upright and its corners joined", () => {
    const store = makeStore([sketchOf(projectedRect())]);
    store.getState().releaseProjection(1, null, { hv: true, coincident: true });
    const out = released(store);

    expect(out.shapes.some((s) => s.projection)).toBe(false);
    const kinds = out.constraints.map((c) =>
      c.type === "coincident"
        ? `${c.shapeAIdx}.${c.pointA}-${c.shapeBIdx}.${c.pointB}`
        : `${c.type} ${c.shapeIdx}`,
    );
    expect(kinds.sort()).toEqual(
      [
        "horizontal 0",
        "vertical 1",
        "horizontal 2",
        "vertical 3",
        "0.start-3.end",
        "0.end-1.start",
        "1.end-2.start",
        "2.end-3.start",
      ].sort(),
    );

    // Solved in: the gaps and tilts are gone, not just recorded.
    const [a, b, c, d] = out.shapes;
    const gaps = [
      Math.hypot(a.x2 - b.x1, a.y2 - b.y1),
      Math.hypot(b.x2 - c.x1, b.y2 - c.y1),
      Math.hypot(c.x2 - d.x1, c.y2 - d.y1),
      Math.hypot(d.x2 - a.x1, d.y2 - a.y1),
    ];
    expect(Math.max(...gaps), `corner gaps ${gaps}`).toBeLessThan(1e-7);
    const tilts = [a.y2 - a.y1, b.x2 - b.x1, c.y2 - c.y1, d.x2 - d.x1];
    expect(Math.max(...tilts.map(Math.abs)), `tilts ${tilts}`).toBeLessThan(
      1e-7,
    );
    expect(findClosedLoopsWithShapes(out.shapes).length).toBe(1);
  });

  it("joins an arc's ends to the lines it meets", () => {
    // A slot's end: a half circle between two level lines.
    const arc = {
      type: "arc",
      cx: 10,
      cy: 1,
      r: 1,
      startAngle: -Math.PI / 2,
      endAngle: Math.PI / 2,
      ...P("p"),
    };
    const store = makeStore([
      sketchOf([L(0, 0, 10, 0), arc, L(10, 2, 0, 2), L(0, 2, 0, 0)]),
    ]);
    store.getState().releaseProjection(1, null, { coincident: true });
    const joins = released(store)
      .constraints.filter((c) => c.shapeAIdx === 1 || c.shapeBIdx === 1)
      .map((c) =>
        c.shapeAIdx === 1
          ? `${c.pointA}-${c.shapeBIdx}`
          : `${c.pointB}-${c.shapeAIdx}`,
      );
    expect(joins.sort()).toEqual(["end-2", "start-0"]);
  });

  it("leaves a slanted line free and ends that only come near each other apart", () => {
    const store = makeStore([
      sketchOf([L(0, 0, 10, 1e-3), L(10 + 1e-3, 0, 10 + 1e-3, 4)]),
    ]);
    store.getState().releaseProjection(1, null, { hv: true, coincident: true });
    const out = released(store);
    // The first line rises 1e-4 of its length: a slope, not an axis line.
    // Its end is 1.4e-3 from the second's start, too far to be one point.
    expect(out.constraints).toEqual([{ type: "vertical", shapeIdx: 1 }]);
  });

  it("adds no constraint the sketch already has", () => {
    const join = {
      type: "coincident",
      shapeAIdx: 1,
      pointA: "start",
      shapeBIdx: 0,
      pointB: "end",
    };
    const store = makeStore([
      sketchOf(
        [L(0, 0, 10, 0), L(10, 0, 10, 4)],
        [join, { type: "vertical", shapeIdx: 1 }],
      ),
    ]);
    store.getState().releaseProjection(1, null, { hv: true, coincident: true });
    expect(released(store).constraints).toEqual([
      join,
      { type: "vertical", shapeIdx: 1 },
      { type: "horizontal", shapeIdx: 0 },
    ]);
  });

  it("constrains only the projection released, and nothing when not asked", () => {
    const shapes = [L(0, 0, 10, 0, "a"), L(10, 0, 10, 4, "b")];
    const store = makeStore([sketchOf(shapes)]);
    store.getState().releaseProjection(1, "b", { hv: true, coincident: true });
    let out = released(store);
    // The end it meets is still projected, so there is nothing to join to.
    expect(out.shapes[0].projection.key).toBe("a");
    expect(out.constraints).toEqual([{ type: "vertical", shapeIdx: 1 }]);

    const plain = makeStore([sketchOf(projectedRect())]);
    plain.getState().releaseProjection(1);
    out = released(plain);
    expect(out.shapes.some((s) => s.projection)).toBe(false);
    expect(out.constraints).toEqual([]);
  });
});

describe("the release settings", () => {
  it("are on by default, including on a profile saved before them, and stay off once turned off", () => {
    db.settingRemove("snap");
    expect(loadSnapSettings().releaseAddsAxis).toBe(true);
    db.settingSet("snap", JSON.stringify({ resolutionMm: 0.1 }));
    expect(loadSnapSettings().releaseAddsJoins).toBe(true);
    saveSnapSettings({ ...loadSnapSettings(), releaseAddsJoins: false });
    expect(loadSnapSettings().releaseAddsJoins).toBe(false);
    expect(loadSnapSettings().releaseAddsAxis).toBe(true);
    db.settingRemove("snap");
  });
});
