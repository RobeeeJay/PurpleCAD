// Which steps a change reaches.  Each case is a timeline a user could have
// built, with the steps that must rebuild and, as much the point, the ones
// that must not: rebuilding a chamfer on another body was the cost of the old
// "every step after the edit" rule, and skipping one that builds on the edit
// leaves it showing the geometry from before it.
import { describe, it, expect } from "vitest";
import { entryReads, entryWrites, reachedEntries } from "../timelineDeps.js";

const step = (id, instruction) => ({ id, label: `step ${id}`, instruction });
const sketch = (id, extra = {}) => ({
  type: "create",
  item: { id, type: "sketch", parentId: null, shapes: [], ...extra },
});
const extrude = (id, sketchId) => ({
  type: "create",
  item: { id, type: "extrude", profile: { sketchId } },
});
const chamfer = (itemId, source) => ({
  type: "modify",
  itemId,
  patches: { regenerator: { kind: "chamfer", source, amount: 1 } },
});
const union = (id, inputIds) => ({
  type: "create",
  item: { id, type: "csg", regenerator: { kind: "boolean", inputIds } },
});

// Two bodies built apart and joined at the end: sketch 1 -> extrude 2 ->
// chamfer; sketch 3 -> extrude 4 -> chamfer; union 7 of 2 and 4.
const twoBodies = () => [
  step(10, { type: "scene_created" }),
  step(11, sketch(1)),
  step(12, extrude(2, 1)),
  step(13, sketch(3)),
  step(14, extrude(4, 3)),
  step(15, chamfer(2, { id: 2, type: "extrude", profile: { sketchId: 1 } })),
  step(16, chamfer(4, { id: 4, type: "extrude", profile: { sketchId: 3 } })),
  step(17, union(7, [2, 4])),
];
const rewrite = (history, idx) =>
  history.map((e, i) =>
    i === idx ? { ...e, instruction: { ...e.instruction } } : e,
  );
const sorted = (set) => [...set].sort((a, b) => a - b);

describe("what a step reads and writes", () => {
  it("reads the bodies it names, at any depth, and the body it changes", () => {
    const inst = chamfer(5, {
      id: 5,
      type: "csg",
      regenerator: { kind: "boolean", inputIds: [2, 3] },
    });
    expect(sorted(entryReads(inst))).toEqual([2, 3, 5]);
    expect(entryWrites(inst)).toEqual([5]);
  });

  it("does not read its own id, its folder, its sketch's host or a sketch's shapes", () => {
    const inst = sketch(8, {
      parentId: 40,
      hostSolidId: 2,
      shapes: [{ type: "line", projection: { sourceId: 4 } }],
    });
    expect(sorted(entryReads(inst))).toEqual([]);
  });

  it("reads the body a Split cuts", () => {
    const inst = { type: "createGroup", splitFrom: 6, items: [{ id: 8 }] };
    expect(sorted(entryReads(inst))).toEqual([6]);
    expect(entryWrites(inst)).toEqual([8]);
  });
});

describe("the steps a change reaches", () => {
  it("an edited sketch reaches what is built on it, and not the other body", () => {
    const prev = twoBodies();
    expect(sorted(reachedEntries(prev, rewrite(prev, 1)))).toEqual([
      1, 2, 5, 7,
    ]);
  });

  it("an edit reaches nothing before it, however it is named", () => {
    const prev = twoBodies();
    expect(sorted(reachedEntries(prev, rewrite(prev, 6)))).toEqual([6, 7]);
  });

  it("swapping two steps on different bodies reaches nothing", () => {
    const prev = twoBodies();
    const next = [...prev];
    [next[5], next[6]] = [next[6], next[5]];
    expect(sorted(reachedEntries(prev, next))).toEqual([]);
  });

  it("swapping two steps on one body reaches both, and what builds on it", () => {
    const prev = [
      ...twoBodies().slice(0, 6),
      step(18, chamfer(2, { id: 2 })),
      ...twoBodies().slice(6),
    ];
    const next = [...prev];
    [next[5], next[6]] = [next[6], next[5]];
    // The second chamfer's input was the first chamfer and is now the
    // extrude, and the union's input 2 was last written by another step.
    expect(sorted(reachedEntries(prev, next))).toEqual([5, 6, 8]);
  });

  it("deleting a step reaches the steps that read what it wrote", () => {
    const prev = twoBodies();
    const next = prev.filter((e) => e.id !== 15);
    // The union now reads body 2 as the extrude left it.
    expect(sorted(reachedEntries(prev, next))).toEqual([6]);
  });

  it("a step inserted before a reader of its body reaches the reader", () => {
    const prev = twoBodies();
    const move = step(19, { type: "transform", itemId: 4, position: {} });
    const next = [...prev.slice(0, 5), move, ...prev.slice(5)];
    expect(sorted(reachedEntries(prev, next))).toEqual([5, 7, 8]);
  });

  it("a new body inserted mid-timeline reaches nothing after it", () => {
    const prev = twoBodies();
    const next = [...prev.slice(0, 3), step(19, sketch(9)), ...prev.slice(3)];
    expect(sorted(reachedEntries(prev, next))).toEqual([3]);
  });

  it("a step on the body a sketch was drawn on does not reach the sketch", () => {
    const prev = [
      ...twoBodies(),
      step(18, sketch(8, { hostSolidId: 2 })),
      step(19, extrude(9, 8)),
    ];
    expect(sorted(reachedEntries(prev, rewrite(prev, 5)))).toEqual([5, 7]);
  });

  it("a root is reached whatever its contents, and passes it on", () => {
    const prev = twoBodies();
    expect(sorted(reachedEntries(prev, prev, [3]))).toEqual([3, 4, 6, 7]);
  });
});
