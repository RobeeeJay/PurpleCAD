import { describe, it, expect } from "vitest";
import { regionsWithShapes } from "../sceneObjects/closedLoops.js";
import { polyArea } from "../sceneObjects/polygonUtil.js";

// A curve that ENDS on another, or crosses an arc, divides it there.  Lines
// crossing lines and circles always did; a line ending on a circle, an arc
// ending partway along a line, and anything meeting an arc did not, so a
// region bounded that way didn't exist.  A Fusion medal's hook (an arc over
// a hole, its two legs ending on the medal's rim, one leg crossing the arc)
// had no region at all.  Areas are worked out by hand and measured on
// finely sampled regions.
describe("curves that end on or cross other curves", () => {
  const areas = (shapes) =>
    regionsWithShapes(shapes, 32, 0.0001).map(
      (r) =>
        Math.abs(polyArea(r.polygon)) -
        r.holes.reduce((s, h) => s + Math.abs(polyArea(h)), 0),
    );
  const expectRegion = (shapes, area) => {
    const found = areas(shapes);
    expect(
      found.some((a) => Math.abs(a - area) < area * 1e-4),
      `no region of area ${area.toFixed(5)}; found ${found.map((a) => a.toFixed(5))}`,
    ).toBe(true);
  };

  it("a line ending on a circle divides the circle", () => {
    // A 1.2-wide post standing on a unit circle: legs at x = +-0.6 end on the
    // circle at y = 0.8.  The region is the post minus the cap of the circle
    // poking into it: a 1.2 x 1.2 square less the segment above y = 0.8.
    const shapes = [
      { type: "circle", cx: 0, cy: 0, r: 1 },
      { type: "line", x1: -0.6, y1: 0.8, x2: -0.6, y2: 2 },
      { type: "line", x1: -0.6, y1: 2, x2: 0.6, y2: 2 },
      { type: "line", x1: 0.6, y1: 2, x2: 0.6, y2: 0.8 },
    ];
    const t = 2 * Math.asin(0.6);
    expectRegion(shapes, 1.44 - (t - Math.sin(t)) / 2);
  });

  it("an end a fraction of a micron past the circle still divides it", () => {
    // Fusion's medal: the hook's legs end 0.24 um past the rim, inside it.
    // That divided the circle even before, as a crossing; this checks the
    // end-on-curve rule, which also fires there, doesn't spoil it.
    const shapes = [
      { type: "circle", cx: 0, cy: 0, r: 1 },
      { type: "line", x1: -0.6, y1: 0.79998, x2: -0.6, y2: 2 },
      { type: "line", x1: -0.6, y1: 2, x2: 0.6, y2: 2 },
      { type: "line", x1: 0.6, y1: 2, x2: 0.6, y2: 0.79998 },
    ];
    const t = 2 * Math.asin(0.6);
    // The legs are 0.2 um longer, so the region grows by that much.
    expectRegion(shapes, 1.44 - (t - Math.sin(t)) / 2 + 2 * 0.6 * 2e-5);
  });

  it("an arc ending partway along a line divides the line", () => {
    // A semicircle standing on a longer base line: a half disc.
    const shapes = [
      { type: "line", x1: -2, y1: 0, x2: 2, y2: 0 },
      { type: "arc", cx: 0, cy: 0, r: 1, startAngle: 0, endAngle: Math.PI },
    ];
    expectRegion(shapes, Math.PI / 2);
  });

  it("a line crossing an arc divides both", () => {
    // A D shape (the right half of a unit disc) cut by x = 0.5.  The left
    // part is the disc between x = 0 and 0.5:  x sqrt(1 - x^2) + asin x.
    const shapes = [
      {
        type: "arc",
        cx: 0,
        cy: 0,
        r: 1,
        startAngle: -Math.PI / 2,
        endAngle: Math.PI / 2,
      },
      { type: "line", x1: 0, y1: 1, x2: 0, y2: -1 },
      { type: "line", x1: 0.5, y1: -2, x2: 0.5, y2: 2 },
    ];
    const left = 0.5 * Math.sqrt(0.75) + Math.asin(0.5);
    expectRegion(shapes, left);
    expectRegion(shapes, Math.PI / 2 - left);
  });

  it("an arc ending on a circle divides the circle", () => {
    // A unit semicircle above the x axis, from (1, 0) to (-1, 0), sitting on
    // a circle of radius 1 centred at (0, -1)... both ends on it?  Its ends
    // (+-1, 0) are at distance sqrt(2) from (0, -1), so use radius sqrt(2).
    // The region is the half disc above y = 0 less the circle's cap there.
    const R = Math.SQRT2;
    const shapes = [
      { type: "circle", cx: 0, cy: -1, r: R },
      { type: "arc", cx: 0, cy: 0, r: 1, startAngle: 0, endAngle: Math.PI },
    ];
    const t = Math.PI / 2; // the cap's angle at (0, -1): chord of length 2
    expectRegion(shapes, Math.PI / 2 - (R * R * (t - Math.sin(t))) / 2);
  });

  // A Fusion spline imports as beziers, and the label cog's end on circles'
  // rims; nothing divided a curve where a bezier ended on it, so its lobes
  // had no region.  The arch below runs from (-a, y0) to (a, y0) with both
  // control points h above its ends: x' = 12 a t(1-t) and y - y0 =
  // 3 h t(1-t), so it encloses 36 a h / 30 = 1.2 a h with its chord.
  const arch = (y0, a = 0.6, h = 1) => ({
    type: "bezier",
    p0: { x: -a, y: y0 },
    p1: { x: -a, y: y0 + h },
    p2: { x: a, y: y0 + h },
    p3: { x: a, y: y0 },
  });
  const archArea = 1.2 * 0.6 * 1;
  const capOverChord = () => {
    const t = 2 * Math.asin(0.6);
    return (t - Math.sin(t)) / 2;
  };

  it("a bezier ending on a circle divides the circle", () => {
    // The arch's ends sit on a unit circle at y = 0.8; the region is the arch
    // less the circle's cap above that chord.
    const shapes = [{ type: "circle", cx: 0, cy: 0, r: 1 }, arch(0.8)];
    expectRegion(shapes, archArea - capOverChord());
  });

  it("a bezier ending on an arc divides the arc", () => {
    const shapes = [
      { type: "arc", cx: 0, cy: 0, r: 1, startAngle: 0, endAngle: Math.PI },
      { type: "line", x1: -1, y1: 0, x2: 1, y2: 0 },
      arch(0.8),
    ];
    expectRegion(shapes, archArea - capOverChord());
  });

  it("a bezier ending partway along a line divides the line", () => {
    const shapes = [{ type: "line", x1: -2, y1: 0, x2: 2, y2: 0 }, arch(0)];
    expectRegion(shapes, archArea);
  });

  it("a circle touching an arc divides the arc where they touch", () => {
    // A band between arcs of radius 0.8 and 1.2, closed at both ends, with a
    // disc of radius 0.2 touching both arcs at 36 degrees: the band divides
    // there into two pieces, each less half the disc.  The intersection came
    // out one way round only: from the small circle, h^2 rounded to -1e-16
    // and it found nothing, so the inner arc was never divided and the two
    // pieces were one.  36 degrees is an angle where that rounding happens.
    const t = (36 * Math.PI) / 180;
    const shapes = [
      { type: "arc", cx: 0, cy: 0, r: 0.8, startAngle: 0, endAngle: Math.PI },
      { type: "arc", cx: 0, cy: 0, r: 1.2, startAngle: 0, endAngle: Math.PI },
      { type: "line", x1: 0.8, y1: 0, x2: 1.2, y2: 0 },
      { type: "line", x1: -1.2, y1: 0, x2: -0.8, y2: 0 },
      { type: "circle", cx: Math.cos(t), cy: Math.sin(t), r: 0.2 },
    ];
    expectRegion(shapes, 0.4 * t - 0.02 * Math.PI);
    expectRegion(shapes, 0.4 * (Math.PI - t) - 0.02 * Math.PI);
  });

  it("a disc touching the outline at one point is a hole in it", () => {
    // The same band with a disc of radius 0.1 touching only the outer arc:
    // what is left of the band is one piece, pinched where they touch, and
    // that is Fusion's profile.  A child touching its parent's outline was
    // never a hole -- right for pieces that tile it (they share edges, or
    // touch at two places and cut the rest in two), wrong for this.
    const t = (36 * Math.PI) / 180;
    const shapes = [
      { type: "arc", cx: 0, cy: 0, r: 0.8, startAngle: 0, endAngle: Math.PI },
      { type: "arc", cx: 0, cy: 0, r: 1.2, startAngle: 0, endAngle: Math.PI },
      { type: "line", x1: 0.8, y1: 0, x2: 1.2, y2: 0 },
      { type: "line", x1: -1.2, y1: 0, x2: -0.8, y2: 0 },
      { type: "circle", cx: 1.1 * Math.cos(t), cy: 1.1 * Math.sin(t), r: 0.1 },
    ];
    expectRegion(shapes, 0.4 * Math.PI - 0.01 * Math.PI);
  });

  it("a long line crossing a circle just short of its end divides at the crossing", () => {
    // Two 10-long legs standing on a base line run 5 um past a circle of
    // radius 10.  The circle was divided where they cross it, but the legs
    // were not: a crossing within 1e-4 of the end IN PARAMETER was taken for
    // the end, and on a 10-long line that is 1 um, not 0.1 um -- so the legs
    // stopped 5 um short of the circle's nodes and the cell under the arc
    // never closed.  A Fusion clip's spokes overshot its rim by 6 um.
    const y = Math.sqrt(100 - 0.25) + 5e-4;
    const shapes = [
      { type: "circle", cx: 0, cy: 0, r: 10 },
      { type: "line", x1: -0.5, y1: 0, x2: 0.5, y2: 0 },
      { type: "line", x1: -0.5, y1: 0, x2: -0.5, y2: y },
      { type: "line", x1: 0.5, y1: 0, x2: 0.5, y2: y },
    ];
    expectRegion(shapes, 0.5 * Math.sqrt(99.75) + 100 * Math.asin(0.05));
  });
});

