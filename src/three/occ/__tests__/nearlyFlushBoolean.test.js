// Two flat faces meant to be one but a hair out of line (bodies read back from
// a STEP file with rounded numbers) cross along a line in the middle of both,
// and OCC cuts along that line.  A bar laid along a plate's side 1e-7 to 1e-5
// rad out came back wrong for one join and one common part in seven, as a
// valid solid with nothing said.
import { describe, it, expect, beforeAll } from "vitest";
import { createRequire } from "module";
import { ensureOcc } from "../init.js";

const occ = createRequire(import.meta.url)(
  "../../../../native/occ-addon/build/Release/occ_addon.node",
);

beforeAll(async () => {
  await ensureOcc();
}, 60000);

const block = (points) =>
  occ.makeExtrude(new Float64Array(points.flat()), [], 0, 0, 1);
const volume = (id) => (id ? Math.abs(occ.shapeVolume(id, 1e-7)) : 0);

// A plate `long` by `deep` with its side on y = 0, and a bar from x0 to x1,
// `thick` into it, turned by `turn` about the point `pivot` along that side.
function plateAndBar({ turn, long, deep, x0, x1, thick, pivot }) {
  const turned = ([x, y]) => [
    pivot + (x - pivot) * Math.cos(turn) - y * Math.sin(turn),
    (x - pivot) * Math.sin(turn) + y * Math.cos(turn),
  ];
  const corners = [
    [x0, -thick],
    [x1, -thick],
    [x1, 0],
    [x0, 0],
  ];
  const plate = long * deep;
  const bar = (x1 - x0) * thick;
  const shared = (Math.min(long, x1) - Math.max(0, x0)) * thick;
  return {
    bodies: () => [
      block([
        [0, -deep],
        [long, -deep],
        [long, 0],
        [0, 0],
      ]),
      block(corners.map(turned)),
    ],
    want: {
      difference: plate - shared,
      intersection: shared,
      union: plate + bar - shared,
    },
  };
}

// Each came back wrong: with a vertex grown over the gap, or as if the two
// had never met (the third, whose cut left the plate whole).
const cases = [
  {
    turn: 3.05e-7,
    long: 6.6,
    deep: 1.2,
    x0: -0.2,
    x1: 2.5,
    thick: 0.15,
    pivot: 0.6,
  },
  {
    turn: -5.56e-7,
    long: 5.35,
    deep: 2.8,
    x0: 0.8,
    x1: 4.6,
    thick: 0.6,
    pivot: 4.45,
  },
  {
    turn: 8.624815803748157e-7,
    long: 6.9,
    deep: 1.9,
    x0: -0.5,
    x1: 4.15,
    thick: 0.1,
    pivot: 3.65,
  },
  {
    turn: -1.1259739282670897e-7,
    long: 4.4,
    deep: 2.55,
    x0: -0.05,
    x1: 3.85,
    thick: 0.35,
    pivot: 0.8,
  },
  {
    turn: -4.8938668027842786e-8,
    long: 5.7,
    deep: 1.85,
    x0: -0.65,
    x1: 3.2,
    thick: 0.15,
    pivot: 1.2,
  },
];

describe("a boolean of two bodies whose sides are a hair out of line", () => {
  for (const op of ["difference", "intersection", "union"])
    it(`takes the sides as one plane: ${op}`, () => {
      const got = cases.map((c) => {
        const { bodies, want } = plateAndBar(c);
        const id = occ.booleanOp(bodies(), op);
        return { got: volume(id), want: want[op] };
      });
      const wrong = got.filter(({ got, want }) => Math.abs(got - want) > 1e-4);
      expect(wrong, JSON.stringify(got)).toEqual([]);
    });

  // Lining up is only for a result that looks wrong: a real slope stays.
  it("leaves a side that really slopes sloping", () => {
    const c = { ...cases[1], turn: 1e-3 };
    const { bodies } = plateAndBar(c);
    const [plate, bar] = bodies();
    const cut = volume(occ.booleanOp([plate, bar], "difference"));
    const shared = volume(occ.booleanOp(bodies(), "intersection"));
    expect(cut + shared).toBeCloseTo(c.long * c.deep, 6);
    // The bar's far end tips out over the side: less than flush is shared.
    const over = (Math.sin(1e-3) * (c.x1 - c.pivot) ** 2) / 2;
    expect((c.x1 - c.x0) * c.thick - shared).toBeCloseTo(over, 5);
  });

  it("removes nothing where the two only touch", () => {
    const [plate] = plateAndBar(cases[0]).bodies();
    const { turn, x0, x1 } = cases[0];
    const bar = block([
      [x0, x0 * turn],
      [x1, x1 * turn],
      [x1, 0.15],
      [x0, 0.15],
    ]);
    expect(volume(occ.booleanOp([plate, bar], "difference"))).toBeCloseTo(
      cases[0].long * cases[0].deep,
      5,
    );
  });
});
