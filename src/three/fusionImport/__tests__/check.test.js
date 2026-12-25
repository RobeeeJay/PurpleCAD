import { beforeEach, describe, expect, it } from "vitest";
import { useStore } from "../../../store";
import { stepCheck } from "../check.js";

// A 2 x 1 x 1 block that Fusion's names in `bodies` all stand for.
const block = (names, measured) => {
  useStore.getState().newDocument();
  useStore.getState().addItem({
    id: 1,
    name: names[0],
    type: "cube",
    dimensions: { width: 2, height: 1, depth: 1 },
    position: { x: 0, y: 0, z: 0 },
    rotation: { x: 0, y: 0, z: 0 },
    scale: { x: 1, y: 1, z: 1 },
  });
  const notes = [];
  const unbuilt = new Set();
  const check = stepCheck({
    plan: {
      measured: new Map(
        measured.map((m, k) => [
          k,
          Object.entries(m).map(([name, volume]) => ({ name, volume })),
        ]),
      ),
    },
    bodies: new Map(names.map((n) => [n, 1])),
    notes,
    shown: (n) => n,
    unbuilt,
    seconds: 60,
  });
  const run = async () => {
    for (let k = 0; k < measured.length; k++)
      await check({ kind: "fillet", name: `Step${k + 1}` }, k);
    return notes.join("\n");
  };
  return { run, unbuilt };
};

describe("checking each step's bodies against Fusion's volumes", () => {
  beforeEach(() => useStore.getState().newDocument());

  // Fusion names a body's loose lumps apart until something joins them, and
  // the names stay on ours.  Every later step on the body went unchecked.
  it("checks a body on its own once the lumps it shares are joined into it", async () => {
    const { run, unbuilt } = block(
      ["Top", "Lump"],
      [{ Top: 1.8, Lump: 0.2 }, { Top: 2 }, { Top: 1.9 }],
    );
    const said = await run();
    expect(said).toBe("Step3: Top came out 5.3% too big, against Fusion's");
    expect([...unbuilt]).toEqual([2]);
  });

  // Fusion lists only the bodies a step changed, so one that still has lumps
  // of its own can't be told from a wrong one by the changed one's volume.
  it("says nothing of a body whose lumps are still apart in Fusion", async () => {
    const { run } = block(
      ["Top", "Lump"],
      [{ Top: 1.8, Lump: 0.2 }, { Top: 1.7 }],
    );
    expect(await run()).toBe("");
  });
});
