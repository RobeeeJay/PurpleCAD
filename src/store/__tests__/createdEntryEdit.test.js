// The timeline Edit of a step that makes bodies -- a pattern or mirror, a
// Boolean, a plane-cut Split, a Plane, a generative design.  It opens its dialog on the step
// before, and Update rewrites the step in place: same step, same body ids,
// later steps rebuilt, and a Boolean's or Split's hidden inputs swapped for
// the ones it uses now.

import { describe, it, expect } from "vitest";
import { create } from "zustand";
import { replayUpTo } from "../internals.js";
import { createHistorySlice } from "../historySlice.js";
import { createUiConstructToolsSlice } from "../uiConstructToolsSlice.js";
import { createStressSlice } from "../stressSlice.js";

const body = (id, extra = {}) => ({
  id,
  type: "csg",
  name: `Body ${id}`,
  children: [],
  parentId: null,
  position: { x: id, y: 0, z: 0 },
  rotation: { x: 0, y: 0, z: 0 },
  scale: { x: 1, y: 1, z: 1 },
  geometryData: { positions: [0, 0, 0], normals: null, indices: [0] },
  ...extra,
});
const step = (id, instruction, hiddenIds = []) => ({
  id,
  label: id,
  instruction,
  hiddenIds,
});
const created = (id, item, hiddenIds) =>
  step(id, { type: "create", item }, hiddenIds);

const circular = {
  kind: "pattern3d",
  patternType: "circular",
  sourceId: 1,
  axisOrigin: { x: 0, y: 0, z: 0 },
  axisDir: { x: 0, y: 1, z: 0 },
  count: 4,
  angleRad: 2 * Math.PI,
  axialOffset: 0,
  regeneratedAt: 0.05,
};

const makeStore = (history, activeHistoryId = null) =>
  create((set, get) => ({
    items: replayUpTo(
      history,
      activeHistoryId == null
        ? history.length - 1
        : history.findIndex((h) => h.id === activeHistoryId),
    ),
    history,
    activeHistoryId,
    selectedId: null,
    selectedIds: [],
    undoStack: [],
    redoStack: [],
    ...createHistorySlice(set),
    ...createUiConstructToolsSlice(set, get),
    ...createStressSlice(set, get),
  }));

const scene = step("h0", { type: "scene_created" });

describe("a pattern's timeline Edit", () => {
  const history = () => [
    scene,
    created("h1", body(1)),
    created("h2", body(2, { name: "My ring", regenerator: { ...circular } })),
    step("h3", {
      type: "transform",
      itemId: 2,
      position: { x: 5, y: 0, z: 0 },
    }),
  ];

  it("opens on the step before it, seeded with the step's recipe", () => {
    const store = makeStore(history());
    store.getState().beginPatternEdit("h2");
    const s = store.getState();
    // The view shows what the pattern was made from, not the pattern.
    expect(s.activeHistoryId).toBe("h1");
    expect(s.items.map((i) => i.id)).toEqual([1]);
    expect(s.pattern3dTool).toMatchObject({
      editEntryId: "h2",
      patternType: "circular",
      sourceId: 1,
      axis: { origin: circular.axisOrigin, dir: circular.axisDir },
      recipe: { count: 4 },
    });
  });

  it("rewrites that step in place and lands on it, rebuilding the steps after", () => {
    const store = makeStore(history());
    store.getState().beginPatternEdit("h2");
    store.getState().updateCreatedEntry("h2", {
      item: {
        regenerator: { ...circular, count: 6 },
        position: { x: 0, y: 0, z: 0 },
      },
    });
    const s = store.getState();
    expect(s.history.map((h) => h.id)).toEqual(["h0", "h1", "h2", "h3"]);
    expect(s.activeHistoryId).toBe("h2");
    const ring = s.history[2].instruction.item;
    expect(ring.regenerator.count).toBe(6);
    // Its id and its rename survive, so the move after it still applies.
    expect(ring.id).toBe(2);
    expect(ring.name).toBe("My ring");
    expect(s.history[3].dirty, "the move after the edited step").toBe(true);
    expect(s.history[2].dirty, "the edited step's payload is fresh").toBe(
      undefined,
    );
  });

  // Cancel restores the view the Edit button was pressed from: the step,
  // or the tip when the step is the last one.
  it("puts the user back on the step when cancelled", () => {
    const store = makeStore(history(), "h2");
    store.getState().beginPatternEdit("h2");
    store.getState().cancelPattern3d();
    expect(store.getState().activeHistoryId).toBe("h2");
    expect(store.getState().pattern3dTool).toBe(null);

    const tip = makeStore(history().slice(0, 3));
    tip.getState().beginPatternEdit("h2");
    expect(tip.getState().activeHistoryId).toBe("h1");
    tip.getState().cancelPattern3d();
    expect(tip.getState().activeHistoryId).toBe(null);
  });

  it("opens a mirror step in the mirror dialog with its object selected", () => {
    const store = makeStore([
      scene,
      created("h1", body(1)),
      created("h2", body(2, { type: "plane", geometryData: undefined })),
      created(
        "h3",
        body(3, {
          regenerator: {
            kind: "pattern3d",
            patternType: "mirror",
            sourceId: 1,
            planeId: 2,
          },
        }),
      ),
    ]);
    store.getState().beginPatternEdit("h3");
    const s = store.getState();
    expect(s.mirror3dTool).toEqual({
      editEntryId: "h3",
      objectIds: [1],
      planeId: 2,
    });
    expect(s.selectedIds).toEqual([1]);
    expect(s.pattern3dTool ?? null).toBe(null);
  });
});

