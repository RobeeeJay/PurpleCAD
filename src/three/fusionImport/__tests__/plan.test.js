import { describe, it, expect } from "vitest";
import fs from "fs";
import { planFromProbe } from "../plan.js";

const read = (name) =>
  JSON.parse(fs.readFileSync(`test-files/${name}`, "utf8"));

describe("planFromProbe", () => {
  // Fusion's up axis is a preference the design doesn't carry; a version 3
  // probe records it, and getting it wrong lays the part on its side.
  it("takes the up axis from the probe unless told", () => {
    const probe = read("fusion-block-probe.json");
    const sketchRot = (p, opts) =>
      planFromProbe(p, opts).steps.find((s) => s.kind === "sketch").rotation;
    const zUp = sketchRot(probe);
    expect(zUp.x).toBeCloseTo(-Math.PI / 2, 12);
    expect(sketchRot({ ...probe, upPreference: "Y" }).x).toBeCloseTo(0, 12);
    expect(sketchRot({ ...probe, upPreference: "Y" }, { up: "Z" })).toEqual(
      zUp,
    );
  });

  // The constraints must keep the sketch where Fusion solved it.  One that
  // would move it (here a width formula that disagrees with the geometry)
  // drops them all, rather than import a sketch that isn't Fusion's.
  it("leaves out constraints that would move the sketch", () => {
    const probe = read("fusion-block-probe.json");
    probe.userParameters.push({ name: "Width", expression: "25 mm" });
    const sk = probe.timeline[0].entity;
    const point = (p) => ({
      type: "adsk::fusion::SketchPoint",
      entityToken: p.token,
    });
    sk.dimensions = [
      {
        type: "adsk::fusion::SketchLinearDimension",
        isDriving: true,
        orientation: 0,
        entityOne: point(sk.curves[0].start),
        entityTwo: point(sk.curves[0].end),
        parameter: { expression: "Width", value: 2.5 },
      },
    ];
    const plan = planFromProbe(probe);
    expect(plan.steps[0].constraints).toEqual([]);
    expect(plan.report.join("\n")).toMatch(
      /Sketch1: its constraints were left out, because they moved the sketch/,
    );
    // At the geometry's own 20 mm, the same dimension is kept.
    probe.userParameters.at(-1).expression = "20 mm";
    expect(planFromProbe(probe).steps[0].constraints).toContainEqual(
      expect.objectContaining({ type: "distance", distance: "Width" }),
    );
  });

  // Fusion's symmetry constraint pairs single points; PurpleCAD's mirror
  // copies whole shapes.  A line and an arc held symmetric end for end about
  // a centre line become mirror copies.  Both copies run the other way from
  // their originals (a reflection reverses an arc's sweep, and Fusion drew
  // the line from the far end), so the ends must be matched by position.
  it("turns curves held symmetric about a line into mirror copies", () => {
    const pt = (x, y) => ({ token: `${x},${y}`, xyz: [x, y, 0] });
    const line = (a, b, construction = false) => ({
      type: "adsk::fusion::SketchLine",
      token: `${a.token}-${b.token}`,
      construction,
      start: a,
      end: b,
    });
    const arc = (c, r, a0, a1) => ({
      type: "adsk::fusion::SketchArc",
      token: `arc@${c.token}:${a0}`,
      construction: false,
      center: c,
      radius: r,
      start: pt(c.xyz[0] + r * Math.cos(a0), c.xyz[1] + r * Math.sin(a0)),
      end: pt(c.xyz[0] + r * Math.cos(a1), c.xyz[1] + r * Math.sin(a1)),
    });
    const ref = (p) => ({
      type: "adsk::fusion::SketchPoint",
      entityToken: p.token,
    });
    const axis = line(pt(1, 0), pt(1, 1), true);
    const a = line(pt(0.25, 0), pt(0.75, 0.5));
    const b = line(pt(1.25, 0.5), pt(1.75, 0)); // a reflected, drawn reversed
    const c = arc(pt(0.5, 0.75), 0.25, 0, Math.PI / 2);
    // c reflected about x = 1: Fusion's arcs run counter-clockwise, so the
    // reflection starts at the image of c's END.
    const d = arc(pt(1.5, 0.75), 0.25, Math.PI / 2, Math.PI);
    const sym = (p, q) => ({
      type: "adsk::fusion::SymmetryConstraint",
      entityOne: ref(p),
      entityTwo: ref(q),
      symmetryLine: {
        type: "adsk::fusion::SketchLine",
        entityToken: axis.token,
      },
    });
    const probe = read("fusion-block-probe.json");
    probe.timeline = [probe.timeline[0]];
    const sk = probe.timeline[0].entity;
    sk.curves = [axis, a, c, b, d];
    sk.constraints = [
      sym(a.start, b.end),
      sym(a.end, b.start),
      sym(c.start, d.end),
      sym(c.end, d.start),
    ];
    sk.dimensions = [];
    const step = planFromProbe(probe).steps[0];
    expect(step.constraints.filter((k) => k.type === "mirror")).toEqual([
      { type: "mirror", shapeIdx: 3, origIdx: 1, lineIdx: 0 },
      { type: "mirror", shapeIdx: 4, origIdx: 2, lineIdx: 0 },
    ]);
    // Each copy is exactly the reflection PurpleCAD's mirror would make, so
    // nothing jumps the first time the sketch is solved.
    expect(step.shapes[3].x1).toBeCloseTo(1.75, 12);
    expect(step.shapes[3].x2).toBeCloseTo(1.25, 12);
    expect(step.shapes[4].cx).toBeCloseTo(1.5, 12);

    // A "copy" that isn't the reflection is built from its own values and
    // its symmetry is reported as left out.
    b.start.xyz = [1.26, 0.5, 0];
    const plan = planFromProbe(probe);
    expect(
      plan.steps[0].constraints.filter((k) => k.type === "mirror"),
    ).toEqual([{ type: "mirror", shapeIdx: 4, origIdx: 2, lineIdx: 0 }]);
    expect(plan.steps[0].shapes[3].x1).toBe(1.26);
    expect(plan.report.join("\n")).toMatch(/Symmetry x2/);
  });

  // participantBodies (probe version 3) names the bodies a cut works on;
  // the bodies reported afterwards are only the fallback.
  it("cuts the bodies Fusion was told to cut", () => {
    const probe = read("fusion-plate-probe.json");
    const cut = probe.timeline.find((e) => e.name === "Extrude2");
    cut.inputs = {
      participantBodies: [{ type: "adsk::fusion::BRepBody", name: "Other" }],
    };
    const plan = planFromProbe(probe);
    expect(plan.steps.find((s) => s.name === "Extrude2")).toBeUndefined();
    expect(plan.report).toContain(
      "Extrude2: not imported yet, because its body Other was not imported",
    );
    cut.inputs = { participantBodies: [] };
    expect(
      planFromProbe(probe).steps.find((s) => s.name === "Extrude2").targets,
    ).toEqual(["Plate"]);
  });
});
