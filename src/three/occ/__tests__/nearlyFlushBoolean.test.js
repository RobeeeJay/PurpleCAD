// Two flat faces meant to be one but a hair out of line (bodies read back from
// a STEP file with rounded numbers) cross along a line in the middle of both,
// and OCC cuts along that line.  A bar laid along a plate's side 1e-7 to 1e-5
// rad out came back wrong for one join and one common part in seven, as a
// valid solid with nothing said.
import { describe, it, expect, beforeAll } from "vitest";
import { createRequire } from "module";
import { ensureOcc } from "../init.js";
import { windLoopForOcc } from "../../sceneObjects/polygonUtil.js";

const occ = createRequire(import.meta.url)(
  process.env.OCC_ADDON ??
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

// A curve point of a cubic [p0, p1, p2, p3].
const bezierAt = (q, t) => {
  const m = 1 - t;
  const w = [m * m * m, 3 * m * m * t, 3 * m * t * t, t * t * t];
  return [0, 1].map((k) => w.reduce((sum, v, i) => sum + v * q[i][k], 0));
};

// A block of height `h` between a run of cubics and the corners after it.
function curvedBlock(cubics, corners, h) {
  const n = 8;
  const outline = [];
  const runs = cubics.map((q) => {
    const [p0, p1, p2, p3] = q.map(([x, y]) => ({ x, y }));
    const start = outline.length;
    for (let k = 0; k < n; k++) outline.push(bezierAt(q, k / n));
    return { type: "bezier", start, count: n, p0, p1, p2, p3 };
  });
  outline.push(cubics.at(-1)[3], ...corners);
  const { flat, curves } = windLoopForOcc(
    outline.map(([x, y]) => ({ x, y })),
    runs,
    true,
  );
  return occ.makeExtrude(flat, [], 0, 0, h, curves, []);
}

// Fusion's splines are fitted span by span, so a part drawn against a curved
// wall comes with its own copy of the curve, a fraction of a micron off.
describe("a block joined to the curved wall it was drawn against", () => {
  const walls = {
    "one curve": {
      wall: [
        [0, 0],
        [1.819, -0.156],
        [3.074, 0.919],
        [4, 0.439],
      ],
      own: [
        [
          [1.6869, 0.16263],
          [2.08166, 0.26059],
          [2.44116, 0.37821],
          [2.76975, 0.46081],
        ],
      ],
      tip: [2.25, 0.64],
      h: 0.6,
      z: 1,
    },
    "two curves": {
      wall: [
        [0, 0],
        [1.9557, -0.292],
        [3.0857, 0.3286],
        [4, 0.4713],
      ],
      own: [
        [
          [1.26529, -0.07211],
          [1.58697, -0.05922],
          [1.88112, -0.02278],
          [2.15258, 0.02588],
        ],
        [
          [2.15258, 0.02588],
          [2.45144, 0.07949],
          [2.72287, 0.14792],
          [2.97351, 0.21603],
        ],
      ],
      tip: [2.24, 0.26],
      h: 0.7,
      z: 0.6,
    },
    // This one came back with neither body in it.
    "two short curves": {
      wall: [
        [0, 0],
        [1.13672, 0.54718],
        [2.51194, 0.92696],
        [4, 0.32916],
      ],
      own: [
        [
          [0.88343, 0.36236],
          [0.92464, 0.37615],
          [0.966, 0.38947],
          [1.0077, 0.40235],
        ],
        [
          [1.0077, 0.40235],
          [1.10475, 0.43232],
          [1.20302, 0.46004],
          [1.30245, 0.48507],
        ],
      ],
      tip: [1.02, 0.72],
      h: 0.48,
      z: 1.42,
    },
  };
  for (const [name, { wall, own, tip, h, z }] of Object.entries(walls))
    it(`keeps the block: ${name}`, () => {
      const corners = [
        [4, -2],
        [0, -2],
      ];
      const body = curvedBlock([wall], corners, 3);
      const block = occ.transformShape(
        curvedBlock(own, [tip], h),
        0,
        0,
        z,
        0,
        0,
        0,
      );
      const want = volume(body) + volume(block);
      const got = volume(occ.booleanOp([body, block], "union"));
      expect(Math.abs(got - want), `${got} for ${want}`).toBeLessThan(2e-4);
    });
});
