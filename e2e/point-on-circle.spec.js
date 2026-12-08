import { test, expect } from "./fixtures.js";
import { launchApp } from "./launch.js";
import { tip } from "./tip.js";

// The Coincident tool holds a picked point on a picked line; a circle as the
// second pick used to do nothing at all.  Its own clean sketch, so the picks
// are deterministic.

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
});
