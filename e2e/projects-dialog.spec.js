// The Projects dialog's search and its two views.  Its dates come from the
// host's database, so only the app itself can show whether they're current.
import { test, expect } from "./fixtures.js";
import { launchApp, makeDataDir } from "./launch.js";
import { tip } from "./tip.js";

let app;
let page;
const dataDir = makeDataDir();

const start = async () => {
  app = await launchApp(dataDir);
  page = await app.firstWindow();
  await expect(page.locator(".toolbar")).toBeVisible({ timeout: 30000 });
};
const openDialog = async () => {
  await page
    .locator(tip("Projects — manage and switch between projects"))
    .click();
  await expect(page.locator(".projects-dialog")).toBeVisible();
};
const rowNames = () =>
  page.locator(".project-row .project-name").allTextContents();
const shot = async (testInfo, name) => {
  const path = testInfo.outputPath(`${name}.png`);
  await page.screenshot({ path, timeout: 15_000 });
  await testInfo.attach(name, { path, contentType: "image/png" });
};

test.beforeAll(async () => {
  await start();
  await page.evaluate(async () => {
    const s = () => window.__store.getState();
    s().renameProject(s().activeProjectId, "Lamp Shade");
    await s().createProject("Desk lamp");
    await s().createProject("Bottle opener");
  });
});
test.afterAll(async () => {
  await app?.close();
});

test("searching shows only the projects whose name has the text, in any case", async ({}, testInfo) => {
  await openDialog();
  await expect(page.locator(".project-card")).toHaveCount(3);
  const search = page.getByRole("searchbox", {
    name: "Search projects by name",
  });
  await expect(search).toHaveCount(0);
  await page.locator(tip("Search projects by name")).click();
  // Ready to type into without another click.
  await expect(search).toBeFocused();
  await page.keyboard.type("LAMP");
  await expect(page.locator(".project-card .project-name")).toHaveText([
    "Desk lamp",
    "Lamp Shade",
  ]);
  await shot(testInfo, "projects-search");

  await search.fill("teapot");
  await expect(page.locator(".project-card")).toHaveCount(0);
  await expect(page.locator(".projects-none")).toContainText("teapot");

  // Escape puts the search away and leaves the dialog open.
  await search.press("Escape");
  await expect(search).toHaveCount(0);
  await expect(page.locator(".project-card")).toHaveCount(3);
});

test("a project made during a search is shown, ready to be named", async () => {
  await page.locator(tip("Search projects by name")).click();
  await page.keyboard.type("lamp");
  await page.getByRole("button", { name: "+ New project" }).click();
  const field = page.locator(".project-rename");
  await expect(field).toBeFocused();
  await field.fill("Kettle stand");
  await field.press("Enter");
  await expect(page.locator(".project-card")).toHaveCount(4);
  await expect(page.locator(".project-card.active .project-name")).toHaveText(
    "Kettle stand",
  );
});

for (const view of ["thumbnails", "list"])
  test(`the window keeps its size and place as a search narrows the ${view}`, async () => {
    if (view === "list") await page.locator(tip("Show as a list")).click();
    const dialog = page.locator(".projects-dialog");
    const search = page.getByRole("searchbox", {
      name: "Search projects by name",
    });
    const before = await dialog.boundingBox();
    await page.locator(tip("Search projects by name")).click();
    const all = await dialog.boundingBox();
    for (const [text, left] of [
      ["lamp", 2],
      ["bottle", 1],
      ["teapot", 0],
      ["", 4],
    ]) {
      await search.fill(text);
      await expect(page.locator(".project-name")).toHaveCount(left);
      expect(await dialog.boundingBox(), `with "${text}" typed`).toEqual(all);
    }
    // Let go again with the search, not held for good.
    await search.press("Escape");
    expect(await dialog.boundingBox()).toEqual(before);
    if (view === "list") await page.locator(tip("Show as thumbnails")).click();
  });

test("the list view shows each project's name, created and modified dates", async ({}, testInfo) => {
  await page.locator(tip("Show as a list")).click();
  await expect(page.locator(".project-card")).toHaveCount(0);
  await expect(page.locator(".projects-list th")).toHaveText([
    "Name",
    "Created",
    "Modified",
    "",
  ]);
  await expect(page.locator(".project-row")).toHaveCount(4);
  const year = String(new Date().getFullYear());
  for (const cell of await page.locator(".project-date").allTextContents())
    expect(cell).toContain(year);
  await shot(testInfo, "projects-list");
  await page.locator(".projects-close").click();
});

test("an edit brings its project to the top with a new modified date", async () => {
  // Opened from the list, which also has to work.
  await openDialog();
  await page.locator(".project-row", { hasText: "Lamp Shade" }).click();
  await expect(page.locator(".projects-dialog")).toHaveCount(0);
  const dates = () =>
    page.evaluate(() => {
      const s = window.__store.getState();
      return s.projects.find((p) => p.id === s.activeProjectId);
    });
  await openDialog();
  const before = await dates();
  expect(before.name).toBe("Lamp Shade");
  expect((await rowNames())[0]).not.toBe("Lamp Shade");
  await page.locator(".projects-close").click();

  await page.evaluate(() =>
    window.__store.getState().addItem({
      id: 1,
      name: "Cube 1",
      type: "cube",
      children: [],
      position: { x: 0, y: 0, z: 0 },
      scale: { x: 1, y: 1, z: 1 },
    }),
  );
  await openDialog();
  expect((await rowNames())[0]).toBe("Lamp Shade");
  const after = await dates();
  expect(after.updatedAt).toBeGreaterThan(before.updatedAt);
  expect(after.createdAt).toBe(before.createdAt);
});

test("the list is still the view after a restart, and switches back", async () => {
  await app.close();
  await start();
  await openDialog();
  await expect(page.locator(".project-row")).toHaveCount(4);
  await page.locator(tip("Show as thumbnails")).click();
  await expect(page.locator(".project-card")).toHaveCount(4);
});
