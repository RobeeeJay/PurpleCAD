import { test, expect } from "./fixtures.js";
import { launchApp } from "./launch.js";
import { tip } from "./tip.js";
// Full push/pull lifecycle against the real app: create → push/pull (the
// bottom-bar dialog's Confirm) → edit distance (Timeline Edit, the same bar) →
// retarget (Timeline + the same bar) → Flip.
// Geometry/IPC work is driven and asserted through window.__store; the UI
// surfaces (overlay, dialog, timeline buttons) are exercised as real DOM.  The
// face selection is seeded into the store the way the viewport's Alt+click
// would — picking a WebGL face by raycast isn't addressable from the DOM.
//
// Serial: each step builds on the previous one's committed result.
test.describe.serial("push/pull lifecycle", () => {
  let app;
  let page;
  const CUBE_ID = 4242;

  test.beforeAll(async () => {
    app = await launchApp();
    page = await app.firstWindow();
    await expect(page.locator(".toolbar")).toBeVisible();
  });

  test.afterAll(async () => {
    await app?.close();
  });

  test("the dialog opens with the tool, before any face is picked", async () => {
    await page.evaluate(() =>
      window.__store.getState().setPushPullSelectMode("pushpull"),
    );
    const overlay = page.locator(".sketch-distance-input-overlay");
    await expect(overlay).toBeVisible();
    await expect(
      overlay.getByRole("button", { name: "Faces (0)" }),
    ).toBeVisible();
    await expect(
      overlay.getByRole("button", { name: "Confirm" }),
    ).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(overlay).toBeHidden();
  });

  test("push/pull a cube's +Y face via the overlay", async () => {
    await page.evaluate((id) => {
      const s = window.__store.getState();
      s.addItem({
        id,
        name: `Cube ${id}`,
        type: "cube",
        children: [],
        position: { x: 0, y: 0, z: 0 },
        scale: { x: 1, y: 1, z: 1 },
      });
      // The +Y face of the bbox-centred cube, as an Alt+click would record it.
      s.setSelectedSubGeometry({
        itemId: id,
        edges: [],
        faces: [{ nx: 0, ny: 1, nz: 0, cx: 0, cy: 1, cz: 0 }],
      });
      s.setPushPullSelectMode("pushpull");
    }, CUBE_ID);

    const overlay = page.locator(".sketch-distance-input-overlay");
    await expect(overlay).toBeVisible();
    await overlay.locator("input").first().fill("5");
    await page.locator(tip("Confirm — apply the push/pull")).click();

    // The cube became a push/pull CSG, recorded as a "Pulled" timeline step.
    await expect
      .poll(() =>
        page.evaluate((id) => {
          const it = window.__store.getState().items.find((i) => i.id === id);
          return it ? `${it.type}:${it.regenerator?.kind ?? ""}` : "missing";
        }, CUBE_ID),
      )
      .toBe("csg:pushpull");

    // 5 mm / MM_PER_UNIT(10) = 0.5 scene units.
    expect(
      await page.evaluate(
        (id) =>
          window.__store.getState().items.find((i) => i.id === id).regenerator
            .distance,
        CUBE_ID,
      ),
    ).toBeCloseTo(0.5, 5);
  });

  // Edit reopens the tool's own bar (it used to be a separate floating "Edit
  // push/pull" panel with a Save button), seeded with the step's distance.
  test("edit the push/pull distance from the Timeline", async () => {
    await page.locator(tip("Edit push/pull distance")).click();
    const overlay = page.locator(".sketch-distance-input-overlay");
    await expect(overlay).toBeVisible();
    await expect(overlay.locator("input").first()).toHaveValue("5");
    await overlay.locator("input").first().fill("12");
    await page.locator(tip("Confirm — apply the push/pull")).click();
    await expect(overlay).toBeHidden();

    // 12 mm → 1.2 scene units; updatePushPullParams writes it synchronously.
    await expect
      .poll(() =>
        page.evaluate(
          (id) =>
            window.__store.getState().items.find((i) => i.id === id)
              ?.regenerator?.distance ?? null,
          CUBE_ID,
        ),
      )
      .toBe(1.2);
  });

  test("retarget the push/pull to a different face from the Timeline", async () => {
    const beforeLen = await page.evaluate(
      () => window.__store.getState().history.length,
    );

    await page.locator(tip(/^Retarget push\/pull/)).click();
    // Overlay reopens with the prior face pre-selected; switch it to the +X
    // face (a unique normal, so no centroid is needed to match it).
    await page.evaluate((id) => {
      window.__store.getState().setSelectedSubGeometry({
        itemId: id,
        edges: [],
        faces: [{ nx: 1, ny: 0, nz: 0 }],
      });
    }, CUBE_ID);
    await expect(page.locator(".sketch-distance-input-overlay")).toBeVisible();
    await page.locator(tip("Confirm — apply the push/pull")).click();

    // Updated in place (no new step) and now targets the +X face.
    await expect
      .poll(() =>
        page.evaluate(
          (id) =>
            window.__store.getState().items.find((i) => i.id === id)
              ?.regenerator?.subGeo?.faces?.[0]?.nx ?? null,
          CUBE_ID,
        ),
      )
      .toBe(1);
    expect(
      await page.evaluate(() => window.__store.getState().history.length),
    ).toBe(beforeLen);
  });

  test("Flip pushes the faces in instead of pulling them out", async () => {
    const before = await page.evaluate(
      () => window.__store.getState().history.length,
    );
    await page.evaluate((id) => {
      const s = window.__store.getState();
      s.setSelectedSubGeometry({
        itemId: id,
        edges: [],
        faces: [{ nx: 0, ny: 1, nz: 0 }],
      });
      s.setPushPullSelectMode("pushpull");
    }, CUBE_ID);
    const overlay = page.locator(".sketch-distance-input-overlay");
    await expect(overlay).toBeVisible();
    await overlay.locator("input").first().fill("3");
    await overlay.getByRole("button", { name: "Flip" }).click();
    await page.locator(tip("Confirm — apply the push/pull")).click();
    await expect(overlay).toBeHidden();
    // A new "Pushed" step, 3 mm in.
    await expect
      .poll(() => page.evaluate(() => window.__store.getState().history.length))
      .toBe(before + 1);
    const step = await page.evaluate(() => {
      const h = window.__store.getState().history;
      const e = h[h.length - 1];
      return { label: e.label, d: e.instruction.patches.regenerator.distance };
    });
    expect(step.label).toMatch(/Pushed/);
    expect(step.d).toBeCloseTo(-0.3, 5);
  });

  // Offset Faces is a mode of the same bar: it is saved on the step, and the
  // Edit reopens with it on, so Confirm keeps the step an offset.
  test("Offset saves an Offset Faces step that its Edit reopens as one", async () => {
    await page.evaluate((id) => {
      const s = window.__store.getState();
      s.setSelectedSubGeometry({
        itemId: id,
        edges: [],
        faces: [{ nx: 0, ny: 1, nz: 0 }],
      });
      s.setPushPullSelectMode("pushpull");
    }, CUBE_ID);
    const overlay = page.locator(".sketch-distance-input-overlay");
    await expect(overlay).toBeVisible();
    await overlay.locator("input").first().fill("2");
    const offsetBtn = overlay.getByRole("button", { name: "Offset" });
    await offsetBtn.click();
    await expect(offsetBtn).toHaveAttribute("aria-pressed", "true");
    await page.locator(tip("Confirm — apply the push/pull")).click();
    await expect(overlay).toBeHidden();
    const lastStep = () =>
      page.evaluate(() => {
        const h = window.__store.getState().history;
        const e = h[h.length - 1];
        const r = e.instruction.patches.regenerator;
        return { label: e.label, offset: r.offset ?? null, d: r.distance };
      });
    await expect.poll(async () => (await lastStep()).label).toBe("Offset");
    expect(await lastStep()).toEqual({ label: "Offset", offset: true, d: 0.2 });

    await page.locator(tip("Edit push/pull distance")).last().click();
    await expect(overlay).toBeVisible();
    await expect(
      overlay.getByRole("button", { name: "Offset" }),
    ).toHaveAttribute("aria-pressed", "true");
    await overlay.locator("input").first().fill("4");
    await page.locator(tip("Confirm — apply the push/pull")).click();
    await expect(overlay).toBeHidden();
    await expect.poll(async () => (await lastStep()).d).toBe(0.4);
    expect((await lastStep()).offset).toBe(true);

    // The next push/pull starts afresh: 1 mm out, Offset off.  The bar stays
    // mounted while closed and used to keep both toggles, so an Offset left
    // on made the next push/pull an offset (and the Flip of the test before
    // this one turned its 2 mm into -2).
    await page.evaluate((id) => {
      const s = window.__store.getState();
      s.setSelectedSubGeometry({
        itemId: id,
        edges: [],
        faces: [{ nx: 0, ny: 1, nz: 0 }],
      });
      s.setPushPullSelectMode("pushpull");
    }, CUBE_ID);
    await expect(overlay).toBeVisible();
    await expect(overlay.locator("input").first()).toHaveValue("1");
    for (const name of ["Offset", "Flip"])
      await expect(
        overlay.getByRole("button", { name }),
        `${name} starts off`,
      ).toHaveAttribute("aria-pressed", "false");
    await page.keyboard.press("Escape");
    await expect(overlay).toBeHidden();
  });
});
