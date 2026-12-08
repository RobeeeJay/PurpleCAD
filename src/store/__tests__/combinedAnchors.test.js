// backfillCombinedAnchors repairs the anchors an old recalc left behind, and
// must leave every other anchor alone: a correct one that differs from the
// position is what carries a move, and resetting it would lose the move on
// every load.
import { describe, it, expect } from "vitest";
import { backfillCombinedAnchors } from "../internals.js";

const at = (x, y = 0, z = 0) => ({ x, y, z });
const union = (id, position, originalCenter, extra = {}) => ({
  id,
  type: "csg",
  position,
  regenerator: { kind: "extrudeUnion", inputIds: [], originalCenter },
  ...extra,
});
const create = (id, item) => ({ id, instruction: { type: "create", item } });
const fillet = (id, itemId, source) => ({
  id,
  instruction: {
    type: "modify",
    itemId,
    patches: {
      position: source.position,
      regenerator: { kind: "chamfer", source },
    },
  },
});

describe("backfillCombinedAnchors", () => {
  it("centres every copy of a body whose building step has its anchor left behind", () => {
    const body = union(9, at(0, 0, -0.1461), at(0, 0, -0.0098));
    const first = fillet(10, 9, body);
    const second = fillet(11, 9, {
      ...body,
      type: "csg",
      regenerator: { kind: "chamfer", source: body },
    });
    const out = backfillCombinedAnchors([create(9, body), first, second]);
    const anchors = [
      out[0].instruction.item.regenerator.originalCenter,
      out[1].instruction.patches.regenerator.source.regenerator.originalCenter,
      out[2].instruction.patches.regenerator.source.regenerator.source
        .regenerator.originalCenter,
    ];
    for (const a of anchors)
      expect(a, JSON.stringify(anchors)).toEqual(at(0, 0, -0.1461));
  });

  it("keeps the anchor of a body moved before an op on it", () => {
    const body = union(9, at(1), at(1));
    const moved = { ...body, position: at(1.37) };
    const history = [create(9, body), fillet(10, 9, moved)];
    // Nothing to repair: the very same history comes back.
    expect(backfillCombinedAnchors(history)).toBe(history);
  });

  it("repairs only the bodies left behind", () => {
    const stale = union(9, at(0, 0, -0.1461), at(0, 0, -0.0098));
    const fine = union(12, at(2), at(2));
    const movedFine = { ...fine, position: at(2.5) };
    const history = [
      create(9, stale),
      create(12, fine),
      fillet(13, 12, movedFine),
    ];
    const out = backfillCombinedAnchors(history);
    expect(out[0]).not.toBe(history[0]);
    expect(out[1]).toBe(history[1]);
    expect(out[2]).toBe(history[2]);
    expect(
      out[2].instruction.patches.regenerator.source.regenerator.originalCenter,
    ).toEqual(at(2));
  });

  it("finds a body left behind by a modify step that rebuilt it", () => {
    const history = [
      create(9, union(9, at(0), at(0))),
      {
        id: 10,
        instruction: {
          type: "modify",
          itemId: 9,
          patches: {
            position: at(0.5),
            regenerator: {
              kind: "boolean",
              inputIds: [],
              originalCenter: at(0.2),
            },
          },
        },
      },
    ];
    const out = backfillCombinedAnchors(history);
    expect(out[1].instruction.patches.regenerator.originalCenter).toEqual(
      at(0.5),
    );
  });

  it("is settled after one pass", () => {
    const body = union(9, at(0, 0, -0.1461), at(0, 0, -0.0098));
    const once = backfillCombinedAnchors([
      create(9, body),
      fillet(10, 9, body),
    ]);
    expect(backfillCombinedAnchors(once)).toBe(once);
  });
});
