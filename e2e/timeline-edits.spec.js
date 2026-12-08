import { test, expect } from "./fixtures.js";
import { launchApp } from "./launch.js";
import { tip } from "./tip.js";

// The timeline Edit of each step that makes bodies -- a pattern, a mirror, a
// Plane, a Boolean and a plane-cut Split -- through the real button and the
// real dialog.  Each one used to be create-only: changing a pattern's count
// meant deleting the step and making it again.  An Edit must reopen the same
// dialog with the step's values, and Update must rewrite THAT step: no new
// step, the same body id (so later steps keep building on it).  Picks are
// seeded through the store, as in modify-tools.spec.js, since raycast
// picking isn't DOM-addressable.

let app;
let page;

const bar = () => page.locator(".sketch-distance-input-overlay");

// A cube with the next free id, as the app numbers new bodies: the tools
// above take ids too, and a cube given one of theirs made two bodies share it
// (a union then fused the patterns instead of the cubes).  Returns the id.
const addCube = (x) =>
  page.evaluate((x) => {
    const s = window.__store.getState();
    const ids = s.history.flatMap((h) => [
      h.instruction?.item?.id ?? 0,
      ...(h.instruction?.items ?? []).map((i) => i.id),
    ]);
    const id = Math.max(0, ...ids) + 1;
    s.addItem({
      id,
      name: `Cube ${id}`,
      type: "cube",
      children: [],
      position: { x, y: 1, z: 0 },
      rotation: { x: 0, y: 0, z: 0 },
      scale: { x: 1, y: 1, z: 1 },
    });
    return id;
  }, x);

const steps = () =>
  page.evaluate(() => window.__store.getState().history.length);

// The newest create step's item, by name.
const made = (name) =>
  page.evaluate((name) => {
    const h = window.__store
      .getState()
      .history.filter((e) => e.instruction?.item?.name === name)
      .at(-1);
    return h ? { entryId: h.id, item: h.instruction.item } : null;
  }, name);

const idle = () =>
  page.evaluate(() => {
    const s = window.__store.getState();
    return s.pendingOperations === 0 && s.regenProgress == null;
  });

