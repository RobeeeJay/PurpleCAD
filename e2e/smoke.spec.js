import { test, expect } from "./fixtures.js";
import { launchApp } from "./launch.js";
import { tip } from "./tip.js";
let app;
let page;
const securityWarnings = [];

test.beforeAll(async () => {
  app = await launchApp();
  page = await app.firstWindow();
  // Ready before any test runs, not only before the first: a failure restarts
  // the worker, and the next test then meets a fresh app still loading its
  // database (the store doesn't exist until that load finishes).
  await expect(page.locator(".toolbar")).toBeVisible({ timeout: 30000 });
  // Surface renderer console errors in the test output for easier debugging,
  // and collect Electron's security warnings (they only print in unpackaged
  // runs — exactly what this suite is).
  page.on("console", (msg) => {
    if (msg.type() === "error") console.log(`[renderer error] ${msg.text()}`);
    if (/Electron Security Warning|Content-Security-Policy/i.test(msg.text()))
      securityWarnings.push(msg.text());
  });
});

test.afterAll(async () => {
  await app?.close();
});

test("app boots and the toolbar renders", async () => {
  // The React Toolbar root mounts once the renderer bundle has loaded.
  await expect(page.locator(".toolbar")).toBeVisible();
});

// The app draws with its own Figtree and Roboto Mono, not the OS's fonts --
// and canvas labels draw once with whatever has loaded, so both must be
// loaded by the time the app is up (main.jsx waits for them).
test("the bundled fonts are loaded and in use when the app is up", async () => {
  const fonts = await page.evaluate(() => ({
    loaded: [...document.fonts]
      .filter((f) => f.status === "loaded")
      .map((f) => f.family.replace(/"/g, "")),
    ui: getComputedStyle(document.body).fontFamily,
    mono: getComputedStyle(document.documentElement)
      .getPropertyValue("--font-mono")
      .trim(),
  }));
  expect(new Set(fonts.loaded), JSON.stringify(fonts)).toEqual(
    new Set(["Figtree", "Roboto Mono"]),
  );
  // A computed font list drops the quotes round a one-word name ("Figtree"
  // comes back as Figtree), so compare without them.
  const first = (list) => list.split(",")[0].replace(/["']/g, "").trim();
  expect(first(fonts.ui), fonts.ui).toBe("Figtree");
  expect(first(fonts.mono), fonts.mono).toBe("Roboto Mono");
});

test("every toolbar button and dropdown item has a hover tooltip", async () => {
  const missing = await page.evaluate(
    () =>
      [...document.querySelectorAll(".toolbar button")]
        .filter((b) => !b.dataset.tooltip?.trim())
        .map((b) => b.textContent?.trim() || b.className)
        .slice(0, 10), // enough to name the offenders
  );
  expect(missing).toEqual([]);

  // A tooltip only shows if hover reaches the element: pointer-events:none on
  // disabled buttons silently killed every disabled-tool tooltip.
  const hoverBlocked = await page.evaluate(() =>
    [...document.querySelectorAll(".toolbar button")]
      .filter((b) => getComputedStyle(b).pointerEvents === "none")
      .map((b) => b.dataset.tooltip || b.className)
      .slice(0, 10),
  );
  expect(hoverBlocked).toEqual([]);

  // Dropdown menus render on demand — open each known trigger and audit its
  // items the same way.
  for (const trigger of ["Save / Export", "Load / Import"]) {
    const btn = page.locator(tip(trigger, { exact: false })).first();
    if ((await btn.count()) === 0) continue;
    await btn.click();
    await page.locator(".toolbar-dropdown-item").first().waitFor();
    const items = await page.evaluate(() =>
      [...document.querySelectorAll(".toolbar-dropdown-item")].map((b) => ({
        label: b.textContent?.trim().slice(0, 30),
        titled: !!b.dataset.tooltip?.trim(),
      })),
    );
    expect(items.length).toBeGreaterThan(0);
    for (const it of items) expect(it.titled, `"${it.label}"`).toBe(true);
    await btn.click(); // toggle the menu closed
    await page
      .locator(".toolbar-dropdown-item")
      .first()
      .waitFor({ state: "detached" });
  }
});

// Sketch and Plane share one dropdown in Create; each item must still start
// its own tool, and a sketch is one click further away than it was.
test("the Create group's Sketch dropdown starts a sketch or a reference plane", async () => {
  const trigger = page.locator(tip("Sketch — a new sketch", { exact: false }));
  const pick = async (label) => {
    await trigger.click();
    const items = page.locator(".toolbar-dropdown-item");
    await expect(items).toHaveText(["Sketch", "Plane"]);
    await items.filter({ hasText: label }).click();
  };

  await pick("Sketch");
  expect(
    await page.evaluate(() => window.__store.getState().sketchPlacementMode),
    "Sketch arms sketch placement",
  ).toBe(true);
  await page.evaluate(() =>
    window.__store.getState().setSketchPlacementMode(false),
  );

  await pick("Plane");
  expect(
    await page.evaluate(() => !!window.__store.getState().planeTool),
    "Plane opens the plane dialog",
  ).toBe(true);
  await page.evaluate(() => window.__store.getState().cancelPlaneTool());
});

test("the Create group's primitives dropdown opens each primitive's dialog", async () => {
  const trigger = page.locator(tip("Create a primitive", { exact: false }));
  for (const [label, type] of [
    ["Box", "cube"],
    ["Sphere", "sphere"],
    ["Cylinder", "cylinder"],
    ["Cone", "cone"],
    ["Torus", "torus"],
  ]) {
    await trigger.click();
    const items = page.locator(".toolbar-dropdown-item");
    await expect(items).toHaveText([
      "Box",
      "Sphere",
      "Cylinder",
      "Cone",
      "Torus",
    ]);
    await items.filter({ hasText: label }).click();
    await expect(items).toHaveCount(0);
    expect(
      await page.evaluate(
        () => window.__store.getState().boxDialog?.create?.type,
      ),
      `${label} opens its dimensions dialog`,
    ).toBe(type);
    await page.evaluate(() => window.__store.getState().closeBoxDialog());
  }
});

test("hovering a toolbar button displays the app tooltip", async () => {
  for (const name of ["Chamfer", "Bevel"]) {
    const btn = page.locator(tip(name, { exact: false })).first();
    const box = await btn.boundingBox();
    // Approach in steps from elsewhere — the tooltip layer arms on mousemove,
    // and a same-position "move" fires no event (the flake).
    await page.mouse.move(10, 400);
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, {
      steps: 4,
    });
    await expect(page.locator(".app-tooltip.visible")).toBeVisible({
      timeout: 2000,
    });
    await expect(page.locator(".app-tooltip")).toContainText(name);
    // Moving away hides it.
    await page.mouse.move(10, 400);
    await expect(page.locator(".app-tooltip.visible")).toBeHidden();
    expect(
      await page.evaluate(
        (n) =>
          [...document.querySelectorAll(".toolbar button")].some((b) =>
            b.dataset.tooltip?.startsWith(n),
          ),
        name,
      ),
    ).toBe(true);
  }
});

test("no Electron security warnings (CSP present, no unsafe-eval)", async () => {
  // index.html ships a strict CSP; a missing policy (or one with
  // unsafe-eval) makes unpackaged Electron print a console warning.
  await page.waitForTimeout(500); // warnings print shortly after load
  expect(securityWarnings).toEqual([]);
});

test("the OCC IPC bridge answers a push/pull request end-to-end", async () => {
  // Calls the real renderer → main-process IPC → native OCC addon path. This
  // is the exact surface that produced "No handler registered for
  // occ:pushPullFaces" — a missing handler or an addon failure shows up here,
  // where node-only unit tests structurally can't.
  const result = await page.evaluate(async () => {
    const cube = { id: 1, type: "cube", position: { x: 0, y: 0, z: 0 } };
    return window.electronAPI.invokeOcc("pushPullFaces", {
      source: cube,
      subGeo: { faces: [{ nx: 0, ny: 1, nz: 0, cx: 0, cy: 1, cz: 0 }] },
      distance: 0.5,
      allItems: [cube],
      printPrecision: 0.01,
    });
  });

  expect(result).toBeTruthy();
  expect(result.geometryData.positions.length).toBeGreaterThan(0);
  // A 2-unit cube pulled +0.5 on its +Y face is 2.5 tall — confirms the addon
  // actually transformed the geometry, not just returned the input.
  const ys = result.geometryData.positions.filter((_, i) => i % 3 === 1);
  const heightY = Math.max(...ys) - Math.min(...ys);
  expect(heightY).toBeCloseTo(2.5, 2);
});

test("the corner tag shows scene totals and memory beside the version", async () => {
  await page.evaluate(() => {
    window.__store.getState().addItem({
      id: 8,
      name: "Cube 8",
      type: "cube",
      children: [],
      position: { x: 0, y: 1, z: 0 },
      scale: { x: 1, y: 1, z: 1 },
    });
  });
  await expect(page.locator(".version-tag")).toContainText("faces", {
    timeout: 5000,
  });
  const text = await page.locator(".version-tag").textContent();
  expect(text).toMatch(/\d[\d.km]* faces/i);
  expect(text).toMatch(/\d[\d.km]* pts/i);
  expect(text).toMatch(/\d+ MB/);
  expect(text).toMatch(/v\d+\.\d+/);

  // Hovering lifts the tag to full-contrast black-on-light for readability.
  const box = await page.locator(".version-tag").boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, {
    steps: 3,
  });
  await expect
    .poll(() =>
      page.locator(".version-tag").evaluate((el) => getComputedStyle(el).color),
    )
    .toBe("rgb(0, 0, 0)");
  await page.mouse.move(400, 300);
});

test("the store test hook is exposed for state-driven assertions", async () => {
  // VITE_E2E build exposes window.__store so future tests can read state /
  // drive actions instead of asserting on opaque WebGL canvas pixels.
  const itemCount = await page.evaluate(
    () => window.__store?.getState().items.length ?? -1,
  );
  expect(itemCount).toBeGreaterThanOrEqual(0);
});

test("duplicating a project copies its timeline and data", async () => {
  const result = await page.evaluate(async () => {
    const s = window.__store.getState();
    s.addItem({
      id: 7,
      name: "Cube 7",
      type: "cube",
      children: [],
      position: { x: 0, y: 0, z: 0 },
      scale: { x: 1, y: 1, z: 1 },
    });
    const before = window.__store.getState();
    const srcId = before.activeProjectId;
    const src = before.projects.find((p) => p.id === srcId);
    await before.duplicateProject(srcId);
    const after = window.__store.getState();
    const copy = after.projects.find(
      (p) => p.id !== srcId && p.name === `${src.name} copy`,
    );
    return {
      copied: !!copy,
      stillActive: after.activeProjectId === srcId,
      count: after.projects.length,
      prevCount: before.projects.length,
    };
  });
  expect(result.copied).toBe(true);
  expect(result.stillActive).toBe(true);
  expect(result.count).toBe(result.prevCount + 1);

  // Switching to the copy loads the duplicated timeline (the cube is there).
  const inCopy = await page.evaluate(async () => {
    const s = window.__store.getState();
    const srcId = s.activeProjectId;
    const copy = s.projects.find((p) => p.id !== srcId);
    await s.switchProject(copy.id);
    const items = window.__store.getState().items;
    return items.some((i) => i.name === "Cube 7");
  });
  expect(inCopy).toBe(true);
});

test("the About box names the license and opens its full text", async () => {
  await page.evaluate(() => window.__store.getState().setAboutDialogOpen(true));
  await expect(page.locator(".about-license")).toHaveText(
    "License: PolyForm Noncommercial 1.0.0",
  );
  await page
    .getByRole("button", { name: "PolyForm Noncommercial 1.0.0" })
    .click();
  const dialog = page.getByRole("dialog", { name: "License" });
  // The repository's own LICENSE.md, Required Notice lines first.
  await expect(dialog).toContainText(
    "Required Notice: Copyright (c) 2026 Robeena Shepherd",
  );
  await expect(dialog).toContainText("PolyForm Noncommercial License 1.0.0");
  await dialog.getByRole("tab", { name: "Trademarks" }).click();
  await expect(dialog).toContainText("Takes its own name, logo and icons.");
  await dialog.getByRole("tab", { name: "Open CASCADE" }).click();
  await expect(dialog).toContainText("GNU LESSER GENERAL PUBLIC LICENSE");
  // Closing the license leaves the About box open behind it.
  await dialog.locator(tip("Close")).click();
  await expect(dialog).toBeHidden();
  await expect(page.locator(".about-license")).toBeVisible();
  await page.evaluate(() =>
    window.__store.getState().setAboutDialogOpen(false),
  );
});

test("the settings dialog's inputs and buttons share one column", async ({}, testInfo) => {
  await page.evaluate(() =>
    window.__store.getState().setSettingsDialogOpen(true),
  );
  const dialog = page.locator(".variables-dialog");
  await expect(dialog.getByText("Snap distance")).toBeVisible();
  await dialog.screenshot({ path: testInfo.outputPath("settings.png") });
  // Every number box and every button, not the slider beside the first one,
  // nor the agent API's copy buttons: those are a block of their own under
  // their row, shown only while it is on (as here: e2e forces it on).  Nor the
  // update checkbox, which sits at the column's right edge, not its width.
  const boxes = await dialog.evaluate((d) =>
    [
      ...d.querySelectorAll(
        'input:not([type="range"]):not([type="checkbox"]), button.variables-btn:not(.agent-api-copy)',
      ),
    ].map((el) => {
      const r = el.getBoundingClientRect();
      return {
        what: el.textContent || el.value,
        left: Math.round(r.left),
        right: Math.round(r.right),
        height: Math.round(r.height),
      };
    }),
  );
  await page.evaluate(() =>
    window.__store.getState().setSettingsDialogOpen(false),
  );
  // 16 since the scene inspector's Inspect button moved here from the
  // Objects panel (15 after Release projection's two On/Off settings).
  expect(boxes.length, JSON.stringify(boxes.map((b) => b.what))).toBe(16);
  const one = (k) => new Set(boxes.map((b) => b[k])).size;
  const at = JSON.stringify(boxes);
  expect(one("left"), `left edges ${at}`).toBe(1);
  expect(one("right"), `right edges ${at}`).toBe(1);
  expect(one("height"), `heights ${at}`).toBe(1);
});

test("the welcome dialog shows its text and is remembered once dismissed", async () => {
  // An e2e build never opens it by itself: every launch is a fresh profile,
  // and it would sit over the viewport in every other spec.
  expect(
    await page.evaluate(() => window.__store.getState().welcomeDialogOpen),
  ).toBe(false);
  await page.evaluate(() =>
    window.__store.getState().setWelcomeDialogOpen(true),
  );
  const dialog = page.getByRole("alertdialog", {
    name: "Welcome to PurpleCAD",
  });
  await expect(dialog).toContainText("This is a BETA version");
  await expect(dialog).toContainText("Use it at your own risk!");
  // The warning has to be accepted: a click beside it, Escape, and the lack of
  // a close box all leave it up, and none of them records it as seen.
  await expect(dialog.locator(tip("Close"))).toHaveCount(0);
  await page.mouse.click(5, 5);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeVisible();
  expect(
    await page.evaluate(() =>
      window.electronAPI.dbCall("db:settingGet", "welcomeSeen"),
    ),
  ).toBeNull();
  await dialog.getByRole("button", { name: "I understand" }).click();
  await expect(dialog).toBeHidden();
  // Read back from the main process: the write goes there asynchronously.
  await expect
    .poll(
      () =>
        page.evaluate(() =>
          window.electronAPI.dbCall("db:settingGet", "welcomeSeen"),
        ),
      { message: "welcomeSeen in the database" },
    )
    .toBe("1");
});

test("license links open in the system browser, never in the app window", async () => {
  // Stand in for the browser: record what main would hand to it.
  await app.evaluate(({ shell }) => {
    globalThis.__opened = [];
    shell.openExternal = async (url) => {
      globalThis.__opened.push(url);
    };
  });
  const opened = () => app.evaluate(() => globalThis.__opened);
  const appUrl = page.url();

  await page.evaluate(() => window.__store.getState().setAboutDialogOpen(true));
  await page
    .getByRole("button", { name: "PolyForm Noncommercial 1.0.0" })
    .click();
  const dialog = page.getByRole("dialog", { name: "License" });
  const polyform = "https://polyformproject.org/licenses/noncommercial/1.0.0";
  await dialog.getByRole("link", { name: polyform }).click();
  await expect.poll(opened).toEqual([polyform]);
  // The app stayed where it was, dialog and all.
  expect(page.url()).toBe(appUrl);
  await expect(dialog).toBeVisible();

  // Only web addresses: main refuses to hand anything else to the system.
  expect(
    await page.evaluate(() =>
      window.electronAPI.openExternal("file:///etc/passwd"),
    ),
  ).toBe(false);
  await dialog.locator(tip("Close")).click();
  await page.evaluate(() =>
    window.__store.getState().setAboutDialogOpen(false),
  );

  // A page that tries to navigate itself away is stopped, and the address
  // goes to the browser instead.  Last on purpose: Playwright keeps waiting
  // for the navigation the app cancelled, and won't click anything after it
  // (Electron itself reports it isn't loading, and the page works).
  await page.evaluate(() => {
    window.location.href = "https://example.com/";
  });
  await expect.poll(opened).toEqual([polyform, "https://example.com/"]);
  expect(page.url()).toBe(appUrl);
  expect(await page.evaluate(() => document.title)).toMatch(/PurpleCAD/);
});
