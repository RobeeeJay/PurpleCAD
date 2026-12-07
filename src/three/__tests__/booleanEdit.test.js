// A Boolean step's timeline Edit, through the real store and OCC: re-run on
// other inputs with another operation, the step keeps its place and its
// body's id, and the inputs it hides follow what it uses now.
import { describe, it, expect, beforeAll } from "vitest";
import { createRequire } from "module";
import { ensureOcc } from "../occ/init.js";
import { useStore } from "../../store";
import { commitBoolean, updateBoolean } from "../booleanCommit.js";
import { buildItemShapeLocal } from "../occOps.js";

const occ = createRequire(import.meta.url)(
  "../../../native/occ-addon/build/Release/occ_addon.node",
);

beforeAll(async () => {
  await ensureOcc();
}, 60000);

// Cubes at x = 0, 1 and -1: the primitive is 2 units wide, so each
// neighbour overlaps half of cube 1.
const cubes = () => {
  useStore.getState().newDocument();
  for (const [id, x] of [
    [1, 0],
    [2, 1],
    [3, -1],
  ])
    useStore.getState().addItem({
      id,
      name: `Cube ${id}`,
      type: "cube",
      children: [],
      position: { x, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0 },
      scale: { x: 1, y: 1, z: 1 },
    });
  return (id) => useStore.getState().items.find((i) => i.id === id);
};

const volume = (id) => {
  const items = useStore.getState().items;
  const it = items.find((i) => i.id === id);
  return occ.shapeVolume(buildItemShapeLocal(it, items, null));
};

const stepOf = (id) =>
  useStore.getState().history.find((h) => h.instruction?.item?.id === id);

describe("editing a Boolean step", () => {
  it("re-runs it in place with the new inputs and operation", async () => {
    const cube = cubes();
    const unit = volume(1);
    const id = await commitBoolean([cube(1), cube(2)], "union");
    expect(volume(id) / unit, "union of cubes 1 and 2").toBeCloseTo(1.5, 6);
    const steps = useStore.getState().history.length;
    const entryId = stepOf(id).id;

    expect(await updateBoolean(entryId, [cube(1), cube(3)], "difference")).toBe(
      id,
    );
    const s = useStore.getState();
    expect(s.history.length, "no new step").toBe(steps);
    expect(volume(id) / unit, "cube 1 less cube 3").toBeCloseTo(0.5, 6);
    expect(stepOf(id).instruction.item.regenerator).toMatchObject({
      op: "difference",
      inputIds: [1, 3],
    });
    // Cube 2 is no longer used, so it is back; cube 3 is now consumed.
    expect([...stepOf(id).hiddenIds].sort()).toEqual([1, 3]);
  }, 120000);

  // Fusion's Combine can keep its tool bodies; an Edit must not start
  // consuming them.
  it("keeps the tools visible when the step kept them", async () => {
    const cube = cubes();
    const id = await commitBoolean([cube(1), cube(2)], "difference", {
      keepTools: true,
    });
    expect(stepOf(id).hiddenIds).toEqual([1]);
    await updateBoolean(stepOf(id).id, [cube(1), cube(3)], "difference");
    expect(stepOf(id).hiddenIds).toEqual([1]);
  }, 120000);
});
