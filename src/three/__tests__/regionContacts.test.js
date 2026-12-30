import { describe, it, expect } from "vitest";
import { regionsWithShapes } from "../sceneObjects/closedLoops.js";
import { polyArea } from "../sceneObjects/polygonUtil.js";
import { bezierBezierContacts } from "../sceneObjects/loopIntersect.js";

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

  // Beziers are divided where things cross them or end on them, as lines and
  // arcs are.  They weren't: a Fusion spline crossing a line made a loop that
  // ran the whole spline and crossed itself, its area the DIFFERENCE of the
  // regions either side of the crossing.  The expected areas below come from
  // integrals over the arch, not from any region: its x(t) rises steadily,
  // so a height at x is found by bisection.
  const archY = (x, x0 = 0, a = 0.6, h = 1) => {
    let lo = 0,
      hi = 1;
    for (let k = 0; k < 60; k++) {
      const t = (lo + hi) / 2;
      const mt = 1 - t;
      const xt =
        x0 -
        a * mt * mt * mt -
        3 * a * mt * mt * t +
        3 * a * mt * t * t +
        a * t * t * t;
      if (xt < x) lo = t;
      else hi = t;
    }
    const t = (lo + hi) / 2;
    return 3 * h * t * (1 - t);
  };
  // The area under min(f, g) between x0 and x1, by the midpoint rule.
  const integrate = (f, x0, x1, n = 20000) => {
    let sum = 0;
    for (let i = 0; i < n; i++) sum += f(x0 + ((i + 0.5) * (x1 - x0)) / n);
    return (sum * (x1 - x0)) / n;
  };

  it("a line crossing a bezier divides both", () => {
    // The arch on a base line, cut across at y = 0.5.  Above the cut is a
    // cap: with s = t(1 - t), y = 3s and x' = 7.2s, so its area is
    // 7.2 * [s^2 - s/6 dt] between the two t where 3s = 0.5.
    const shapes = [
      { type: "line", x1: -2, y1: 0, x2: 2, y2: 0 },
      arch(0),
      { type: "line", x1: -2, y1: 0.5, x2: 2, y2: 0.5 },
    ];
    const S1 = (t) => t ** 2 / 2 - t ** 3 / 3;
    const S2 = (t) => t ** 3 / 3 - t ** 4 / 2 + t ** 5 / 5;
    const [t1, t2] = [-1, 1].map((k) => (1 + k * Math.sqrt(1 / 3)) / 2);
    const cap = 7.2 * (3 * (S2(t2) - S2(t1)) - 0.5 * (S1(t2) - S1(t1)));
    expectRegion(shapes, cap);
    expectRegion(shapes, archArea - cap);
  });

  it("a circle crossing a bezier divides both", () => {
    // A disc of radius 0.2 on the arch's top: the part under the arch, and
    // the part above it, are regions of their own.
    const r = 0.2;
    const cy = 0.75;
    const shapes = [
      { type: "line", x1: -2, y1: 0, x2: 2, y2: 0 },
      arch(0),
      { type: "circle", cx: 0, cy, r },
    ];
    const under = integrate(
      (x) => {
        const w = Math.sqrt(Math.max(0, r * r - x * x));
        return Math.max(0, Math.min(cy + w, archY(x)) - (cy - w));
      },
      -r,
      r,
    );
    expectRegion(shapes, under);
    expectRegion(shapes, Math.PI * r * r - under);
    expectRegion(shapes, archArea - under);
  });

  it("two beziers crossing divide each other", () => {
    // Two arches on one base line, the second 0.5 to the right: the lens
    // they share is under both.
    const shifted = {
      ...arch(0),
      p0: { x: -0.1, y: 0 },
      p1: { x: -0.1, y: 1 },
      p2: { x: 1.1, y: 1 },
      p3: { x: 1.1, y: 0 },
    };
    const shapes = [
      { type: "line", x1: -2, y1: 0, x2: 2, y2: 0 },
      arch(0),
      shifted,
    ];
    const lens = integrate((x) => Math.min(archY(x), archY(x, 0.5)), -0.1, 0.6);
    expectRegion(shapes, lens);
    expectRegion(shapes, archArea - lens);
  });

  // Straight beziers, so the numbers are plain: one along the x axis, the
  // other a line crossing it at 8 degrees and joined 1e-4 past the crossing,
  // 1.4e-5 above the axis.  Counted as both, the crossing and the joint left
  // an edge 1e-4 long in the regions either side.
  it("a crossing just short of a bezier's end is one contact, at the end", () => {
    const seg = (x0, y0, x1, y1) => ({
      type: "bezier",
      p0: { x: x0, y: y0 },
      p1: { x: x0 + (x1 - x0) / 3, y: y0 + (y1 - y0) / 3 },
      p2: { x: x0 + (2 * (x1 - x0)) / 3, y: y0 + (2 * (y1 - y0)) / 3 },
      p3: { x: x1, y: y1 },
    });
    const slope = Math.tan((8 * Math.PI) / 180);
    const axis = seg(-1, 0, 1, 0);
    const crossing = (past) => seg(-1, -slope, past, past * slope);
    const near = bezierBezierContacts(axis, crossing(1e-4), 1e-4);
    expect(near.a.map((c) => c.x)).toEqual([1e-4]);
    expect(near.b).toEqual([]);
    // 0.01 past, the end is 1.4e-3 off the axis: a crossing and nothing else.
    const far = bezierBezierContacts(axis, crossing(0.01), 1e-4);
    expect(far.a.map((c) => +c.x.toFixed(9) + 0)).toEqual([0]);
    expect(far.b.length).toBe(1);
  });

  it("a line ending partway along a bezier divides the bezier", () => {
    // A post from the base up to the arch's top halves the arch.
    const shapes = [
      { type: "line", x1: -2, y1: 0, x2: 2, y2: 0 },
      arch(0),
      { type: "line", x1: 0, y1: 0, x2: 0, y2: 0.75 },
    ];
    expectRegion(shapes, archArea / 2);
  });

  // A spline drawn twice meets its copy everywhere, and the halving that
  // finds crossings took the end of every piece for one: each copy came out
  // as 288 pieces, and a Fusion bookmark with 19 doubled beziers went past
  // the region finder's segment limit and had no regions at all.
  it("a bezier drawn twice does not divide its copy", () => {
    const c = bezierBezierContacts(arch(0), arch(0), 1e-4);
    expect(
      c.a.length + c.b.length,
      `${c.a.length} cuts, the first at ${c.a.slice(0, 4).map((p) => p.t.toFixed(4))}`,
    ).toBe(0);
  });

  it("a bezier drawn over half of another divides it only where the half ends", () => {
    // The arch's left half (de Casteljau at t = 0.5) ends on its top.
    const half = {
      type: "bezier",
      p0: { x: -0.6, y: 0 },
      p1: { x: -0.6, y: 0.5 },
      p2: { x: -0.3, y: 0.75 },
      p3: { x: 0, y: 0.75 },
    };
    const c = bezierBezierContacts(arch(0), half, 1e-4);
    expect(
      c.a.map((p) => p.t.toFixed(6)),
      `the half cut ${c.b.length} times, the first at ${c.b.slice(0, 4).map((p) => p.t.toFixed(4))}`,
    ).toEqual(["0.500000"]);
    expect(c.b).toEqual([]);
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

// Curves are joined where their ends come within 1e-4, and a corner used to be
// the end of only one of them.  OCC won't run a curve to a corner that isn't
// on it, and built it as flat facets instead: 23 Fusion sketches had them.
describe("curves whose ends only nearly meet", () => {
  const seg = (x1, y1, x2, y2) => ({ type: "line", x1, y1, x2, y2 });
  const gap = 5e-5;
  const missed = (loop, run) => {
    const n = loop.length;
    const [a, b] = [loop[run.start % n], loop[(run.start + run.count) % n]];
    const to = (p, q) => Math.hypot(p.x - q.x, p.y - q.y);
    if (run.type === "arc")
      return Math.max(
        ...[a, b].map((p) => Math.abs(to(p, { x: run.cx, y: run.cy }) - run.r)),
      );
    return Math.min(
      Math.max(to(a, run.p0), to(b, run.p3)),
      Math.max(to(a, run.p3), to(b, run.p0)),
    );
  };
  // Every curve's ends on the outline's own corners, and at least one curve.
  const expectCorners = (shapes) => {
    const regions = regionsWithShapes(shapes, 32, 0.001);
    const off = regions.flatMap((r) =>
      r.curves.outer.map((run) => missed(r.polygon, run)),
    );
    expect(off.length).toBeGreaterThan(0);
    expect(Math.max(...off), `ends off their corners: ${off}`).toBeLessThan(
      1e-12,
    );
    return regions;
  };
  const spline = (p0, p1, p2, p3) => {
    const [a, b, c, d] = [p0, p1, p2, p3].map(([x, y]) => ({ x, y }));
    return { type: "bezier", p0: a, p1: b, p2: c, p3: d };
  };

  it("brings a spline's end to the line it stops short of", () => {
    const shapes = [
      seg(-2, 0, 2, 0),
      spline([-0.5, gap], [-0.5, 1], [0.5, 1], [0.5, -gap]),
    ];
    // The line passes through both corners and stays straight.
    for (const r of expectCorners(shapes))
      for (const run of r.curves.outer)
        for (const at of [run.start, run.start + run.count])
          expect(r.polygon[at % r.polygon.length].y).toBe(0);
  });

  it("keeps the direction the spline leaves in", () => {
    const [r] = expectCorners([
      seg(-2, 0, 2, 0),
      spline([-0.5, gap], [-0.3, 1], [0.5, 1], [0.5, 0]),
    ]);
    const { p0, p1, p2, p3 } = r.curves.outer[0];
    const [end, handle] = p0.x < p3.x ? [p0, p1] : [p3, p2];
    expect(end.y).toBe(0);
    expect((handle.y - end.y) / (handle.x - end.x)).toBeCloseTo(
      (1 - gap) / 0.2,
      9,
    );
  });

  it("brings lines to the arc they stop short of, not the arc to them", () => {
    const y = Math.sqrt(1 - 0.36);
    const shapes = [
      { type: "arc", cx: 0, cy: 0, r: 1, startAngle: 0.2, endAngle: 2.9 },
      seg(-0.6, y + gap, -0.6, 2),
      seg(-0.6, 2, 0.6, 2),
      seg(0.6, 2, 0.6, y - gap),
    ];
    for (const r of expectCorners(shapes))
      for (const run of r.curves.outer)
        expect([run.cx, run.cy, run.r]).toEqual([0, 0, 1]);
  });

  it("puts the corner of an arc and a line passing it on both", () => {
    const off = Math.sin(0.3) - gap;
    const ends = { startAngle: 0.3, endAngle: Math.PI - 0.3 };
    const shapes = [
      seg(-3, off, 3, off),
      { type: "arc", cx: 0, cy: 0, r: 1, ...ends },
    ];
    for (const r of expectCorners(shapes))
      for (const run of r.curves.outer)
        for (const at of [run.start, run.start + run.count])
          expect(r.polygon[at % r.polygon.length].y).toBeCloseTo(off, 14);
  });

  // A spline that leaves the line it carries on from at so slight an angle
  // that its first joint, 0.2 along, is 0.7 um off the line.  Told which way
  // round the joint the curves leave from their moved ends, the walk round the
  // faces crossed over there and the outline was lost.  The grid only makes
  // the sketch one whose regions are found by that walk.
  it("still finds an outline whose spline leaves a line at a hair's angle", () => {
    const top = 5;
    const shapes = [
      seg(0, 0, 0, top),
      seg(0, top, 2, top),
      seg(1.7, top, 2.3, top),
      spline([2, top], [2.07, top], [2.14, 5.0001], [2.2, 4.99993]),
      spline([2.2, 4.99993], [2.26, 4.99979], [2.33, 4.9994], [2.4, 4.998]),
      seg(2.4, 4.998, 2.4, 0),
      seg(2.4, 0, 0, 0),
    ];
    for (let k = 0; k < 6; k++)
      shapes.push(seg(100, k, 105, k), seg(100 + k, 0, 100 + k, 5));
    const areas = regionsWithShapes(shapes, 32, 0.001).map((r) =>
      Math.abs(polyArea(r.polygon)),
    );
    const want = 2.4 * top;
    expect(
      areas.some((a) => Math.abs(a - want) < 1e-3),
      `no region of ${want}; found ${areas.map((a) => a.toFixed(4))}`,
    ).toBe(true);
  });
});
