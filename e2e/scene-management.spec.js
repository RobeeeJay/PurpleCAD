// Scene-management workflows that had no coverage: visibility + solo, folders,
// per-object material, cross-section view, and 3D mirror/pattern.  These are
// mostly store-level behaviours with a visible consequence in the tree or the
// viewport, so each check pairs the state change with what the user sees.

import { test, expect } from "./fixtures.js";
import { tip } from "./tip.js";
import { launchApp } from "./launch.js";

let app;
let page;

const addCube = (id, name, x) =>
  page.evaluate(
    ([i, n, px]) => {
      window.__store.getState().addItem(
        {
          id: i,
          type: "cube",
          name: n,
          children: [],
          parentId: null,
          position: { x: px, y: 1, z: 0 },
          rotation: { x: 0, y: 0, z: 0 },
          scale: { x: 1, y: 1, z: 1 },
          dimensions: { width: 2, height: 2, depth: 2 },
        },
        "Added",
      );
    },
    [id, name, x],
  );

const itemById = (id) =>
  page.evaluate(
    (n) => window.__store.getState().items.find((i) => i.id === n) ?? null,
    id,
  );

test.describe.serial("scene management", () => {
  test.beforeAll(async () => {
    app = await launchApp();
    page = await app.firstWindow();
    page.on("pageerror", (err) => console.log(`[pageerror] ${err.message}`));
    await expect(page.locator(".toolbar")).toBeVisible();
    await page.evaluate(() => window.__store.getState().newDocument?.());
    await addCube(900, "Alpha", -3);
    await addCube(901, "Beta", 3);
    await page.waitForTimeout(600);
  });

  test.afterAll(async () => {
    await app?.close();
  });

  test("hiding an object removes it from the viewport but not the document", async () => {
    await page.evaluate(() =>
      window.__store.getState().toggleItemVisibility(900),
    );
    expect((await itemById(900)).visible).toBe(false);
    // Still listed in the tree — hidden, not deleted.
    await expect(page.locator(".tree-view-content")).toContainText("Alpha");
    await page.evaluate(() =>
      window.__store.getState().toggleItemVisibility(900),
    );
    expect((await itemById(900)).visible).not.toBe(false);
  });

  test("solo isolates one object and clearing restores the rest", async () => {
    await page.evaluate(() => window.__store.getState().setItemSolo(901, null));
    expect(
      await page.evaluate(() => window.__store.getState().soloItemId),
    ).toBe(901);
    await page.evaluate(() => window.__store.getState().clearItemSolo());
    expect(
      await page.evaluate(() => window.__store.getState().soloItemId),
    ).toBeNull();
  });

  // Through the real button, not the store: the store-level test above
  // passed all the while the button threw on every press (its camera
  // snapshot, captureView, had been replaced by the agent API's render of the
  // same name).
  test("the Solo button frames its object, and pressing it again goes back", async () => {
    const view = () =>
      page.evaluate(() => {
        const t = window.__store.getState()._cameraControls.getViewTarget();
        return [t.x, t.y, t.z];
      });
    const settled = () =>
      expect
        .poll(() =>
          page.evaluate(() =>
            window.__store.getState()._cameraControls.isCameraAnimating(),
          ),
        )
        .toBe(false);
    const errors = [];
    const onError = (e) => errors.push(e.message);
    page.on("pageerror", onError);
    // Start from Home, framed and finished.  newDocument queues a Home for the
    // next frame, and on a starved software renderer that frame came after
    // `before` was read: "not animating" passed because the tween hadn't
    // started yet, Home then framed both cubes (target x 0.7237), and Solo
    // faithfully went back to Home's view, not the one measured.  Home starts
    // its tween at once, and a queued one fires in the next frame, before
    // this one ends, aiming at the same view.
    await page.evaluate(() => window.__store.getState()._cameraControls.home());
    await settled();
    const before = await view();

    const row = page.locator(".tree-item", { hasText: "Beta" });
    await row.hover();
    await row.locator(".solo-btn").click();
    await expect
      .poll(() => page.evaluate(() => window.__store.getState().soloItemId))
      .toBe(901);
    await page.waitForTimeout(100);
    await settled();
    const framed = await view();
    // Beta sits at x = 3 (scene units): framing it moves the target there.
    expect(framed[0], `target x ${before[0]} -> ${framed[0]}`).toBeCloseTo(
      3,
      0,
    );

    await row.locator(".solo-btn").click();
    await expect
      .poll(() => page.evaluate(() => window.__store.getState().soloItemId))
      .toBeNull();
    await page.waitForTimeout(100);
    await settled();
    const back = await view();
    for (let i = 0; i < 3; i++) expect(back[i]).toBeCloseTo(before[i], 4);
    page.off("pageerror", onError);
    expect(errors).toEqual([]);
  });

  test("a folder can be created and renamed from the tree", async () => {
    await page.locator(tip(/^New component/)).click();
    const folders = await page.evaluate(
      () => window.__store.getState().folders,
    );
    expect(folders.length).toBeGreaterThan(0);

    // A new folder drops straight into inline rename, so finish it the way a
    // user would rather than writing to the store behind the UI's back.
    const input = page.locator(".tree-rename-input");
    await expect(input).toBeVisible();
    await input.fill("Parts");
    await input.press("Enter");

    await expect(page.locator(".tree-view-content")).toContainText("Parts");
    const named = await page.evaluate(() =>
      window.__store.getState().folders.map((f) => f.name),
    );
    expect(named).toContain("Parts");
  });

  // Through the component row's own buttons.  The eye hides what's inside
  // without touching the body's own visibility, so showing the component
  // again can't unhide a body that was hidden for its own reasons; Solo shows
  // only the component.
  test("a component's eye hides its parts and its Solo shows only them", async () => {
    const folder = await page.evaluate(() => {
      const st = window.__store.getState();
      const f = st.folders.find((x) => x.name === "Parts");
      st.reparentItem(900, f.id);
      return f.id;
    });
    const drawn = () =>
      page.evaluate(() => {
        const cc = window.__store.getState()._cameraControls;
        return [900, 901].map((id) => cc.meshDisplayInfo(id)?.visible);
      });
    const row = page.locator(".tree-item", { hasText: "Parts" });
    await row.hover();
    await row.locator(".visibility-btn").click();
    await expect.poll(drawn).toEqual([false, true]);
    expect((await itemById(900)).visible).not.toBe(false);
    expect(
      await page.evaluate(
        (id) =>
          window.__store.getState().folders.find((f) => f.id === id).hidden,
        folder,
      ),
    ).toBe(true);
    await row.locator(".visibility-btn").click();
    await expect.poll(drawn).toEqual([true, true]);

    await row.locator(".solo-btn").click();
    await expect
      .poll(() => page.evaluate(() => window.__store.getState().soloItemId))
      .toBe(folder);
    await expect.poll(drawn).toEqual([true, false]);
    await row.locator(".solo-btn").click();
    await expect
      .poll(() => page.evaluate(() => window.__store.getState().soloItemId))
      .toBeNull();
    await expect.poll(drawn).toEqual([true, true]);
  });

  test("a per-object material is stored on the item", async () => {
    await page.evaluate(() =>
      window.__store.getState().setItemMaterial(900, {
        color: "#ff0000",
        metalness: 0.9,
        roughness: 0.1,
        opacity: 1,
      }),
    );
    const it = await itemById(900);
    expect(it.material.color).toBe("#ff0000");
    expect(it.material.metalness).toBeCloseTo(0.9, 6);
  });

  test("cross-section view toggles on and off cleanly", async () => {
    await page.evaluate(() =>
      window.__store.getState().toggleCrossSectionView(),
    );
    expect(
      await page.evaluate(() => window.__store.getState().crossSectionView),
    ).toBe(true);
    await page.waitForTimeout(400);
    await page.evaluate(() =>
      window.__store.getState().toggleCrossSectionView(),
    );
    expect(
      await page.evaluate(() => window.__store.getState().crossSectionView),
    ).toBe(false);
  });

  test("the 3D mirror and pattern tools arm and cancel without side effects", async () => {
    const countItems = () =>
      page.evaluate(() => window.__store.getState().items.length);
    const before = await countItems();

    await page.evaluate(() => window.__store.getState().startMirror3d({}));
    expect(
      await page.evaluate(() => !!window.__store.getState().mirror3dTool),
    ).toBe(true);
    await page.evaluate(() => window.__store.getState().cancelMirror3d());
    expect(
      await page.evaluate(() => window.__store.getState().mirror3dTool),
    ).toBeNull();

    await page.evaluate(() =>
      window.__store.getState().startPattern3d({ kind: "linear" }),
    );
    expect(
      await page.evaluate(() => !!window.__store.getState().pattern3dTool),
    ).toBe(true);
    await page.evaluate(() => window.__store.getState().cancelPattern3d());
    expect(
      await page.evaluate(() => window.__store.getState().pattern3dTool),
    ).toBeNull();

    // Arming and cancelling a tool must never create or destroy geometry.
    expect(await countItems()).toBe(before);
  });
});
