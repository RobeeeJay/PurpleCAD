import { describe, it, expect, vi } from "vitest";
vi.mock("three/addons/lines/Line2.js", () => ({ Line2: class {} }));
vi.mock("three/addons/lines/LineMaterial.js", () => ({
  LineMaterial: class {},
}));
vi.mock("three/addons/lines/LineGeometry.js", () => ({
  LineGeometry: class {
    setPositions() {}
  },
}));
import { readFileSync } from "fs";
import { reviveDevelopable } from "../regenerateItems.js";
import { extrudeWithLivePolygon } from "../csgUtils.js";
const R = (c) => Math.hypot(c.u, c.v);
describe("reviveDevelopable", () => {
  const d = JSON.parse(
    readFileSync("test-files/cylinder-emboss-32.pcad", "utf8"),
  );
  const emb = d.history[3].instruction.patches.regenerator;
  const sk = d.history[1].instruction.item;
  it("rebuilds the curve from the frozen wall (~unchanged radius)", () => {
    const before = Math.max(...emb.faceSet.developable.curve.map(R));
    const r = reviveDevelopable(emb.faceSet, emb.source);
    const after = Math.max(...r.developable.curve.map(R));
    expect(before).toBeCloseTo(after, 1); // ~2.2 either way
  });
  it("rebuilds the curve at the live (resized) wall radius", () => {
    const live = extrudeWithLivePolygon(emb.source, [sk], null); // circles r=3.2
    const before = Math.max(...emb.faceSet.developable.curve.map(R));
    const r = reviveDevelopable(emb.faceSet, live);
    const after = Math.max(...r.developable.curve.map(R));
    expect(before).toBeLessThan(2.3); // was ~2.2
    expect(after).toBeGreaterThan(3.0); // now ~3.2 (rebuilt from live wall)
    expect(after).toBeLessThan(3.4);
  });
});

describe("a revived wall's normals", () => {
  it("stand square to a flat of the outline, not away from its centre", () => {
    // A drum of radius 2 cut flat at v = -1.6, wound either way round, its
    // arc in 12 samples 23.9 degrees apart.  A normal pointed away from the
    // centre leans by up to 37 degrees on the flat, and a relief there came
    // out wider at its top than its foot; the arc's samples are one curve,
    // and turn round it smoothly however far apart they are.
    const a0 = Math.atan2(-1.6, 1.2);
    const arc = Array.from({ length: 13 }, (_, k) => {
      const a = a0 + (k / 12) * (Math.PI - 2 * a0);
      return { x: 2 * Math.cos(a), y: 2 * Math.sin(a) };
    });
    for (const polygon2D of [arc, [...arc].reverse()]) {
      const r = reviveDevelopable(
        {
          developable: {
            axis: [0, 0, 1],
            e1: [1, 0, 0],
            e2: [0, 1, 0],
            curve: [],
          },
        },
        {
          profile: {
            polygon2D,
            profileCentroid: { x: 0, y: 0 },
            // The arc's 12 edges; the 13th, closing the outline, is the flat.
            curves2D: {
              outer: [{ type: "arc", start: 0, count: 12 }],
              holes: [],
            },
          },
        },
      );
      const { curve, norms } = r.developable;
      expect(curve.at(-1), "it ends where it starts").toEqual(curve[0]);
      // The wrap's normal runs from one end of a piece to the other, so
      // both ends of the flat piece carry the flat's.
      const onFlat = (i) => Math.abs(curve[i].v + 1.6) < 1e-9;
      const piece = curve.findIndex(
        (c, i) => onFlat(i) && onFlat(i + 1) && curve[i + 1].u !== c.u,
      );
      expect(piece, "the flat is a piece of the curve").toBeGreaterThanOrEqual(
        0,
      );
      for (const n of [norms[piece], norms[piece + 1]]) {
        expect(n.u).toBeCloseTo(0, 12);
        expect(n.v).toBeCloseTo(-1, 12);
      }
      // Round the arc, its middle points the way the centre does.
      const top = norms[curve.findIndex((c) => c.v > 1.99)];
      expect(top.u).toBeCloseTo(0, 9);
      expect(top.v).toBeCloseTo(1, 9);
    }
  });
});
