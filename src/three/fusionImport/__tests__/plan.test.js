import { describe, it, expect } from "vitest";
import fs from "fs";
import * as THREE from "three";
import { planFromProbe, fusionDesignName, PROBE_VERSION } from "../plan.js";
import { solveConstraints } from "../../sketchSolver.js";
import { evaluateFormula, variablesToMap } from "../../../utils/formulas.js";
import { applyDerivedShapes } from "../../sketchDerived.js";
import { extrudeStep, extrudeSteps } from "../features.js";
import { loftStep } from "../sweepPlan.js";
import { tokenIdentity } from "../uniqueNames.js";
import zlib from "zlib";
import { pasteStep } from "../bodySteps.js";

const read = (name) =>
  JSON.parse(fs.readFileSync(`test-files/${name}`, "utf8"));

// An imported design opens as a project of its own, named as it is in Fusion.
// The probe records that name; a dump from before it, or a hand-made one,
// falls back to the file's name without the "-probe" the script adds.
describe("fusionDesignName", () => {
  it("takes Fusion's name for the design, else the dump's file name", () => {
    expect(
      fusionDesignName({ document: "Coaster Holder v5" }, "x-probe.json"),
    ).toBe("Coaster Holder v5");
    expect(fusionDesignName({}, "Block-probe.json")).toBe("Block");
    expect(fusionDesignName({}, "plate.JSON")).toBe("plate");
    expect(fusionDesignName({})).toBe("Fusion design");
  });
});

// What a dump can carry depends on the probe that wrote it, and the alert is
// the only place the user sees which one that was.
describe("probe version note", () => {
  const note = (version) =>
    planFromProbe({ ...read("fusion-block-probe.json"), version }).report[0];

  it("says when the dump is from an older probe, and which is current", () => {
    expect(note(3)).toBe(
      `This dump was written by version 3 of the PurpleCAD probe; the current one is ${PROBE_VERSION}. Running the current probe on the design again may bring across some of what is left out below.`,
    );
  });

  it("says when the dump is from a probe newer than this importer", () => {
    expect(note(PROBE_VERSION + 1)).toMatch(
      new RegExp(
        `version ${PROBE_VERSION + 1} of the PurpleCAD probe, newer than this PurpleCAD reads \\(${PROBE_VERSION}\\)`,
      ),
    );
  });

  it("says nothing about a dump from the current probe", () => {
    const report = planFromProbe({
      ...read("fusion-block-probe.json"),
      version: PROBE_VERSION,
    }).report;
    expect(report.filter((r) => /PurpleCAD probe/.test(r))).toEqual([]);
  });

  // A collapsed group's features were never written before version 7, so an
  // older dump imported short with nothing in the alert to say so (20 of a
  // hub's 201 designs had a group).
  it("says when an older dump leaves out a timeline group's features", () => {
    const grouped = (version) => {
      const probe = { ...read("fusion-block-probe.json"), version };
      probe.timeline = [
        { name: "Group1", isGroup: true, index: 0 },
        ...probe.timeline,
      ];
      return planFromProbe(probe).report;
    };
    const line =
      "Group1: the features in this timeline group aren't in the dump, which a probe before version 7 couldn't read";
    expect(grouped(6)).toContain(line);
    expect(grouped(7)).not.toContain(line);
  });

  // Bumping the probe without the importer would call every new dump newer
  // than PurpleCAD reads.
  it("knows the probe script's own version", () => {
    const script = fs.readFileSync(
      "tools/fusion-probe/PurpleCADProbe/PurpleCADProbe.py",
      "utf8",
    );
    const version = Number(script.match(/^VERSION = (\d+)$/m)?.[1]);
    expect(version, "VERSION in PurpleCADProbe.py").toBe(PROBE_VERSION);
  });
});

