// Scene inspector: the debug listing opened from Settings.  Beyond "it opens", the
// thing worth pinning is that it actually SURFACES a mis-bound constraint —
// that's its whole reason for existing, and it's the same check the e2e
// integrity helper relies on.

import { test, expect } from "./fixtures.js";
import { launchApp } from "./launch.js";
import { tip } from "./tip.js";
import fs from "node:fs";

let app;
let page;

// It lives in Settings, and Settings closes as it opens.
const openInspector = async () => {
  await page.locator(tip("Settings — field of view and snap")).click();
  await page.getByRole("button", { name: "Inspect", exact: true }).click();
  await expect(page.locator(".scene-inspector-dialog")).toBeVisible();
};
// The dialog closes via its × (no Escape handler — matches the other dialogs).
const closeInspector = () =>
  page.locator(".scene-inspector-dialog .projects-close").click();

test.describe.serial("scene inspector", () => {
  test.beforeAll(async () => {
    app = await launchApp();
    page = await app.firstWindow();
    page.on("pageerror", (err) => console.log(`[pageerror] ${err.message}`));
    await expect(page.locator(".toolbar")).toBeVisible();
  });

  test.afterAll(async () => {
    await app?.close();
  });

  test("lists every object with its identity and mesh counts", async () => {
    await page.evaluate(() => {
      const s = window.__store.getState();
      s.newDocument?.();
      for (const [id, name] of [
        [600, "Box A"],
        [601, "Box B"],
      ])
        s.addItem(
          {
            id,
            type: "cube",
            name,
            children: [],
            parentId: null,
            position: { x: id - 600, y: 1, z: 0 },
            rotation: { x: 0, y: 0, z: 0 },
            scale: { x: 1, y: 1, z: 1 },
            dimensions: { width: 2, height: 2, depth: 2 },
          },
          "Added",
        );
    });
    await page.waitForTimeout(500);
    await openInspector();

    const dlg = page.locator(".scene-inspector-dialog");
    await expect(dlg).toBeVisible();
    await expect(page.locator(".si-card")).toHaveCount(2);
    await expect(dlg).toContainText("Box A");
    // Live mesh facts come from the renderer, not the store.
    await expect(page.locator(".si-card").first()).toContainText("verts");

    // Expanding shows the transform readout.
    await page.locator(".si-card").first().locator(".si-card-head").click();
    await expect(page.locator(".si-card-body").first()).toContainText(
      "Position",
    );
    await expect(page.locator(".si-card-body").first()).toContainText(
      "internal",
    );
  });

  test("the filter narrows the list", async () => {
    await page.locator(".si-filter").fill("Box B");
    await expect(page.locator(".si-card")).toHaveCount(1);
    await page.locator(".si-filter").fill("");
    await expect(page.locator(".si-card")).toHaveCount(2);
    await closeInspector();
  });

  test("flags a sketch whose constraints are bound to the wrong shape", async () => {
    // The real reported corruption: a projection refit renumbered Sketch 3's
    // shapes without remapping its constraints.
    const doc = JSON.parse(
      fs.readFileSync("test-files/circle-sketch-move.pcad", "utf8"),
    );
    await page.evaluate((d) => window.__store.getState().loadDocument(d), doc);
    await expect(page.getByText(/Recalculating/)).toBeHidden({
      timeout: 60000,
    });
    await openInspector();

    const warned = page.locator(".si-card-warn");
    await expect(warned).toHaveCount(1);
    await expect(warned).toContainText("reference the wrong shape");

    await warned.locator(".si-card-head").click();
    // Each offending constraint row is called out individually, with a reason.
    const bad = page.locator("tr.si-bad");
    expect(await bad.count()).toBeGreaterThan(1);
    await expect(bad.first()).toContainText("line is");
    await closeInspector();
  });

  test("a healthy document raises no warnings", async () => {
    await page.evaluate(() => {
      const s = window.__store.getState();
      s.newDocument?.();
      s.addItem(
        {
          id: 610,
          type: "sketch",
          name: "Clean",
          children: [],
          parentId: null,
          position: { x: 0, y: 0, z: 0 },
          rotation: { x: -Math.PI / 2, y: 0, z: 0 },
          scale: { x: 1, y: 1, z: 1 },
          shapes: [
            { type: "line", x1: 0, y1: 0, x2: 4, y2: 0 },
            { type: "line", x1: 4, y1: 0, x2: 4, y2: 4 },
          ],
          constraints: [
            { type: "horizontal", shapeIdx: 0 },
            { type: "vertical", shapeIdx: 1 },
          ],
        },
        "Added",
      );
    });
    await page.waitForTimeout(400);
    await openInspector();
    await expect(page.locator(".si-card")).toHaveCount(1);
    await expect(page.locator(".si-card-warn")).toHaveCount(0);
    await closeInspector();
  });

  // Duplicate sits in the Objects header: a copy of the selected body, in the
  // same place, as an object of its own with a Fusion-style "(1)" name.
  test("Duplicate copies the selected body in place, and needs a body selected", async () => {
    const duplicate = page.locator(tip(/^Duplicate/));
    // The sketch from the test before is selected or nothing is: no body.
    await page.evaluate(() => window.__store.getState().setSelection([]));
    await expect(duplicate).toBeDisabled();

    await page.evaluate(() => {
      const s = window.__store.getState();
      s.addItem({
        id: 620,
        type: "cube",
        name: "Cutout",
        children: [],
        parentId: null,
        position: { x: 3, y: 1, z: -2 },
        rotation: { x: 0, y: 0.4, z: 0 },
        scale: { x: 2, y: 1, z: 1 },
      });
      s.selectItem(620);
    });
    await expect(duplicate).toBeEnabled();
    await duplicate.click();

    // World box of a body as drawn: its mesh through its world matrix.
    const bbox = (id) =>
      page.evaluate((i) => {
        const d = window.__store.getState()._cameraControls.meshWorldData(i);
        const p = d.positions;
        const m = d.matrix;
        const lo = [Infinity, Infinity, Infinity];
        const hi = [-Infinity, -Infinity, -Infinity];
        for (let k = 0; k < p.length; k += 3) {
          const [x, y, z] = [p[k], p[k + 1], p[k + 2]];
          const w = [0, 1, 2].map(
            (a) => m[a] * x + m[a + 4] * y + m[a + 8] * z + m[a + 12],
          );
          for (let a = 0; a < 3; a++) {
            lo[a] = Math.min(lo[a], w[a]);
            hi[a] = Math.max(hi[a], w[a]);
          }
        }
        return [...lo, ...hi];
      }, id);
    const findCopy = () =>
      page.evaluate(
        () =>
          window.__store
            .getState()
            .items.find((i) => i.name === "Cutout (1)") ?? null,
      );
    await expect.poll(findCopy).not.toBeNull();
    const copy = await findCopy();
    expect(copy.regenerator).toMatchObject({
      kind: "pattern3d",
      patternType: "copy",
      sourceId: 620,
    });
    // The new copy is selected, and the original is still there.
    expect(
      await page.evaluate(() => window.__store.getState().selectedIds),
    ).toEqual([copy.id]);
    await expect(
      page.locator(".tree-view-content").getByText("Cutout", { exact: true }),
    ).toBeVisible();
    // The cube is 2 units a side, stretched to 4 along x and turned 0.4 rad
    // about y, at (3, 1, -2).  (The cube itself is drawn on a shader hull, so
    // its own mesh isn't the part to compare against.)
    const c = Math.cos(0.4),
      sn = Math.sin(0.4);
    const hx = 2 * c + sn,
      hz = 2 * sn + c;
    const expected = [3 - hx, 0, -2 - hz, 3 + hx, 2, -2 + hz];
    await expect
      .poll(async () => {
        const b = await bbox(copy.id);
        return Math.max(...b.map((v, k) => Math.abs(v - expected[k])));
      })
      .toBeLessThan(1e-3);
  });

  // The Objects header's Delete takes the whole selection, objects and
  // components, after asking; the rows have no delete buttons of their own.
  test("Delete removes the selected objects and components after asking", async () => {
    const del = page.locator(".tree-view-header").locator(tip(/^Delete/));
    await page.evaluate(() => {
      const s = window.__store.getState();
      s.newDocument?.();
      for (const [id, name] of [
        [630, "Keep me"],
        [631, "Remove me"],
      ])
        s.addItem(
          {
            id,
            type: "cube",
            name,
            children: [],
            parentId: null,
            position: { x: id - 630, y: 1, z: 0 },
            rotation: { x: 0, y: 0, z: 0 },
            scale: { x: 1, y: 1, z: 1 },
            dimensions: { width: 2, height: 2, depth: 2 },
          },
          "Added",
        );
      s.setSelection([]);
    });
    await page.locator(tip(/^New component/)).click();
    await page.keyboard.press("Enter");
    const folderId = await page.evaluate(
      () => window.__store.getState().folders.at(-1).id,
    );
    await page.evaluate(
      ([id]) => window.__store.getState().reparentItem(630, id),
      [folderId],
    );
    await expect(del).toBeDisabled();
    await expect(page.locator(".tree-view-content .delete-btn")).toHaveCount(0);

    // A component is picked by its name, an object joins with Shift.
    const tree = page.locator(".tree-view-content");
    const folderName = await page.evaluate(
      () => window.__store.getState().folders.at(-1).name,
    );
    await tree.getByText(folderName, { exact: true }).click();
    await tree.getByText("Remove me", { exact: true }).click({
      modifiers: ["Shift"],
    });
    await expect(del).toBeEnabled();

    const confirm = page.locator(".tree-delete-confirm");
    await del.click();
    await expect(confirm).toContainText(
      "Delete 1 object and 1 component? The component's parts stay.",
    );
    await confirm.getByRole("button", { name: "Cancel" }).click();
    await expect(confirm).toBeHidden();
    const left = () =>
      page.evaluate(() => {
        const s = window.__store.getState();
        return {
          items: s.items.map((i) => i.id).sort(),
          folders: s.folders.map((f) => f.id),
        };
      });
    expect((await left()).items).toEqual([630, 631]);

    await del.click();
    await confirm.getByRole("button", { name: "Delete" }).click();
    await expect.poll(async () => (await left()).items).toEqual([630]);
    expect((await left()).folders).not.toContain(folderId);
    await expect(tree.getByText("Keep me", { exact: true })).toBeVisible();
    await expect(del).toBeDisabled();
  });
});
