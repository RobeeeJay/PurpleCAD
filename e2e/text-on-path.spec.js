import { test, expect } from "./fixtures.js";
import { launchApp } from "./launch.js";
import { tip } from "./tip.js";

// The Text on Path tool with real mouse input: draw a line, pick it with the
// tool, type the text in the dialog, and the glyphs stand along the line --
// then follow it when it moves, and re-open for editing from their marker.

const SKETCH = 310;
let app;
let page;

const sketch = () =>
  page.evaluate((id) => {
    const s = window.__store.getState().items.find((i) => i.id === id);
    return { shapes: s.shapes, constraints: s.constraints };
  }, SKETCH);
const dialog = () => page.locator(".variables-dialog");
// The text's marker, a T drawn at its anchor (not one of the toolbar-icon
// sprites constraintMarkers() lists).  The sketch lies on the ground, so a
// local (x, y) is world (x, 0, -y); the marker is drawn 0.005 above it.
const textMarker = async () => {
  const t = (await sketch()).shapes.find((s) => s.type === "text");
  return page.evaluate(
    ({ x, y }) =>
      window.__store.getState()._cameraControls.worldToScreen(x, 0.005, -y),
    { x: t.x, y: t.y },
  );
};

// Every glyph point's signed distance from the line through (x1,y1)-(x2,y2),
// positive on its left.
const sideOf = (l, pts) => {
  const dx = l.x2 - l.x1;
  const dy = l.y2 - l.y1;
  const len = Math.hypot(dx, dy);
  return pts.map((p) => ((p.x - l.x1) * -dy + (p.y - l.y1) * dx) / len);
};
const glyphPoints = (t) =>
  t.contours.flat().map((p) => ({ x: p.x + t.x, y: p.y + t.y }));

