// One Fusion sketch curve as PurpleCAD sketch shapes: lines, circles,
// ellipses and arcs as themselves, splines and elliptical arcs as chains of
// cubic beziers.  Split out of plan.js.

import { kind } from "./features.js";
import { clampedNurbs, nurbsToCubics } from "./nurbs.js";

// How far a spline's cubic chain may stray from the Fusion curve: 1 um.
export const SPLINE_TOLERANCE = 1e-4;

const xy = (p) => ({ x: p.xyz[0], y: p.xyz[1] });

export const cxy = (center) => {
  const { x, y } = xy(center);
  return { cx: x, cy: y };
};

// One Fusion curve as shapes, with the Fusion points at its ends.
export function curveShapes(c, report, sketchName) {
  const dashed = c.construction ? { dashed: true } : {};
  switch (kind(c.type)) {
    case "SketchLine":
      return {
        type: "line",
        deviation: 0,
        shapes: [
          {
            type: "line",
            x1: c.start.xyz[0],
            y1: c.start.xyz[1],
            x2: c.end.xyz[0],
            y2: c.end.xyz[1],
            ...dashed,
          },
        ],
        ends: [
          { pt: c.start, offset: 0, key: "start" },
          { pt: c.end, offset: 0, key: "end" },
        ],
      };
    case "SketchCircle":
      return {
        type: "circle",
        deviation: 0,
        shapes: [{ type: "circle", ...cxy(c.center), r: c.radius, ...dashed }],
        ends: [{ pt: c.center, offset: 0, key: "center" }],
      };
    case "SketchEllipse": {
      // A whole ellipse; its major axis is a vector in the sketch's plane.
      const [cx, cy] = c.center.xyz;
      const [ax, ay] = c.majorAxis;
      return {
        type: "ellipse",
        deviation: 0,
        shapes: [
          {
            type: "ellipse",
            cx,
            cy,
            rx: c.majorRadius,
            ry: c.minorRadius,
            rotation: Math.atan2(ay, ax),
            ...dashed,
          },
        ],
        ends: [{ pt: c.center, offset: 0, key: "center" }],
      };
    }
    case "SketchArc": {
      // A PurpleCAD arc sweeps counter-clockwise from startAngle to
      // endAngle.  Fusion's mostly run that way from start to end, but not
      // always: a Raspberry Pi case's copied logo has ten arcs that run
      // clockwise, and one of them, 9 degrees long, swept 351 taken the
      // other way, through the case's rim, and cut the rim's profile in two.
      // The point half way along says which (probe version 13); a dump
      // without one is taken anticlockwise.
      const [cx, cy] = c.center.xyz;
      const turn = (p, from) => {
        let a = Math.atan2(p[1] - cy, p[0] - cx);
        while (a <= from) a += 2 * Math.PI;
        return a;
      };
      const s0 = Math.atan2(c.start.xyz[1] - cy, c.start.xyz[0] - cx);
      const clockwise = c.mid && turn(c.mid, s0) > turn(c.end.xyz, s0);
      const [from, to] = clockwise ? [c.end, c.start] : [c.start, c.end];
      const startAngle = Math.atan2(from.xyz[1] - cy, from.xyz[0] - cx);
      let endAngle = Math.atan2(to.xyz[1] - cy, to.xyz[0] - cx);
      while (endAngle <= startAngle) endAngle += 2 * Math.PI;
      return {
        type: "arc",
        deviation: 0,
        shapes: [
          { type: "arc", cx, cy, r: c.radius, startAngle, endAngle, ...dashed },
        ],
        ends: [
          { pt: from, offset: 0, key: "start" },
          { pt: to, offset: 0, key: "end" },
          { pt: c.center, offset: 0, key: "center" },
        ],
      };
    }
    case "SketchEllipticalArc": {
      // As cubic beziers, the way splines come in, so it needs no shape of
      // its own in a sketch: each piece spans at most an eighth of a turn of
      // the ellipse's parameter, a few nanometres off it.  A bookmark's
      // snowman wears a hat of them, and left out, the brim no longer
      // divided the head.  Anticlockwise from start to end unless the point
      // half way along says otherwise (probe version 13), as for an arc.
      const [cx, cy] = c.center.xyz;
      const [ax, ay] = c.majorAxis;
      const rot = Math.atan2(ay, ax);
      const [rx, ry] = [c.majorRadius, c.minorRadius];
      const [cos, sin] = [Math.cos(rot), Math.sin(rot)];
      const param = ([x, y]) => {
        const [dx, dy] = [x - cx, y - cy];
        return Math.atan2(
          (-dx * sin + dy * cos) / ry,
          (dx * cos + dy * sin) / rx,
        );
      };
      const past = (t, from) => {
        while (t <= from) t += 2 * Math.PI;
        return t;
      };
      const s0 = param(c.start.xyz);
      const clockwise =
        c.mid && past(param(c.mid), s0) > past(param(c.end.xyz), s0);
      const [from, to] = clockwise ? [c.end, c.start] : [c.start, c.end];
      const t0 = param(from.xyz);
      const t1 = past(param(to.xyz), t0);
      const n = Math.max(1, Math.ceil((t1 - t0) / (Math.PI / 8) - 1e-9));
      const step = (t1 - t0) / n;
      const k = (4 / 3) * Math.tan(step / 4);
      const at = (t) => [
        cx + rx * Math.cos(t) * cos - ry * Math.sin(t) * sin,
        cy + rx * Math.cos(t) * sin + ry * Math.sin(t) * cos,
      ];
      const along = (t) => [
        -rx * Math.sin(t) * cos - ry * Math.cos(t) * sin,
        -rx * Math.sin(t) * sin + ry * Math.cos(t) * cos,
      ];
      const cubics = [];
      for (let j = 0; j < n; j++) {
        const [ta, tb] = [t0 + j * step, t0 + (j + 1) * step];
        const [a, b, da, db] = [at(ta), at(tb), along(ta), along(tb)];
        cubics.push([
          a,
          [a[0] + k * da[0], a[1] + k * da[1]],
          [b[0] - k * db[0], b[1] - k * db[1]],
          b,
        ]);
      }
      cubics[0][0] = from.xyz;
      cubics.at(-1)[3] = to.xyz;
      // Measured in the ellipse's own frame, where it is the unit circle:
      // how far off it a piece strays there, times the larger radius, bounds
      // how far it strays from the ellipse.
      let deviation = 0;
      for (const q of cubics)
        for (let j = 1; j < 16; j++) {
          const u = j / 16;
          const w = [
            (1 - u) ** 3,
            3 * u * (1 - u) ** 2,
            3 * u * u * (1 - u),
            u ** 3,
          ];
          const x = w.reduce((s, wi, i) => s + wi * q[i][0], 0) - cx;
          const y = w.reduce((s, wi, i) => s + wi * q[i][1], 0) - cy;
          const off = Math.hypot(
            (x * cos + y * sin) / rx,
            (-x * sin + y * cos) / ry,
          );
          deviation = Math.max(deviation, Math.abs(off - 1) * Math.max(rx, ry));
        }
      return {
        type: null,
        deviation,
        shapes: cubics.map((q) => ({
          type: "bezier",
          p0: { x: q[0][0], y: q[0][1] },
          p1: { x: q[1][0], y: q[1][1] },
          p2: { x: q[2][0], y: q[2][1] },
          p3: { x: q[3][0], y: q[3][1] },
          ...dashed,
        })),
        ends: [
          { pt: from, offset: 0, key: "p0" },
          { pt: to, offset: n - 1, key: "p3" },
        ],
      };
    }
    case "SketchFittedSpline":
    case "SketchControlPointSpline":
    case "SketchFixedSpline": {
      const nurbs = clampedNurbs(c.nurbs);
      if (!nurbs) {
        report.push(
          `${sketchName}: a closed ${kind(c.type)} written in a form the importer can't read was left out`,
        );
        return null;
      }
      const { cubics, maxDeviation } = nurbsToCubics(nurbs, SPLINE_TOLERANCE);
      // The chain's ends sit exactly on the spline's own end points, so it
      // meets the lines there without a gap.
      // A spline's own ends are its chain's; its inner fit points are
      // nowhere in PurpleCAD, so constraints on them are dropped.
      const ends = [];
      if (c.fitPoints) {
        // A closed spline's fit points don't repeat its start at the end:
        // its chain ends where it began, and that is one point.
        const closed = c.nurbs.periodic;
        cubics[0][0] = c.fitPoints[0].xyz;
        cubics.at(-1)[3] = (closed ? c.fitPoints[0] : c.fitPoints.at(-1)).xyz;
        ends.push({ pt: c.fitPoints[0], offset: 0, key: "p0" });
        if (!closed)
          ends.push({
            pt: c.fitPoints.at(-1),
            offset: cubics.length - 1,
            key: "p3",
          });
      }
      return {
        type: null, // splines are absent from index.curves
        deviation: maxDeviation,
        shapes: cubics.map((q) => ({
          type: "bezier",
          p0: { x: q[0][0], y: q[0][1] },
          p1: { x: q[1][0], y: q[1][1] },
          p2: { x: q[2][0], y: q[2][1] },
          p3: { x: q[3][0], y: q[3][1] },
          ...dashed,
        })),
        ends,
      };
    }
    default:
      report.push(`${sketchName}: a ${kind(c.type)} was left out`);
      return null;
  }
}
