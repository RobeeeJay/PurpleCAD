import { test, expect } from "./fixtures.js";
import { launchApp } from "./launch.js";

// Holding the mouse still on a sketch opens a list of everything under it, so
// one of several overlapping points, lines or markers can be picked.  Nothing
// else in the suite opens it; the list is built from the camera, the sketch
// group and the line hit test, which only the running app has.

let app;
let page;
const SKETCH = 731;

// Sketch-local to screen with the app's own projection.  The sketch's rotation
// of -90 degrees about X puts local (x, y) at world (x, 0, -y).
const screenAt = (x, y) =>
  page.evaluate(
    ({ x, y }) =>
      window.__store.getState()._cameraControls.worldToScreen(x, 0, -y),
    { x, y },
  );

// Press and hold until the menu opens, and return what it listed.  Read it
// before letting go: releasing the button closes the menu.
async function holdAt(p) {
  await page.mouse.move(p.x, p.y);
  await page.mouse.down();
  await expect
    .poll(() =>
      page.evaluate(() => window.__store.getState().sketchLongPressMenu),
    )
    .not.toBeNull();
  const items = await page.evaluate(
    () => window.__store.getState().sketchLongPressMenu.items,
  );
  await page.mouse.up();
  return items;
}

test.describe("a held press on a sketch", () => {
  test.beforeAll(async () => {
    app = await launchApp();
    page = await app.firstWindow();
    await expect(page.locator(".toolbar")).toBeVisible();
    await page.evaluate((id) => {
      const s = window.__store.getState();
      s.addItem({
        id,
        type: "sketch",
        name: "Hold",
        children: [],
        parentId: null,
        position: { x: 0, y: 0, z: 0 },
        rotation: { x: -Math.PI / 2, y: 0, z: 0 },
        scale: { x: 1, y: 1, z: 1 },
        // Two lines meeting at the origin, the first held level.
        shapes: [
          { type: "line", x1: -3, y1: 0, x2: 0, y2: 0 },
          { type: "line", x1: 0, y1: 0, x2: 0, y2: 3 },
        ],
        constraints: [
          {
            type: "coincident",
            shapeAIdx: 0,
            pointA: "end",
            shapeBIdx: 1,
            pointB: "start",
          },
          { type: "horizontal", shapeIdx: 0 },
        ],
      });
      s.selectItem(id);
    }, SKETCH);
    await page.waitForTimeout(1600);
  });

  test.afterAll(async () => {
    await app?.close();
  });

  test("at a joint lists both endpoints and both lines", async () => {
    const items = await holdAt(await screenAt(0, 0));
    const msg = JSON.stringify(items);
    expect(items, msg).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "point",
          shapeIdx: 0,
          pointKey: "end",
        }),
        expect.objectContaining({
          kind: "point",
          shapeIdx: 1,
          pointKey: "start",
        }),
        expect.objectContaining({ kind: "line", shapeIdx: 0 }),
        expect.objectContaining({ kind: "line", shapeIdx: 1 }),
      ]),
    );
  });

  test("on a constraint's marker lists that constraint", async () => {
    const marker = (
      await page.evaluate(() =>
        window.__store.getState()._cameraControls.constraintMarkers(),
      )
    ).find((m) => m.type === "horizontal");
    expect(marker, "the horizontal marker is drawn").toBeTruthy();
    const items = await holdAt(marker.middle);
    expect(items, JSON.stringify(items)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "constraint",
          constraintType: "horizontal",
          constraintIdx: 1,
        }),
      ]),
    );
  });
});
