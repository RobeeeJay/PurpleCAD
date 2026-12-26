// How a Fusion text's letters stand in its box, which side of the sketch they
// are on, and how tall they are.  The outlines here are made as the probe
// writes Fusion's: the ends of each curve the letters are drawn with.

import { describe, it, expect, beforeAll } from "vitest";
import { ensureOcc } from "../../occ/init.js";
import { ops } from "../../occOps.js";
import { useStore } from "../../../store";
import { polyArea } from "../../sceneObjects/polygonUtil.js";
import { textToLoops } from "../../sketchText.js";
import { makePathTextShape, pathTextLoops } from "../../textOnPath.js";
import { executeFusionPlan } from "../execute.js";
import { letterPose } from "../letterPose.js";
import { planFromProbe } from "../plan.js";
import { placeTexts, planText, textBoxLines, textRegions } from "../texts.js";

beforeAll(async () => {
  await ensureOcc();
}, 60000);

const FONT = "helvetiker";
const EM = 0.72; // PurpleCAD's height for an em of 1
const level = { type: "line", x1: 0, y1: 0, x2: 1, y2: 0 };
const lettersOf = (text, height = EM) =>
  pathTextLoops({ text, height, font: FONT }, level).map((l) => l.pts);

const boxOf = (loops) => {
  const xs = loops.flat().map((p) => p.x);
  const ys = loops.flat().map((p) => p.y);
  return {
    min: [Math.min(...xs), Math.min(...ys)],
    max: [Math.max(...xs), Math.max(...ys)],
  };
};
const outlineOf = (loops) =>
  loops.flatMap((l) =>
    l.map((p, i) => {
      const q = l[(i + 1) % l.length];
      return ["L", p.x, p.y, q.x, q.y];
    }),
  );
const moved = (loops, f) => loops.map((l) => l.map(f));
const POSES = {
  plain: (p) => ({ x: p.x + 3, y: p.y + 2 }),
  "half turned": (p) => ({ x: 3 - p.x, y: 2 - p.y }),
  "mirrored left to right": (p) => ({ x: 3 - p.x, y: p.y + 2 }),
  "mirrored top to bottom": (p) => ({ x: p.x + 3, y: 2 - p.y }),
};
const boxedText = (loops, more) => {
  const { min, max } = boxOf(loops);
  return {
    position: min,
    angle: 0,
    w: max[0] - min[0],
    h: max[1] - min[1],
    ...more,
  };
};

describe("letterPose", () => {
  it.each(Object.entries(POSES))(
    "puts letters that lie %s under Fusion's outline",
    (name, f) => {
      const letters = lettersOf("FR2");
      const fusions = moved(letters, f);
      const pose = letterPose(
        boxedText(fusions, { outline: outlineOf(fusions) }),
        letters,
      );
      expect(pose.mirror).toBe(name.startsWith("mirrored"));
      const off = letters.map((l, i) =>
        l.map((p, k) => {
          const q = pose.at(p);
          return Math.hypot(q.x - fusions[i][k].x, q.y - fusions[i][k].y);
        }),
      );
      expect(Math.max(...off.flat()), "furthest point off").toBeLessThan(1e-9);
    },
  );

  // Nothing tells the four apart, so the box is believed.
  it("leaves letters that read the same every way as their box has them", () => {
    const letters = lettersOf("III");
    // As far out as Fusion's own curves are from the font's.
    letters[0][0].x += 1e-4;
    const fusions = moved(letters, POSES["half turned"]);
    const text = boxedText(fusions, { outline: outlineOf(fusions) });
    const pose = letterPose(text, letters);
    const plain = letterPose({ ...text, outline: undefined }, letters);
    expect(pose.mirror).toBe(false);
    expect(pose.at({ x: 0, y: 0 })).toEqual(plain.at({ x: 0, y: 0 }));
  });
});