describe("planFromProbe", () => {
  // An intersect can leave two pieces, which Fusion names apart; nothing here
  // says which is which.
  it("skips a Combine that puts several bodies in a new component", () => {
    const probe = read("fusion-block-probe.json");
    const block = planFromProbe(probe).steps.at(-1).bodyName;
    const body = (...names) => ({
      items: names.map((name) => ({ type: "adsk::fusion::BRepBody", name })),
    });
    probe.timeline.push(
      {
        name: "Copy",
        entityType: "adsk::fusion::CopyPasteBody",
        entity: { sourceBody: body(block), bodies: body("Tool") },
      },
      {
        name: "Both",
        entityType: "adsk::fusion::CombineFeature",
        entity: {
          operation: 2,
          isNewComponent: true,
          isKeepToolBodies: true,
          bodies: body(block, "Left", "Right", "Tool"),
        },
        inputs: { targetBody: { name: block }, toolBodies: body("Tool") },
      },
    );
    expect(planFromProbe(probe).report).toContain(
      "Both: not imported yet, because it puts 2 bodies in a new component, not one",
    );
  });

  // Cut and pasted bodies are the same bodies under new names.  A pattern's
  // copies are one body here, so the renamed ones must still count as copies:
  // a step on one of them would otherwise change them all.
  it("renames pasted bodies, and still knows a pattern's copies by the new names", () => {
    const body = (...names) => ({
      items: names.map((name) => ({ type: "adsk::fusion::BRepBody", name })),
    });
    const paste = (from, to) => ({
      name: "Paste",
      entityType: "adsk::fusion::CutPasteBody",
      entity: { bodies: body(...to) },
      inputs: { sourceBody: body(...from) },
    });
    const run = (from, to) => {
      const bodies = new Set(["A", "B", "Lid"]);
      const patterns = new Map([["A", ["A", "B"]]]);
      const report = [];
      const step = pasteStep(paste(from, to), bodies, patterns, report);
      return { step, bodies: [...bodies].sort(), patterns, report };
    };
    const both = run(["A", "B"], ["Foot", "Foot (1)"]);
    expect(both.step.pairs).toEqual([
      ["A", "Foot"],
      ["B", "Foot (1)"],
    ]);
    expect(both.bodies).toEqual(["Foot", "Foot (1)", "Lid"]);
    expect(both.patterns.get("A")).toEqual(["Foot", "Foot (1)"]);

    const kept = run(["Lid"], ["Lid"]);
    expect(kept.step.pairs).toEqual([]);
    expect(kept.report).toEqual([]);

    const uneven = run(["A", "B"], ["Foot"]);
    expect(uneven.step).toBeNull();
    expect(uneven.bodies).toEqual(["A", "B", "Lid"]);
    expect(uneven.report[0]).toContain("moves 2 bodies and leaves 1");
  });

  // Fusion's CopyPasteBody names its source and its copy; with more than one
  // body nothing pairs them up, so that is skipped rather than guessed.
  it("plans a copied body from its source, and skips a copy of several", () => {
    const probe = read("fusion-block-probe.json");
    const body = (...names) => ({
      items: names.map((name) => ({ type: "adsk::fusion::BRepBody", name })),
    });
    const copy = (name, from, to) => ({
      name,
      entityType: "adsk::fusion::CopyPasteBody",
      entity: { sourceBody: body(...from), bodies: body(...to) },
    });
    const block = planFromProbe(probe).steps.at(-1).bodyName;
    probe.timeline.push(
      copy("Copy1", [block], [`${block} (1)`]),
      copy("Copy2", [block, `${block} (1)`], ["a", "b"]),
      copy("Copy3", ["Ghost"], ["Ghost (1)"]),
    );
    const plan = planFromProbe(probe);
    // reads/writes name what a failed step taints for the executor: a copy
    // built from a broken body is broken too.
    expect(plan.steps.filter((s) => s.kind === "copy")).toEqual([
      {
        kind: "copy",
        name: "Copy1",
        from: block,
        to: `${block} (1)`,
        reads: [`body:${block}`],
        writes: [`body:${block} (1)`],
      },
    ]);
    expect(plan.report).toContain(
      "Copy2: not imported yet, because it copies more than one body, and the dump doesn't say which copy came from which",
    );
    expect(plan.report).toContain(
      "Copy3: not imported yet, because its body Ghost was not imported",
    );
  });

  // Fusion extrudes a body's flat faces as it extrudes a sketch's profiles,
  // and so does PurpleCAD's Extrude tool: the step names the faces, which the
  // import finds again on the bodies it built.  Offset Faces is push/pull's
  // Offset mode.  What can't be said that way says why.
  it("plans face extrudes as extrudes of the faces, and Offset Faces as offsets", () => {
    const probe = read("fusion-block-probe.json");
    const block = planFromProbe(probe).steps.at(-1).bodyName;
    const face = (normal, z = 1) => ({
      type: "adsk::fusion::BRepFace",
      surface: "Plane",
      area: 4,
      point: [0, 0, z],
      normal,
    });
    const extrude = (
      name,
      operation,
      value,
      faces,
      participants = [block],
      extentOne = {
        type: "adsk::fusion::DistanceExtentDefinition",
        distance: { expression: "2 mm", value },
      },
    ) => ({
      name,
      entityType: "adsk::fusion::ExtrudeFeature",
      entity: {
        operation,
        extentOne,
        bodies: { items: [{ type: "adsk::fusion::BRepBody", name: block }] },
        participantBodies: participants.map((name) => ({
          type: "adsk::fusion::BRepBody",
          name,
        })),
      },
      inputs: { profile: { items: faces } },
    });
    const offsetFaces = (name, bodies) => ({
      name,
      entityType: "adsk::fusion::OffsetFacesFeature",
      entity: {
        distance: { expression: "-0.2 mm", value: -0.02 },
        bodies: {
          items: bodies.map((n) => ({
            type: "adsk::fusion::BRepBody",
            name: n,
          })),
        },
      },
      inputs: { inputFaces: [up] },
    });
    const up = face([0, 0, 1]);
    probe.timeline.push(
      extrude("Pull", 0, 0.2, [up]),
      extrude("Apart", 0, 0.2, [up, face([1, 0, 0])]),
      extrude("Both", 1, -0.2, [up], [block, "Other"]),
      extrude("Steps", 0, 0, [up, face([0, 0, 1], 2)], [block], {
        type: "adsk::fusion::ToEntityExtentDefinition",
        entity: face([0, 0, -1], 3),
      }),
      offsetFaces("Thin", [block]),
      offsetFaces("Thinner", [block, "Other"]),
    );
    const plan = planFromProbe(probe);
    const named = (n) => plan.steps.find((s) => s.name === n);
    // Fusion's Z-up face, in PurpleCAD's Y-up scene.
    expect(named("Pull")).toMatchObject({
      kind: "extrude",
      op: "join",
      targets: [block],
      depth: "2",
      startOffset: 0,
      profiles: [{ area: 4 }],
    });
    const [pick] = named("Pull").faces;
    expect(pick.normal.map((v) => Math.round(v * 1e9) / 1e9)).toEqual([
      0, 1, 0,
    ]);
    expect(named("Pull").sketch).toBeUndefined();
    expect(named("Thin")).toMatchObject({
      kind: "pushpull",
      offset: true,
      bodyName: block,
      distanceMm: -0.2,
    });
    for (const line of [
      "Apart: not imported yet, because its faces aren't all flat and facing one way",
      "Both: not imported yet, because its body Other was not imported",
      "Steps: not imported yet, because its faces are at different heights and it runs to a face",
      "Thinner: not imported yet, because its body Other was not imported",
    ])
      expect(plan.report).toContain(line);
  });

  // Which way a face extrude goes can be stored on the feature, where the API
  // can't read it: the chess board join that goes into its base goes outward
  // once its distance is edited.  Version 11 of the probe measures it, by
  // where the bodies gained or lost material either side of the start, and
  // that wins over the outward rule.
  it("builds a face extrude the way the probe measured Fusion built it", () => {
    const probe = read("fusion-block-probe.json");
    const block = planFromProbe(probe).steps.at(-1).bodyName;
    const face = (z, normal) => ({
      type: "adsk::fusion::BRepFace",
      surface: "Plane",
      area: 4,
      point: [0, 0, z],
      normal,
    });
    const up = face(1, [0, 0, 1]);
    const at = (t, before, after) => ({
      t,
      before: { [block]: before },
      after: { [block]: after },
    });
    const extrude = (name, operation, expression, value, samples, start) => ({
      name,
      entityType: "adsk::fusion::ExtrudeFeature",
      entity: {
        operation,
        extentOne: {
          type: "adsk::fusion::DistanceExtentDefinition",
          distance: { expression, value },
        },
        ...(start && { startExtent: start }),
        bodies: { items: [{ type: "adsk::fusion::BRepBody", name: block }] },
        participantBodies: [{ type: "adsk::fusion::BRepBody", name: block }],
      },
      inputs: { profile: { items: [up] } },
      ...(samples && {
        sides: {
          bodies: [block],
          faces: [{ point: up.point, normal: up.normal, samples }],
        },
      }),
    });
    // The cable guard's cut starts from the bottom face, 1 below the top.
    const fromBottom = {
      type: "adsk::fusion::FromEntityStartDefinition",
      entity: face(0, [0, 0, -1]),
      offset: { value: 0 },
    };
    probe.timeline.push(
      extrude("Inward", 0, "2 mm", 0.2, [
        at(0.1, "outside", "outside"),
        at(-0.1, "outside", "inside"),
      ]),
      extrude("Outward", 0, "2 mm", 0.2, [
        at(0.1, "outside", "inside"),
        at(-0.1, "outside", "outside"),
      ]),
      // Into material already there it adds nothing, as it doesn't here.
      extrude("Nothing", 0, "2 mm", 0.2, [
        at(0.1, "outside", "outside"),
        at(-0.1, "inside", "inside"),
      ]),
      extrude("Unsure", 0, "2 mm", 0.2, [
        at(0.1, "outside", "outside"),
        at(-0.1, "on", "inside"),
      ]),
      extrude("Unmeasured", 0, "2 mm", 0.2),
      extrude(
        "Up",
        1,
        "0.5 mm",
        0.05,
        [at(-0.975, "inside", "outside"), at(-1.025, "outside", "outside")],
        fromBottom,
      ),
      extrude(
        "Down",
        1,
        "0.5 mm",
        0.05,
        [at(-0.975, "inside", "inside"), at(-1.025, "inside", "outside")],
        fromBottom,
      ),
      // A cut through a face of a body it leaves alone (a model of the part
      // a case fits round) leaves that body as it was, whichever way it went.
      extrude("Bystander", 1, "-2 mm", -0.2, [
        {
          t: 0.1,
          before: { [block]: "outside", Meter: "outside" },
          after: { [block]: "outside", Meter: "outside" },
        },
        {
          t: -0.1,
          before: { [block]: "outside", Meter: "inside" },
          after: { [block]: "outside", Meter: "inside" },
        },
      ]),
    );
    const plan = planFromProbe(probe);
    const depth = (n) => plan.steps.find((s) => s.name === n)?.depth;
    const got = Object.fromEntries(
      [
        "Inward",
        "Outward",
        "Nothing",
        "Unsure",
        "Unmeasured",
        "Up",
        "Down",
        "Bystander",
      ].map((n) => [n, depth(n)]),
    );
    expect(got).toEqual({
      Inward: "-2",
      Outward: "2",
      Nothing: "-2",
      Unsure: "2",
      Unmeasured: "2",
      Up: "0.5",
      Down: "-0.5",
      Bystander: "-2",
    });
    const flipped = plan.report.filter((l) => l.includes("the other way"));
    expect(flipped).toEqual(
      ["Inward", "Nothing", "Down"].map(
        (n) =>
          `${n}: built the other way from its distance, which is the way Fusion built it`,
      ),
    );
  });

  // Combine's target and tools are read with the timeline rolled back, so
  // they are in `inputs`.  A tool that isn't kept is gone in Fusion, so a
  // later step that names it must not find it.
  it("plans a Combine from its rolled-back inputs, and forgets tools it consumes", () => {
    const probe = read("fusion-block-probe.json");
    const body = (name) => ({ type: "adsk::fusion::BRepBody", name });
    const copy = (name, from, to) => ({
      name,
      entityType: "adsk::fusion::CopyPasteBody",
      entity: {
        sourceBody: { items: [body(from)] },
        bodies: { items: [body(to)] },
      },
    });
    const combine = (name, target, tools, operation, isKeepToolBodies) => ({
      name,
      entityType: "adsk::fusion::CombineFeature",
      entity: { operation, isKeepToolBodies, isNewComponent: false },
      inputs: {
        targetBody: body(target),
        toolBodies: { items: tools.map(body) },
      },
    });
    const block = planFromProbe(probe).steps.at(-1).bodyName;
    probe.timeline.push(
      copy("Copy1", block, "A"),
      copy("Copy2", block, "B"),
      combine("Keep", block, ["A"], 1, true),
      combine("Eat", block, ["B"], 0, false),
      combine("Again", block, ["B"], 0, false),
      combine("Odd", block, ["A"], 3, false),
    );
    const plan = planFromProbe(probe);
    // A consumed tool is written as well as read: if the Combine fails, a
    // later step naming B must not find it as if it had been used up.
    expect(plan.steps.filter((s) => s.kind === "combine")).toEqual([
      {
        kind: "combine",
        name: "Keep",
        op: "difference",
        target: block,
        tools: ["A"],
        keepTools: true,
        reads: [`body:${block}`, "body:A"],
        writes: [`body:${block}`],
      },
      {
        kind: "combine",
        name: "Eat",
        op: "union",
        target: block,
        tools: ["B"],
        keepTools: false,
        reads: [`body:${block}`, "body:B"],
        writes: [`body:${block}`, "body:B"],
      },
    ]);
    expect(plan.report).toContain(
      "Again: not imported yet, because its body B was not imported",
    );
    expect(plan.report).toContain(
      "Odd: not imported yet, because its operation (3) isn't a join, cut or intersect",
    );
  });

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

  // Fusion can report a driving dimension with no parameter: the edging
  // stake's wall thicknesses move their lines when edited in Fusion, yet
  // there is no parameter behind them there either.  Reading the missing
  // parameter's value threw and failed the whole import; leaving the
  // dimension out stopped holding the wall.  Its own value holds it now, as a
  // number, and the alert says there is no variable for it.
  it("holds a dimension with no parameter at its own value", () => {
    const probe = read("fusion-block-probe.json");
    const sk = probe.timeline[0].entity;
    // The block's bottom and top edges, 10 mm apart.
    sk.dimensions = [
      {
        type: "adsk::fusion::SketchOffsetDimension",
        isDriving: true,
        line: {
          type: "adsk::fusion::SketchLine",
          entityToken: sk.curves[0].token,
        },
        entityTwo: {
          type: "adsk::fusion::SketchLine",
          entityToken: sk.curves[2].token,
        },
        parameter: null,
        value: 1,
      },
    ];
    const plan = planFromProbe(probe);
    expect(
      plan.steps[0].constraints,
      JSON.stringify(plan.steps[0].constraints),
    ).toContainEqual(
      expect.objectContaining({ type: "pointLineDistance", distance: "10" }),
    );
    expect(plan.report.join("\n")).toMatch(
      /Sketch1: a dimension has no parameter in Fusion, so it is held at 10 mm as a number/,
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

  // Symmetry picked on two curves in Fusion names the curves, not their ends.
  // The glow worm holder's arcs are paired that way (and by their ends too);
  // with the curves alone the pair was never found, and with both the curve
  // one was left out though the mirror held it.
  it("turns curves Fusion names whole as symmetric into mirror copies", () => {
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
    const axis = line(pt(1, 0), pt(1, 1), true);
    const a = line(pt(0.25, 0), pt(0.75, 0.5));
    const b = line(pt(1.25, 0.5), pt(1.75, 0));
    const c = arc(pt(0.5, 0.75), 0.25, 0, Math.PI / 2);
    const d = arc(pt(1.5, 0.75), 0.25, Math.PI / 2, Math.PI);
    const sym = (p, q, type) => ({
      type: "adsk::fusion::SymmetryConstraint",
      entityOne: { type: `adsk::fusion::${type}`, entityToken: p.token },
      entityTwo: { type: `adsk::fusion::${type}`, entityToken: q.token },
      symmetryLine: {
        type: "adsk::fusion::SketchLine",
        entityToken: axis.token,
      },
    });
    const probe = read("fusion-block-probe.json");
    probe.version = PROBE_VERSION;
    probe.timeline = [probe.timeline[0]];
    const sk = probe.timeline[0].entity;
    sk.curves = [axis, a, c, b, d];
    sk.constraints = [
      sym(b, a, "SketchLine"),
      sym(c, d, "SketchArc"),
      sym(c.start, d.end, "SketchPoint"),
    ];
    sk.dimensions = [];
    const plan = planFromProbe(probe);
    expect(
      plan.steps[0].constraints.filter((k) => k.type === "mirror"),
    ).toEqual([
      { type: "mirror", shapeIdx: 3, origIdx: 1, lineIdx: 0 },
      { type: "mirror", shapeIdx: 4, origIdx: 2, lineIdx: 0 },
    ]);
    expect(plan.report.join("\n")).not.toMatch(/left out/);
  });

  // A Fusion canvas is a picture on a plane; PurpleCAD's nearest thing is a
  // sketch's underlay, which shows while that sketch is being edited.  A
  // canvas turned 30 degrees on the block's sketch plane must land on that
  // sketch, centred where Fusion draws it, at its size and angle.
  const PNG =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  const canvasEntry = (u, v, m, extra = {}) => ({
    name: "Photo",
    entityType: "adsk::fusion::Canvas",
    entity: {
      type: "adsk::fusion::Canvas",
      name: "Photo",
      opacity: 40,
      imageData: PNG,
      plane: {
        origin: { array: [0, 0, 0] },
        uDirection: { array: u },
        vDirection: { array: v },
      },
      transform: { type: "adsk::core::Matrix2D", array: [...m, 0, 0, 1] },
      ...extra,
    },
  });

  it("puts a canvas under the sketch on its plane", () => {
    const probe = read("fusion-block-probe.json");
    const t = Math.PI / 6;
    const [w, h] = [4, 3];
    const m = [
      w * Math.cos(t),
      -h * Math.sin(t),
      1,
      w * Math.sin(t),
      h * Math.cos(t),
      2,
    ];
    probe.timeline.unshift(canvasEntry([1, 0, 0], [0, 1, 0], m));
    const plan = planFromProbe(probe);
    const sketch = plan.steps.find((s) => s.kind === "sketch");
    const u = sketch.underlay;
    expect(u.dataUrl).toBe(PNG);
    expect(u.widthMm).toBeCloseTo(40, 9);
    expect(u.imageAspect).toBeCloseTo(0.75, 9);
    expect(u.rotationDeg).toBeCloseTo(30, 9);
    expect(u.opacity).toBe(0.4);
    // The picture's centre: its corner (1, 2) plus half of each edge.
    expect(u.offsetX).toBeCloseTo(1 + (m[0] + m[1]) / 2, 9);
    expect(u.offsetY).toBeCloseTo(2 + (m[3] + m[4]) / 2, 9);
    expect(plan.report).toContain("Photo: the underlay of Sketch1");
  });

  // An underlay turns and scales but can't flip.  Seen from the sketch's
  // side, a canvas whose plane faces the other way reads mirrored, so it gets
  // an empty sketch of its own, framed on the picture, where it was in the
  // timeline.
  it("gives a canvas its own sketch when no sketch sees it the right way round", () => {
    const probe = read("fusion-block-probe.json");
    probe.timeline.unshift(
      canvasEntry([0, 1, 0], [1, 0, 0], [4, 0, 0, 0, 3, 0]),
    );
    const plan = planFromProbe(probe);
    const [own, block] = plan.steps;
    expect(block.underlay).toBeUndefined();
    expect(own).toMatchObject({ kind: "sketch", name: "Photo", shapes: [] });
    expect(own.underlay).toMatchObject({
      offsetX: 0,
      offsetY: 0,
      rotationDeg: 0,
    });
    expect(own.underlay.widthMm).toBeCloseTo(40, 9);
    // Centred on the picture: Fusion (1.5, 2, 0), Z up, is scene (1.5, 0, -2).
    expect(own.position.x).toBeCloseTo(1.5, 9);
    expect(own.position.y).toBeCloseTo(0, 9);
    expect(own.position.z).toBeCloseTo(-2, 9);
    expect(plan.report.join("\n")).toMatch(/left off Sketch1.*mirrored/);
  });

  // A canvas in a component sits on a plane in that component's frame, so
  // its picture goes where the component's placing moves it, like the
  // component's sketches.
  it("moves a canvas with the component it is in", () => {
    const probe = read("fusion-block-probe.json");
    probe.version = 12;
    probe.occurrences = [
      {
        name: "Part:1",
        component: "Part",
        transform: [1, 0, 0, 1, 0, 1, 0, 2, 0, 0, 1, 3, 0, 0, 0, 1],
      },
    ];
    probe.timeline.unshift({
      ...canvasEntry([0, 1, 0], [1, 0, 0], [4, 0, 0, 0, 3, 0]),
      component: "Part",
    });
    const own = planFromProbe(probe).steps[0];
    expect(own).toMatchObject({ kind: "sketch", name: "Photo" });
    // Fusion's (1.5, 2, 0) moved by (1, 2, 3) is (2.5, 4, 3): scene (2.5, 3, -4).
    expect(["x", "y", "z"].map((k) => +own.position[k].toFixed(9) + 0)).toEqual(
      [2.5, 3, -4],
    );
  });

  // A probe before version 4 has only the path of Fusion's temporary copy.
  it("says when a canvas's picture isn't in the dump", () => {
    const probe = read("fusion-block-probe.json");
    probe.timeline.unshift(
      canvasEntry([1, 0, 0], [0, 1, 0], [4, 0, 0, 0, 3, 0], {
        imageData: undefined,
        imageFilename: "/tmp/gone.jpg",
      }),
    );
    const plan = planFromProbe(probe);
    expect(plan.steps.some((s) => s.underlay)).toBe(false);
    expect(plan.report).toContain(
      "Photo: the picture isn't in this dump; version 4 of the probe includes it",
    );
  });

  // Before version 5 the probe wrote at most 25 items of any list.  A medal's
  // lettering, one extrude of 33 profiles, came across as 25 and 8 letters
  // were silently never cut (138.7 mm3 of the body).  A list the dump says
  // holds more than it lists must stop that step, not build part of it.
  it("refuses an extrude or fillet whose list the probe cut short", () => {
    const plate = read("fusion-plate-probe.json");
    const cut = plate.timeline.find((e) => e.name === "Extrude2");
    cut.entity.profile.count = 2;
    const plan = planFromProbe(plate);
    expect(plan.steps.find((s) => s.name === "Extrude2")).toBeUndefined();
    expect(plan.report).toContain(
      "Extrude2: not imported yet, because the dump lists only 1 of its 2 profiles; version 5 of the probe writes them all",
    );

    const block = read("fusion-block-probe.json");
    const fillet = block.timeline.find((e) =>
      e.entityType.endsWith("FilletFeature"),
    );
    fillet.inputs.edgeSets.items[0].edges.count = 30;
    const blockPlan = planFromProbe(block);
    expect(blockPlan.steps.some((s) => s.kind === "fillet")).toBe(false);
    expect(blockPlan.report.join("\n")).toMatch(
      /edge set 1 not imported, because the dump lists only 1 of its 30 edges and faces/,
    );
  });

  // An extrude that runs up to a face: when the face is flat and parallel to
  // the sketch it is a plain extrude by the distance from its start to the
  // face, less Fusion's offset.  The medal's centre boss runs from its ring's
  // top (3.6 mm) to 0.5 mm short of the rim's top (5.0 mm): 0.9 mm.
  it("turns an extrude up to a parallel face into its distance", () => {
    const probe = read("fusion-plate-probe.json");
    const boss = probe.timeline.find((e) => e.name === "Extrude3");
    const face = (normal) => ({
      type: "adsk::fusion::BRepFace",
      surface: "Plane",
      point: [1, 0.5, 0.9],
      normal,
    });
    // The rim's top faces up, away from the sketch, as the medal's does: the
    // offset runs along the face's normal, so -0.5 mm is 0.5 mm below it.
    // This used to face down and expect the same 3.5 mm, which was the old
    // rule's answer -- offsets taken along the sketch's normal whichever way
    // the face looked.  A face looking back runs the other way (the test of
    // offsets along the face's own normal).
    boss.entity.extentOne = {
      type: "adsk::fusion::ToEntityExtentDefinition",
      entity: face([0, 0, 1]),
      offset: { value: -0.05 },
    };
    const plan = planFromProbe(probe);
    const step = plan.steps.find((s) => s.name === "Extrude3");
    // From the plate's top at 5 mm to 9 mm, less 0.5 mm.
    expect(step.depth).toBe("3.5");
    expect(plan.report).toContain(
      "Extrude3: runs up to a face, so its depth is fixed at 3.5 mm",
    );

    boss.entity.extentOne.entity = face([0, 0.6, 0.8]);
    const slanted = planFromProbe(probe);
    expect(slanted.steps.find((s) => s.name === "Extrude3")).toBeUndefined();
    expect(slanted.report).toContain(
      "Extrude3: not imported yet, because it runs up to a face that isn't parallel to its sketch",
    );
  });

  // A sketch can be missing from the dump's timeline: inside a collapsed
  // timeline group (which probes before version 7 didn't list) or a Base
  // Feature.  Placing an extrude up to a face on it read the missing
  // sketch's transform and threw; the extrude, by a distance or to a face,
  // has nothing to be built on, so it is skipped and says why.
  it("skips an extrude whose sketch the dump doesn't have, rather than throwing", () => {
    const probe = read("fusion-plate-probe.json");
    probe.timeline = probe.timeline.filter((e) => e.name !== "Features");
    probe.timeline.find((e) => e.name === "Extrude3").entity.extentOne = {
      type: "adsk::fusion::ToEntityExtentDefinition",
      entity: {
        type: "adsk::fusion::BRepFace",
        surface: "Plane",
        point: [1, 0.5, 0.9],
        normal: [0, 0, -1],
      },
    };
    const plan = planFromProbe(probe);
    for (const name of ["Extrude2", "Extrude3"]) {
      expect(plan.steps.find((s) => s.name === name)).toBeUndefined();
      expect(plan.report).toContain(
        `${name}: not imported yet, because its sketch Features wasn't imported`,
      );
    }
  });

  // Fusion can extrude a sketch text object itself.  Its items name no
  // sketch, and the one-sketch check passed them as a single undefined
  // sketch -- the planner then threw on the missing sketch's placement.
  // Text extrudes are imported now, found by their characters and place
  // among the sketches' texts; one that matches no sketch text is skipped
  // with that reason (this used to expect "it extrudes a SketchText").
  it("skips an extrude of sketch text it can't find, rather than throwing", () => {
    const probe = read("fusion-plate-probe.json");
    const cut = probe.timeline.find((e) => e.name === "Extrude2");
    cut.entity.profile.items = [
      {
        type: "adsk::fusion::SketchText",
        text: "Hi",
        position: { array: [0, 0, 0] },
      },
    ];
    const plan = planFromProbe(probe);
    expect(plan.steps.find((s) => s.name === "Extrude2")).toBeUndefined();
    expect(plan.report).toContain(
      "Extrude2: not imported yet, because its text isn't in any sketch the dump has",
    );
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

  // Fusion lists an extrude's bodies at the END of its timeline, so it can
  // name lumps a step split off a body as bodies of their own.  Here a body's
  // lumps stay one body, which the executor gives every name -- unless a cut
  // of several bodies made them, when nothing says whose lump is whose.
  it("counts the lumps Fusion lists after a join as its body, but not after a cut of several", () => {
    const probe = read("fusion-plate-probe.json");
    const body = (name) => ({ type: BODY, name });
    const step = (from, name, participants, bodies) => {
      const s = structuredClone(probe.timeline.find((e) => e.name === from));
      s.name = name;
      s.inputs = { participantBodies: participants.map(body) };
      s.entity.bodies.items = bodies.map(body);
      return s;
    };
    probe.timeline.push(
      {
        name: "Copy1",
        entityType: "adsk::fusion::CopyPasteBody",
        entity: {
          sourceBody: { items: [body("Plate")] },
          bodies: { items: [body("Lid")] },
        },
      },
      step("Extrude3", "Boss", ["Plate"], ["Plate", "Split"]),
      step("Extrude2", "Hole", ["Split"], ["Split"]),
      step("Extrude2", "Both", ["Plate", "Lid"], ["Plate", "Lid", "Shard"]),
      step("Extrude2", "Last", ["Shard"], ["Shard"]),
    );
    const plan = planFromProbe(probe);
    expect(plan.steps.map((s) => s.name)).toEqual(
      expect.arrayContaining(["Boss", "Hole", "Both"]),
    );
    expect(plan.report).toContain(
      "Last: not imported yet, because its body Shard was not imported",
    );
  });
});

// Fusion's CircularPatternFeature of one body as the probe writes it: what it
// patterns under `inputs` (read with the timeline rolled back), where each
// instance is (row-major transforms, the first one the source itself), and
// the bodies after it, the source among them.
const BODY = "adsk::fusion::BRepBody";
function circularPattern(
  name,
  source,
  copies,
  { count, degrees, at, origin = [0, 0, 0], patterns = BODY },
) {
  const o = new THREE.Vector3(...origin);
  const turn = (deg) =>
    new THREE.Matrix4()
      .makeTranslation(o.x, o.y, o.z)
      .multiply(
        new THREE.Matrix4().makeRotationAxis(
          new THREE.Vector3(0, 0, 1),
          (deg * Math.PI) / 180,
        ),
      )
      .multiply(new THREE.Matrix4().makeTranslation(-o.x, -o.y, -o.z))
      .transpose().elements;
  const body = (n) => ({ type: BODY, name: n });
  return {
    name,
    entityType: "adsk::fusion::CircularPatternFeature",
    entity: {
      quantity: { value: count },
      totalAngle: { value: (degrees * Math.PI) / 180 },
      isSymmetric: false,
      suppressedElementsIds: [],
      bodies: {
        count: copies.length + 1,
        items: [...copies, source].map(body),
      },
    },
    inputs: {
      inputEntities: { items: [{ type: patterns, name: source }] },
      axis: {
        geometry: {
          origin: { array: origin },
          direction: { array: [0, 0, 1] },
        },
      },
      patternElements: {
        items: (at ?? []).map((deg, id) => ({
          id,
          transform: { array: turn(deg) },
        })),
      },
    },
  };
}

describe("circular patterns", () => {
  const plate = () => read("fusion-plate-probe.json");
  const body = (name) => ({ type: BODY, name });
  const combine = (name, tools) => ({
    name,
    entityType: "adsk::fusion::CombineFeature",
    entity: { operation: 0, isKeepToolBodies: false, isNewComponent: false },
    inputs: {
      targetBody: body("Plate"),
      toolBodies: { items: tools.map(body) },
    },
  });

  // A full turn is spaced as PurpleCAD spaces it, so it needs no instance
  // to say which way it goes; a part turn is spaced end to end, so its
  // count of 3 over 90 degrees puts copies 45 degrees apart, and the
  // instances' transforms say which way.
  it("plans a pattern of a body as one body of copies, turning as Fusion's instances do", () => {
    const probe = plate();
    probe.timeline.push(
      circularPattern("Ring", "Plate", ["c1", "c2", "c3"], {
        count: 4,
        degrees: 360,
      }),
      circularPattern("Fan", "Plate", ["f1", "f2"], {
        count: 3,
        degrees: 90,
        at: [0, -45, -90],
        origin: [0.5, 0, 0],
      }),
    );
    const plan = planFromProbe(probe);
    const ring = plan.steps.find((s) => s.name === "Ring");
    const fan = plan.steps.find((s) => s.name === "Fan");
    expect(plan.report.join("\n")).not.toMatch(/Ring|Fan/);
    expect(ring).toMatchObject({
      kind: "pattern",
      source: "Plate",
      copies: ["c1", "c2", "c3"],
      count: 4,
    });
    expect(ring.angleRad).toBeCloseTo(2 * Math.PI, 12);
    // Fusion's Z-up axis is the scene's Y; an origin 5 mm along x stays there.
    expect(
      [ring.axisDir.x, ring.axisDir.y, ring.axisDir.z].map((v) => v + 0),
    ).toEqual([0, 1, 0].map((v) => expect.closeTo(v, 12)));
    expect(fan.count).toBe(3);
    // PurpleCAD turns copy k by angleRad * k / count: -135 degrees over 3.
    expect(fan.angleRad).toBeCloseTo((-3 * Math.PI) / 4, 12);
    expect(fan.axisOrigin.x).toBeCloseTo(0.5, 12);
  });

  it("skips a pattern it can't make, saying why", () => {
    const probe = plate();
    probe.timeline.push(
      circularPattern("Faces", "Plate", ["a1"], {
        count: 2,
        degrees: 360,
        patterns: "adsk::fusion::BRepFace",
      }),
      // Symmetric: the instances spread both ways from the source.
      circularPattern("Both", "Plate", ["b1", "b2"], {
        count: 3,
        degrees: 90,
        at: [-45, 0, 45],
      }),
      circularPattern("Blind", "Plate", ["d1", "d2"], {
        count: 3,
        degrees: 90,
      }),
      circularPattern("Short", "Plate", ["e1"], { count: 3, degrees: 360 }),
    );
    const plan = planFromProbe(probe);
    expect(plan.steps.filter((s) => s.kind === "pattern")).toEqual([]);
    expect(plan.report).toEqual(
      expect.arrayContaining([
        "Faces: not imported yet, because it patterns a BRepFace, not a body",
        "Both: not imported yet, because its instances aren't where a circular pattern puts them",
        "Blind: not imported yet, because the dump doesn't say where its instances are",
        "Short: not imported yet, because it makes 1 bodies for 2 copies",
      ]),
    );
  });

  // A pattern's copies are one body in PurpleCAD: a step taking some of them
  // would change them all.  It is skipped, and whatever it would have
  // consumed is still there for the next step, which takes them all.  A join
  // that takes them all merges them into its body, so they're gone after it.
  it("refuses a step that takes only some of a pattern's copies", () => {
    const probe = plate();
    const join = structuredClone(
      probe.timeline.find((e) => e.name === "Extrude3"),
    );
    join.name = "Merge";
    join.inputs = { participantBodies: ["Plate", "c2", "c3"].map(body) };
    probe.timeline.push(
      circularPattern("Ring", "Plate", ["c1", "c2", "c3"], {
        count: 4,
        degrees: 360,
      }),
      combine("Some", ["c1"]),
      combine("All", ["c1", "c2", "c3"]),
      circularPattern("Ring2", "Plate", ["r1", "r2"], {
        count: 3,
        degrees: 360,
      }),
      join,
    );
    const plan = planFromProbe(probe);
    expect(plan.steps.map((s) => s.name)).toEqual(
      expect.arrayContaining(["Ring", "All", "Ring2"]),
    );
    expect(plan.steps.map((s) => s.name)).not.toContain("Some");
    expect(plan.report).toContain(
      "Some: not imported yet, because it changes only some of Ring's copies, which PurpleCAD makes as one body",
    );
    // c2 and c3 went into the Plate with All, so Merge can't find them.
    expect(plan.report).toContain(
      "Merge: not imported yet, because its body c2, c3 was not imported",
    );

    const merged = plate();
    const all = structuredClone(join);
    all.inputs = { participantBodies: ["Plate", "r1", "r2"].map(body) };
    merged.timeline.push(
      circularPattern("Ring2", "Plate", ["r1", "r2"], {
        count: 3,
        degrees: 360,
      }),
      all,
      combine("After", ["r1"]),
    );
    const after = planFromProbe(merged);
    expect(after.steps.find((s) => s.name === "Merge").targets).toEqual([
      "Plate",
      "r1",
      "r2",
    ]);
    expect(after.report).toContain(
      "After: not imported yet, because its body r1 was not imported",
    );
  });

  // Fusion keeps the target copy and cuts the others away from it; here the
  // copies are one body, so there is nothing to keep apart.
  it("refuses cutting or intersecting a pattern's copies with each other", () => {
    const probe = plate();
    const cut = combine("Cut", ["c2", "c3"]);
    cut.inputs.targetBody = body("c1");
    cut.entity.operation = 1;
    const meet = structuredClone(cut);
    meet.name = "Meet";
    meet.entity.operation = 2;
    probe.timeline.push(
      circularPattern("Ring", "Plate", ["c1", "c2", "c3"], {
        count: 4,
        degrees: 360,
      }),
      cut,
      meet,
    );
    const plan = planFromProbe(probe);
    expect(plan.steps.map((s) => s.name)).not.toContain("Cut");
    expect(plan.steps.map((s) => s.name)).not.toContain("Meet");
    expect(plan.report).toContain(
      "Cut: not imported yet, because it cuts Ring's copies with each other, which PurpleCAD makes as one body",
    );
    expect(plan.report).toContain(
      "Meet: not imported yet, because it intersects Ring's copies with each other, which PurpleCAD makes as one body",
    );
  });
});

// Fusion's RectangularPatternFeature of bodies as the probe writes it (the
// chess board's R-Pattern1): each direction's count, distance (cm) and
// direction, whether the distance is the whole extent or the spacing, where
// the instances are (moves, row-major), and the bodies after it, the sources
// among them.
function rectangularPattern(
  name,
  sources,
  copies,
  { one, two, extent = true, at = [], patterns = BODY, symmetric = false },
) {
  const body = (n) => ({ type: BODY, name: n });
  const move = ([x, y, z]) => [1, 0, 0, x, 0, 1, 0, y, 0, 0, 1, z, 0, 0, 0, 1];
  return {
    name,
    entityType: "adsk::fusion::RectangularPatternFeature",
    entity: {
      quantityOne: { value: one[0] },
      distanceOne: { value: one[1] },
      directionOne: { array: one[2] },
      quantityTwo: { value: two?.[0] ?? 1 },
      distanceTwo: { value: two?.[1] ?? 0 },
      directionTwo: two ? { array: two[2] } : null,
      patternDistanceType: extent ? 0 : 1,
      isSymmetricInDirectionOne: symmetric,
      isSymmetricInDirectionTwo: false,
      suppressedElementsIds: [],
      bodies: {
        count: copies.length + sources.length,
        items: [...copies, ...sources].map(body),
      },
      patternElements: {
        items: at.map((p, id) => ({ id, transform: { array: move(p) } })),
      },
    },
    inputs: {
      inputEntities: {
        items: sources.map((n) => ({ type: patterns, name: n })),
      },
    },
  };
}

describe("rectangular patterns", () => {
  const body = (name) => ({ type: BODY, name });
  // The plate and a copy of it, so a pattern can take two bodies.
  const plateAndLid = () => {
    const probe = read("fusion-plate-probe.json");
    probe.timeline.push({
      name: "Copy1",
      entityType: "adsk::fusion::CopyPasteBody",
      entity: {
        sourceBody: { items: [body("Plate")] },
        bodies: { items: [body("Lid")] },
      },
    });
    return probe;
  };

  // The chess board's pattern: two bodies, two along Fusion's Y and more
  // along -X, its distances the whole extent of each row.  PurpleCAD's grid
  // runs along the scene's axes (Fusion's Y is the scene's -z), and its
  // pattern takes one body, so there is one per body, each holding the copies
  // Fusion named after it.
  it("plans a grid of bodies along Fusion's axes, one pattern per body", () => {
    const probe = plateAndLid();
    probe.timeline.push(
      rectangularPattern(
        "R-Pattern1",
        ["Plate", "Lid"],
        [
          "Plate (1)",
          "Lid (2)",
          "Plate (3)",
          "Lid (1)",
          "Plate (2)",
          "Lid (3)",
        ],
        {
          one: [2, 3, [0, 1, 0]],
          two: [2, 4, [-1, 0, 0]],
          at: [
            [0, 0, 0],
            [0, 3, 0],
            [-4, 0, 0],
            [-4, 3, 0],
          ],
        },
      ),
      // Three 1.5 cm apart up Fusion's Z, the scene's y.
      rectangularPattern("Spaced", ["Plate"], ["Plate (4)", "Plate (5)"], {
        one: [3, 1.5, [0, 0, 1]],
        extent: false,
        at: [
          [0, 0, 0],
          [0, 0, 1.5],
          [0, 0, 3],
        ],
      }),
    );
    // One body's copies are its own, though Fusion doesn't name them after it.
    probe.timeline.push(
      rectangularPattern("Plain", ["Lid"], ["Body7", "Body8"], {
        one: [3, 3, [0, 1, 0]],
      }),
      // A negative distance runs back along its direction.  Fusion lists only
      // the body it copied here, and the probe the ones it found afterwards.
      {
        ...rectangularPattern("Back", ["Lid"], [], {
          one: [3, -2, [0, 0, 1]],
          extent: false,
          at: [
            [0, 0, 0],
            [0, 0, -4],
          ],
        }),
        solids: {
          files: [{ file: "x.step", bodies: [body("Down 1"), body("Down 2")] }],
          gone: [],
        },
      },
    );
    const plan = planFromProbe(probe);
    const back = plan.steps.find((s) => s.name === "Back");
    expect(back?.copies, plan.report.join("\n")).toEqual(["Down 1", "Down 2"]);
    expect(back.grid).toMatchObject({ countX: 1, countY: 3, countZ: 1 });
    expect(back.grid.dy).toBeCloseTo(-2, 12);
    expect(plan.steps.find((s) => s.name === "Plain")).toMatchObject({
      source: "Lid",
      copies: ["Body7", "Body8"],
    });
    expect(plan.report.join("\n")).not.toMatch(/R-Pattern1|Spaced|Plain/);
    const grid = { countX: 2, countY: 1, countZ: 2, dx: -4, dy: 0, dz: -3 };
    const patterns = plan.steps.filter((s) => s.kind === "pattern");
    expect(patterns.map((s) => s.bodyName)).toEqual([
      "R-Pattern1 (Plate)",
      "R-Pattern1 (Lid)",
      "Spaced",
      "Plain",
      "Back",
    ]);
    expect(patterns[0]).toMatchObject({
      patternType: "rectangular",
      source: "Plate",
      copies: ["Plate (1)", "Plate (3)", "Plate (2)"],
      count: 4,
    });
    expect(patterns[1]).toMatchObject({
      source: "Lid",
      copies: ["Lid (2)", "Lid (1)", "Lid (3)"],
    });
    for (const [k, v] of Object.entries(grid)) {
      expect(patterns[0].grid[k], `R-Pattern1 ${k}`).toBeCloseTo(v, 12);
      expect(patterns[1].grid[k], `R-Pattern1 (Lid) ${k}`).toBeCloseTo(v, 12);
    }
    expect(patterns[2].grid).toMatchObject({ countX: 1, countY: 3, countZ: 1 });
    expect(patterns[2].grid.dy).toBeCloseTo(1.5, 12);
  });

  // Each body's copies are one body here, so a later step taking only some
  // of either body's copies is refused, as for a circular pattern -- the
  // first body's too, though the second body's pattern has the same name.
  it("refuses a step that takes only some of one body's copies", () => {
    const probe = plateAndLid();
    probe.timeline.push(
      rectangularPattern(
        "R-Pattern1",
        ["Plate", "Lid"],
        ["Plate (1)", "Plate (2)", "Lid (1)", "Lid (2)"],
        { one: [3, 3, [0, 1, 0]] },
      ),
      {
        name: "Some",
        entityType: "adsk::fusion::CombineFeature",
        entity: {
          operation: 0,
          isKeepToolBodies: false,
          isNewComponent: false,
        },
        inputs: {
          targetBody: body("Lid"),
          toolBodies: { items: [body("Plate (1)")] },
        },
      },
    );
    const plan = planFromProbe(probe);
    expect(plan.steps.map((s) => s.name)).not.toContain("Some");
    expect(plan.report).toContain(
      "Some: not imported yet, because it changes only some of R-Pattern1 (Plate)'s copies, which PurpleCAD makes as one body",
    );
  });

  // A card holder's pattern built as one body left two cuts and a join of
  // single copies with nothing to work on, and the finished part was wrong.
  it("takes Fusion's copies when a later step changes only some of them", () => {
    const probe = plateAndLid();
    const solid = (name, x) => ({
      ...body(name),
      isSolid: true,
      volume: 1,
      min: [x, 0, 0],
      max: [x + 1, 1, 1],
    });
    probe.timeline.push(
      {
        ...rectangularPattern("R-Pattern1", ["Plate"], ["Body7", "Body8"], {
          one: [3, 3, [0, 1, 0]],
        }),
        solids: {
          files: [
            {
              file: "copies.step",
              bodies: [solid("Body7", 3), solid("Body8", 6)],
            },
          ],
          gone: [],
        },
      },
      {
        name: "Some",
        entityType: "adsk::fusion::CombineFeature",
        entity: {
          operation: 0,
          isKeepToolBodies: false,
          isNewComponent: false,
        },
        inputs: {
          targetBody: body("Lid"),
          toolBodies: { items: [body("Body7")] },
        },
      },
    );
    const plan = planFromProbe(probe);
    expect(plan.steps.filter((s) => s.kind === "pattern")).toEqual([]);
    expect(plan.steps.find((s) => s.name === "R-Pattern1")).toMatchObject({
      kind: "solids",
      bodies: [{ name: "Body7" }, { name: "Body8" }],
    });
    expect(plan.steps.find((s) => s.name === "Some")).toMatchObject({
      kind: "combine",
      tools: ["Body7"],
    });
    expect(plan.report).toContain(
      "R-Pattern1: not rebuilt, because a later step changes only some of its copies",
    );
  });

  it("skips a rectangular pattern it can't make, saying why", () => {
    const probe = plateAndLid();
    const one = [2, 3, [0, 1, 0]];
    probe.timeline.push(
      rectangularPattern("Slanted", ["Plate"], ["a1"], {
        one: [2, 3, [1, 1, 0]],
      }),
      rectangularPattern("Both", ["Plate"], ["b1", "b2"], {
        one: [3, 3, [0, 1, 0]],
        symmetric: true,
      }),
      // Fusion's names say nothing about which body these copy.
      rectangularPattern("Renamed", ["Plate", "Lid"], ["c1", "c2"], { one }),
      rectangularPattern("Elsewhere", ["Plate"], ["Plate (1)"], {
        one,
        at: [
          [0, 0, 0],
          [0, 5, 0],
        ],
      }),
      rectangularPattern("Faces", ["Plate"], ["e1"], {
        one,
        patterns: "adsk::fusion::BRepFace",
      }),
    );
    const plan = planFromProbe(probe);
    expect(plan.steps.filter((s) => s.kind === "pattern")).toEqual([]);
    expect(plan.report).toEqual(
      expect.arrayContaining([
        "Slanted: not imported yet, because its directions don't lie along two different axes",
        "Both: not imported yet, because it spreads both ways from its bodies",
        "Renamed: not imported yet, because Fusion's names for its copies don't say which body each copies",
        "Elsewhere: not imported yet, because its instances aren't where a rectangular pattern puts them",
        "Faces: not imported yet, because it patterns a BRepFace, not a body",
      ]),
    );
  });
});

describe("components", () => {
  // The plate's body in a component of its own, as Fusion lists them: the
  // design's components, each occurrence with its transform (row-major, cm),
  // and which component each body is in.  The root is the component no
  // occurrence places.
  const withComponents = (bodies, occurrences) => {
    const probe = read("fusion-plate-probe.json");
    probe.components = [
      "Design",
      ...new Set(occurrences.map((o) => o.component)),
    ];
    probe.occurrences = occurrences;
    probe.bodies = bodies.map(([component, name]) => ({ component, name }));
    probe.timeline.unshift({
      name: "Part:1",
      entityType: "adsk::fusion::Occurrence",
      entity: {},
    });
    return probe;
  };
  const moved = [1, 0, 0, 1, 0, 1, 0, 2, 0, 0, 1, 3, 0, 0, 0, 1];
  const still = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

  // Fusion's (1, 2, 3) cm is the scene's (1, 3, -2): Z-up to Y-up.
  it("plans a component for each occurrence, moved where Fusion places it", () => {
    const plan = planFromProbe(
      withComponents(
        [["Part", "Plate"]],
        [{ name: "Part:1", component: "Part", transform: moved }],
      ),
    );
    expect(plan.report.join("\n")).not.toMatch(/Part/);
    expect(plan.components).toHaveLength(1);
    const [part] = plan.components;
    expect(part).toMatchObject({
      name: "Part",
      component: "Part",
      bodyNames: ["Plate"],
    });
    const at = new THREE.Vector3().setFromMatrixPosition(
      new THREE.Matrix4().fromArray(part.moves[0]),
    );
    expect(at.toArray().map((v) => +v.toFixed(12) + 0)).toEqual([1, 3, -2]);
  });

  // A component placed twice is two components here, named by occurrence;
  // one placed where it was drawn needs no move.
  it("names each placing of a component used twice, and moves only what moved", () => {
    const plan = planFromProbe(
      withComponents(
        [["Part", "Plate"]],
        [
          { name: "Part:1", component: "Part", transform: still },
          { name: "Part:2", component: "Part", transform: moved },
        ],
      ),
    );
    expect(plan.components.map((c) => [c.name, c.moves[0] === null])).toEqual([
      ["Part:1", true],
      ["Part:2", false],
    ]);
  });

  // A version 12 dump says which component each feature is in, and the
  // feature is built where that component's first placing puts it: the
  // sketch moves with it and the body needs no move afterwards, while a
  // second placing still moves its copy from there.
  it("builds a component's features where its placing puts them, given their component", () => {
    const probe = withComponents(
      [["Part", "Plate"]],
      [
        { name: "Part:1", component: "Part", transform: moved },
        { name: "Part:2", component: "Part", transform: still },
      ],
    );
    probe.version = 12;
    for (const e of probe.timeline)
      if (e.name === "Outline" || e.name === "Extrude1") e.component = "Part";
    const plan = planFromProbe(probe);
    const outline = plan.steps.find((s) => s.name === "Outline");
    const features = plan.steps.find((s) => s.name === "Features");
    // Fusion's (1, 2, 3) cm is the scene's (1, 3, -2).
    const shift = ["x", "y", "z"].map(
      (k) => +(outline.position[k] - features.position[k]).toFixed(12) + 0,
    );
    expect(shift).toEqual([1, 3, -2]);
    expect(plan.components.map((c) => c.name)).toEqual(["Part:1", "Part:2"]);
    expect(plan.components[0].moves).toEqual([null]);
    const back = new THREE.Vector3().setFromMatrixPosition(
      new THREE.Matrix4().fromArray(plan.components[1].moves[0]),
    );
    expect(back.toArray().map((v) => +v.toFixed(12) + 0)).toEqual([-1, -3, 2]);
  });

  // A pattern's copies are one body here.  Pasted into a component standing
  // elsewhere, they move there together: a move for each name would carry the
  // one body on again and again.
  it("moves a pattern's copies once when they are pasted into another component", () => {
    const names = (...list) => ({
      items: list.map((name) => ({ type: "adsk::fusion::BRepBody", name })),
    });
    const probe = withComponents(
      [
        ["Part", "p1"],
        ["Part", "p2"],
      ],
      [{ name: "Part:1", component: "Part", transform: moved }],
    );
    probe.version = 12;
    probe.timeline.push(
      circularPattern("Ring", "Plate", ["c1", "c2"], {
        count: 3,
        degrees: 360,
      }),
      {
        name: "CutPasteBodies1",
        component: "Part",
        entityType: "adsk::fusion::CutPasteBody",
        inputs: { sourceBody: names("c1", "c2") },
        entity: { bodies: names("p1", "p2") },
      },
    );
    const plan = planFromProbe(probe);
    const steps = plan.steps.filter((s) => s.name === "CutPasteBodies1");
    expect(
      steps.map((s) => [s.kind, s.bodyNames]),
      plan.report.join("\n"),
    ).toEqual([
      ["paste", undefined],
      ["move", ["p1", "p2"]],
    ]);
    // Fusion's (1, 2, 3) cm is the scene's (1, 3, -2), and nothing is left to
    // move at the end.
    const at = new THREE.Vector3().setFromMatrixPosition(
      new THREE.Matrix4().fromArray(steps[1].matrix),
    );
    expect(at.toArray().map((v) => +v.toFixed(12) + 0)).toEqual([1, 3, -2]);
    expect(plan.components.map((c) => c.moves)).toEqual([[null, null]]);
  });

  // The importer knows a body by name, so a name two components use stays
  // out of both; a component none of whose bodies are built isn't made, and
  // says so, but one whose bodies are built under shared names says only that.
  it("leaves out a body whose name another component uses, and an empty component", () => {
    const plan = planFromProbe(
      withComponents(
        [
          ["Part", "Plate"],
          ["Design", "Plate"],
          ["Other", "Bracket"],
        ],
        [
          { name: "Part:1", component: "Part", transform: moved },
          { name: "Other:1", component: "Other", transform: still },
        ],
      ),
    );
    expect(plan.components).toEqual([]);
    expect(plan.report.filter((l) => /^(Part|Other):1/.test(l))).toEqual([
      "Part:1: Plate is a name other components use too, so it stays outside it",
      "Other:1: none of Other's bodies are imported, so it isn't made",
    ]);
  });
});

// A Raspberry Pi case's copied logo has arcs that run clockwise from start
// to end.  Taken anticlockwise, as every arc was, one of 9 degrees swept
// 351 through the case's rim and cut the rim's profile in two.  Probe version 13 writes the point half way along the arc, which
// says which way.
describe("sketch arcs", () => {
  const at = (deg) => [
    Math.cos((deg * Math.PI) / 180),
    Math.sin((deg * Math.PI) / 180),
    0,
  ];
  const arcProbe = (mid, curves = null) => {
    const probe = read("fusion-block-probe.json");
    probe.version = PROBE_VERSION;
    probe.userParameters = [];
    probe.timeline = [
      {
        name: "Sketch1",
        entityType: "adsk::fusion::Sketch",
        entity: {
          name: "Sketch1",
          transform: probe.timeline[0].entity.transform,
          points: [],
          curves: curves ?? [
            {
              type: "adsk::fusion::SketchArc",
              token: "arc",
              construction: false,
              center: { token: "c", xyz: [0, 0, 0] },
              radius: 1,
              start: { token: "s", xyz: at(134) },
              end: { token: "e", xyz: at(125) },
              ...(mid && { mid }),
            },
            {
              type: "adsk::fusion::SketchLine",
              token: "line",
              construction: false,
              start: { token: "s", xyz: at(134) },
              end: { token: "o", xyz: [0, 0, 0] },
            },
          ],
          constraints: [],
          dimensions: [],
        },
      },
    ];
    return probe;
  };
  const sweep = (probe) => {
    const [arc] = planFromProbe(probe).steps[0].shapes;
    return ((arc.endAngle - arc.startAngle) * 180) / Math.PI;
  };

  // A bookmark's snowman wears a hat of elliptical arcs, and left out, its
  // brim no longer divided the head: two of Fusion's profiles were one
  // region here.  They come in as beziers, the way splines do.
  describe("elliptical arcs", () => {
    // Centre (1, 2), radii 2 and 1, the major axis turned 30 degrees.
    const turn = Math.PI / 6;
    const on = (deg) => {
      const t = (deg * Math.PI) / 180;
      const [x, y] = [2 * Math.cos(t), Math.sin(t)];
      return [
        1 + x * Math.cos(turn) - y * Math.sin(turn),
        2 + x * Math.sin(turn) + y * Math.cos(turn),
        0,
      ];
    };
    const ellipticalArc = (mid) => ({
      type: "adsk::fusion::SketchEllipticalArc",
      token: "earc",
      construction: false,
      center: { token: "c", xyz: [1, 2, 0] },
      majorRadius: 2,
      minorRadius: 1,
      majorAxis: [2 * Math.cos(turn), 2 * Math.sin(turn), 0],
      start: { token: "s", xyz: on(10) },
      end: { token: "e", xyz: on(100) },
      ...(mid && { mid }),
    });
    const point = (b, u) => {
      const w = [
        (1 - u) ** 3,
        3 * u * (1 - u) ** 2,
        3 * u * u * (1 - u),
        u ** 3,
      ];
      const ps = [b.p0, b.p1, b.p2, b.p3];
      return [0, 1].map((k) =>
        ps.reduce((s, p, i) => s + w[i] * (k ? p.y : p.x), 0),
      );
    };
    // How far a point is off the ellipse, bounded in its own frame.
    const off = ([x, y]) => {
      const [dx, dy] = [x - 1, y - 2];
      const u = (dx * Math.cos(turn) + dy * Math.sin(turn)) / 2;
      const v = -dx * Math.sin(turn) + dy * Math.cos(turn);
      return Math.abs(Math.hypot(u, v) - 1) * 2;
    };
    const plan = (mid) => planFromProbe(arcProbe(null, [ellipticalArc(mid)]));

    it("comes in as beziers along the ellipse, anticlockwise from start to end", () => {
      const p = plan(null);
      const shapes = p.steps[0].shapes;
      expect(shapes.map((s) => s.type)).toEqual(Array(4).fill("bezier"));
      expect([shapes[0].p0.x, shapes[0].p0.y]).toEqual(on(10).slice(0, 2));
      expect([shapes[3].p3.x, shapes[3].p3.y]).toEqual(on(100).slice(0, 2));
      let worst = 0;
      for (const b of shapes)
        for (let j = 0; j <= 16; j++)
          worst = Math.max(worst, off(point(b, j / 16)));
      expect(worst, "furthest off the ellipse").toBeLessThan(1e-6);
      const middle = point(shapes[2], 0);
      expect(
        Math.hypot(middle[0] - on(55)[0], middle[1] - on(55)[1]),
      ).toBeLessThan(1e-12);
      expect(p.report.join("\n")).not.toMatch(/left out/);
    });

    it("runs the other way round when its middle is there", () => {
      const shapes = plan(on(235)).steps[0].shapes;
      expect(shapes).toHaveLength(12);
      expect([shapes[0].p0.x, shapes[0].p0.y]).toEqual(on(100).slice(0, 2));
      const middle = point(shapes[6], 0);
      expect(
        Math.hypot(middle[0] - on(235)[0], middle[1] - on(235)[1]),
      ).toBeLessThan(1e-12);
    });
  });

  it("runs an arc clockwise from start to end when its middle is that way round", () => {
    expect(sweep(arcProbe(at(129.5)))).toBeCloseTo(9, 9);
  });

  // Turned round, Fusion's start is the arc's end here, so a line drawn from
  // Fusion's start has to stay joined to that end and not to the other.
  it("joins a line at Fusion's start of a clockwise arc to the arc's end", () => {
    const [step] = planFromProbe(arcProbe(at(129.5))).steps;
    expect(step.constraints.filter((k) => k.type === "coincident")).toEqual([
      {
        type: "coincident",
        shapeAIdx: 0,
        pointA: "end",
        shapeBIdx: 1,
        pointB: "start",
      },
    ]);
  });

  it("runs an arc anticlockwise when its middle is that way round, or isn't given", () => {
    expect(sweep(arcProbe(at(-50.5)))).toBeCloseTo(351, 9);
    expect(sweep(arcProbe(null))).toBeCloseTo(351, 9);
  });
});

describe("offsets and points on circles", () => {
  const ref = (kind, token) => ({
    type: `adsk::fusion::${kind}`,
    entityToken: token,
  });
  const pt = (token, x, y) => ({ token, xyz: [x, y, 0] });
  const circle = (token, center, radius, construction = false) => ({
    type: "adsk::fusion::SketchCircle",
    token,
    construction,
    center,
    radius,
  });
  const line = (token, start, end) => ({
    type: "adsk::fusion::SketchLine",
    token,
    construction: false,
    start,
    end,
  });
  const offset = (token, parents, children, distance, expression) => [
    {
      type: "adsk::fusion::OffsetConstraint",
      entityToken: token,
      parentCurves: parents,
      childCurves: children,
      distance,
    },
    {
      type: "adsk::fusion::SketchOffsetCurvesDimension",
      isDriving: true,
      offsetConstraint: ref("OffsetConstraint", token),
      parameter: { expression, value: distance },
    },
  ];
  // Fusion lists the sketch's origin point first.
  const origin = pt("origin", 0, 0);
  const probeOf = (
    curves,
    constraints,
    dimensions,
    userParameters = [],
    loose = [],
  ) => {
    const probe = read("fusion-block-probe.json");
    probe.version = PROBE_VERSION;
    probe.userParameters = userParameters;
    probe.timeline = [
      {
        name: "Sketch1",
        entityType: "adsk::fusion::Sketch",
        entity: {
          name: "Sketch1",
          transform: probe.timeline[0].entity.transform,
          points: [origin, ...loose],
          curves,
          constraints,
          dimensions,
        },
      },
    ];
    return probe;
  };

  // The cookie cutter's outline: a construction circle on the origin, sized by
  // a variable, the cutter's wall offset 2 mm inside it, and a bead centred on
  // the wall.  All four used to be left out, so a new diameter moved neither
  // the wall nor the bead -- and with only the last three carried, the solver
  // moved the whole ring to spare the bead.
  const cookie = (innerRadius = 4.8) => {
    const [off, dim] = offset(
      "off",
      [ref("SketchCircle", "outer")],
      [ref("SketchCircle", "inner")],
      -0.2,
      "-2 mm",
    );
    return probeOf(
      [
        circle("outer", pt("o", 0, 0), 5, true),
        circle("inner", pt("i", 0, 0), innerRadius),
        circle("bead", pt("b", 0, innerRadius), 0.5),
      ],
      [
        off,
        {
          type: "adsk::fusion::CoincidentConstraint",
          point: ref("SketchPoint", "o"),
          entity: ref("SketchPoint", "origin"),
        },
        {
          type: "adsk::fusion::CoincidentConstraint",
          point: ref("SketchPoint", "b"),
          entity: ref("SketchCircle", "inner"),
        },
      ],
      [
        {
          type: "adsk::fusion::SketchDiameterDimension",
          isDriving: true,
          entity: ref("SketchCircle", "outer"),
          parameter: { expression: "D", value: 10 },
        },
        dim,
      ],
      [{ name: "D", expression: "100 mm", value: 10, unit: "mm" }],
    );
  };

  it("keeps an offset circle, and a point on it, following the diameter, on the origin", () => {
    const plan = planFromProbe(cookie());
    expect(plan.report.join("\n"), plan.report.join("\n")).not.toMatch(
      /left out/,
    );
    const [step] = plan.steps;
    expect(step.constraints).toContainEqual({
      type: "offset",
      shapeIdx: 1,
      origIdx: 0,
      distance: "-2",
      offsetGroup: 1,
    });
    expect(step.constraints).toContainEqual({
      type: "onLine",
      pointShapeIdx: 2,
      pointKey: "center",
      lineShapeIdx: 1,
    });
    expect(step.constraints).toContainEqual({
      type: "atOrigin",
      pointShapeIdx: 0,
      pointKey: "center",
    });
    // 120 mm across: the wall 2 mm inside it, the bead still on the wall.
    const variables = plan.variables.map((v) =>
      v.name === "D" ? { ...v, formula: "120" } : v,
    );
    const res = solveConstraints(step.shapes, step.constraints, {
      variables: variablesToMap(variables),
    });
    expect(res.ok).toBe(true);
    const [outer, inner, bead] = res.shapes;
    expect(
      Math.hypot(outer.cx, outer.cy),
      `ring ${JSON.stringify(outer)}`,
    ).toBeLessThan(1e-5);
    expect(outer.r).toBeCloseTo(6, 5);
    expect(inner.r).toBeCloseTo(5.8, 5);
    expect(Math.hypot(bead.cx - inner.cx, bead.cy - inner.cy)).toBeCloseTo(
      5.8,
      5,
    );
  });

  it("leaves out an offset its curves don't match", () => {
    const plan = planFromProbe(cookie(4.7));
    expect(plan.report.join("\n")).toMatch(
      /Sketch1: 3 of 5 constraints and dimensions carried over; left out: Offset x1, OffsetCurvesDimension x1/,
    );
  });

  // Fusion names the origin as either side of a coincidence.  A point that
  // isn't on it there would be pulled to it, so that hold is left out.
  it("holds a point on the origin whichever side names it, and only one there", () => {
    const toOrigin = (token, originFirst) => ({
      type: "adsk::fusion::CoincidentConstraint",
      point: ref("SketchPoint", originFirst ? "origin" : token),
      entity: ref("SketchPoint", originFirst ? token : "origin"),
    });
    const plan = planFromProbe(
      probeOf(
        [
          line("L0", pt("a", 0, 0), pt("b", 2, 0)),
          line("L1", pt("c", 0, 0), pt("d", 0, 2)),
          line("L2", pt("e", 0.1, 3), pt("f", 2, 3)),
        ],
        [toOrigin("a", false), toOrigin("c", true), toOrigin("e", false)],
        [],
      ),
    );
    const holds = plan.steps[0].constraints.filter(
      (c) => c.type === "atOrigin",
    );
    expect(holds).toEqual([
      { type: "atOrigin", pointShapeIdx: 0, pointKey: "start" },
      { type: "atOrigin", pointShapeIdx: 1, pointKey: "start" },
    ]);
    expect(plan.report.join("\n")).toMatch(
      /Sketch1: 2 of 3 constraints and dimensions carried over; left out: Coincident x1/,
    );
  });

  // Fusion's circular pattern of sketch curves is PurpleCAD's, when its step
  // goes into a whole turn: three copies over 180 degrees are copies 1 and 2
  // of a count of four.  Without it the copies were plain curves, and a new
  // length moved the original alone.  These copies go clockwise, which
  // PurpleCAD reaches the long way round.
  it("keeps a circular pattern's copies turned copies of the original", () => {
    const turn = (deg, x, y) => {
      const a = (deg * Math.PI) / 180;
      return [
        x * Math.cos(a) - y * Math.sin(a),
        x * Math.sin(a) + y * Math.cos(a),
      ];
    };
    const slot = (token, deg) =>
      line(
        token,
        pt(`${token}s`, ...turn(deg, 1.5, 0.5)),
        pt(`${token}e`, ...turn(deg, 3.5, 0.5)),
      );
    const plan = planFromProbe(
      probeOf(
        [
          circle("hub", pt("c", 0, 0), 1, true),
          slot("L", 0),
          slot("A", -90),
          slot("B", -180),
        ],
        [
          {
            type: "adsk::fusion::CircularPatternConstraint",
            entityToken: "ring",
            centerPoint: ref("SketchPoint", "c"),
            entities: [ref("SketchLine", "L")],
            createdEntities: [ref("SketchLine", "A"), ref("SketchLine", "B")],
            quantity: { expression: "3", value: 3 },
            totalAngle: { expression: "180 deg", value: Math.PI },
            isSymmetric: false,
            isSuppressed: [false, false],
          },
        ],
        [
          {
            type: "adsk::fusion::SketchLinearDimension",
            isDriving: true,
            orientation: 0,
            entityOne: ref("SketchPoint", "Ls"),
            entityTwo: ref("SketchPoint", "Le"),
            parameter: { expression: "Len", value: 2 },
          },
        ],
        [{ name: "Len", expression: "20 mm", value: 2, unit: "mm" }],
      ),
    );
    expect(plan.report.join("\n"), plan.report.join("\n")).not.toMatch(
      /left out/,
    );
    const [step] = plan.steps;
    expect(
      step.constraints.filter((c) => c.type === "circularPattern"),
    ).toEqual([
      {
        type: "circularPattern",
        shapeIdx: 2,
        origIdx: 1,
        centerShapeIdx: 0,
        centerPointKey: "center",
        count: 4,
        index: 3,
      },
      {
        type: "circularPattern",
        shapeIdx: 3,
        origIdx: 1,
        centerShapeIdx: 0,
        centerPointKey: "center",
        count: 4,
        index: 2,
      },
    ]);
    const variables = plan.variables.map((v) =>
      v.name === "Len" ? { ...v, formula: "30" } : v,
    );
    const res = solveConstraints(step.shapes, step.constraints, {
      variables: variablesToMap(variables),
    });
    expect(res.ok).toBe(true);
    const shapes = applyDerivedShapes(res.shapes, step.constraints);
    const [, l, a, b] = shapes;
    for (const [copy, deg] of [
      [a, -90],
      [b, -180],
    ]) {
      const [x1, y1] = turn(deg, l.x1, l.y1);
      const [x2, y2] = turn(deg, l.x2, l.y2);
      const off = Math.max(
        ...[copy.x1 - x1, copy.y1 - y1, copy.x2 - x2, copy.y2 - y2].map(
          Math.abs,
        ),
      );
      expect(off, `copy at ${deg}: ${JSON.stringify(copy)}`).toBeLessThan(1e-9);
    }
    expect(Math.hypot(a.x2 - a.x1, a.y2 - a.y1)).toBeCloseTo(3, 5);
  });

  // Fusion's dimension between two concentric circles is the gap between
  // them, which PurpleCAD holds as an offset of the smaller.  Fusion may name
  // the larger first, as the label cog does.
  it("holds the gap between concentric circles as an offset of the smaller", () => {
    const plan = planFromProbe(
      probeOf(
        [
          circle("outer", pt("o", 0, 0), 3, true),
          circle("inner", pt("i", 0, 0), 1),
        ],
        [],
        [
          {
            type: "adsk::fusion::SketchConcentricCircleDimension",
            isDriving: true,
            circleOne: ref("SketchCircle", "outer"),
            circleTwo: ref("SketchCircle", "inner"),
            parameter: { expression: "Gap", value: 2 },
          },
          {
            type: "adsk::fusion::SketchDiameterDimension",
            isDriving: true,
            entity: ref("SketchCircle", "inner"),
            parameter: { expression: "20 mm", value: 2 },
          },
        ],
        [{ name: "Gap", expression: "20 mm", value: 2, unit: "mm" }],
      ),
    );
    expect(plan.report.join("\n"), plan.report.join("\n")).not.toMatch(
      /left out/,
    );
    const [step] = plan.steps;
    expect(step.constraints).toContainEqual({
      type: "offset",
      shapeIdx: 0,
      origIdx: 1,
      distance: "Gap",
      offsetGroup: 1,
    });
    const variables = plan.variables.map((v) =>
      v.name === "Gap" ? { ...v, formula: "30" } : v,
    );
    const res = solveConstraints(step.shapes, step.constraints, {
      variables: variablesToMap(variables),
    });
    expect(res.ok).toBe(true);
    expect(res.shapes[1].r, JSON.stringify(res.shapes)).toBeCloseTo(1, 5);
    expect(res.shapes[0].r, JSON.stringify(res.shapes)).toBeCloseTo(4, 5);
  });

  // A Fusion point that belongs to no curve -- here the middle of a width a
  // post stands on -- is a point shape, or nothing that names it can be held
  // and a new width leaves the post where it was.  One held by symmetry alone
  // (a spline handle's end, in the sample designs) is left behind.
  it("brings in a loose point the sketch's constraints hold, so what meets it follows", () => {
    const coincident = (point, entity) => ({
      type: "adsk::fusion::CoincidentConstraint",
      point: ref("SketchPoint", point),
      entity: ref("SketchPoint", entity),
    });
    const plan = planFromProbe(
      probeOf(
        [
          line("base", pt("a", 0, 0), pt("b", 4, 0)),
          line("post", pt("p", 2, 0), pt("q", 2, 3)),
          line("axis", pt("u", 5, 0), pt("v", 5, 3)),
        ],
        [
          coincident("a", "origin"),
          {
            type: "adsk::fusion::HorizontalConstraint",
            line: ref("SketchLine", "base"),
          },
          {
            type: "adsk::fusion::VerticalConstraint",
            line: ref("SketchLine", "post"),
          },
          {
            type: "adsk::fusion::MidPointConstraint",
            point: ref("SketchPoint", "m"),
            midPointCurve: ref("SketchLine", "base"),
          },
          coincident("p", "m"),
          {
            type: "adsk::fusion::SymmetryConstraint",
            entityOne: ref("SketchPoint", "h1"),
            entityTwo: ref("SketchPoint", "h2"),
            symmetryLine: ref("SketchLine", "axis"),
          },
        ],
        [
          {
            type: "adsk::fusion::SketchLinearDimension",
            isDriving: true,
            orientation: 0,
            entityOne: ref("SketchPoint", "a"),
            entityTwo: ref("SketchPoint", "b"),
            parameter: { expression: "W", value: 4 },
          },
        ],
        [{ name: "W", expression: "40 mm", value: 4, unit: "mm" }],
        [pt("m", 2, 0), pt("h1", 4, 1), pt("h2", 6, 1)],
      ),
    );
    const [step] = plan.steps;
    expect(
      step.shapes.filter((s) => s.type === "point"),
      "only the midpoint comes in",
    ).toEqual([{ type: "point", x: 2, y: 0 }]);
    expect(plan.report.join("\n")).toMatch(
      /Sketch1: 6 of 7 constraints and dimensions carried over; left out: Symmetry x1/,
    );
    const variables = plan.variables.map((v) =>
      v.name === "W" ? { ...v, formula: "60" } : v,
    );
    const res = solveConstraints(step.shapes, step.constraints, {
      variables: variablesToMap(variables),
    });
    expect(res.ok).toBe(true);
    const post = res.shapes[1];
    expect(post.x1, `post ${JSON.stringify(post)}`).toBeCloseTo(3, 5);
    expect(post.x2, `post ${JSON.stringify(post)}`).toBeCloseTo(3, 5);
  });

  // A Fusion sketch can hold curves off its plane: the fridge clip's Plug
  // base has layers 1.5 and 8 mm below the circles on it.  Flattened, a
  // layer landed on those circles, the regions split, and the extrude of the
  // circles found no region, so the import stopped there.
  it("leaves out curves off the sketch's plane, and steps that use them", () => {
    const below = (token, x, y) => ({ token, xyz: [x, y, -0.8] });
    const plan = planFromProbe(
      probeOf(
        [
          circle("on", pt("c", 1, 1), 0.4),
          circle("low", below("d", 1, 1), 0.3),
          line("seam", below("e", 0.7, 1), below("f", 1.3, 1)),
        ],
        [
          {
            type: "adsk::fusion::CoincidentConstraint",
            point: ref("SketchPoint", "g"),
            entity: ref("SketchCircle", "on"),
          },
        ],
        [],
        [],
        [{ token: "g", xyz: [1, 1.4, -0.8] }],
      ),
    );
    expect(plan.report.join("\n"), plan.report.join("\n")).toMatch(
      /Sketch1: 2 curves lie off the sketch's plane, as far as 8 mm, and a PurpleCAD sketch is flat, so they were left out/,
    );
    expect(plan.steps[0].shapes, "only the circle on the plane").toEqual([
      { type: "circle", cx: 1, cy: 1, r: 0.4 },
    ]);

    // A profile off the plane has no region in PurpleCAD's flat sketch, so
    // the step is skipped and said so, rather than stopping the import.
    const report = [];
    const profile = (sketch, z) => ({
      type: "adsk::fusion::Profile",
      sketch,
      centroid: [1, 1, z],
      area: 0.28,
    });
    const bodies = { items: [{ type: "adsk::fusion::BRepBody", name: "B" }] };
    expect(
      extrudeStep(
        {
          name: "Extrude9",
          entity: { operation: 3, profile: profile("Sketch1", -0.8), bodies },
        },
        new Set(),
        new Map(),
        new Map(),
        new THREE.Matrix4(),
        report,
      ),
    ).toBeNull();
    expect(
      loftStep(
        {
          name: "Loft4",
          entity: {
            operation: 3,
            isSolid: true,
            bodies,
            loftSections: {
              items: [
                { entity: profile("Sketch1", -0.8) },
                { entity: profile("Sketch2", 0) },
              ],
            },
          },
        },
        new Set(),
        report,
      ),
    ).toBeNull();
    expect(report).toEqual([
      "Extrude9: not imported yet, because its profile lies off its sketch's plane",
      "Loft4: not imported yet, because a section lies off its sketch's plane",
    ]);
  });

  // A sketch can hold all its curves at one height off its plane: a fun-run
  // medal draws its footballs 5 mm above theirs.  Left out as off the plane,
  // the extrudes joining them to the medal's rings were skipped.  Fusion
  // starts such an extrude from the profile, but a text's from the sketch's
  // plane (the medal's lettering tops out where its offset from the plane
  // puts it), so the profile's height is added to the start, not the frame.
  it("draws a sketch whose curves all lie at one height on its plane, and starts its extrudes there", () => {
    const up = (token, x, y) => ({ token, xyz: [x, y, 0.5] });
    const probe = probeOf(
      [
        circle("ball", up("c", 1, 1), 0.4),
        line("seam", up("e", 0.7, 1), up("f", 1.3, 1)),
      ],
      [],
      [],
    );
    const extrude = (name, startExtent, z = 0.5) => ({
      name,
      entityType: "adsk::fusion::ExtrudeFeature",
      entity: {
        operation: 3,
        hasTwoExtents: false,
        isThinExtrude: false,
        extentOne: {
          type: "adsk::fusion::DistanceExtentDefinition",
          distance: { expression: "-1 mm", value: -0.1 },
        },
        taperAngleOne: { value: 0 },
        profile: {
          items: [
            {
              type: "adsk::fusion::Profile",
              sketch: "Sketch1",
              centroid: [1, 1.08, z],
              area: 0.25,
            },
          ],
        },
        bodies: {
          items: [{ type: "adsk::fusion::BRepBody", name: `${name} body` }],
        },
        startExtent,
      },
    });
    probe.timeline.push(
      extrude("Offset", {
        type: "adsk::fusion::OffsetStartDefinition",
        offset: { value: -0.04 },
      }),
      extrude("Plane", {
        type: "adsk::fusion::ProfilePlaneStartDefinition",
      }),
      extrude(
        "Below",
        { type: "adsk::fusion::ProfilePlaneStartDefinition" },
        0,
      ),
    );
    const plan = planFromProbe(probe);
    const report = plan.report.join("\n");
    expect(report, report).toMatch(
      /Sketch1: its curves all lie 5 mm off the sketch's plane; they are drawn on it/,
    );
    expect(plan.steps[0].shapes, "both curves, on the plane").toEqual([
      { type: "circle", cx: 1, cy: 1, r: 0.4 },
      { type: "line", x1: 0.7, y1: 1, x2: 1.3, y2: 1 },
    ]);
    const starts = Object.fromEntries(
      plan.steps
        .filter((s) => s.kind === "extrude")
        .map((s) => [s.name, s.startOffset]),
    );
    expect(starts.Offset, JSON.stringify(starts)).toBeCloseTo(0.46, 12);
    expect(starts.Plane, JSON.stringify(starts)).toBeCloseTo(0.5, 12);
    // A profile at the plane belongs to no curve here: still left out.
    expect(starts.Below, JSON.stringify(starts)).toBeUndefined();
    expect(report).toMatch(
      /Below: not imported yet, because its profile lies off its sketch's plane/,
    );
  });

  // An extrude can start from a vertex or a construction plane as well as a
  // face: a tent peg's spike starts level with a corner of its head, an air
  // filter's grille 3 mm past a plane.  Six in the sample designs did, and
  // were skipped with every step on their bodies.  A vertex starts the
  // extrude on the plane through it parallel to the sketch; a plane has to be
  // parallel to the sketch, as a face does.
  //
  // An offset from a face runs along the FACE's normal, not the sketch's:
  // negative goes into the material behind it.  The import used to add it
  // along the sketch's normal, which is the same only when the two face the
  // same way.  Where they didn't, a cable channel's cut 100 mm along a rail
  // started 100 mm outside the rail and removed nothing, and pockets "up to"
  // a face 1 mm short ran 1 mm through it; with the face's normal, eight
  // bodies in six designs came out at Fusion's volume.  A plane is taken
  // the same way, unmeasured: the one plane with an offset (the air filter)
  // cuts through its funnel wall either way.
  it("starts an extrude from a vertex, a plane or a face, offset along the face's own normal", () => {
    const probe = probeOf(
      [circle("ball", { token: "c", xyz: [1, 1, 0] }, 0.4)],
      [],
      [],
    );
    const fromEntity = (entity, offset = 0) => ({
      type: "adsk::fusion::FromEntityStartDefinition",
      entity,
      offset: { value: offset },
    });
    const byDistance = {
      type: "adsk::fusion::DistanceExtentDefinition",
      distance: { expression: "1 mm", value: 0.1 },
    };
    const extrude = (name, startExtent, extentOne = byDistance) => ({
      name,
      entityType: "adsk::fusion::ExtrudeFeature",
      entity: {
        operation: 3,
        hasTwoExtents: false,
        isThinExtrude: false,
        extentOne,
        taperAngleOne: { value: 0 },
        profile: {
          items: [
            {
              type: "adsk::fusion::Profile",
              sketch: "Sketch1",
              centroid: [1, 1, 0],
              area: 0.5,
            },
          ],
        },
        bodies: {
          items: [{ type: "adsk::fusion::BRepBody", name: `${name} body` }],
        },
        startExtent,
      },
    });
    const plane = (origin, normal) => ({
      type: "adsk::fusion::ConstructionPlane",
      geometry: {
        type: "adsk::core::Plane",
        origin: { array: origin },
        normal: { array: normal },
      },
    });
    const face = (z, normal) => ({
      type: "adsk::fusion::BRepFace",
      surface: "Plane",
      area: 4,
      point: [3, 2, z],
      normal,
    });
    probe.timeline.push(
      extrude(
        "Corner",
        fromEntity({
          type: "adsk::fusion::BRepVertex",
          geometry: { type: "adsk::core::Point3D", array: [4, -2, -0.4] },
        }),
      ),
      extrude("Past", fromEntity(plane([7, 1, 0.38], [0, 0, -1]), 0.3)),
      extrude("Askew", fromEntity(plane([0, 0, 1], [0, 1, 0]))),
      extrude("Unread", fromEntity({ error: "2 : InternalValidationError" })),
      // The rail's end faces away from the sketch: -10 cm takes the start
      // 10 cm into the rail, not 10 cm out of it.
      extrude("Into", fromEntity(face(3.7, [0, 0, -1]), -10)),
      extrude("Along", fromEntity(face(0.5, [0, 0, 1]), 0.2)),
      // Up to a face that looks back at the sketch, 1 mm short of it the
      // way the face looks: past it, along the sketch.
      extrude(
        "UpTo",
        { type: "adsk::fusion::ProfilePlaneStartDefinition" },
        {
          type: "adsk::fusion::ToEntityExtentDefinition",
          entity: face(2, [0, 0, -1]),
          offset: { value: -0.1 },
        },
      ),
    );
    const plan = planFromProbe(probe);
    const report = plan.report.join("\n");
    const step = (n) => plan.steps.find((s) => s.name === n);
    const starts = Object.fromEntries(
      plan.steps
        .filter((s) => s.kind === "extrude")
        .map((s) => [s.name, s.startOffset]),
    );
    expect(starts.Corner, JSON.stringify(starts)).toBeCloseTo(-0.4, 12);
    expect(starts.Past, JSON.stringify(starts)).toBeCloseTo(0.08, 12);
    expect(starts.Into, JSON.stringify(starts)).toBeCloseTo(13.7, 12);
    expect(starts.Along, JSON.stringify(starts)).toBeCloseTo(0.7, 12);
    expect(step("UpTo")?.depth, report).toBe("21");
    expect(starts.Askew, JSON.stringify(starts)).toBeUndefined();
    expect(report).toMatch(
      /Askew: not imported yet, because it starts from a plane that isn't parallel to its sketch/,
    );
    // Fusion's API raises on some starts however it's asked; the report says
    // so rather than naming the definition, which said nothing.
    expect(report).toMatch(
      /Unread: not imported yet, because Fusion wouldn't say what it starts from/,
    );
  });

  // Fusion lists the body whose face an extrude took along with the ones it
  // made, so a boss off a block read as two bodies from one face and was
  // skipped, with every step on the boss after it.
  describe("a new body extruded from a body's face", () => {
    const body = (name) => ({ type: "adsk::fusion::BRepBody", name });
    const bodies = (...names) => ({
      count: names.length,
      items: names.map(body),
    });
    const boss = (profile, listed, sides) => ({
      name: "Boss",
      entityType: "adsk::fusion::ExtrudeFeature",
      entity: {
        operation: 3,
        hasTwoExtents: false,
        isThinExtrude: false,
        extentOne: {
          type: "adsk::fusion::DistanceExtentDefinition",
          distance: { value: 1, expression: "10 mm" },
        },
        taperAngleOne: { value: 0 },
        profile: { count: 1, items: [profile] },
        bodies: listed,
        startExtent: { type: "adsk::fusion::ProfilePlaneStartDefinition" },
      },
      ...(sides && { sides }),
    });
    const face = {
      type: "adsk::fusion::BRepFace",
      surface: "Plane",
      area: 4,
      point: [3, 2, 1],
      normal: [0, 0, 1],
    };
    const profile = {
      type: "adsk::fusion::Profile",
      sketch: "Sketch1",
      centroid: [1, 1, 0],
      area: Math.PI * 0.16,
    };
    const planOf = (...entries) => {
      const probe = probeOf(
        [
          circle("ball", { token: "c", xyz: [1, 1, 0] }, 0.4),
          circle("post", { token: "d", xyz: [5, 1, 0] }, 0.4),
        ],
        [],
        [],
      );
      probe.timeline.push(...entries);
      const plan = planFromProbe(probe);
      return {
        report: plan.report.join("\n"),
        made: plan.steps.find((s) => s.name === "Boss")?.bodyNames,
      };
    };
    const block = { ...boss(profile, bodies("Block")), name: "Base" };

    it("isn't given the name of a body an earlier step made", () => {
      const { report, made } = planOf(
        block,
        boss(face, bodies("Post", "Block")),
      );
      expect(made, report).toEqual(["Post"]);
    });

    // A body from a step the probe couldn't read is on no earlier list.
    it("isn't given the name of a body the probe saw before the step", () => {
      const { report, made } = planOf(
        boss(face, bodies("Post", "Block"), {
          faces: [{ samples: [{ before: { Block: 1 }, after: { Post: 0 } }] }],
        }),
      );
      expect(made, report).toEqual(["Post"]);
    });

    // A sketch profile brings no body along, so every body listed is one it
    // made, even under a name an earlier step's list has too.
    it("keeps every body of a sketch's extrude", () => {
      const pair = boss(profile, bodies("Block", "Post"));
      pair.entity.profile = {
        count: 2,
        items: [profile, { ...profile, centroid: [5, 1, 0] }],
      };
      const { report, made } = planOf(block, pair);
      expect(made, report).toEqual(["Block", "Post"]);
    });
  });

  // Up to a vertex or a construction plane is the same as starting from one:
  // the plane through the vertex parallel to the sketch, or the plane itself.
  it("runs an extrude up to a vertex or a construction plane", () => {
    const probe = probeOf(
      [circle("ball", { token: "c", xyz: [1, 1, 0] }, 0.4)],
      [],
      [],
    );
    const upTo = (name, entity, offset = 0) => ({
      name,
      entityType: "adsk::fusion::ExtrudeFeature",
      entity: {
        operation: 3,
        hasTwoExtents: false,
        isThinExtrude: false,
        extentOne: {
          type: "adsk::fusion::ToEntityExtentDefinition",
          entity,
          offset: { value: offset },
        },
        taperAngleOne: { value: 0 },
        profile: {
          items: [
            {
              type: "adsk::fusion::Profile",
              sketch: "Sketch1",
              centroid: [1, 1, 0],
              area: 0.5,
            },
          ],
        },
        bodies: {
          items: [{ type: "adsk::fusion::BRepBody", name: `${name} body` }],
        },
      },
    });
    probe.timeline.push(
      upTo("Vertex", {
        type: "adsk::fusion::BRepVertex",
        geometry: { type: "adsk::core::Point3D", array: [5, -1, 0.75] },
      }),
      upTo(
        "Plane",
        {
          type: "adsk::fusion::ConstructionPlane",
          geometry: {
            origin: { array: [0, 0, -0.4] },
            normal: { array: [0, 0, -1] },
          },
        },
        0.1,
      ),
      upTo("Body", { type: "adsk::fusion::BRepBody" }),
    );
    const plan = planFromProbe(probe);
    const report = plan.report.join("\n");
    const depth = (n) => plan.steps.find((s) => s.name === n)?.depth;
    expect(depth("Vertex"), report).toBe("7.5");
    // 0.4 below, then 0.1 further the way the plane looks.
    expect(depth("Plane"), report).toBe("-5");
    expect(report).toMatch(
      /Vertex: runs up to a vertex, so its depth is fixed at 7.5 mm/,
    );
    expect(report).toMatch(
      /Body: not imported yet, because it runs up to a BRepBody/,
    );
  });

  // Fusion's extrude takes profiles from several sketches and PurpleCAD's from
  // one, so a cut of a pair of hinges was left out whole.
  describe("extrudes of profiles from several sketches", () => {
    const plan = (operation, sketches, known = sketches) => {
      const report = [];
      const bodies = new Set(["Left", "Right"]);
      const steps = extrudeSteps(
        {
          name: "Extrude1",
          entity: {
            operation,
            extentOne: {
              type: "adsk::fusion::DistanceExtentDefinition",
              distance: { expression: "4 mm", value: 0.4 },
            },
            taperAngleOne: { value: 0 },
            profile: {
              items: sketches.map((sketch, i) => ({
                type: "adsk::fusion::Profile",
                sketch,
                centroid: [i, 1, 0],
                area: 1,
              })),
            },
            bodies: {
              items: ["Left", "Right"].map((name) => ({
                type: "adsk::fusion::BRepBody",
                name,
              })),
            },
            startExtent: {
              type: "adsk::fusion::ProfilePlaneStartDefinition",
            },
          },
        },
        bodies,
        new Map(known.map((s) => [s, new THREE.Matrix4().elements])),
        new Map(),
        new THREE.Matrix4(),
        report,
      );
      return { steps, report: report.join("\n"), bodies: [...bodies] };
    };

    it("come in as one cut for each sketch, with that sketch's profiles", () => {
      const { steps, bodies } = plan(1, ["A", "B", "A"]);
      expect(
        steps.map((s) => [s.sketch, s.profiles.map((p) => p.centroid[0])]),
      ).toEqual([
        ["A", [0, 2]],
        ["B", [1]],
      ]);
      expect(steps.map((s) => s.targets)).toEqual([
        ["Left", "Right"],
        ["Left", "Right"],
      ]);
      expect(bodies).toEqual(["Left", "Right"]);
    });

    it("are left out whole when one of the sketches wasn't imported", () => {
      const { steps, report } = plan(1, ["A", "B"], ["A"]);
      expect(steps).toEqual([]);
      expect(report).toMatch(/its sketch B wasn't imported/);
    });

    // Which profile made which body isn't known across sketches.
    it("are still left out when they make new bodies", () => {
      const { steps, report } = plan(3, ["A", "B"]);
      expect(steps.filter(Boolean)).toEqual([]);
      expect(report).toMatch(/not all from one sketch/);
    });
  });

  // A two-sided or symmetric extrude runs both ways from its sketch; skipped,
  // it took 36 steps in 19 sample designs with it.  PurpleCAD extrudes one
  // way, from a start, so it comes in as one extrude from side two's end.
  // Side one runs along the normal and side two against it: the edging
  // stake's sides of 80 and 60 mm leave its stake from -60 to 80 mm.
  describe("extrudes that run both ways", () => {
    const param = (expression, value) => ({ expression, value });
    const side = (expression, value) => ({
      type: "adsk::fusion::DistanceExtentDefinition",
      distance: param(expression, value),
    });
    const plan = (extents, start = undefined) => {
      const report = [];
      const step = extrudeStep(
        {
          name: "Extrude1",
          entity: {
            operation: 3,
            ...extents,
            taperAngleOne: { value: 0 },
            profile: {
              items: [
                {
                  type: "adsk::fusion::Profile",
                  sketch: "Sketch1",
                  centroid: [1, 1, 0],
                  area: 1,
                },
              ],
            },
            bodies: {
              items: [{ type: "adsk::fusion::BRepBody", name: "Stake" }],
            },
            startExtent: start ?? {
              type: "adsk::fusion::ProfilePlaneStartDefinition",
            },
          },
        },
        new Set(),
        new Map([["Sketch1", new THREE.Matrix4().elements]]),
        new Map(),
        new THREE.Matrix4(),
        report,
      );
      return {
        report,
        // From and to along the normal, mm.
        span: step && [
          step.startOffset * 10,
          step.startOffset * 10 +
            Number(evaluateFormula(step.depth, new Map([["T", 3]]))),
        ],
      };
    };
    const twoSides = (one, two) => ({
      hasTwoExtents: true,
      extentOne: one,
      extentTwo: two,
      taperAngleTwo: { value: 0 },
    });
    const symmetric = (expression, value, isFullLength) => ({
      symmetricExtent: {
        distance: param(expression, value),
        isFullLength,
        taperAngle: { value: 0 },
      },
    });
    const near = (got, want) =>
      expect(got, JSON.stringify(got)).toEqual(
        want.map((v) => expect.closeTo(v, 9)),
      );

    it("runs side one along the normal and side two against it", () => {
      near(
        plan(twoSides(side("80.00 mm", 8), side("60.00 mm", 6))).span,
        [-60, 80],
      );
      // Both negative, as an enclosure's cut tool has them: side one runs
      // back 14.2 mm, side two 0.2 mm forward.
      near(
        plan(twoSides(side("-14.20 mm", -1.42), side("-0.20 mm", -0.02))).span,
        [0.2, -14.2],
      );
    });

    it("runs a symmetric extrude its distance each way, or half when that is the whole length", () => {
      near(plan(symmetric("1.00 mm", 0.1, false)).span, [-1, 1]);
      near(plan(symmetric("8.3 mm", 0.83, true)).span, [-4.15, 4.15]);
    });

    it("counts both sides from an offset start", () => {
      near(
        plan(twoSides(side("2 mm", 0.2), side("4 mm", 0.4)), {
          type: "adsk::fusion::OffsetStartDefinition",
          offset: { value: 0.5 },
        }).span,
        [1, 7],
      );
    });

    // The start is a number: a variable changes the length, not the start.
    it("says when a variable can't move its start", () => {
      const { span, report } = plan(symmetric("T", 0.3, false));
      near(span, [-3, 3]);
      expect(report).toEqual([
        "Extrude1: runs both ways, so it starts at -3 mm, fixed at the import: a new T changes its length but not where it starts",
      ]);
    });

    // A side up to a face ends at the face's plane, and the extrude spans the
    // two ends; the start is no longer where the sketch is.
    it("spans a side up to a face and a side by distance", () => {
      const face = (z, normal, offset = 0) => ({
        type: "adsk::fusion::ToEntityExtentDefinition",
        entity: {
          type: "adsk::fusion::BRepFace",
          surface: "Plane",
          point: [0, 0, z],
          normal,
        },
        offset: { value: offset },
      });
      const up = plan(twoSides(face(0.5, [0, 0, -1]), side("2 mm", 0.2)));
      near(up.span, [-2, 5]);
      // Both sides to faces, one offset 0.1 cm the way its face looks.
      const both = plan(
        twoSides(face(0.3, [0, 0, 1], 0.1), face(-0.6, [0, 0, -1])),
      );
      near(both.span, [-6, 4]);
      expect(up.report[0]).toMatch(/spans -2 to 5 mm, fixed at the import/);
    });

    it("skips sides that run the same way, or to a face", () => {
      const same = plan(twoSides(side("2 mm", 0.2), side("-1 mm", -0.1)));
      const face = plan(
        twoSides(side("2 mm", 0.2), {
          type: "adsk::fusion::ToEntityExtentDefinition",
        }),
      );
      expect([same.span, face.span]).toEqual([null, null]);
      expect([...same.report, ...face.report]).toEqual([
        "Extrude1: not imported yet, because its two sides run the same way",
        "Extrude1: not imported yet, because a side of it extends to a ToEntityExtentDefinition, not a distance",
      ]);
    });
  });

  // Fusion extrudes body faces picked along with sketch profiles the way the
  // profiles go, from the same start: an EMC probe's three faces, in the
  // sketch's plane but facing against its normal, made end faces 0.04 cm
  // along the sketch's normal.  Each face therefore extrudes along or
  // against its own outward normal, by the sign the two normals share.
  it("extrudes faces picked with profiles the profiles' way", () => {
    const probe = read("fusion-plate-probe.json");
    const cut = probe.timeline.find((e) => e.name === "Extrude2");
    const face = (z, normal) => ({
      type: "adsk::fusion::BRepFace",
      surface: "Plane",
      point: [1, 1, z],
      normal,
      area: 1,
    });
    cut.entity.profile.items.push(face(0, [0, 0, -1]), face(0, [0, 0, 1]));
    const step = planFromProbe(probe).steps.find((s) => s.name === "Extrude2");
    expect(step.profiles).toHaveLength(1);
    expect(step.faces.map((f) => f.point)).toHaveLength(2);
    expect(step.faceSides).toEqual([
      { sign: -1, startOffset: 0 },
      { sign: 1, startOffset: 0 },
    ]);

    // A face off the profiles' plane has no start Fusion's rule gives.
    cut.entity.profile.items[1] = face(0.3, [0, 0, -1]);
    const off = planFromProbe(probe);
    expect(off.steps.find((s) => s.name === "Extrude2")).toBeUndefined();
    expect(off.report).toContain(
      "Extrude2: not imported yet, because a face it extrudes isn't on its profiles' plane",
    );
  });

  // Fusion's API raises on some start faces however it is asked, but the
  // faces an extrude made are in the dump: with every end face level, the
  // start is the distance back from them (a Pi case's hexes, from the one
  // end face at 2.18 cm and their -0.01 cm).
  it("starts an extrude Fusion won't describe the distance back from its end faces", () => {
    const probe = read("fusion-plate-probe.json");
    const cut = probe.timeline.find((e) => e.name === "Extrude2");
    cut.entity.startExtent = {
      type: "adsk::fusion::FromEntityStartDefinition",
      entity: { error: "InternalValidationError : dataRef" },
    };
    const end = (z) => ({
      type: "adsk::fusion::BRepFace",
      surface: "Plane",
      point: [1, 1, z],
      normal: [0, 0, 1],
    });
    cut.made = { endFaces: { count: 1, items: [end(0.7)] } };
    const plan = planFromProbe(probe);
    const step = plan.steps.find((s) => s.name === "Extrude2");
    expect(step.startOffset).toBeCloseTo(0.2, 12);
    expect(plan.report).toContain(
      "Extrude2: Fusion wouldn't say what it starts from, so it starts the distance back from the end faces it made",
    );

    // End faces at two heights say nothing about one start.
    cut.made = { endFaces: { count: 2, items: [end(0.7), end(0.8)] } };
    const uneven = planFromProbe(probe);
    expect(uneven.steps.find((s) => s.name === "Extrude2")).toBeUndefined();
    expect(uneven.report.join("\n")).toMatch(
      /Extrude2: not imported yet, because Fusion wouldn't say what it starts from/,
    );
  });

  // From probe version 17 the dump also lists the faces an extrude made at
  // its start, and at its end when it runs up to something.  Where Fusion's
  // API won't say what that something is, those faces say where it was: the
  // Pac-Man spindle starts at its start face, the light diffuser's bar ends
  // at its end face.  (On the doorbell mount and the sock box, where both
  // readings are there, the start faces and the end faces less the distance
  // agree.)
  it("starts or ends an extrude Fusion won't describe at the faces it made", () => {
    const probe = read("fusion-plate-probe.json");
    const cut = probe.timeline.find((e) => e.name === "Extrude2");
    const unread = { error: "InternalValidationError : dataRef" };
    const flat = (z, nz) => ({
      type: "adsk::fusion::BRepFace",
      surface: "Plane",
      point: [1, 1, z],
      normal: [0, 0, nz],
    });
    cut.entity.startExtent = {
      type: "adsk::fusion::FromEntityStartDefinition",
      entity: unread,
    };
    cut.made = {
      startFaces: { count: 1, items: [flat(0.3, -1)] },
      endFaces: { count: 0, items: [] },
    };
    const started = planFromProbe(probe);
    expect(
      started.steps.find((s) => s.name === "Extrude2").startOffset,
    ).toBeCloseTo(0.3, 12);
    expect(started.report).toContain(
      "Extrude2: Fusion wouldn't say what it starts from, so it starts at the start faces it made",
    );

    cut.entity.startExtent = {
      type: "adsk::fusion::ProfilePlaneStartDefinition",
    };
    cut.entity.extentOne = {
      type: "adsk::fusion::ToEntityExtentDefinition",
      entity: unread,
    };
    cut.made = { endFaces: { count: 1, items: [flat(0.9, 1)] } };
    const ended = planFromProbe(probe);
    expect(ended.steps.find((s) => s.name === "Extrude2").depth).toBe("9");
    expect(ended.report).toContain(
      "Extrude2: Fusion wouldn't say what it runs up to, so it ends at the end faces it made, and its depth is fixed at 9 mm",
    );

    // Which side a two-sided extrude's end faces close isn't known.
    cut.entity.hasTwoExtents = true;
    cut.entity.extentTwo = {
      type: "adsk::fusion::DistanceExtentDefinition",
      distance: { value: 0.1, expression: "1 mm" },
    };
    const twoSided = planFromProbe(probe);
    expect(twoSided.steps.find((s) => s.name === "Extrude2")).toBeUndefined();
    expect(twoSided.report).toContain(
      "Extrude2: not imported yet, because Fusion wouldn't say what it runs up to (its API raised an error)",
    );
  });

  // Fusion's polygon keeps six lines a regular hexagon about a centre point.
  // The lines and their shared corners always came across; regularity did
  // not, so a new distance from the centre to one side moved that side alone
  // and left the hexagon lopsided (sides 8.003 and 7.586 mm on the chess set).
  it("keeps a polygon regular when its size changes", () => {
    const apothem = 0.657;
    const R = apothem / Math.cos(Math.PI / 6);
    const corner = (k) => {
      const a = Math.PI / 6 + (k * Math.PI) / 3;
      return pt(`v${k % 6}`, R * Math.cos(a), R * Math.sin(a));
    };
    const sides = [0, 1, 2, 3, 4, 5].map((k) =>
      line(`s${k}`, corner(k), corner(k + 1)),
    );
    const plan = planFromProbe(
      probeOf(
        sides,
        [
          {
            type: "adsk::fusion::PolygonConstraint",
            entityToken: "poly",
            centerPoint: ref("SketchPoint", "c"),
            lines: sides.map((l) => ref("SketchLine", l.token)),
            points: [0, 1, 2, 3, 4, 5].map((k) => ref("SketchPoint", `v${k}`)),
          },
          {
            type: "adsk::fusion::CoincidentConstraint",
            point: ref("SketchPoint", "c"),
            entity: ref("SketchPoint", "origin"),
          },
        ],
        [
          {
            type: "adsk::fusion::SketchOffsetDimension",
            isDriving: true,
            line: ref("SketchLine", "s0"),
            entityTwo: ref("SketchPoint", "c"),
            parameter: { expression: "A", value: apothem },
          },
        ],
        [{ name: "A", expression: "6.57 mm", value: apothem, unit: "mm" }],
        [pt("c", 0, 0)],
      ),
    );
    expect(plan.report.join("\n"), plan.report.join("\n")).not.toMatch(
      /left out/,
    );
    const [step] = plan.steps;
    expect(step.shapes[6], "the polygon's circle").toMatchObject({
      type: "circle",
      cx: 0,
      cy: 0,
      dashed: true,
    });
    expect(step.shapes[6].r).toBeCloseTo(R, 12);
    expect(step.shapes, "its centre is the circle's, not a point").toHaveLength(
      7,
    );
    const variables = plan.variables.map((v) =>
      v.name === "A" ? { ...v, formula: "8" } : v,
    );
    const res = solveConstraints(step.shapes, step.constraints, {
      variables: variablesToMap(variables),
    });
    expect(res.ok).toBe(true);
    const lines = res.shapes.slice(0, 6);
    const lengths = lines.map((l) => Math.hypot(l.x2 - l.x1, l.y2 - l.y1));
    const radii = lines.map((l) => Math.hypot(l.x1, l.y1));
    // A regular hexagon's side is its corner's distance from the centre:
    // 8 / cos 30 degrees, 9.238 mm.
    const side = 0.8 / Math.cos(Math.PI / 6);
    for (const [what, got] of [
      ["sides", lengths],
      ["corner distances", radii],
    ])
      for (const v of got)
        expect(v, `${what} ${got.map((x) => x.toFixed(5))}`).toBeCloseTo(
          side,
          5,
        );
  });

  // A Fusion spline has a tangent handle at each fit point: a line the dump
  // never lists, with its middle held on the point and its two ends loose.
  // PurpleCAD's splines have no handles, so constraints on them were counted
  // with everything else left out, though the spline keeps Fusion's shape;
  // and handle ends held symmetric across a mirrored pair of splines were
  // counted left out although the mirror keeps them so.
  it("reports constraints on spline handles apart, and a mirror's handle symmetry as carried", () => {
    // One cubic span: control points as Fusion gives a NURBS, its ends the
    // fit points.  Its tangent at the start is horizontal.
    const spline = (token, ctrl) => ({
      type: "adsk::fusion::SketchFittedSpline",
      token,
      construction: false,
      fitPoints: [pt(`${token}.0`, ...ctrl[0]), pt(`${token}.1`, ...ctrl[3])],
      nurbs: {
        degree: 3,
        controlPoints: ctrl.map(([x, y]) => [x, y, 0]),
        knots: [0, 0, 0, 0, 1, 1, 1, 1],
        weights: null,
      },
    });
    const ctrl = [
      [0.2, 0],
      [0.4, 0],
      [0.5, 0.4],
      [0.6, 0.8],
    ];
    const reflect = ([x, y]) => [2 - x, y];
    const axis = line("axis", pt("a0", 1, 0), pt("a1", 1, 1));
    axis.construction = true;
    const left = spline("L", ctrl);
    const right = spline("R", ctrl.map(reflect));
    const sym = (one, two) => ({
      type: "adsk::fusion::SymmetryConstraint",
      entityOne: ref("SketchPoint", one),
      entityTwo: ref("SketchPoint", two),
      symmetryLine: ref("SketchLine", "axis"),
    });
    const plan = planFromProbe(
      probeOf(
        [axis, left, right],
        [
          sym("L.0", "R.0"),
          sym("L.1", "R.1"),
          {
            type: "adsk::fusion::MidPointConstraint",
            point: ref("SketchPoint", "L.0"),
            midPointCurve: ref("SketchLine", "handle"),
          },
          {
            type: "adsk::fusion::HorizontalConstraint",
            line: ref("SketchLine", "handle"),
          },
          sym("h1", "h3"),
          sym("h2", "h4"),
          // Two loose points that are no handle's ends.
          sym("q1", "q2"),
        ],
        [],
        [],
        [
          pt("h1", 0.1, 0),
          pt("h2", 0.3, 0),
          pt("h3", 1.9, 0),
          pt("h4", 1.7, 0),
          pt("q1", 0.5, 2),
          pt("q2", 1.5, 2),
        ],
      ),
    );
    expect(
      plan.steps[0].constraints.filter((c) => c.type === "mirror").length,
      "the right spline is the left one's mirror copy",
    ).toBeGreaterThan(0);
    expect(plan.report.join("\n"), plan.report.join("\n")).toMatch(
      /Sketch1: 4 of 7 constraints and dimensions carried over; left out: Symmetry x1; on spline tangent handles, which PurpleCAD's splines don't have \(each spline keeps Fusion's shape\): MidPoint x1, Horizontal x1/,
    );
  });

  // A vertical dimension from a point to the origin measures only Y.
  // PurpleCAD's origin is no shape a dimension can name, so this one was left
  // out, and the edging stake's hole stayed put when its depth changed.
  it("holds a point a set distance above or below the origin, and follows its variable", () => {
    const plan = planFromProbe(
      probeOf(
        [circle("hole", pt("h", 0.0188, -3), 0.2)],
        [],
        [
          {
            type: "adsk::fusion::SketchLinearDimension",
            entityToken: "depth",
            isDriving: true,
            orientation: 2,
            entityOne: ref("SketchPoint", "h"),
            entityTwo: ref("SketchPoint", "origin"),
            parameter: { expression: "D", value: 3 },
          },
        ],
        [{ name: "D", expression: "30 mm", value: 3, unit: "mm" }],
      ),
    );
    expect(plan.report.join("\n"), plan.report.join("\n")).not.toMatch(
      /left out/,
    );
    const [step] = plan.steps;
    expect(step.shapes[1], "a construction line along X").toEqual({
      type: "line",
      x1: 0,
      y1: 0,
      x2: 3,
      y2: 0,
      dashed: true,
    });
    const variables = plan.variables.map((v) =>
      v.name === "D" ? { ...v, formula: "40" } : v,
    );
    const res = solveConstraints(step.shapes, step.constraints, {
      variables: variablesToMap(variables),
    });
    expect(res.ok).toBe(true);
    const [hole, axis] = res.shapes;
    expect(
      Math.abs(hole.cy - axis.y1),
      `hole ${JSON.stringify(hole)}, line ${JSON.stringify(axis)}`,
    ).toBeCloseTo(4, 5);
    expect(axis.y1, "the line stays on the origin").toBeCloseTo(0, 5);
    expect(axis.y2, "and along X").toBeCloseTo(0, 5);
  });

  // The glow worm holder has a construction line drawn over another and held
  // symmetric to it about itself.  Each end of the axis is its own
  // reflection, so the line's ends are held on the axis's: two coincidents.
  it("holds a line held symmetric about itself on its axis", () => {
    const sym = (one, two) => ({
      type: "adsk::fusion::SymmetryConstraint",
      entityOne: ref("SketchPoint", one),
      entityTwo: ref("SketchPoint", two),
      symmetryLine: ref("SketchLine", "axis"),
    });
    const axis = line("axis", pt("p", 0, 0), pt("q", 0, 2));
    const over = line("over", pt("r", 0, 0), pt("s", 0, 2));
    const plan = planFromProbe(
      probeOf(
        [axis, over],
        [
          sym("p", "r"),
          sym("s", "q"),
          {
            type: "adsk::fusion::CoincidentConstraint",
            point: ref("SketchPoint", "p"),
            entity: ref("SketchPoint", "origin"),
          },
          {
            type: "adsk::fusion::VerticalConstraint",
            line: ref("SketchLine", "axis"),
          },
        ],
        [
          {
            type: "adsk::fusion::SketchLinearDimension",
            isDriving: true,
            orientation: 0,
            entityOne: ref("SketchPoint", "p"),
            entityTwo: ref("SketchPoint", "q"),
            parameter: { expression: "H", value: 2 },
          },
        ],
        [{ name: "H", expression: "20 mm", value: 2, unit: "mm" }],
      ),
    );
    expect(plan.report.join("\n"), plan.report.join("\n")).not.toMatch(
      /left out/,
    );
    const variables = plan.variables.map((v) =>
      v.name === "H" ? { ...v, formula: "35" } : v,
    );
    const res = solveConstraints(
      plan.steps[0].shapes,
      plan.steps[0].constraints,
      {
        variables: variablesToMap(variables),
      },
    );
    expect(res.ok).toBe(true);
    const [a, o] = res.shapes;
    expect(a.y2).toBeCloseTo(3.5, 5);
    for (const k of ["x1", "y1", "x2", "y2"])
      expect(o[k], `${k}: ${JSON.stringify([a, o])}`).toBeCloseTo(a[k], 5);
  });

  // Fusion measures one of the two angles where two lines cross, and which
  // one shows only in the value: 60 between lines running apart at 60, and 45
  // between lines running apart at 135.  Taking the wrong one would turn the
  // line the other way round as soon as the angle's variable changed.
  it("measures each angle on the side Fusion did, and follows its variable", () => {
    const angular = (one, two, expression, degrees) => ({
      type: "adsk::fusion::SketchAngularDimension",
      isDriving: true,
      lineOne: ref("SketchLine", one),
      lineTwo: ref("SketchLine", two),
      parameter: { expression, value: (degrees * Math.PI) / 180 },
    });
    const o = pt("o", 0, 0);
    const at = (deg) => [
      4 * Math.cos((deg * Math.PI) / 180),
      4 * Math.sin((deg * Math.PI) / 180),
    ];
    const plan = planFromProbe(
      probeOf(
        [
          line("L0", o, pt("a", 4, 0)),
          line("L1", o, pt("b", ...at(60))),
          line("L2", o, pt("c", ...at(135))),
        ],
        [
          {
            type: "adsk::fusion::CoincidentConstraint",
            point: ref("SketchPoint", "o"),
            entity: ref("SketchPoint", "origin"),
          },
          {
            type: "adsk::fusion::HorizontalConstraint",
            line: ref("SketchLine", "L0"),
          },
        ],
        [angular("L0", "L1", "60 deg", 60), angular("L0", "L2", "A", 45)],
        [{ name: "A", expression: "45 deg", value: Math.PI / 4, unit: "deg" }],
      ),
    );
    expect(plan.report.join("\n"), plan.report.join("\n")).not.toMatch(
      /left out/,
    );
    const [step] = plan.steps;
    const angles = step.constraints.filter((c) => c.type === "angleDimension");
    expect(angles).toEqual([
      {
        type: "angleDimension",
        shapeAIdx: 0,
        shapeBIdx: 1,
        sense: 1,
        angle: "60",
      },
      {
        type: "angleDimension",
        shapeAIdx: 0,
        shapeBIdx: 2,
        sense: -1,
        angle: "A",
      },
    ]);
    const variables = plan.variables.map((v) =>
      v.name === "A" ? { ...v, formula: "30" } : v,
    );
    const res = solveConstraints(step.shapes, step.constraints, {
      variables: variablesToMap(variables),
    });
    expect(res.ok).toBe(true);
    const direction = (l) =>
      (Math.atan2(l.y2 - l.y1, l.x2 - l.x1) * 180) / Math.PI;
    expect(direction(res.shapes[1]), "L1 stays at 60").toBeCloseTo(60, 4);
    expect(direction(res.shapes[2]), "L2 opens to 150").toBeCloseTo(150, 4);
  });

  // Fusion names a dimension's own parameter (d7) in another's expression to
  // keep two the same.  PurpleCAD has no such names, so d7 has to become a
  // variable, both dimensions set by it -- before, the second named nothing
  // and held nothing: a new d7 left it where it was.
  it("makes a variable of a dimension's parameter another one names", () => {
    const linear = (a, b, parameter) => ({
      type: "adsk::fusion::SketchLinearDimension",
      isDriving: true,
      orientation: 0,
      entityOne: ref("SketchPoint", a),
      entityTwo: ref("SketchPoint", b),
      parameter,
    });
    const probe = probeOf(
      [
        line("L0", pt("a", 0, 0), pt("b", 2, 0)),
        line("L1", pt("c", 0, 1), pt("d", 2, 1)),
      ],
      [],
      [
        linear("a", "b", { name: "d7", expression: "20 mm", value: 2 }),
        linear("c", "d", { name: "d8", expression: "d7", value: 2 }),
      ],
    );
    probe.allParameters = [
      { type: "adsk::fusion::ModelParameter", name: "d7", expression: "20 mm" },
      { type: "adsk::fusion::ModelParameter", name: "d8", expression: "d7" },
    ];
    const plan = planFromProbe(probe);
    expect(plan.variables).toContainEqual({ name: "d7", formula: "20" });
    expect(plan.variables.map((v) => v.name)).not.toContain("d8");
    const [step] = plan.steps;
    expect(
      step.constraints
        .filter((c) => c.type === "distance")
        .map((c) => c.distance),
    ).toEqual(["d7", "d7"]);
    const variables = plan.variables.map((v) =>
      v.name === "d7" ? { ...v, formula: "30" } : v,
    );
    const res = solveConstraints(step.shapes, step.constraints, {
      variables: variablesToMap(variables),
    });
    expect(res.ok).toBe(true);
    for (const l of res.shapes)
      expect(
        Math.hypot(l.x2 - l.x1, l.y2 - l.y1),
        JSON.stringify(l),
      ).toBeCloseTo(3, 5);
  });

  // A parameter PurpleCAD can't say (a function) is left out, and a dimension
  // naming it would name nothing: a length then holds nothing, and an angle
  // holds 0, which throws away the whole sketch's constraints.  It takes its
  // value instead.
  it("holds a dimension whose formula names a left-out parameter at its value", () => {
    const plan = planFromProbe(
      probeOf(
        [line("L0", pt("a", 0, 0), pt("b", 4, 0))],
        [],
        [
          {
            type: "adsk::fusion::SketchLinearDimension",
            isDriving: true,
            orientation: 0,
            entityOne: ref("SketchPoint", "a"),
            entityTwo: ref("SketchPoint", "b"),
            parameter: { name: "d1", expression: "Root * 2", value: 4 },
          },
        ],
        [{ name: "Root", expression: "sqrt(400 mm)", value: 2, unit: "mm" }],
      ),
    );
    expect(plan.report).toContain(
      "Parameter Root (sqrt(400 mm)) is not a length or angle formula; left out",
    );
    expect(plan.report.join("\n")).not.toMatch(/Sketch1/);
    expect(plan.steps[0].constraints).toContainEqual(
      expect.objectContaining({ type: "distance", distance: "40" }),
    );
  });

  // Fusion gives an offset one distance, but which side that is depends on
  // which way each line runs.  The corner's two parent lines here run
  // opposite ways round it, so one pair needs its side flipped, or a new
  // distance puts that copy on the wrong side.
  it("offsets each line of a chain to its own side", () => {
    const [off, dim] = offset(
      "off",
      [ref("SketchLine", "L0"), ref("SketchLine", "L1")],
      [ref("SketchLine", "C0"), ref("SketchLine", "C1")],
      0.5,
      "5 mm",
    );
    const corner = pt("q", 4.5, -0.5);
    const plan = planFromProbe(
      probeOf(
        [
          line("L0", pt("a", 0, 0), pt("k", 4, 0)),
          line("L1", pt("t", 4, 3), pt("k", 4, 0)),
          line("C0", pt("c", 0, -0.5), corner),
          line("C1", pt("u", 4.5, 3), corner),
        ],
        [off],
        [dim],
      ),
    );
    expect(plan.report.join("\n"), plan.report.join("\n")).not.toMatch(
      /left out/,
    );
    const [step] = plan.steps;
    const offsets = step.constraints.filter((c) => c.type === "offset");
    expect(offsets.map((c) => c.sideSign ?? 1)).toEqual([1, -1]);
    // 10 mm instead of 5, as the offset's dimension edit sets it.
    const res = solveConstraints(
      step.shapes,
      step.constraints.map((c) =>
        c.type === "offset" ? { ...c, distance: "10" } : c,
      ),
    );
    expect(res.ok).toBe(true);
    const [L0, L1, C0, C1] = res.shapes;
    expect(L0.y1 - C0.y1, `C0 ${JSON.stringify(C0)}`).toBeCloseTo(1, 5);
    expect(C1.x1 - L1.x1, `C1 ${JSON.stringify(C1)}`).toBeCloseTo(1, 5);
  });
});

// A Fusion entity token as the probe writes one: base64 of a short header and
// gzipped text ending in the GUIDs of the occurrences it is seen through, the
// GUID of its component and its number there.
function fusionToken(component, number, through = []) {
  const text = [
    "0 8 0 0 1 2 1 0 0 128",
    ...[...through, component].map((g) => `36 ${g}`),
    `0 0 8 0 ${number}`,
  ].join(" ");
  return Buffer.concat([
    Buffer.from("fefe0100000046524b657900", "hex"),
    zlib.gzipSync(text),
  ]).toString("base64");
}

// Fusion's names repeat: a sketch's or feature's across components, a body's
// anywhere.  The importer knows them by name, so the plan gives each its own,
// from the component and entity its token names, and keeps Fusion's to show.
describe("names Fusion repeats", () => {
  const A = "00000000-0000-4000-8000-00000000000a";
  const B = "00000000-0000-4000-8000-00000000000b";
  const ROOT = "00000000-0000-4000-8000-000000000001";
  const OCC = "00000000-0000-4000-8000-000000000002";

  it("reads the same body from its own token and from one seen through an occurrence", () => {
    const own = tokenIdentity(fusionToken(A, 12964));
    expect(own).toEqual({ component: A, entity: `${A}:12964` });
    expect(tokenIdentity(fusionToken(A, 12964, [ROOT, OCC]))).toEqual(own);
    expect(tokenIdentity(fusionToken(B, 12964)).entity).not.toBe(own.entity);
    // The test dumps' made-up tokens name nothing.
    expect(tokenIdentity("p1,0")).toBeNull();
  });

  // A rectangle sketch named Plate in each of components A and B, both drawn
  // before either is extruded, so neither can be told from the other by
  // when it was made; each extruded 5 mm into a body named Plate by an
  // Extrude1 of its own component; and an Extrude2 in B joining A's
  // rectangle onto B's Plate.  Its tokens are made by fusionToken.
  const twoPlates = () => read("fusion-two-plates-probe.json");

  it("labels a sketch, feature and body named as one in another component with its component", () => {
    const plan = planFromProbe(twoPlates());
    expect(plan.steps.map((s) => [s.name, s.sketch, s.bodyNames])).toEqual([
      ["Plate [A]", undefined, undefined],
      ["Plate [B]", undefined, undefined],
      ["Extrude1 [A]", "Plate [A]", ["Plate [A]"]],
      ["Extrude1 [B]", "Plate [B]", ["Plate [B]"]],
      // In B, of A's sketch: its profile's token says whose.
      ["Extrude2", "Plate [A]", ["Plate [B]"]],
    ]);
    expect(plan.names).toEqual({
      "Plate [A]": "Plate",
      "Plate [B]": "Plate",
      "Extrude1 [A]": "Extrude1",
      "Extrude1 [B]": "Extrude1",
    });
    expect(
      plan.components.map((c) => [c.name, c.bodyNames]),
      plan.report.join("\n"),
    ).toEqual([
      ["A", ["Plate [A]"]],
      ["B", ["Plate [B]"]],
    ]);
  });

  it("leaves a dump that repeats no name as it was", () => {
    const probe = twoPlates();
    probe.timeline.splice(1, 1);
    probe.timeline.splice(2, 2);
    probe.bodies.pop();
    const plan = planFromProbe(probe);
    expect(plan.names).toEqual({});
    expect(plan.steps.map((s) => s.name)).toEqual(["Plate", "Extrude1"]);
  });

  // Cut and pasted into another component, a body comes back with a new
  // token: the Enclosure's Left Hinge has three.  One body carried on, it
  // keeps its name, and the component it ends in still finds it.
  it("carries a body cut and pasted into another component on under its name", () => {
    const probe = read("fusion-plate-probe.json");
    const [before, after] = [fusionToken(A, 5), fusionToken(B, 6)];
    probe.timeline[1].entity.bodies.items[0].entityToken = before;
    probe.timeline.push({
      name: "CutPasteBodies1",
      component: "B",
      entityType: "adsk::fusion::CutPasteBody",
      inputs: {
        sourceBody: {
          items: [{ type: BODY, name: "Plate", entityToken: before }],
        },
      },
      entity: {
        bodies: { items: [{ type: BODY, name: "Plate", entityToken: after }] },
      },
    });
    probe.components = ["Design", "B"];
    probe.occurrences = [
      {
        name: "B:1",
        component: "B",
        transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
      },
    ];
    probe.bodies = [{ ...probe.bodies[0], component: "B", token: after }];
    const plan = planFromProbe(probe);
    expect(plan.names).toEqual({});
    expect(plan.components.map((c) => [c.name, c.bodyNames])).toEqual([
      ["B", ["Plate"]],
    ]);
  });

  // Cut out of a component since deleted, a body leaves nothing to say where
  // that component stood: carried on, a spool holder's was built where the
  // component's own frame has it.  The probe writes what was pasted.
  it("takes a pasted body from the file the probe wrote it to", () => {
    const probe = read("fusion-plate-probe.json");
    const [before, after] = [fusionToken(A, 5), fusionToken(B, 6)];
    probe.timeline[1].entity.bodies.items[0].entityToken = before;
    const pasted = {
      name: "Plate",
      entityToken: after,
      isSolid: true,
      volume: 1,
      min: [5, 0, 0],
      max: [6, 1, 1],
    };
    probe.timeline.push({
      name: "CutPasteBodies1",
      entityType: "adsk::fusion::CutPasteBody",
      inputs: {
        sourceBody: {
          items: [{ type: BODY, name: "Plate", entityToken: before }],
        },
      },
      entity: {
        bodies: { items: [{ type: BODY, name: "Plate", entityToken: after }] },
      },
      solids: {
        files: [
          {
            component: probe.document,
            file: "Plate-probe-3.step",
            bodies: [pasted],
          },
        ],
        gone: [],
      },
    });
    const plan = planFromProbe(probe);
    const made = plan.steps.filter((s) => s.name === "CutPasteBodies1");
    expect(
      made.map((s) => [s.kind, s.file]),
      plan.report.join("\n"),
    ).toEqual([["solids", "Plate-probe-3.step"]]);
  });

  // Benchy Balancer's pattern of its Anchor makes a second body named Anchor
  // beside the first.  By name the copy was the source, and the pattern
  // made "0 bodies for 1 copies".
  it("patterns a body whose copy Fusion names as the body itself", () => {
    const probe = read("fusion-plate-probe.json");
    const source = fusionToken(A, 7);
    const pattern = circularPattern("Twin", "Plate", ["Plate"], {
      count: 2,
      degrees: 360,
    });
    pattern.inputs.inputEntities.items[0].entityToken = source;
    pattern.entity.bodies.items[0].entityToken = fusionToken(A, 8);
    pattern.entity.bodies.items[1].entityToken = source;
    probe.timeline.push(pattern);
    const plan = planFromProbe(probe);
    const step = plan.steps.find((s) => s.kind === "pattern");
    expect(step, plan.report.join("\n")).toBeDefined();
    expect([step.source, step.copies]).toEqual(["Plate", ["Plate [2]"]]);
    expect(plan.names).toEqual({ "Plate [2]": "Plate" });
  });
});
