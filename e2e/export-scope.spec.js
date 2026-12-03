// The Save / Export menu offers the whole scene or only the selection for STL
// and STEP.  It used to export the selection whenever there was one, without
// saying so -- a part exported with one body still selected came out alone.
// Driven through the real menu; the download is captured as its Blob.
import { test, expect } from "./fixtures.js";
import { launchApp } from "./launch.js";
import { tip } from "./tip.js";

let app;
let page;

const cube = (id, name, x) => ({
  id,
  name,
  type: "cube",
  children: [],
  parentId: null,
  position: { x, y: 1, z: 0 },
  rotation: { x: 0, y: 0, z: 0 },
  scale: { x: 1, y: 1, z: 1 },
});

test.beforeAll(async () => {
  app = await launchApp();
  page = await app.firstWindow();
  page.on("pageerror", (e) => console.log(`[pageerror] ${e.message}`));
  // Exporting at normal resolution asks first; say yes.
  page.on("dialog", (d) => d.accept());
  await expect(page.locator(".toolbar")).toBeVisible();
  await page.evaluate(
    ([a, b]) => {
      const s = window.__store.getState();
      s.newDocument();
      s.addItem(a);
      s.addItem(b);
      s.selectItem(null);
      // Keep the download's Blob and name; swallow the download itself.
      window.__exported = null;
      const create = URL.createObjectURL.bind(URL);
      URL.createObjectURL = (obj) => {
        if (obj instanceof Blob) window.__exportBlob = obj;
        return create(obj);
      };
      const click = HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = function () {
        if (this.download && String(this.href).startsWith("blob:")) {
          window.__exported = {
            name: this.download,
            blob: window.__exportBlob,
          };
          return;
        }
        return click.apply(this, arguments);
      };
    },
    [cube(830, "Left", -3), cube(831, "Right", 3)],
  );
});

test.afterAll(async () => {
  await app?.close();
});

const menuItem = async (label) => {
  await page.locator(tip("Save / Export")).click();
  return page.getByRole("button", { name: label });
};

// Export through the menu; returns the file name and, for STL, its triangle
// count (a binary STL's header holds it at byte 80).
async function exportVia(label) {
  await page.evaluate(() => (window.__exported = null));
  await (await menuItem(label)).click();
  await expect
    .poll(() => page.evaluate(() => !!window.__exported), { timeout: 30000 })
    .toBe(true);
  return page.evaluate(async () => {
    const { name, blob } = window.__exported;
    const buf = await blob.arrayBuffer();
    const text = name.endsWith(".step")
      ? new TextDecoder().decode(buf).slice(0, 13)
      : null;
    const triangles = name.endsWith(".stl")
      ? new DataView(buf).getUint32(80, true)
      : null;
    return { name, triangles, text };
  });
}

// The scene export is named after the project: a fixed "scene.stl" said
// nothing about which project a file came from.
const projectFile = (ext) =>
  page.evaluate((e) => {
    const { projects, activeProjectId } = window.__store.getState();
    const name = projects.find((p) => p.id === activeProjectId).name;
    return `${name.replace(/[\\/:*?"<>|]+/g, "_")}.${e}`;
  }, ext);

test("with nothing selected, only the scene can be exported", async () => {
  const selected = await menuItem("Export selected as STL");
  await expect(selected).toBeDisabled();
  await page.keyboard.press("Escape");
  const scene = await exportVia("Export scene as STL");
  // Two boxes, twelve triangles each.
  expect(scene).toMatchObject({
    name: await projectFile("stl"),
    triangles: 24,
  });
});

test("the scene export takes every body even with one selected", async () => {
  await page.evaluate(() => window.__store.getState().selectItem(831));
  const scene = await exportVia("Export scene as STL");
  expect(scene).toMatchObject({
    name: await projectFile("stl"),
    triangles: 24,
  });
});

test("the scene export is named after a renamed project", async () => {
  await page.evaluate(() => {
    const s = window.__store.getState();
    s.renameProject(s.activeProjectId, "Mini Cabinet: v2");
  });
  const step = await exportVia("Export scene as STEP");
  // A colon can't go in a file name on Windows or in the macOS Finder.
  expect(step).toMatchObject({
    name: "Mini Cabinet_ v2.step",
    text: "ISO-10303-21;",
  });
});

// A selection is named after the project, then a minus and each selected
// object -- it used to be the object's name alone, or "selection" for
// several, which lost which project the file came from.  The project was
// renamed "Mini Cabinet: v2" above.
test("the selection export takes only the selected body, named after the project and it", async () => {
  await page.evaluate(() => window.__store.getState().selectItem(831));
  const stl = await exportVia("Export selected as STL");
  expect(stl).toMatchObject({
    name: "Mini Cabinet_ v2-Right.stl",
    triangles: 12,
  });
  const step = await exportVia("Export selected as STEP");
  expect(step).toMatchObject({
    name: "Mini Cabinet_ v2-Right.step",
    text: "ISO-10303-21;",
  });
});

test("a selection of several bodies lists each one in the file name", async () => {
  await page.evaluate(() => window.__store.getState().setSelection([830, 831]));
  const stl = await exportVia("Export selected as STL");
  expect(stl).toMatchObject({
    name: "Mini Cabinet_ v2-Left-Right.stl",
    triangles: 24,
  });
});

// An image used to be saved as "scene.png" in every project.
test("a saved image is named after the project", async () => {
  const png = await exportVia("Save image (.png)");
  expect(png.name).toBe("Mini Cabinet_ v2.png");
});
