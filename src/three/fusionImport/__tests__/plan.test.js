import { describe, it, expect } from "vitest";
import fs from "fs";
import * as THREE from "three";
import { planFromProbe, fusionDesignName, PROBE_VERSION } from "../plan.js";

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
    expect(plan.steps.filter((s) => s.kind === "copy")).toEqual([
      { kind: "copy", name: "Copy1", from: block, to: `${block} (1)` },
    ]);
    expect(plan.report).toContain(
      "Copy2: not imported yet, because it copies more than one body, and the dump doesn't say which copy came from which",
    );
    expect(plan.report).toContain(
      "Copy3: not imported yet, because its body Ghost was not imported",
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
    expect(plan.steps.filter((s) => s.kind === "combine")).toEqual([
      {
        kind: "combine",
        name: "Keep",
        op: "difference",
        target: block,
        tools: ["A"],
        keepTools: true,
      },
      {
        kind: "combine",
        name: "Eat",
        op: "union",
        target: block,
        tools: ["B"],
        keepTools: false,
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
    boss.entity.extentOne = {
      type: "adsk::fusion::ToEntityExtentDefinition",
      entity: face([0, 0, -1]),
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
