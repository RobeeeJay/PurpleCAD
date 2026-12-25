// A body in several lumps separated into bodies of their own.  Each piece's
// recipe says which lump it is, by where it is and how big, and a
// recalculation has to find the same one again after an edit upstream: OCC
// lists a shape's solids in no order that can be counted on.
import { describe, it, expect, beforeAll } from "vitest";
import { createRequire } from "module";
import { ensureOcc } from "../occ/init.js";
import { ops } from "../occOps.js";
import { useStore } from "../../store";
import { commitBoolean } from "../booleanCommit.js";
import { separateBodies } from "../fusionImport/separate.js";
import { recalculateTimeline } from "../regenerateOrchestrator.js";

const bridge = createRequire(import.meta.url)(
  "../../../electron/occ-bridge.cjs",
);

beforeAll(async () => {
  await ensureOcc();
}, 60000);

const O = { x: 0, y: 0, z: 0 };
const body = (id, type, name, dimensions, position = O) => ({
  id,
  name,
  type,
  children: [],
  position,
  rotation: O,
  scale: { x: 1, y: 1, z: 1 },
  dimensions,
});
const find = (name) => {
  const all = useStore.getState().items.filter((i) => i.visible !== false);
  return all.find((i) => i.name === name);
};
const volume = (name, impl = ops) => {
  const { items } = useStore.getState();
  return impl.itemVolume({
    source: find(name),
    allItems: items,
    printPrecision: 0.01,
  });
};

// Body 1 less body 2, separated and named small to large.
async function separated(a, b, names, sizes) {
  const s = useStore.getState();
  s.newDocument();
  s.addItem(a);
  s.addItem(b);
  const id = await commitBoolean(useStore.getState().items, "difference");
  return separateBodies(
    [id],
    names,
    {
      centres: {},
      volumes: {},
      measured: names.map((name, i) => ({ name, volume: sizes[i] })),
    },
    (n) => n,
  );
}

// The document reopened with body 2 changed, and recalculated.
async function reopenWith(change) {
  const { history, variables } = useStore.getState();
  const doc = JSON.parse(JSON.stringify({ history, variables }));
  Object.assign(
    doc.history.find((e) => e.instruction.item?.id === 2).instruction.item,
    change,
  );
  useStore.getState().loadDocument(doc);
  await recalculateTimeline(true);
}

describe("a body separated into its lumps", () => {
  // A 6 x 1 x 1 bar cut 1 wide at x = -1.5: 1 and 4 long.
  const bar = body(1, "cube", "Bar", { width: 6, height: 1, depth: 1 });
  const cutter = body(
    2,
    "cube",
    "Cutter",
    { width: 1, height: 2, depth: 2 },
    { x: -1.5, y: 0, z: 0 },
  );

  it("keeps each piece the same lump when the cut moves, and later steps on it", async () => {
    const made = await separated(bar, cutter, ["Short", "Long"], [1, 4]);
    expect(made?.size).toBe(2);
    expect(await volume("Short")).toBeCloseTo(1, 6);
    expect(await volume("Long")).toBeCloseTo(4, 6);

    // A step on the short piece, which has to build it from its recipe.
    const s = useStore.getState();
    s.addItem(
      body(
        20,
        "cube",
        "Lid",
        { width: 1, height: 1, depth: 1 },
        {
          x: -2.5,
          y: 0.9,
          z: 0,
        },
      ),
    );
    const items = useStore.getState().items;
    await commitBoolean([find("Short"), items.at(-1)], "union");
    expect(await volume("Short")).toBeCloseTo(1.9, 6);

    // Half a unit along: 1.5 and 3.5 long.
    await reopenWith({ position: { x: -1, y: 0, z: 0 } });
    expect(await volume("Short"), "short and its lid").toBeCloseTo(2.4, 6);
    expect(await volume("Long")).toBeCloseTo(3.5, 6);
    expect(find("Long").position.x).toBeCloseTo(1.25, 6);
    // The app's OCC code builds the pieces the same.
    expect(await volume("Short", bridge)).toBeCloseTo(2.4, 6);
    expect(await volume("Long", bridge)).toBeCloseTo(3.5, 6);
  }, 60000);

  // A ring and the disc inside it share a centre, so only size tells them
  // apart.
  it("tells a ring from the disc in it", async () => {
    const plate = body(1, "cylinder", "Plate", { radius: 4, height: 1 });
    const groove = (outer) => ({
      type: "torus",
      dimensions: { major: outer, minor: 0.8 },
    });
    const made = await separated(
      plate,
      { ...body(2, "torus", "Groove", {}), ...groove(2) },
      ["Disc", "Ring"],
      [4.96, 26.6],
    );
    expect(made?.size).toBe(2);
    const [disc, ring] = [await volume("Disc"), await volume("Ring")];
    // By integrating the groove's section.
    expect(disc).toBeCloseTo(4.9616, 3);
    expect(ring).toBeCloseTo(26.5967, 3);
    // The groove moved in: the disc shrinks and the ring grows.
    await reopenWith(groove(1.9));
    expect(await volume("Disc")).toBeCloseTo(4.2041, 3);
    expect(await volume("Ring")).toBeCloseTo(28.2896, 3);
  }, 60000);
});
