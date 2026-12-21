// Regression: applying a horizontal/vertical constraint to a line snaps that
// line's endpoints, so any geometry coincident to it must be dragged along.
// Previously applySketchHVConstraint only rewrote the line and left connected
// shapes detached; it now propagates through the constraint solver.

import { describe, it, expect, vi } from "vitest";
import { create } from "zustand";

// The real store builds the whole app store at import time (not node-safe) and
// is only pulled in transitively via geometryParams; stub it so the slice +
// solver evaluate in isolation. These tests use coincident + H/V only (no
// distance), so resolveConstraintDistance / variables are never read.
vi.mock("../../store.js", () => ({
  useStore: { getState: () => ({ variables: [] }) },
}));

import { createSketchSlice } from "../sketchSlice.js";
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

const L = (x1, y1, x2, y2) => ({ type: "line", x1, y1, x2, y2 });

describe("applySketchHVConstraint propagates to linked geometry", () => {
  it("making a line horizontal drags its coincident neighbour's endpoint along", () => {
    const sketch = {
      id: 1,
      type: "sketch",
      shapes: [L(0, 0, 10, 1), L(10, 1, 10, 5)], // line0 tilted; line1 joins at (10,1)
      constraints: [
        {
          type: "coincident",
          shapeAIdx: 0,
          pointA: "end",
          shapeBIdx: 1,
          pointB: "start",
        },
      ],
    };
    const store = makeStore([sketch]);
    store.getState().applySketchHVConstraint(1, 0, "horizontal");

    const out = store.getState().items.find((i) => i.id === 1);
    const l0 = out.shapes[0];
    const l1 = out.shapes[1];
    // line0 is now horizontal
    expect(l0.y1).toBeCloseTo(l0.y2);
    // the coincident endpoint of line1 followed line0's end
    expect(l1.x1).toBeCloseTo(l0.x2);
    expect(l1.y1).toBeCloseTo(l0.y2);
  });

  it("making a line vertical drags its coincident neighbour along", () => {
    const sketch = {
      id: 1,
      type: "sketch",
      shapes: [L(0, 0, 1, 6), L(1, 6, 6, 6)], // line0 near-vertical; line1 joins at (1,6)
      constraints: [
        {
          type: "coincident",
          shapeAIdx: 0,
          pointA: "end",
          shapeBIdx: 1,
          pointB: "start",
        },
      ],
    };
    const store = makeStore([sketch]);
    store.getState().applySketchHVConstraint(1, 0, "vertical");

    const out = store.getState().items.find((i) => i.id === 1);
    const l0 = out.shapes[0];
    const l1 = out.shapes[1];
    expect(l0.x1).toBeCloseTo(l0.x2); // vertical
    expect(l1.x1).toBeCloseTo(l0.x2); // neighbour followed
    expect(l1.y1).toBeCloseTo(l0.y2);
  });

  // The first try moves only the picked line, everything else pinned.  On a
  // side a hair off level (a released projection of a mesh edge), that try
  // levelled it between its pinned neighbours and was taken as solved with
  // the residual under 1e-3: the side 1.3e-4 off level, both its corners
  // 1.3e-4 open, and no region to extrude, since regions join points within
  // 1e-4.  A pinned try now counts only when it solves the sketch exactly.
  const tiltedOutline = (tilt) => {
    const coin = (a, pa, b, pb) => ({
      type: "coincident",
      shapeAIdx: a,
      pointA: pa,
      shapeBIdx: b,
      pointB: pb,
    });
    return {
      id: 1,
      type: "sketch",
      shapes: [
        L(0, 0, 10, 0),
        L(10, 0, 10, 5 + tilt),
        L(10, 5 + tilt, 0, 5),
        L(0, 5, 0, 0),
      ],
      constraints: [
        coin(0, "end", 1, "start"),
        coin(1, "end", 2, "start"),
        coin(2, "end", 3, "start"),
        coin(3, "end", 0, "start"),
      ],
    };
  };
  const cornerGaps = (shapes) =>
    shapes.map((a, i) => {
      const b = shapes[(i + 1) % shapes.length];
      return Math.hypot(a.x2 - b.x1, a.y2 - b.y1);
    });

  it("levels a side a hair off level and keeps the outline closed", () => {
    const store = makeStore([tiltedOutline(4e-4)]);
    store.getState().applySketchHVConstraint(1, 2, "horizontal");
    const out = store.getState().items[0].shapes;
    expect(Math.abs(out[2].y2 - out[2].y1), "the side's rise").toBeLessThan(
      1e-6,
    );
    expect(
      Math.max(...cornerGaps(out)),
      `corner gaps ${cornerGaps(out)}`,
    ).toBeLessThan(1e-6);
    expect(findClosedLoopsWithShapes(out)).toHaveLength(1);
  });

  it("makes a side a hair off parallel parallel and keeps the outline closed", () => {
    const store = makeStore([tiltedOutline(4e-4)]);
    store.getState().applySketchPairConstraint(1, 2, 0, "parallel");
    const out = store.getState().items[0].shapes;
    expect(
      Math.max(...cornerGaps(out)),
      `corner gaps ${cornerGaps(out)}`,
    ).toBeLessThan(1e-6);
    expect(findClosedLoopsWithShapes(out)).toHaveLength(1);
  });
});
