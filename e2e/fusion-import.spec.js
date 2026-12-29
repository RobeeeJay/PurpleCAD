// A Fusion design rebuilt from the probe script's dump, through the agent API
// and through the Projects dialog.  The dump is a synthetic one
// (test-files/fusion-block-probe.json): a 20 x 10 x 5 mm block, its depth a
// variable, one vertical edge filleted 2 mm -- so the result has an exact
// volume to check against.
import fs from "node:fs";
import path from "node:path";
import { test, expect } from "./fixtures.js";
import { launchApp } from "./launch.js";
import { tip } from "./tip.js";
import { exportPartPcad, importPartPcad } from "./exportPart.js";

let app;
let page;
let pcadFile;

const probe = fs.readFileSync("test-files/fusion-block-probe.json", "utf8");
// The fillet takes (r^2 - pi r^2 / 4) of the cross-section, along 5 mm.
const VOLUME = 20 * 10 * 5 - (4 - Math.PI) * 5;

// A binary STL of the box from the origin to (1, 2, 3) cm, outward.
function boxStl() {
  const corner = (i) => [i & 1 ? 1 : 0, i & 2 ? 2 : 0, i & 4 ? 3 : 0];
  const quads = [
    [0, 2, 3, 1],
    [4, 5, 7, 6],
    [0, 1, 5, 4],
    [2, 6, 7, 3],
    [0, 4, 6, 2],
    [1, 3, 7, 5],
  ];
  const tris = quads.flatMap(([a, b, c, d]) => [
    [a, b, c],
    [a, c, d],
  ]);
  const buf = Buffer.alloc(84 + 50 * tris.length);
  buf.writeUInt32LE(tris.length, 80);
  tris.forEach((t, i) =>
    t.forEach((c, j) =>
      corner(c).forEach((x, k) =>
        buf.writeFloatLE(x, 84 + 50 * i + 12 + 12 * j + 4 * k),
      ),
    ),
  );
  return buf;
}

// A version 18 dump that inserts that box as a mesh and converts it.
function meshProbe() {
  const mesh = {
    type: "adsk::fusion::MeshBody",
    name: "Scan",
    file: "Scan-probe-mesh-1.stl",
    triangles: 12,
    isClosed: true,
    volume: 6,
  };
  return {
    format: "purplecad-fusion-probe",
    version: 18,
    userParameters: [],
    timeline: [
      {
        name: "Base Mesh Feature1",
        entityType: "adsk::fusion::Feature",
        entity: {},
        meshBodies: [mesh],
      },
      {
        name: "Convert Mesh1",
        entityType: "adsk::fusion::MeshConvertFeature",
        entity: {
          meshConvertMethodType: 0,
          inputBodies: [mesh],
          bodies: { items: [{ type: "adsk::fusion::BRepBody", name: "Scan" }] },
        },
      },
    ],
  };
}

const call = (name, args) =>
  page.evaluate(({ name, args }) => window.__api.call(name, args), {
    name,
    args,
  });