test.describe.serial("Text on Path tool", () => {
  test.beforeAll(async () => {
    app = await launchApp();
    page = await app.firstWindow();
    await expect(page.locator(".toolbar")).toBeVisible();
  });

  test.afterAll(async () => {
    await app?.close();
  });

  test("picking a line lays the typed text along it", async () => {
    await page.evaluate((id) => {
      const s = window.__store.getState();
      s.addItem({
        id,
        type: "sketch",
        name: "Sketch T",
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
    await page.waitForTimeout(1600);

    // A slanted line drawn with the mouse.
    const size = page.viewportSize() || { width: 1400, height: 868 };
    const a = { x: size.width * 0.45, y: size.height * 0.65 };
    const b = { x: size.width * 0.8, y: size.height * 0.4 };
    await page.evaluate(() =>
      window.__store.getState().setActiveSketchTool("line"),
    );
    await page.mouse.click(a.x, a.y);
    await page.mouse.click(b.x, b.y);
    await page.keyboard.press("Escape");
    await expect.poll(async () => (await sketch()).shapes.length).toBe(1);
    await page.evaluate(() =>
      window.__store.getState().setActiveSketchTool(null),
    );

    await page.locator(tip("Text on Path")).click();
    await page.mouse.click((a.x + b.x) / 2, (a.y + b.y) / 2);
    await expect(dialog()).toBeVisible();
    await expect(dialog().locator("h2")).toContainText("on path");
    await dialog().locator("textarea").fill("Path");
    await dialog().getByRole("button", { name: "Create" }).click();
    await expect(dialog()).toBeHidden();

    const { shapes, constraints } = await sketch();
    const [line, text] = shapes;
    expect(text.type).toBe("text");
    expect(text.path).toEqual({
      offset: 0,
      align: "start",
      flip: false,
      spacing: 0,
      below: false,
    });
    expect(constraints).toContainEqual({
      type: "textPath",
      shapeIdx: 1,
      pathIdx: 0,
    });
    // The glyphs stand on the line's left, up to about the text's height.
    const side = sideOf(line, glyphPoints(text));
    expect(Math.min(...side), "below the line").toBeGreaterThan(-0.05);
    expect(Math.max(...side), "above the line").toBeLessThan(1.2);
  });

  test("the text follows its line when the line moves", async () => {
    const before = (await sketch()).shapes;
    await page.evaluate(
      ({ id, l }) =>
        window.__store
          .getState()
          .updateSketchShape(id, 0, { ...l, y1: l.y1 + 2, y2: l.y2 + 2 }),
      { id: SKETCH, l: before[0] },
    );
    const after = (await sketch()).shapes;
    expect(after[1].y - before[1].y).toBeCloseTo(2, 6);
    expect(after[1].x - before[1].x).toBeCloseTo(0, 6);
  });

  test("double-clicking its marker re-opens it on its path, and Update moves it along", async () => {
    const m = await textMarker();
    await page.mouse.move(m.x, m.y);
    await page.waitForTimeout(400);
    await page.mouse.dblclick(m.x, m.y);
    await expect(dialog()).toBeVisible();
    await expect(dialog().locator("h2")).toContainText("Edit text on path");
    const offset = dialog().getByLabel("Offset (mm)");
    await expect(offset).toHaveValue("0");
    await offset.fill("20");
    await offset.press("Tab");
    await dialog().getByLabel("Flip").check();
    await dialog().getByRole("button", { name: "Update" }).click();
    await expect(dialog()).toBeHidden();

    const { shapes, constraints } = await sketch();
    const [line, text] = shapes;
    expect(text.path).toEqual({
      offset: 2,
      align: "start",
      flip: true,
      spacing: 0,
      below: false,
    });
    expect(constraints.filter((c) => c.type === "textPath")).toHaveLength(1);
    // Flipped: the glyphs now stand on the line's right.
    const side = sideOf(line, glyphPoints(text));
    expect(Math.max(...side), "above the line").toBeLessThan(0.05);
  });

  // Fit spreads the letters out to fill the path, as Fusion's Fit on Path
  // does; an imported text of that kind re-opens with it chosen.
  test("choosing Fit spreads the text from one end of its line to the other", async () => {
    const m = await textMarker();
    await page.mouse.move(m.x, m.y);
    await page.waitForTimeout(400);
    await page.mouse.dblclick(m.x, m.y);
    await expect(dialog()).toBeVisible();
    const offset = dialog().getByLabel("Offset (mm)");
    await offset.fill("0");
    await offset.press("Tab");
    await dialog().getByLabel("Flip").uncheck();
    await dialog().getByLabel("Fit to path").check();
    // Fit makes its own spacing and runs end to end.
    await expect(dialog().getByLabel("Justify")).toBeDisabled();
    await expect(dialog().getByLabel("Spacing (%)")).toBeDisabled();
    await dialog().getByRole("button", { name: "Update" }).click();
    await expect(dialog()).toBeHidden();

    const [line, text] = (await sketch()).shapes;
    expect(text.path).toEqual({
      offset: 0,
      align: "fit",
      flip: false,
      spacing: 0,
      below: false,
    });
    // How far along the line each glyph point is, from its start.
    const dx = line.x2 - line.x1;
    const dy = line.y2 - line.y1;
    const length = Math.hypot(dx, dy);
    const along = glyphPoints(text).map(
      (p) => ((p.x - line.x1) * dx + (p.y - line.y1) * dy) / length,
    );
    expect(
      Math.min(...along),
      `first letter, on a ${length} line`,
    ).toBeLessThan(0.05 * length);
    expect(
      Math.max(...along),
      `last letter, on a ${length} line`,
    ).toBeGreaterThan(0.95 * length);
  });

  // Turning Fit off brings back the justification chosen before it; the
  // letters then sit centred, spaced out, and hung under the line.
  test("Justify, Spacing and Side centre the text, spread it and hang it below its line", async () => {
    const m = await textMarker();
    await page.mouse.move(m.x, m.y);
    await page.waitForTimeout(400);
    await page.mouse.dblclick(m.x, m.y);
    await expect(dialog()).toBeVisible();
    await dialog().getByLabel("Fit to path").uncheck();
    const justify = dialog().getByLabel("Justify");
    await expect(justify).toBeEnabled();
    await expect(justify).toHaveValue("start");
    await justify.selectOption("center");
    const spacing = dialog().getByLabel("Spacing (%)");
    await spacing.fill("50");
    await spacing.press("Tab");
    await dialog().getByLabel("Side").selectOption("below");
    await dialog().getByRole("button", { name: "Update" }).click();
    await expect(dialog()).toBeHidden();

    const [line, text] = (await sketch()).shapes;
    expect(text.path).toEqual({
      offset: 0,
      align: "center",
      flip: false,
      spacing: 50,
      below: true,
    });
    // Below: on the line's right, a capital's top at the line.
    const side = sideOf(line, glyphPoints(text));
    expect(Math.max(...side), "above the line").toBeLessThan(0.05);
    expect(Math.min(...side), "below the line").toBeGreaterThan(-1.2);
    // Centred on the line's middle.
    const dx = line.x2 - line.x1;
    const dy = line.y2 - line.y1;
    const length = Math.hypot(dx, dy);
    const along = glyphPoints(text).map(
      (p) => ((p.x - line.x1) * dx + (p.y - line.y1) * dy) / length,
    );
    const mid = (Math.min(...along) + Math.max(...along)) / 2;
    expect(
      Math.abs(mid - length / 2),
      `ink from ${Math.min(...along)} to ${Math.max(...along)} on a ${length} line`,
    ).toBeLessThan(0.05 * length);
  });

  // A line drawn on from the end of the text's line, with the line tool, is
  // joined to it, and the path runs on along it: the centred text moves to
  // the middle of the longer path, three quarters of the way along the first
  // line when the second is half as long.
  test("a line drawn on from its line's end carries the path on", async () => {
    const along = async () => {
      const [l, t] = (await sketch()).shapes;
      const len = Math.hypot(l.x2 - l.x1, l.y2 - l.y1);
      const ux = (l.x2 - l.x1) / len;
      const uy = (l.y2 - l.y1) / len;
      const pts = glyphPoints(t);
      const mean =
        pts.reduce((a, p) => a + (p.x - l.x1) * ux + (p.y - l.y1) * uy, 0) /
        pts.length;
      return { mean, len, l, ux, uy };
    };
    const before = await along();
    expect(before.mean / before.len, "centred on its line").toBeCloseTo(0.5, 1);
    const { l, len, ux, uy } = before;
    const screen = (x, y) =>
      page.evaluate(
        (p) =>
          window.__store
            .getState()
            ._cameraControls.worldToScreen(p.x, 0.005, -p.y),
        { x, y },
      );
    const from = await screen(l.x2, l.y2);
    // Turned down to the right: turned up, the end sat above the view, and
    // the click landed on the toolbar.
    const to = await screen(l.x2 + (uy * len) / 2, l.y2 - (ux * len) / 2);
    await page.evaluate(() =>
      window.__store.getState().setActiveSketchTool("line"),
    );
    await page.mouse.click(from.x, from.y);
    await page.mouse.click(to.x, to.y);
    await page.keyboard.press("Escape");
    await page.evaluate(() =>
      window.__store.getState().setActiveSketchTool(null),
    );
    await expect.poll(async () => (await sketch()).shapes.length).toBe(3);
    const { constraints } = await sketch();
    expect(constraints).toContainEqual({
      type: "coincident",
      shapeAIdx: 2,
      pointA: "start",
      shapeBIdx: 0,
      pointB: "end",
    });
    const after = await along();
    expect(
      after.mean / after.len,
      "the middle of a path one and a half lines long",
    ).toBeCloseTo(0.75, 1);
  });
});
