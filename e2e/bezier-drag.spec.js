import { test, expect } from "./fixtures.js";
import { launchApp } from "./launch.js";

// Dragging beziers keeps what is joined to them joined.  A bezier used to have
// no solver variables: in a sketch of beziers alone a dragged curve came away
// from the one joined to it, and a line joined to one could not be dragged at
// all (the solve failed and the drag froze).  Driven with real mouse input;
// the screen-to-sketch mapping is calibrated as in sketch-shift-drag.spec.js.

const SKETCH = 312;
let app;
let page;
let toScreen;

const shapes = () =>
  page.evaluate(
    (id) => window.__store.getState().items.find((i) => i.id === id)?.shapes,
    SKETCH,
  );
const coincident = (a, pa, b, pb) => ({
  type: "coincident",
  shapeAIdx: a,
  pointA: pa,
  shapeBIdx: b,
  pointB: pb,
});
const bezier = (x0, x3, bow) => ({
  type: "bezier",
  p0: { x: x0, y: 0 },
  p1: { x: x0 + 0.5, y: bow },
  p2: { x: x3 - 0.5, y: bow },
  p3: { x: x3, y: 0 },
});
// A bezier's point at t = 0.5, where it is grabbed: far from both ends, so the
// drag takes the curve whole rather than an end.
const middle = (b) => ({
  x: (b.p0.x + 3 * b.p1.x + 3 * b.p2.x + b.p3.x) / 8,
  y: (b.p0.y + 3 * b.p1.y + 3 * b.p2.y + b.p3.y) / 8,
});
const drag = async (from, to) => {
  const a = toScreen(from.x, from.y);
  const b = toScreen(to.x, to.y);
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await page.mouse.move(b.x, b.y, { steps: 8 });
  await page.mouse.up();
};

test.describe.serial("dragging beziers", () => {
  test.beforeAll(async () => {
    app = await launchApp();
    page = await app.firstWindow();
    await expect(page.locator(".toolbar")).toBeVisible();
    await page.evaluate((id) => {
      const s = window.__store.getState();
      s.addItem({
        id,
        type: "sketch",
        name: "Sketch B",
        children: [],
        parentId: null,
        position: { x: 0, y: 0, z: 0 },
        rotation: { x: -Math.PI / 2, y: 0, z: 0 },
        scale: { x: 1, y: 1, z: 1 },
        shapes: [],
        constraints: [],
      });
      s.selectItem(id);
    }, SKETCH);
    await page.waitForTimeout(1600); // fly-in tween settles top-down
    const size = page.viewportSize() || { width: 1400, height: 868 };
    const p1 = { x: size.width * 0.55, y: size.height * 0.35 };
    const p2 = { x: size.width * 0.8, y: size.height * 0.7 };
    await page.evaluate(() =>
      window.__store.getState().setActiveSketchTool("line"),
    );
    await page.mouse.click(p1.x, p1.y);
    await page.mouse.click(p2.x, p2.y);
    await page.keyboard.press("Escape");
    await expect.poll(async () => (await shapes())?.length ?? 0).toBe(1);
    const probe = (await shapes())[0];
    const a = (p2.x - p1.x) / (probe.x2 - probe.x1);
    const b = p1.x - a * probe.x1;
    const c = (p2.y - p1.y) / (probe.y2 - probe.y1);
    const d = p1.y - c * probe.y1;
    toScreen = (lx, ly) => ({ x: a * lx + b, y: c * ly + d });
    await page.evaluate((id) => {
      const s = window.__store.getState();
      s.undoSketch(id);
      s.setActiveSketchTool(null);
    }, SKETCH);
    await expect.poll(async () => (await shapes())?.length ?? 0).toBe(0);

    // Two beziers joined end to start, (0, 0) to (2, 0) to (4, 0), and a line
    // on from the second's end.
    await page.evaluate(
      ({ id, add, cons }) =>
        window.__store.getState().addSketchShapes(id, add, cons),
      {
        id: SKETCH,
        add: [
          bezier(0, 2, 0.6),
          bezier(2, 4, -0.6),
          { type: "line", x1: 4, y1: 0, x2: 6, y2: -1 },
        ],
        cons: [coincident(0, "p3", 1, "p0"), coincident(1, "p3", 2, "start")],
      },
    );
    await expect.poll(async () => (await shapes())?.length ?? 0).toBe(3);
  });

  test.afterAll(async () => {
    await app?.close();
  });

  test("a bezier dragged whole pulls the end of the one joined to it", async () => {
    const [first, second] = await shapes();
    const grab = middle(first);
    await drag(grab, { x: grab.x, y: grab.y + 1 });
    await expect
      .poll(async () => (await shapes())[0].p3.y, { message: "dragged up" })
      .toBeCloseTo(1, 1);
    const [moved, next] = await shapes();
    expect(
      Math.hypot(next.p0.x - moved.p3.x, next.p0.y - moved.p3.y),
      `joined: ${JSON.stringify(moved.p3)} and ${JSON.stringify(next.p0)}`,
    ).toBeLessThan(1e-3);
    expect(next.p3.x, "its far end stays").toBeCloseTo(second.p3.x, 3);
    expect(next.p3.y, "its far end stays").toBeCloseTo(second.p3.y, 3);
  });

  test("a line dragged whole pulls the end of the bezier joined to it", async () => {
    const [, , line] = await shapes();
    const grab = { x: (line.x1 + line.x2) / 2, y: (line.y1 + line.y2) / 2 };
    await drag(grab, { x: grab.x, y: grab.y - 1 });
    await expect
      .poll(async () => (await shapes())[2].y1, { message: "line dragged" })
      .toBeCloseTo(line.y1 - 1, 1);
    const [, bez, moved] = await shapes();
    expect(
      Math.hypot(bez.p3.x - moved.x1, bez.p3.y - moved.y1),
      `joined: ${JSON.stringify(bez.p3)} and (${moved.x1}, ${moved.y1})`,
    ).toBeLessThan(1e-3);
  });
});
