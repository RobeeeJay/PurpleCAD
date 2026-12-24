// Which of a sketch's regions a Fusion profile is, given its area and centre.

import { it, expect } from "vitest";
import { matchRegion, regionArea } from "../regionMatch.js";

// Two rings round one centre, 1% apart in area: both are near enough to
// either profile, so an extrude of the two took one of them twice.
it("tells rings round one centre apart by their area", () => {
  const [inner, between] = [2, 2.2];
  const areas = [Math.PI * (between ** 2 - inner ** 2)];
  areas.push(areas[0] * 1.01);
  const outer = Math.sqrt(between ** 2 + areas[1] / Math.PI);
  const sketch = {
    shapes: [inner, between, outer].map((r) => ({
      type: "circle",
      cx: 1,
      cy: 1,
      r,
    })),
  };
  // The centres differ in their last digits, one way or the other.
  for (const noise of [-1e-15, 0, 1e-15])
    for (const area of areas) {
      const region = matchRegion(
        sketch,
        { area, centroid: [1 + noise, 1 - noise] },
        "Extrude1",
      );
      expect(regionArea(region) / area).toBeCloseTo(1, 2);
      expect(
        [...region.loopShapes.outer, ...region.loopShapes.holes.flat()].sort(),
      ).toEqual(area === areas[0] ? [0, 1] : [1, 2]);
    }
});