test.describe.serial("Fusion import", () => {
  test.beforeAll(async () => {
    app = await launchApp();
    page = await app.firstWindow();
    page.on("pageerror", (e) => console.log(`[pageerror] ${e.message}`));
    await expect(page.locator(".toolbar")).toBeVisible();
  });

  test.afterAll(async () => {
    await app?.close();
  });

  test("rebuilds a filleted block at its exact size and volume", async ({}, testInfo) => {
    await call("document.new", { discardCurrent: true });
    const r = await call("document.importFusion", { probe: JSON.parse(probe) });
    expect(r.ok, JSON.stringify(r.error)).toBe(true);
    expect(r.result.ok, r.result.notes.join("\n")).toBe(true);
    const block = r.result.bodies.find((b) => b.name === "Block");
    expect(block.bboxMm.min.map((v) => v + 0)).toEqual([0, 0, 0]);
    expect(block.bboxMm.max).toEqual([20, 10, 5]);
    // Measured off the tessellated fillet, so within a tenth of a mm3.
    expect(
      Math.abs(block.volumeMm3 - VOLUME),
      `volume ${block.volumeMm3}, expected ${VOLUME.toFixed(3)}`,
    ).toBeLessThan(0.1);
    // The depth is the design's variable, so changing it still drives the part.
    const vars = await call("variables.list", {});
    expect(vars.result.variables).toContainEqual(
      expect.objectContaining({ name: "Thick", valueMm: 5 }),
    );
    pcadFile = (await exportPartPcad(page, testInfo, "fusion-block")).file;
  });

  // Like a .pcad, a design imported from the Projects dialog opens as a new
  // project, named after it, and leaves the project that was open alone.  The
  // first time, the dialog shows how to install the add-in, whose button
  // copies it out of the app into Documents (here the run's own folder), since
  // Fusion's folder picker can't open the app bundle.
  test("imports from the Projects dialog into a new project named after the design", async ({}, testInfo) => {
    await call("document.new", { discardCurrent: true });
    // Gone from the toolbar's Load / Import, which adds to the open project.
    await page.locator(tip("Load / Import")).click();
    await expect(
      page.getByRole("button", { name: "Import Fusion design" }),
    ).toHaveCount(0);
    await page.keyboard.press("Escape");

    const before = await page.evaluate(() => {
      const s = window.__store.getState();
      return { id: s.activeProjectId, count: s.projects.length };
    });
    await page
      .locator(tip("Projects — manage and switch between projects"))
      .click();
    const dialogShot = testInfo.outputPath("projects-dialog-imports.png");
    await page.screenshot({ path: dialogShot, timeout: 15_000 });
    await testInfo.attach("projects-dialog-imports", {
      path: dialogShot,
      contentType: "image/png",
    });
    await page.getByRole("button", { name: "Import Fusion design" }).click();
    const help = page.getByRole("dialog", { name: "Import a Fusion Design" });
    await expect(help).toBeVisible();
    await help
      .getByRole("button", { name: "Put the add-in in my Documents folder" })
      .click();
    const copied = help.locator(".fusion-help-status code");
    await expect(copied).toContainText("PurpleCADProbe");
    // To look at: the instructions over the Projects dialog.
    const shot = testInfo.outputPath("fusion-import-help.png");
    await page.screenshot({ path: shot, timeout: 15_000 });
    await testInfo.attach("fusion-import-help", {
      path: shot,
      contentType: "image/png",
    });
    const folder = await copied.textContent();
    for (const name of ["PurpleCADProbe.py", "PurpleCADProbe.manifest"])
      expect(
        fs.existsSync(path.join(folder, name)),
        `${name} in ${folder}`,
      ).toBe(true);
    await help.getByLabel("Don't show this again").check();

    const chooser = page.waitForEvent("filechooser");
    await help.getByRole("button", { name: "Choose the .json…" }).click();
    await (
      await chooser
    ).setFiles({
      name: "Block-probe.json",
      mimeType: "application/json",
      buffer: Buffer.from(probe),
    });
    const report = page.getByRole("dialog", {
      name: "Rebuilt 3 steps of the Fusion design.",
    });
    await expect(report).toBeVisible({ timeout: 60_000 });
    // The fixture is a version 2 dump, and the report says so.
    await expect(report).toContainText(
      "This dump was written by version 2 of the PurpleCAD probe",
    );
    await report.getByRole("button", { name: "OK" }).click();
    await expect(report).toHaveCount(0);
    const names = await page.evaluate(() =>
      window.__store.getState().items.map((i) => i.name),
    );
    expect(names).toEqual(["Sketch1", "Block"]);
    const after = await page.evaluate(() => {
      const s = window.__store.getState();
      return {
        id: s.activeProjectId,
        count: s.projects.length,
        name: s.projects.find((p) => p.id === s.activeProjectId)?.name,
      };
    });
    expect(after.id).not.toBe(before.id);
    expect(after.count).toBe(before.count + 1);
    // The fixture predates the recorded name, so the file name is used.
    expect(after.name).toBe("Block");

    // Turned off, the next import goes straight to the picker, until the
    // settings are reset.
    await page
      .locator(tip("Projects — manage and switch between projects"))
      .click();
    const second = page.waitForEvent("filechooser");
    await page.getByRole("button", { name: "Import Fusion design" }).click();
    await second;
    await expect(help).toHaveCount(0);
    await page.evaluate(() => window.__store.getState().resetSettings());
    await page.getByRole("button", { name: "Import Fusion design" }).click();
    await expect(help).toBeVisible();
    await expect(help.getByLabel("Don't show this again")).not.toBeChecked();
    await help.getByRole("button", { name: "Cancel" }).click();
    await page.locator(".projects-close").click();
  });

  // Probe version 18 writes each mesh body as an STL beside the dump; chosen
  // together with the dump, an inserted mesh and its faceted conversion come
  // in as one body, 1 x 2 x 3 cm, at Fusion's volume.
  test("imports an inserted mesh and its conversion from the dump's STL, chosen with it", async () => {
    await page
      .locator(tip("Projects — manage and switch between projects"))
      .click();
    const help = page.getByRole("dialog", { name: "Import a Fusion Design" });
    await page.getByRole("button", { name: "Import Fusion design" }).click();
    const chooser = page.waitForEvent("filechooser");
    await help.getByRole("button", { name: "Choose the .json…" }).click();
    await (
      await chooser
    ).setFiles([
      {
        name: "Scan-probe.json",
        mimeType: "application/json",
        buffer: Buffer.from(JSON.stringify(meshProbe())),
      },
      {
        name: "Scan-probe-mesh-1.stl",
        mimeType: "model/stl",
        buffer: boxStl(),
      },
    ]);
    const report = page.getByRole("dialog", {
      name: "Rebuilt 2 steps of the Fusion design.",
    });
    await expect(report).toBeVisible({ timeout: 60_000 });
    await report.getByRole("button", { name: "OK" }).click();
    const r = await call("body.list", {});
    const scan = r.result.bodies.find((b) => b.name === "Scan");
    expect(scan.bboxMm.size.map((v) => Math.round(v * 1e3) / 1e3)).toEqual([
      10, 20, 30,
    ]);
    expect(
      Math.abs(scan.volumeMm3 - 6000),
      `volume ${scan.volumeMm3}`,
    ).toBeLessThan(1e-3);
  });

  test("takes the dump's mesh files through the agent API as base64", async () => {
    await call("document.new", { discardCurrent: true });
    const r = await call("document.importFusion", {
      probe: meshProbe(),
      meshes: { "Scan-probe-mesh-1.stl": boxStl().toString("base64") },
    });
    expect(r.ok, JSON.stringify(r.error)).toBe(true);
    expect(r.result.ok, r.result.notes.join("\n")).toBe(true);
    const scan = r.result.bodies.find((b) => b.name === "Scan");
    expect(Math.abs(scan.volumeMm3 - 6000)).toBeLessThan(1e-3);
  });

  // A direct-modelling design has no timeline; its bodies are in the STEP
  // file.  Through the app because the op that reads them is its own IPC
  // channel, which the unit tests never cross.
  test("brings in a design with no timeline from its STEP file", async () => {
    const step = await page.evaluate(() => {
      const O = { x: 0, y: 0, z: 0 };
      const S = { x: 1, y: 1, z: 1 };
      const items = [
        { id: 1, type: "cylinder", position: O, rotation: O, scale: S },
        {
          id: 2,
          type: "cube",
          position: { x: 5, y: 0, z: 0 },
          rotation: O,
          scale: { x: 2, y: 1, z: 1 },
        },
      ];
      return window.electronAPI.invokeOcc("exportSTEP", {
        items,
        allItems: items,
        precision: 0.1,
      });
    });
    const body = (name, volume, min, max) => ({
      component: "Clip v1",
      name,
      isSolid: true,
      volume,
      min,
      max,
    });
    await call("document.new", { discardCurrent: true });
    const r = await call("document.importFusion", {
      probe: {
        format: "purplecad-fusion-probe",
        version: 19,
        document: "Clip v1",
        designType: 0,
        userParameters: [],
        occurrences: [],
        step: "Clip-probe.step",
        bodies: [
          body("Bar", 16, [3, -1, -1], [7, 1, 1]),
          body("Pin", 2 * Math.PI, [-1, -1, -1], [1, 1, 1]),
        ],
      },
      meshes: { "Clip-probe.step": Buffer.from(step).toString("base64") },
    });
    expect(r.ok, JSON.stringify(r.error)).toBe(true);
    expect(r.result.ok, r.result.notes.join("\n")).toBe(true);
    const mid = (n) =>
      r.result.bodies.find((b) => b.name === n)?.bboxMm.min[0].toFixed(0);
    expect([mid("Bar"), mid("Pin")]).toEqual(["30", "-10"]);
  });

  // The report was a native alert, which grows with its text: a design with
  // dozens of notes pushed it, OK button and all, off the bottom of the
  // screen.  It is held to the window now and its notes scroll.
  test("a long import report stays on screen with its OK button", async () => {
    const notes = Array.from(
      { length: 80 },
      (_, k) =>
        `Fillet${k + 1}: not imported yet, because an edge it rounds is not found in the rebuilt body.`,
    );
    await page.evaluate(
      (notes) =>
        window.__store.getState().showImportReport({
          title:
            "Rebuilt 12 steps of the Fusion design. 3 steps failed, and what was built on them was left out.",
          notes,
        }),
      notes,
    );
    const report = page.getByRole("dialog", {
      name: "Rebuilt 12 steps of the Fusion design. 3 steps failed, and what was built on them was left out.",
    });
    await expect(report).toBeVisible();
    const view = await page.evaluate(() => ({
      w: window.innerWidth,
      h: window.innerHeight,
    }));
    const box = await report.boundingBox();
    expect(box.y, `dialog top, window ${view.h}px`).toBeGreaterThanOrEqual(0);
    expect(
      box.y + box.height,
      `dialog bottom, window ${view.h}px`,
    ).toBeLessThanOrEqual(view.h);
    const ok = report.getByRole("button", { name: "OK" });
    const okBox = await ok.boundingBox();
    expect(
      okBox.y + okBox.height,
      `OK button bottom, window ${view.h}px`,
    ).toBeLessThanOrEqual(view.h);
    // Every note is still there to read, by scrolling.
    await report.getByText("Fillet80:").scrollIntoViewIfNeeded();
    await expect(report.getByText("Fillet80:")).toBeInViewport();
    await ok.click();
    await expect(report).toHaveCount(0);
  });

  test("cuts a hole, joins a boss from the top face and follows an arc", async () => {
    await call("document.new", { discardCurrent: true });
    const plate = JSON.parse(
      fs.readFileSync("test-files/fusion-plate-probe.json", "utf8"),
    );
    const r = await call("document.importFusion", { probe: plate });
    expect(r.ok, JSON.stringify(r.error)).toBe(true);
    expect(r.result.ok, r.result.notes.join("\n")).toBe(true);
    const body = r.result.bodies.filter((b) => b.name === "Plate").at(-1);
    const expected =
      (200 - 4 + Math.PI) * 5 - Math.PI * 4 * 5 + Math.PI * 2.25 * 3;
    expect(
      Math.abs(body.volumeMm3 - expected),
      `volume ${body.volumeMm3}, expected ${expected.toFixed(3)}`,
    ).toBeLessThan(0.5);
    expect(body.bboxMm.max).toEqual([20, 10, 8]);
  });

  // A Fusion canvas (probe version 4 embeds its picture) becomes the
  // underlay of the sketch on its plane, placed and sized as Fusion drew it.
  test("brings a canvas across as the underlay of the sketch on its plane", async ({}, testInfo) => {
    await call("document.new", { discardCurrent: true });
    const withCanvas = JSON.parse(probe);
    const png = `data:image/png;base64,${fs.readFileSync("test-files/fusion-canvas.png").toString("base64")}`;
    withCanvas.timeline.unshift({
      name: "Photo",
      entityType: "adsk::fusion::Canvas",
      entity: {
        type: "adsk::fusion::Canvas",
        name: "Photo",
        opacity: 60,
        imageData: png,
        plane: {
          origin: { array: [0, 0, 0] },
          uDirection: { array: [1, 0, 0] },
          vDirection: { array: [0, 1, 0] },
        },
        // 3 x 1.5 cm, its corner at (-0.5, -0.25): centred on the block.
        transform: { array: [3, 0, -0.5, 0, 1.5, -0.25, 0, 0, 1] },
      },
    });
    const r = await call("document.importFusion", { probe: withCanvas });
    expect(r.ok, JSON.stringify(r.error)).toBe(true);
    expect(r.result.ok, r.result.notes.join("\n")).toBe(true);
    const underlay = await page.evaluate(
      () =>
        window.__store.getState().items.find((i) => i.name === "Sketch1")
          .underlay,
    );
    expect(underlay.dataUrl).toBe(png);
    expect(underlay.widthMm).toBeCloseTo(30, 9);
    expect(underlay.offsetX).toBeCloseTo(1, 9);
    expect(underlay.offsetY).toBeCloseTo(0.5, 9);
    expect(underlay.opacity).toBe(0.6);
    // For looking at: the picture under the block's outline.
    await page.evaluate(() => {
      const s = window.__store.getState();
      s.selectItem(s.items.find((i) => i.name === "Sketch1").id);
    });
    await page.waitForTimeout(1500);
    // Saved under test-results/, the only folder the container hands back.
    const shot = testInfo.outputPath("canvas-underlay.png");
    await page.screenshot({ path: shot, timeout: 10000 });
    await testInfo.attach("canvas-underlay", {
      path: shot,
      contentType: "image/png",
    });
    await page.evaluate(() => window.__store.getState().selectItem(null));
  });

  // The block with its right side leaned out 20 degrees and the front's edge
  // there chamfered 1.5 mm at 65 degrees: the angle would need 15.6 mm of a
  // 10.6 mm side, so the import takes Fusion's d and d tan(a).  The chamfer
  // dialog's Edit has to keep that rule, or the edited chamfer is refused.
  test("an imported angle chamfer that doesn't fit keeps Fusion's rule through an Edit", async () => {
    await call("document.new", { discardCurrent: true });
    const wedge = JSON.parse(probe);
    const t = Math.tan(Math.PI / 9);
    const [sketch, extrude] = wedge.timeline;
    sketch.entity.curves[1].end.xyz = [2 + t, 1, 0];
    sketch.entity.curves[2].start.xyz = [2 + t, 1, 0];
    const area = 2 + t / 2;
    extrude.entity.profile.items[0].area = area;
    extrude.entity.profile.items[0].centroid = [
      (2 + (2 + t / 3) * (t / 2)) / area,
      (1 + (2 / 3) * (t / 2)) / area,
      0,
    ];
    wedge.timeline[2] = {
      name: "Chamfer1",
      entityType: "adsk::fusion::ChamferFeature",
      entity: {
        bodies: { items: [{ type: "adsk::fusion::BRepBody", name: "Block" }] },
      },
      inputs: {
        edgeSets: {
          items: [
            {
              type: "adsk::fusion::DistanceAndAngleChamferEdgeSet",
              distance: { expression: "1.5 mm", value: 0.15 },
              angle: { expression: "65 deg", value: (65 * Math.PI) / 180 },
              isFlipped: false,
              edges: {
                items: [
                  {
                    type: "adsk::fusion::BRepEdge",
                    curve: "Line3D",
                    start: [2, 0, 0],
                    end: [2, 0, 0.5],
                    mid: [2, 0, 0.25],
                    length: 0.5,
                    faces: [
                      {
                        surface: "Plane",
                        normal: [0, -1, 0],
                        point: [1, 0, 0.25],
                      },
                      {
                        surface: "Plane",
                        normal: [
                          Math.cos(Math.PI / 9),
                          -Math.sin(Math.PI / 9),
                          0,
                        ],
                        point: [2 + t / 2, 0.5, 0.25],
                      },
                    ],
                  },
                ],
              },
            },
          ],
        },
      },
    };
    const r = await call("document.importFusion", { probe: wedge });
    expect(r.ok, JSON.stringify(r.error)).toBe(true);
    expect(r.result.ok, r.result.notes.join("\n")).toBe(true);

    await page
      .locator(
        tip("Edit chamfer — reopens the creation overlay", { exact: false }),
      )
      .click();
    const overlay = page.locator(".sketch-distance-input-overlay");
    await expect(overlay).toBeVisible();
    await expect(overlay.locator("input").first()).toHaveValue("1.5");
    await overlay.locator("input").first().fill("1.4");
    await page.locator(tip("Confirm — apply the chamfer")).click();

    const regen = () =>
      page.evaluate(() => {
        const r = window.__store
          .getState()
          .items.filter((i) => i.name === "Block" && i.visible !== false)
          .at(-1)?.regenerator;
        return {
          amount: r?.amount,
          fusionAngle: r?.fusionAngle,
          error: window.__store.getState().toolError,
        };
      });
    // Refused, the dialog stays open on its error line and the timeline on
    // the step before the chamfer.
    await expect
      .poll(async () => {
        const now = await regen();
        return !!now.error || Math.abs((now.amount ?? 0) - 0.14) < 1e-9;
      })
      .toBe(true);
    const done = await regen();
    expect(done.error, "the dialog refused the edit").toBeNull();
    expect(done.amount).toBeCloseTo(0.14, 9);
    expect(done.fusionAngle).toBe(true);
  });

  // The block's top front edge chamfered 1 mm across the top and 2 mm down
  // the front by a two-distance set.  The dialog has no such chamfer of its
  // own, so its Edit shows a second distance in place of the angle; dropping
  // it would turn the edit into an equal chamfer without saying so.
  test("an imported two-distance chamfer edits as two distances", async () => {
    await call("document.new", { discardCurrent: true });
    const block = JSON.parse(probe);
    const plane = (normal, point) => ({
      type: "adsk::fusion::BRepFace",
      surface: "Plane",
      normal,
      point,
    });
    block.timeline[2] = {
      name: "Chamfer1",
      entityType: "adsk::fusion::ChamferFeature",
      entity: {
        bodies: { items: [{ type: "adsk::fusion::BRepBody", name: "Block" }] },
      },
      inputs: {
        edgeSets: {
          items: [
            {
              type: "adsk::fusion::TwoDistancesChamferEdgeSet",
              distanceOne: { expression: "1 mm", value: 0.1 },
              distanceTwo: { expression: "2 mm", value: 0.2 },
              isFlipped: false,
              edges: {
                items: [
                  {
                    type: "adsk::fusion::BRepEdge",
                    curve: "Line3D",
                    start: [0, 0, 0.5],
                    end: [2, 0, 0.5],
                    mid: [1, 0, 0.5],
                    length: 2,
                    faces: [
                      plane([0, -1, 0], [1, 0, 0.25]),
                      plane([0, 0, 1], [1, 0.5, 0.5]),
                    ],
                  },
                ],
              },
            },
          ],
        },
      },
    };
    const r = await call("document.importFusion", { probe: block });
    expect(r.ok, JSON.stringify(r.error)).toBe(true);
    expect(r.result.ok, r.result.notes.join("\n")).toBe(true);

    // The chamfer's legs in mm, off the body's mesh in the user's Z-up frame
    // (internal x, -z, y): across the top from the front, and down the front
    // from the top.  The mesh is local to the body, which is turned.
    const regen = () =>
      page.evaluate(() => {
        const body = window.__store
          .getState()
          .items.filter((i) => i.name === "Block" && i.visible !== false)
          .at(-1);
        const r = body?.regenerator;
        const p = Array.from(body?.geometryData?.positions ?? []);
        const e = body.rotation;
        const [cx, sx, cy, sy, cz, sz] = [e.x, e.y, e.z].flatMap((a) => [
          Math.cos(a),
          Math.sin(a),
        ]);
        const pts = [];
        for (let i = 0; i < p.length; i += 3) {
          let [x, y, z] = [p[i], p[i + 1], p[i + 2]];
          [y, z] = [y * cx - z * sx, y * sx + z * cx];
          [x, z] = [x * cy + z * sy, -x * sy + z * cy];
          [x, y] = [x * cz - y * sz, x * sz + y * cz];
          pts.push([x * 10, -z * 10, y * 10]);
        }
        const yMin = Math.min(...pts.map((q) => q[1]));
        const zMax = Math.max(...pts.map((q) => q[2]));
        const near = (a, b) => Math.abs(a - b) < 1e-6;
        const top =
          Math.min(...pts.filter((q) => near(q[2], zMax)).map((q) => q[1])) -
          yMin;
        const front =
          zMax -
          Math.max(...pts.filter((q) => near(q[1], yMin)).map((q) => q[2]));
        return {
          amount: r?.amount,
          amount2: r?.amount2,
          top,
          front,
          error: window.__store.getState().toolError,
        };
      });
    const before = await regen();
    expect(before.top, "imported, across the top").toBeCloseTo(1, 6);
    expect(before.front, "imported, down the front").toBeCloseTo(2, 6);

    await page
      .locator(
        tip("Edit chamfer — reopens the creation overlay", { exact: false }),
      )
      .click();
    const overlay = page.locator(".sketch-distance-input-overlay");
    await expect(overlay).toBeVisible();
    const second = overlay.getByLabel(
      "How far the chamfer reaches across the other face.",
    );
    await expect(overlay.locator("input").first()).toHaveValue("1");
    await expect(second).toHaveValue("2");
    await second.fill("3");
    await page.locator(tip("Confirm — apply the chamfer")).click();

    // Stops at the first sign either way; the asserts below then say what
    // landed, with the values, where a timed-out poll would only say false.
    await expect
      .poll(async () => {
        const now = await regen();
        return !!now.error || Math.abs((now.amount2 ?? 0) - 0.3) < 1e-9;
      })
      .toBe(true)
      .catch(() => {});
    const done = await regen();
    expect(done.error, "the dialog refused the edit").toBeNull();
    expect(done.amount).toBeCloseTo(0.1, 9);
    expect(done.amount2).toBeCloseTo(0.3, 9);
    expect(done.top, "edited, across the top").toBeCloseTo(1, 6);
    expect(done.front, "edited, down the front").toBeCloseTo(3, 6);
  });

  // One Fusion fillet of 1 mm along the block's top front edge and 2 mm along
  // its top left one, which Fusion makes as if each were alone.  The tool
  // makes no such fillet itself, so its Edit shows the second radius too;
  // dropping it would leave that edge sharp.
  test("an imported fillet of two radii edits both", async () => {
    await call("document.new", { discardCurrent: true });
    const block = JSON.parse(probe);
    const set = (mm, start, end) => ({
      type: "adsk::fusion::ConstantRadiusFilletEdgeSet",
      radius: { expression: `${mm} mm`, value: mm / 10 },
      edges: {
        items: [
          {
            type: "adsk::fusion::BRepEdge",
            curve: "Line3D",
            start,
            end,
            mid: start.map((v, k) => (v + end[k]) / 2),
            length: Math.hypot(...start.map((v, k) => v - end[k])),
          },
        ],
      },
    });
    block.timeline[2] = {
      name: "Fillet1",
      entityType: "adsk::fusion::FilletFeature",
      entity: {
        bodies: { items: [{ type: "adsk::fusion::BRepBody", name: "Block" }] },
      },
      // Each round's quarter strip, less the 0.0002535 cm3 both take at the
      // corner.
      volumes: [
        {
          name: "Block",
          volume: 1 - (1 - Math.PI / 4) * (0.02 + 0.04) + 0.0002535,
        },
      ],
      inputs: {
        edgeSets: {
          items: [
            set(1, [0, 0, 0.5], [2, 0, 0.5]),
            set(2, [0, 0, 0.5], [0, 1, 0.5]),
          ],
        },
      },
    };
    const r = await call("document.importFusion", { probe: block });
    expect(r.ok, JSON.stringify(r.error)).toBe(true);
    expect(r.result.ok, r.result.notes.join("\n")).toBe(true);
    const regen = () =>
      page.evaluate(() => {
        const s = window.__store.getState();
        const body = s.items
          .filter((i) => i.name === "Block" && i.visible !== false)
          .at(-1);
        return {
          amount: body?.regenerator?.amount,
          more: body?.regenerator?.more?.map((m) => m.amount),
          failed: !!body?.regenerator?.regenFailed,
          error: s.toolError,
        };
      });
    expect(await regen()).toMatchObject({ amount: 0.1, more: [0.2] });

    await page
      .locator(
        tip("Edit fillet — reopens the creation overlay", { exact: false }),
      )
      .click();
    const overlay = page.locator(".sketch-distance-input-overlay");
    await expect(overlay).toBeVisible();
    const second = overlay.getByLabel(
      "Radius of this fillet's set 2, on 1 edge of its own.",
    );
    await expect(overlay.locator("input").first()).toHaveValue("1");
    await expect(second).toHaveValue("2");
    await second.fill("3");
    await page.locator(tip("Confirm — apply the fillet")).click();
    await expect
      .poll(async () => {
        const now = await regen();
        return !!now.error || Math.abs((now.more?.[0] ?? 0) - 0.3) < 1e-9;
      })
      .toBe(true)
      .catch(() => {});
    const done = await regen();
    expect(done.error, "the dialog refused the edit").toBeNull();
    expect(done.failed).toBe(false);
    expect(done.amount).toBeCloseTo(0.1, 9);
    expect(done.more?.[0]).toBeCloseTo(0.3, 9);
  });

  test("the saved part reopens", async () => {
    const reopened = await importPartPcad(page, pcadFile);
    expect(reopened.solids).toBe(1);
  });
});