test.describe.serial("timeline Edit of the steps that make bodies", () => {
  test.beforeAll(async () => {
    app = await launchApp();
    page = await app.firstWindow();
    await expect(page.locator(".toolbar")).toBeVisible();
    await page.evaluate(() => window.__store.getState().newDocument());
    // Cubes 1, 2 and 3 in a new document.
    await addCube(0);
    await addCube(1);
    await addCube(-1);
  });

  test.afterAll(async () => {
    await app?.close();
  });

  test("a rectangular pattern reopens with its counts and updates in place", async () => {
    await page.evaluate(() =>
      window.__store
        .getState()
        .startPattern3d({ patternType: "rectangular", sourceId: 1 }),
    );
    // Count X, Sp X, Count Y, Sp Y, Count Z, Sp Z.  Y and Z are stored
    // swapped (the scene is Y-up), so Y set here checks the way back.
    await bar().locator("input").nth(0).fill("2");
    await bar().locator("input").nth(2).fill("3");
    await bar().locator("input").nth(3).fill("-40");
    await page.locator(tip("Create the pattern")).click();
    await expect.poll(() => made("Grid of Cube 1")).not.toBe(null);
    const before = await made("Grid of Cube 1");
    const count = await steps();

    await page.locator(tip("Edit pattern")).last().click();
    await expect(bar()).toBeVisible();
    // Every field comes back as typed, or as its default.
    const values = await bar()
      .locator("input")
      .evaluateAll((els) => els.map((e) => e.value));
    expect(values).toEqual(["2", "50", "3", "-40", "1", "50"]);
    await bar().locator("input").nth(0).fill("4");
    await page.locator(tip("Update the pattern")).click();
    await expect(bar()).toHaveCount(0);

    await expect
      .poll(() => made("Grid of Cube 1").then((m) => m.item.regenerator.countX))
      .toBe(4);
    const after = await made("Grid of Cube 1");
    expect(await steps(), "no new step").toBe(count);
    expect(after.entryId).toBe(before.entryId);
    expect(after.item.id).toBe(before.item.id);
    expect(
      after.item.geometryData.positions.length,
      "the body has the twelve copies, not the six",
    ).toBeGreaterThan(before.item.geometryData.positions.length);
  });

  test("a circular pattern reopens with its angle in degrees", async () => {
    await page.evaluate(() => {
      const s = window.__store.getState();
      s.startPattern3d({ patternType: "circular", sourceId: 2 });
      s.updatePattern3d({
        axis: { origin: { x: 1, y: 0, z: 8 }, dir: { x: 0, y: 1, z: 0 } },
      });
    });
    // Count, Angle, Offset.
    await bar().locator("input").nth(0).fill("3");
    await bar().locator("input").nth(1).fill("270");
    await page.locator(tip("Create the pattern")).click();
    await expect.poll(() => made("Circular of Cube 2")).not.toBe(null);
    const before = await made("Circular of Cube 2");

    await page.locator(tip("Edit pattern")).last().click();
    const values = await bar()
      .locator("input")
      .evaluateAll((els) => els.map((e) => e.value));
    expect(values).toEqual(["3", "270", "0"]);
    await bar().locator("input").nth(0).fill("5");
    await page.locator(tip("Update the pattern")).click();
    await expect(bar()).toHaveCount(0);
    await expect
      .poll(() => made("Circular of Cube 2").then((m) => m.item.regenerator))
      .toMatchObject({ count: 5, axisOrigin: { x: 1, y: 0, z: 8 } });
    expect((await made("Circular of Cube 2")).entryId).toBe(before.entryId);
  });

  test("a Plane reopens with its offset and moves in place", async () => {
    await page.evaluate(() =>
      window.__store.getState().startPlaneTool({
        position: { x: 0, y: 0, z: 0 },
        rotation: { x: 0, y: Math.PI / 2, z: 0 },
      }),
    );
    // Rot X, Y, Z, then the offset.
    await bar().locator("input").nth(3).fill("5");
    await page.locator(tip("Create the plane")).click();
    const name = await page.evaluate(
      () =>
        window.__store.getState().items.find((i) => i.type === "plane").name,
    );
    // A sketch clicked onto the plane: it keeps a copy of the plane's frame.
    const sketchName = await page.evaluate((name) => {
      const s = window.__store.getState();
      const plane = s.items.find((i) => i.name === name);
      const id = Math.max(...s.items.map((i) => i.id)) + 1;
      s.addItem({
        id,
        name: `Sketch ${id}`,
        type: "sketch",
        children: [],
        position: { ...plane.position },
        rotation: { ...plane.rotation },
        scale: { x: 1, y: 1, z: 1 },
        hostSolidId: plane.id,
        shapes: [],
        constraints: [],
      });
      // Adding a sketch opens it, which greys out the timeline.
      s.selectItem(null);
      return `Sketch ${id}`;
    }, name);
    await expect(page.locator(".close-sketch-btn")).toHaveCount(0);
    const before = await made(name);
    const sketchBefore = await made(sketchName);
    const count = await steps();

    await page.locator(tip("Edit plane")).last().click();
    await expect(bar().locator("input").nth(3)).toHaveValue("5");
    await bar().locator("input").nth(3).fill("15");
    await page.locator(tip("Update the plane")).click();
    await expect(bar()).toHaveCount(0);

    const after = await made(name);
    expect(await steps(), "no new step").toBe(count);
    expect(after.entryId).toBe(before.entryId);
    expect(after.item.planeInputs.offset).toBe(15);
    // The YZ plane's normal is X: 10 mm further along it is one scene unit.
    expect(after.item.position.x - before.item.position.x).toBeCloseTo(1, 6);
    const sketchAfter = await made(sketchName);
    expect(
      sketchAfter.item.position.x - sketchBefore.item.position.x,
      "the sketch on the plane moved with it",
    ).toBeCloseTo(1, 6);
    // Update shows the plane's step, which is no longer the last: move to
    // the end, or the tests after this one insert their steps before the
    // sketch.
    await page.evaluate(() => {
      const s = window.__store.getState();
      s.restoreToHistory(s.history.at(-1).id);
    });
  });

  test("a mirror reopens on its object and can mirror another", async () => {
    const planeId = await page.evaluate(
      () => window.__store.getState().items.find((i) => i.type === "plane").id,
    );
    await page.evaluate((planeId) => {
      window.__store.setState({ selectedIds: [3, planeId] });
      window.__store.getState().startMirror3d();
    }, planeId);
    await page.locator(tip("Create the mirror")).click();
    await expect.poll(() => made("Mirror of Cube 3")).not.toBe(null);
    const before = await made("Mirror of Cube 3");
    const count = await steps();

    await page.locator(tip("Edit mirror")).last().click();
    await expect(bar()).toContainText("Objects: Cube 3");
    await page.evaluate(() => window.__store.setState({ selectedIds: [2] }));
    await expect(bar()).toContainText("Objects: Cube 2");
    await page.locator(tip("Update the mirror")).click();
    await expect(bar()).toHaveCount(0);

    expect(await steps(), "no new step").toBe(count);
    const after = await made("Mirror of Cube 2");
    expect(after?.entryId).toBe(before.entryId);
    expect(after.item.id).toBe(before.item.id);
    expect(after.item.regenerator).toMatchObject({ sourceId: 2, planeId });
  });

  test("a Boolean reopens with its inputs and can become a Cut", async () => {
    const a = await addCube(10);
    const b = await addCube(11);
    const target = `Cube ${a}`;
    await page.evaluate((ids) => {
      window.__store.getState().startBooleanTool("union");
      window.__store.setState({ selectedIds: ids });
    }, [a, b]);
    await page.locator(tip("Apply Union")).click();
    await expect
      .poll(() => made(target).then((m) => m?.item.regenerator?.kind))
      .toBe("boolean");
    const before = await made(target);
    const count = await steps();
    // The two 2-unit cubes overlap by half: 3 units wide fused, 1 left of
    // the first once the second is cut from it.
    const width = (m) => {
      const xs = m.item.geometryData.positions.filter((_, k) => k % 3 === 0);
      return Math.max(...xs) - Math.min(...xs);
    };
    expect(width(before)).toBeCloseTo(3, 4);

    await page.locator(tip("Edit Boolean")).last().click();
    await expect(bar()).toContainText("Select objects: 2 objects");
    await page.locator(tip("Make this Boolean a Cut")).click();
    await expect(bar()).toContainText(`Object to cut: ${target}`);
    await expect(bar()).toContainText(`Cutting objects: Cube ${b}`);
    await page.locator(tip("Update Cut")).click();
    await expect(bar()).toHaveCount(0);

    await expect
      .poll(() => made(target).then((m) => m.item.regenerator.op))
      .toBe("difference");
    const after = await made(target);
    expect(await steps(), "no new step").toBe(count);
    expect(after.entryId).toBe(before.entryId);
    expect(after.item.id).toBe(before.item.id);
    expect(after.item.regenerator.inputIds).toEqual([a, b]);
    expect(width(after)).toBeCloseTo(1, 4);
  });

  test("a Split reopens with its object and re-cuts both pieces in place", async () => {
    const cube = await addCube(20);
    await page.evaluate((cube) => {
      const s = window.__store.getState();
      s.startSplit3d({ objectId: cube, objectName: `Cube ${cube}` });
      s.updateSplit3d({
        cutFrame: {
          position: { x: 20, y: 1, z: 0 },
          rotation: { x: 0, y: 0, z: 0 },
        },
        cutLabel: "plane",
      });
    }, cube);
    await page.locator(tip("Split the object")).click();
    const pieces = () =>
      page.evaluate(() => {
        const h = window.__store.getState().history.at(-1);
        return {
          entryId: h.id,
          ids: h.instruction.items?.map((i) => i.id),
          cuts: h.instruction.items?.map((i) => i.regenerator?.plane.position.z),
        };
      });
    await expect.poll(() => pieces().then((p) => p.ids?.length)).toBe(2);
    const before = await pieces();
    const count = await steps();

    await page.locator(tip("Edit split")).last().click();
    await expect(bar()).toContainText(`Object: Cube ${cube}`);
    await expect(bar()).toContainText("Cut: as before");
    await page.evaluate(() =>
      window.__store.getState().updateSplit3d({
        cutFrame: {
          position: { x: 20, y: 1, z: 0.5 },
          rotation: { x: 0, y: 0, z: 0 },
        },
        cutLabel: "plane",
      }),
    );
    await page.locator(tip("Update the split")).click();
    await expect(bar()).toHaveCount(0);

    await expect.poll(() => pieces().then((p) => p.cuts)).toEqual([0.5, 0.5]);
    const after = await pieces();
    expect(await steps(), "no new step").toBe(count);
    expect(after.entryId).toBe(before.entryId);
    expect(after.ids).toEqual(before.ids);
    await expect.poll(idle, { timeout: 60000 }).toBe(true);
  });
});