const fusionText = (more) => ({
  type: "adsk::fusion::SketchText",
  entityToken: "words",
  text: "FR",
  fontName: "Helvetiker",
  height: 1,
  isHorizontalFlip: false,
  isVerticalFlip: false,
  ...more,
});
const arrayBox = ({ min, max }) => ({
  minPoint: { array: [...min, 0] },
  maxPoint: { array: [...max, 0] },
});

describe("planText", () => {
  it("reads a text flipped both ways from its box's far corner, half turned", () => {
    const text = planText(
      fusionText({
        isHorizontalFlip: true,
        isVerticalFlip: true,
        angle: 0,
        position: { array: [1, 2, 0] },
        boundingBox: arrayBox({ min: [1, 2], max: [3, 3] }),
      }),
    );
    expect(text.reason).toBeUndefined();
    expect(text.angle).toBeCloseTo(Math.PI, 12);
    expect(text.position[0]).toBeCloseTo(3, 12);
    expect(text.position[1]).toBeCloseTo(3, 12);
  });

  it("takes the box from the outline when Fusion's box is empty", () => {
    const text = planText(
      fusionText({
        angle: 0,
        position: { array: [1, 2, 0] },
        boundingBox: arrayBox({ min: [0, 0], max: [0, 0] }),
        outline: [
          ["L", 1, 2, 3, 2],
          ["L", 3, 2, 3, 3],
        ],
      }),
    );
    expect([text.w, text.h], JSON.stringify(text)).toEqual([2, 1]);
  });

  // Which side it reads from can't be told without the outline.
  it("leaves out a text flipped one way that has no outline", () => {
    const text = planText(
      fusionText({
        isHorizontalFlip: true,
        angle: 0,
        position: { array: [1, 2, 0] },
        boundingBox: arrayBox({ min: [1, 2], max: [3, 3] }),
      }),
    );
    expect(text.reason).toBe("it is mirrored");
  });
});

// Gentilis's A stands 0.893 of its resolution and its H 0.855.
it("sizes a box text by its capital A, as Fusion does", async () => {
  const text = planText(
    fusionText({
      fontName: "Gentilis",
      angle: 0,
      position: { array: [0, 0, 0] },
      boundingBox: arrayBox({ min: [0, 0], max: [2, 1] }),
      definition: { type: "adsk::fusion::MultiLineTextDefinition" },
    }),
  );
  const { shapes, textShapes } = await placeTexts(
    { name: "Sketch1", shapes: [], texts: [text] },
    [],
  );
  const { height, font } = shapes[textShapes[0]];
  const ys = textToLoops("A", height, font).flatMap((l) =>
    l.pts.map((p) => p.y),
  );
  expect(Math.max(...ys) - Math.min(...ys)).toBeCloseTo(1, 9);
});

it("finds the box lines of a text an emboss uses", () => {
  const lines = ["a", "b", "c", "d"];
  const text = fusionText({
    definition: {
      rectangleLines: lines.map((entityToken) => ({ entityToken })),
    },
  });
  const boxes = textBoxLines({
    timeline: [{ name: "Emboss1", entity: { profiles: [text] } }],
  });
  expect(boxes.get("words")).toEqual(lines);
});

// The C of a copyright sign stands in the ring's counter.
it("counts what stands inside a letter's counter as part of the letter", () => {
  const ring = (r) => [
    { x: -r, y: -r },
    { x: r, y: -r },
    { x: r, y: r },
    { x: -r, y: r },
  ];
  const text = {
    ...makePathTextShape({ text: "O", height: 1, font: FONT }, level),
    x: 0,
    y: 0,
    contours: [ring(4), ring(3), ring(2), ring(1)],
    contourCurves: [[], [], [], []],
  };
  const regions = textRegions(
    { shapes: [{ ...level, dashed: true }, text] },
    1,
  );
  const areas = regions.map(
    (r) => polyArea(r.polygon) - r.holes.reduce((a, h) => a + polyArea(h), 0),
  );
  expect(areas.sort((a, b) => a - b)).toEqual([12, 28]);
});