describe("a Boolean's timeline Edit", () => {
  // Bodies 1-3, and a union of 1 and 2 that hides both from its step on.
  // Body 4 was hidden by the user before the union and must stay hidden.
  const history = () => [
    scene,
    created("h1", body(1)),
    created("h2", body(2)),
    created("h3", body(3)),
    created("h4", body(4), [4]),
    created(
      "h5",
      body(5, {
        name: "Body 1",
        regenerator: { kind: "boolean", op: "union", inputIds: [1, 2] },
      }),
      [4, 1, 2],
    ),
    step(
      "h6",
      { type: "transform", itemId: 5, position: { x: 0, y: 0, z: 0 } },
      [4, 1, 2],
    ),
  ];

  it("opens with its operation and its inputs selected, target first", () => {
    const store = makeStore(history());
    store.getState().beginBooleanEdit("h5");
    const s = store.getState();
    expect(s.activeHistoryId).toBe("h4");
    expect(s.booleanTool).toEqual({
      operation: "union",
      editEntryId: "h5",
      inputIds: [1, 2],
    });
    expect(s.selectedIds).toEqual([1, 2]);
  });

  it("brings back an input it no longer uses and hides the new one", () => {
    const store = makeStore(history());
    store.getState().updateCreatedEntry("h5", {
      item: {
        regenerator: { kind: "boolean", op: "difference", inputIds: [1, 3] },
      },
      consumes: [1, 3],
      consumed: [1, 2],
    });
    const s = store.getState();
    for (const id of ["h5", "h6"]) {
      const hidden = s.history.find((h) => h.id === id).hiddenIds;
      expect([...hidden].sort(), `hidden at ${id}`).toEqual([1, 3, 4]);
    }
    expect(s.history.find((h) => h.id === "h4").hiddenIds).toEqual([4]);
  });
});

describe("a Split's timeline Edit", () => {
  const piece = (id, side) =>
    body(id, {
      name: `Body 1 (${side === "a" ? 1 : 2})`,
      regenerator: {
        kind: "split",
        sourceId: 1,
        plane: {
          position: { x: 0, y: 0, z: 0 },
          rotation: { x: 0, y: 0, z: 0 },
        },
        side,
      },
    });
  const history = () => [
    scene,
    created("h1", body(1)),
    created("h2", body(2)),
    step(
      "h3",
      {
        type: "createGroup",
        items: [piece(3, "a"), piece(4, "b")],
        splitFrom: 1,
      },
      [1],
    ),
  ];

  it("opens with its object and cut", () => {
    const store = makeStore(history());
    store.getState().beginSplitEdit("h3");
    expect(store.getState().splitTool).toMatchObject({
      editEntryId: "h3",
      objectId: 1,
      objectName: "Body 1",
      cutFrame: { position: { x: 0, y: 0, z: 0 } },
      consumed: [1],
    });
  });

  it("re-cuts both pieces in place, keeping their ids", () => {
    const store = makeStore(history());
    const plane = {
      position: { x: 0, y: 2, z: 0 },
      rotation: { x: 0, y: 0, z: 0 },
    };
    store.getState().updateCreatedEntry("h3", {
      items: [
        {
          name: "Body 2 (1)",
          regenerator: { ...piece(3, "a").regenerator, sourceId: 2, plane },
        },
        {
          name: "Body 2 (2)",
          regenerator: { ...piece(4, "b").regenerator, sourceId: 2, plane },
        },
      ],
      splitFrom: 2,
      consumes: [2],
      consumed: [1],
    });
    const s = store.getState();
    const inst = s.history[3].instruction;
    expect(inst.items.map((i) => i.id)).toEqual([3, 4]);
    expect(inst.items.map((i) => i.regenerator.sourceId)).toEqual([2, 2]);
    expect(inst.splitFrom).toBe(2);
    // Body 1 is back from this step on, body 2 cut and hidden.
    expect(s.history[3].hiddenIds).toEqual([2]);
  });
});

