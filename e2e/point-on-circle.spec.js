import { test, expect } from "./fixtures.js";
import { launchApp } from "./launch.js";
import { tip } from "./tip.js";

// The Coincident tool holds a picked point on a picked line; a circle as the
// second pick used to do nothing at all, and the sketch origin could not be
// picked, so nothing held a sketch in place.  Its own clean sketch, so the
// picks are deterministic.

let app;
let page;
let toScreen;

test.describe.serial("a point held on a circle", () => {
  test.beforeAll(async () => {
    app = await launchApp();
    page = await app.firstWindow();
    await expect(page.locator(".toolbar")).toBeVisible();
    await page.evaluate(() => {
      const s = window.__store.getState();
      s.addItem({
        id: 710,
        type: "sketch",
        name: "On circle",
        children: [],
        parentId: null,
        position: { x: 0, y: 0, z: 0 },
        rotation: { x: -Math.PI / 2, y: 0, z: 0 },
        scale: { x: 1, y: 1, z: 1 },
        shapes: [],
        constraints: [],
      });
      s.selectItem(710);
    });
    await page.waitForTimeout(1600);
    // Calibrate with a probe line.
    const size = page.viewportSize() || { width: 1400, height: 868 };
    const p1 = { x: size.width * 0.55, y: size.height * 0.35 };
    const p2 = { x: size.width * 0.8, y: size.height * 0.7 };
    await page.evaluate(() =>
      window.__store.getState().setActiveSketchTool("line"),
    );
    await page.mouse.click(p1.x, p1.y);
    await page.mouse.click(p2.x, p2.y);
    await page.keyboard.press("Escape");
    const probe = await page.evaluate(
      () => window.__store.getState().items.find((i) => i.id === 710).shapes[0],
    );
    const a = (p2.x - p1.x) / (probe.x2 - probe.x1);
    const b = p1.x - a * probe.x1;
    const c = (p2.y - p1.y) / (probe.y2 - probe.y1);
    const d = p1.y - c * probe.y1;
    toScreen = (lx, ly) => ({ x: a * lx + b, y: c * ly + d });
    await page.evaluate(() => window.__store.getState().undoSketch(710));
    await page.evaluate(() =>
      window.__store.getState().setActiveSketchTool(null),
    );
  });

  test.afterAll(async () => {
    await app?.close();
  });

  const sketch = () =>
    page.evaluate(() =>
      window.__store.getState().items.find((i) => i.id === 710),
    );
  // How far the point is off the circle, in scene units.
  const off = ({ shapes }) =>
    Math.hypot(shapes[1].x - shapes[0].cx, shapes[1].y - shapes[0].cy) -
    shapes[0].r;

  test("Coincident puts a point on a circle, and it stays on when the circle moves", async () => {
    await page.evaluate(() =>
      window.__store.getState().addSketchShapes(
        710,
        [
          { type: "circle", cx: 0, cy: 0, r: 2 },
          { type: "point", x: 0.6, y: 3 },
        ],
        [],
      ),
    );
    await page.waitForTimeout(400); // the overlay rebuilds the shape objects

    await page
      .locator(
        tip("Coincident — make two points share the same position", {
          exact: false,
        }),
      )
      .click();
    const p = toScreen(0.6, 3);
    await page.mouse.click(p.x, p.y);
    // The circle's body, away from its one snap point (the centre).
    const body = toScreen(-2 * Math.SQRT1_2, 2 * Math.SQRT1_2);
    await page.mouse.click(body.x, body.y);

    await expect
      .poll(async () =>
        (await sketch()).constraints.find((c) => c.type === "onLine"),
      )
      .toMatchObject({ pointShapeIdx: 1, lineShapeIdx: 0 });
    const placed = await sketch();
    expect(
      Math.abs(off(placed)),
      `point ${JSON.stringify(placed.shapes[1])}`,
    ).toBeLessThan(1e-6);

    // Drag the circle by its centre; the point comes along on it.
    await page.evaluate(() => {
      const s = window.__store.getState();
      s.setSketchConstraintMode(null);
      s.setSelectedSketchElement(null);
    });
    const grab = toScreen(0, 0);
    const drop = toScreen(1.5, -1);
    await page.mouse.move(grab.x, grab.y);
    await page.mouse.down();
    await page.mouse.move(drop.x, drop.y, { steps: 8 });
    await page.mouse.up();
    await expect
      .poll(async () => (await sketch()).shapes[0].cx)
      .toBeCloseTo(1.5, 1);
    const moved = await sketch();
    expect(
      Math.abs(off(moved)),
      `point ${JSON.stringify(moved.shapes[1])} on ${JSON.stringify(moved.shapes[0])}`,
    ).toBeLessThan(1e-3);
  });

  // Empty the sketch and draw `shapes` with `constraints`.
  const redraw = (shapes, constraints) =>
    page.evaluate(
      ({ shapes, constraints }) => {
        const s = window.__store.getState();
        const old = s.items.find((i) => i.id === 710).shapes;
        s.deleteSketchShapes(
          710,
          old.map((_, i) => i),
        );
        s.addSketchShapes(710, shapes, constraints);
        s.setSketchConstraintMode(null);
        s.setSelectedSketchElement(null);
      },
      { shapes, constraints },
    );
  const coincident = () =>
    page
      .locator(
        tip("Coincident — make two points share the same position", {
          exact: false,
        }),
      )
      .click();
  const click = async (lx, ly) => {
    const p = toScreen(lx, ly);
    await page.mouse.click(p.x, p.y);
  };
  const drag = async (from, to) => {
    const a = toScreen(from.x, from.y);
    const b = toScreen(to.x, to.y);
    await page.mouse.move(a.x, a.y);
    await page.mouse.down();
    await page.mouse.move(b.x, b.y, { steps: 8 });
    await page.mouse.up();
  };

  test("Coincident holds a point on the origin, and a drag can't pull it off", async () => {
    await redraw(
      [{ type: "line", x1: 1, y1: 1, x2: 3, y2: 1 }],
      [{ type: "horizontal", shapeIdx: 0 }],
    );
    await page.waitForTimeout(400);
    await coincident();
    await click(1, 1);
    await click(0, 0); // the origin, where the sketch's axes cross

    await expect
      .poll(async () =>
        (await sketch()).constraints.find((c) => c.type === "atOrigin"),
      )
      .toMatchObject({ pointShapeIdx: 0, pointKey: "start" });
    const held = (await sketch()).shapes[0];
    expect(
      Math.hypot(held.x1, held.y1),
      `line ${JSON.stringify(held)}`,
    ).toBeLessThan(1e-6);
    expect(Math.abs(held.y2), "still level").toBeLessThan(1e-6);

    // The free end, dragged off the level, slides along it.  Pinned to the
    // cursor it couldn't move at all, and dropped by less than a hundredth it
    // used to tilt the line and pull the held end off the origin.
    await page.evaluate(() =>
      window.__store.getState().setSketchConstraintMode(null),
    );
    await drag({ x: held.x2, y: held.y2 }, { x: 4, y: 0.5 });
    await expect
      .poll(async () => (await sketch()).shapes[0].x2)
      .toBeCloseTo(4, 1);
    const slid = (await sketch()).shapes[0];
    expect(
      Math.hypot(slid.x1, slid.y1),
      `line ${JSON.stringify(slid)}`,
    ).toBeLessThan(1e-6);
    expect(Math.abs(slid.y2), `line ${JSON.stringify(slid)}`).toBeLessThan(
      1e-6,
    );
    // The held end doesn't move.
    await drag({ x: 0, y: 0 }, { x: 1, y: -1.5 });
    await page.waitForTimeout(300);
    const after = (await sketch()).shapes[0];
    expect(
      Math.hypot(after.x1, after.y1),
      `line ${JSON.stringify(after)}`,
    ).toBeLessThan(1e-6);
  });

  test("the origin can be picked first, a point on it is held by clicking there twice, and a held point stays when another joins it", async () => {
    await redraw(
      [
        { type: "line", x1: 2, y1: 2, x2: 4, y2: 2 },
        { type: "line", x1: -3, y1: -1, x2: -1, y2: -1 },
        { type: "line", x1: 0, y1: 0, x2: 0, y2: -3 },
      ],
      [],
    );
    await page.waitForTimeout(400);
    const holds = async () =>
      (await sketch()).constraints
        .filter((c) => c.type === "atOrigin")
        .map((c) => `${c.pointShapeIdx}:${c.pointKey}`);

    // The third line starts on the origin, unheld: the first click there
    // picks the origin, the second the point.
    await coincident();
    await click(0, 0);
    await click(0, 0);
    await expect.poll(holds).toEqual(["2:start"]);

    // The origin first, then a point elsewhere, which comes to it.
    await coincident();
    await click(0, 0);
    await click(2, 2);
    await expect.poll(holds).toEqual(["2:start", "0:start"]);
    const [a] = (await sketch()).shapes;
    expect(Math.hypot(a.x1, a.y1), `line ${JSON.stringify(a)}`).toBeLessThan(
      1e-6,
    );

    // A held point the tool starts from (it takes the selected point) stays,
    // and the other comes to it.
    await page.evaluate(() =>
      window.__store.getState().setSelectedSketchElement({
        type: "point",
        shapeIdx: 2,
        pointKey: "start",
      }),
    );
    await coincident();
    await click(-1, -1);
    await expect
      .poll(async () =>
        (await sketch()).constraints.find((c) => c.type === "coincident"),
      )
      .toMatchObject({ shapeAIdx: 1, pointA: "end" });
    const [, b, c] = (await sketch()).shapes;
    expect(
      Math.hypot(c.x1, c.y1),
      `held line ${JSON.stringify(c)}`,
    ).toBeLessThan(1e-6);
    expect(
      Math.hypot(b.x2, b.y2),
      `joined line ${JSON.stringify(b)}`,
    ).toBeLessThan(1e-6);
  });
});