describe("loops nested inside a concave outline", () => {
  const lines = (pts) =>
    pts.map((p, k) => {
      const q = pts[(k + 1) % pts.length];
      return { type: "line", x1: p[0], y1: p[1], x2: q[0], y2: q[1] };
    });
  const netAreas = (shapes) =>
    regionsWithShapes(shapes, 32, 0.0001).map(
      (r) =>
        Math.abs(polyArea(r.polygon)) -
        r.holes.reduce((s, h) => s + Math.abs(polyArea(h)), 0),
    );

  it("a frame around a stepped outline has the outline as its one hole", () => {
    // A base 10 x 1 with a 6 x 2 step on top, in a 12 x 5 frame, and a
    // 1 x 0.5 notch cut off its top-left corner.  The step lifts the
    // outline's vertex centroid above the corner, and boundary points used
    // to be tested by nudging them toward it -- out of the outline, at the
    // corner.  So the notch and the rest were not inside the outline, and
    // the frame took them as holes beside it: overlapping, and the frame's
    // region came out 22 smaller than it is.  A PCB's outline did this.
    const shapes = [
      ...lines([
        [-1, -1],
        [11, -1],
        [11, 4],
        [-1, 4],
      ]),
      ...lines([
        [0, 0],
        [10, 0],
        [10, 1],
        [8, 1],
        [8, 3],
        [2, 3],
        [2, 1],
        [0, 1],
      ]),
      { type: "line", x1: 0, y1: 0.5, x2: 1, y2: 0.5 },
      { type: "line", x1: 1, y1: 0.5, x2: 1, y2: 1 },
    ];
    const found = netAreas(shapes);
    for (const area of [60 - 22, 0.5, 22 - 0.5])
      expect(
        found.some((a) => Math.abs(a - area) < 1e-9),
        `no region of area ${area}; found ${found.map((a) => a.toFixed(4))}`,
      ).toBe(true);
  });
});