describe("a Plane's timeline Edit", () => {
  const frame = {
    position: { x: 0, y: 3, z: 0 },
    rotation: { x: -Math.PI / 2, y: 0, z: 0 },
  };
  const plane = (extra) =>
    body(2, {
      type: "plane",
      geometryData: undefined,
      ...frame,
      ...extra,
    });

  it("reopens the base and adjustments the plane was made from", () => {
    const base = {
      position: { x: 0, y: 0, z: 0 },
      rotation: { x: -Math.PI / 2, y: 0, z: 0 },
    };
    const store = makeStore([
      scene,
      created("h1", body(1)),
      created(
        "h2",
        plane({
          planeInputs: { base, rot: { x: 10, y: 0, z: 0 }, offset: 30 },
        }),
      ),
    ]);
    store.getState().beginPlaneEdit("h2");
    expect(store.getState().planeTool).toEqual({
      base,
      rot: { x: 10, y: 0, z: 0 },
      offset: 30,
      editEntryId: "h2",
    });
  });

  // A plane made before its inputs were kept starts from where it is.
  it("starts an older plane from its own frame", () => {
    const store = makeStore([
      scene,
      created("h1", body(1)),
      created("h2", plane()),
    ]);
    store.getState().beginPlaneEdit("h2");
    expect(store.getState().planeTool).toEqual({
      base: frame,
      rot: { x: 0, y: 0, z: 0 },
      offset: 0,
      editEntryId: "h2",
    });
  });

  // Picking 3 points or a face restarts the tool with the new base; during
  // an Edit that must still be the Edit, or Update would add a new plane.
  it("stays an Edit when a new base is picked", () => {
    const store = makeStore([
      scene,
      created("h1", body(1)),
      created("h2", plane()),
    ]);
    store.getState().beginPlaneEdit("h2");
    store.getState().startPlaneTool(frame);
    expect(store.getState().planeTool.editEntryId).toBe("h2");
    store.getState().cancelPlaneTool();
    store.getState().startPlaneTool(frame);
    expect(store.getState().planeTool.editEntryId).toBe(undefined);
  });
});

describe("a generative design's timeline Edit", () => {
  const params = {
    material: "PLA",
    forceN: 500,
    direction: [0, 0, -1],
    resolution: 28,
    volumeFraction: 0.4,
    iterations: 25,
  };
  const ran = {
    sourceId: 1,
    fixtures: [1, 2, 3],
    loadFaces: [4, 5, 6],
    params,
  };
  // Bodies 1 and 2, and body 3 carved from body 1, which it hides.
  const history = () => [
    scene,
    created("h1", body(1)),
    created("h2", body(2)),
    created(
      "h3",
      body(3, { name: "Body 1 optimised", optimisedFrom: ran }),
      [1],
    ),
  ];
  const result = (n) => ({
    positions: Array.from({ length: n * 9 }, (_, k) => k),
    indices: Array.from({ length: n * 3 }, (_, k) => k),
    keptElements: 4,
    designElements: 10,
  });

  it("opens on the step before it with the faces and settings it ran with", () => {
    const store = makeStore(history());
    store.getState().beginOptimiseEdit("h3");
    const s = store.getState();
    // Body 1 is a body again there, to be re-run or re-picked.
    expect(s.activeHistoryId).toBe("h2");
    expect(s.optimiseTool).toEqual({
      phase: "fixtures",
      itemId: 1,
      fixtures: ran.fixtures,
      loadFaces: ran.loadFaces,
      params,
      editEntryId: "h3",
    });
  });

  it("replaces the step's body in place with the new run", () => {
    const store = makeStore(history());
    store.getState().beginOptimiseEdit("h3");
    store.getState().setOptimiseParams({ volumeFraction: 0.25 });
    useResult(store, result(5));
    store.getState().applyOptimisation();
    const s = store.getState();
    expect(s.history.map((h) => h.id)).toEqual(["h0", "h1", "h2", "h3"]);
    const item = s.history[3].instruction.item;
    expect(item.id).toBe(3);
    expect(item.name).toBe("Body 1 optimised");
    expect(item.geometryData.positions.length).toBe(45);
    expect(item.optimisedFrom.params.volumeFraction).toBe(0.25);
    expect(s.optimiseTool).toBe(null);
    expect(s.history[3].hiddenIds).toEqual([1]);
  });

  // Picking a face on another body starts the load case on that body: the
  // step now carves it, so it is the one hidden, and the old one is back.
  it("hides the new source and brings back the old one", () => {
    const store = makeStore(history());
    store.getState().beginOptimiseEdit("h3");
    store
      .getState()
      .setOptimiseFaceSelection({ itemId: 2, faceTris: [7, 8, 9] });
    useResult(store, result(2));
    store.getState().applyOptimisation();
    const step = store.getState().history[3];
    expect(step.hiddenIds).toEqual([2]);
    expect(step.instruction.item.optimisedFrom.sourceId).toBe(2);
    expect(step.instruction.item.name).toBe("Body 2 optimised");
  });

  // The step is the last one, so "back on it" is the tip.
  it("puts the user back on the step when closed", () => {
    const store = makeStore(history());
    store.getState().beginOptimiseEdit("h3");
    store.getState().cancelOptimiseTool();
    expect(store.getState().activeHistoryId).toBe(null);
    expect(store.getState().optimiseTool).toBe(null);
    expect(store.getState().history[3].instruction.item.optimisedFrom).toBe(
      ran,
    );
  });
});

// A finished run, as runOptimisation leaves it.
function useResult(store, r) {
  store.setState({ optimiseResult: r });
}