// A plate 4 x 2 x 0.5 with lettering cut 0.1 from a sketch on its top.  Cut
// along the sketch's normal, it would leave the plate altogether.
function engraved({ mirror, flip }) {
  const height = EM;
  const loops = moved(
    pathTextLoops({ text: "FR", height, font: FONT, mirror }, level).map(
      (l) => l.pts,
    ),
    (p) => ({ x: p.x + 1, y: p.y + (mirror ? 1.5 : 0.5) }),
  );
  const box = boxOf(loops);
  const text = fusionText({
    isHorizontalFlip: flip,
    angle: 0,
    position: { array: [...box.min, 0] },
    boundingBox: arrayBox(box),
    outline: outlineOf(loops),
  });
  const corners = [
    [0, 0],
    [4, 0],
    [4, 2],
    [0, 2],
  ];
  const point = (i) => ({ token: `p${i % 4}`, xyz: [...corners[i % 4], 0] });
  const extrude = (name, operation, cm, item) => ({
    name,
    entityType: "adsk::fusion::ExtrudeFeature",
    entity: {
      operation,
      hasTwoExtents: false,
      isThinExtrude: false,
      extentOne: {
        type: "adsk::fusion::DistanceExtentDefinition",
        distance: { expression: `${cm * 10} mm`, value: cm },
      },
      taperAngleOne: { value: 0 },
      profile: { items: [item] },
      bodies: { items: [{ type: "adsk::fusion::BRepBody", name: "Plate" }] },
      startExtent: { type: "adsk::fusion::ProfilePlaneStartDefinition" },
    },
  });
  const sketch = (name, z, curves, texts) => ({
    name,
    entityType: "adsk::fusion::Sketch",
    entity: {
      name,
      transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, z, 0, 0, 0, 1],
      curves,
      constraints: [],
      dimensions: [],
      texts,
    },
  });
  return {
    letters: loops,
    probe: {
      format: "purplecad-fusion-probe",
      version: 15,
      userParameters: [],
      timeline: [
        sketch(
          "Base",
          0,
          corners.map((_, i) => ({
            type: "adsk::fusion::SketchLine",
            token: `l${i}`,
            construction: false,
            start: point(i),
            end: point(i + 1),
          })),
        ),
        extrude("Extrude1", 3, 0.5, {
          type: "adsk::fusion::Profile",
          sketch: "Base",
          area: 8,
          centroid: [2, 1, 0],
        }),
        sketch("Words", 0.5, [], [text]),
        extrude("Extrude2", 1, 0.1, text),
      ],
      bodies: [],
    },
  };
}

describe("a cut of text on its sketch's far side", () => {
  it.each([
    ["is a mirror image in it", { mirror: true, flip: false }],
    ["is flipped back to read plainly in it", { mirror: false, flip: true }],
  ])(
    "runs against the sketch's normal when the text %s",
    async (_, how) => {
      useStore.getState().newDocument();
      const { letters, probe } = engraved(how);
      const result = await executeFusionPlan(planFromProbe(probe));
      expect(result.ok, result.notes.join("\n")).toBe(true);
      const { items } = useStore.getState();
      const text = items
        .find((i) => i.name === "Words text")
        .shapes.find((s) => s.type === "text");
      expect(!!text.path.mirror).toBe(how.mirror);
      const at = boxOf(
        moved(text.contours, (p) => ({ x: p.x + text.x, y: p.y + text.y })),
      );
      const want = boxOf(letters);
      for (const k of [0, 1]) {
        expect(at.min[k]).toBeCloseTo(want.min[k], 9);
        expect(at.max[k]).toBeCloseTo(want.max[k], 9);
      }
      // F is one loop, R an outline and its counter.
      const [f, r, counter] = letters.map(polyArea);
      const plate = items.find(
        (i) => i.name === "Plate" && i.visible !== false,
      );
      const volume = await ops.itemVolume({ source: plate, allItems: items });
      expect(volume, "the plate less its letters").toBeCloseTo(
        4 - 0.1 * (f + r - counter),
        3,
      );
    },
    60000,
  );
});
