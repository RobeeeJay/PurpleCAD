import { test, expect } from "./fixtures.js";
import { launchApp } from "./launch.js";
import fs from "node:fs";
import { tip } from "./tip.js";

// Chamfer edit lifecycle against the real app: create via the overlay, then
// the Timeline Edit button must reopen the SAME creation overlay — selection
// restored, distance seeded from the committed value — and Confirm must update
// the entry in place (no new timeline step).  The edge selection is seeded into
// the store the way the viewport's Ctrl+click would — picking a WebGL edge by
// raycast isn't addressable from the DOM.
//
// Serial: the edit test builds on the created chamfer.
test.describe.serial("chamfer edit lifecycle", () => {
  let app;
  let page;
  const CUBE_ID = 501;

  test.beforeAll(async () => {
    app = await launchApp();
    page = await app.firstWindow();
    await expect(page.locator(".toolbar")).toBeVisible();
  });

  test.afterAll(async () => {
    await app?.close();
  });

  test("chamfer a cube's top edge via the overlay", async () => {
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
      // A top edge of the bbox-centred cube, as a Ctrl+click would record it.
      s.setSelectedSubGeometry({
        itemId: id,
        edges: [{ ax: -1, ay: 1, az: 1, bx: 1, by: 1, bz: 1 }],
        faces: [],
      });
      s.setChamferSelectMode("chamfer");
    }, CUBE_ID);

    const overlay = page.locator(".sketch-distance-input-overlay");
    await expect(overlay).toBeVisible();
    await overlay.locator("input").first().fill("2");
    await page.locator(tip("Confirm — apply the chamfer")).click();

    // 2 mm / MM_PER_UNIT(10) = 0.2 scene units.
    await expect
      .poll(() =>
        page.evaluate(
          (id) =>
            window.__store.getState().items.find((i) => i.id === id)
              ?.regenerator?.amount ?? null,
          CUBE_ID,
        ),
      )
      .toBeCloseTo(0.2, 5);
  });

  test("Timeline Edit reopens the seeded overlay and updates in place", async () => {
    const entriesBefore = await page.evaluate(
      () => window.__store.getState().history.length,
    );

    await page
      .locator(
        tip("Edit chamfer — reopens the creation overlay", {
          exact: false,
        }),
      )
      .click();

    // The creation overlay opens, seeded with the committed distance, the
    // original edge selection restored and the edit target armed.
    const overlay = page.locator(".sketch-distance-input-overlay");
    await expect(overlay).toBeVisible();
    await expect(overlay.locator("input").first()).toHaveValue("2");
    const armed = await page.evaluate((id) => {
      const s = window.__store.getState();
      const entryIdx = s.history.findIndex(
        (h) => h.id === s.chamferEditTarget?.entryId,
      );
      return {
        edges: s.selectedSubGeometry?.edges?.length ?? 0,
        editArmed: !!s.chamferEditTarget,
        // The timeline must sit on the PREVIOUS step so the pre-chamfer body
        // is what the user re-picks against.
        viewingPrev:
          entryIdx > 0 && s.activeHistoryId === s.history[entryIdx - 1].id,
        itemType: s.items.find((i) => i.id === id)?.type,
      };
    }, CUBE_ID);
    expect(armed.edges).toBeGreaterThan(0);
    expect(armed.editArmed).toBe(true);
    expect(armed.viewingPrev).toBe(true);
    expect(armed.itemType).toBe("cube"); // pre-chamfer state on screen

    // Change the distance and confirm — the entry updates IN PLACE.
    await overlay.locator("input").first().fill("3");
    await page.locator(tip("Confirm — apply the chamfer")).click();

    await expect
      .poll(() =>
        page.evaluate(
          (id) =>
            window.__store.getState().items.find((i) => i.id === id)
              ?.regenerator?.amount ?? null,
          CUBE_ID,
        ),
      )
      .toBeCloseTo(0.3, 5);
    const after = await page.evaluate(() => {
      const s = window.__store.getState();
      return {
        entries: s.history.length,
        editArmed: !!s.chamferEditTarget,
        // Confirm lands back on the edited entry — here the last step, so
        // active is null (restoreToHistory's at-the-tip convention).
        onEntry: s.activeHistoryId === null,
      };
    });
    expect(after.entries).toBe(entriesBefore);
    expect(after.editArmed).toBe(false);
    expect(after.onEntry).toBe(true);
  });

  // A distance too big to build used to fail silently: the live preview
  // swallowed the error and kept showing its last good result, and Confirm
  // re-ran the whole op before a 4-second toast -- on an extruded cog, 30 s
  // of nothing.  The reason must appear on the tool error line (where the
  // emboss / draft dialogs show theirs) as soon as the preview fails, and
  // Confirm on the same values must not run the op again.
  test("a distance too big to build says why on the error line, and Confirm doesn't retry", async ({}, testInfo) => {
    const OTHER = 502;
    const starts = [];
    page.on("console", (m) => {
      if (m.text().includes("[OCC] chamferOrFilletItem start"))
        starts.push(Date.now());
    });
    await page.evaluate((id) => {
      const s = window.__store.getState();
      s.setChamferSelectMode(null);
      s.addItem({
        id,
        name: `Cube ${id}`,
        type: "cube",
        children: [],
        position: { x: 6, y: 0, z: 0 },
        scale: { x: 1, y: 1, z: 1 },
      });
      s.setSelectedSubGeometry({
        itemId: id,
        edges: [{ ax: -1, ay: 1, az: 1, bx: 1, by: 1, bz: 1 }],
        faces: [],
      });
      s.setChamferSelectMode("chamfer");
    }, OTHER);
    const entriesBefore = await page.evaluate(
      () => window.__store.getState().history.length,
    );

    const overlay = page.locator(".sketch-distance-input-overlay");
    await expect(overlay).toBeVisible();
    // The cube is 20 mm across: a 30 mm chamfer can't fit its faces.
    await overlay.locator("input").first().fill("30");
    const errorLine = page.locator(".tool-error-line");
    await expect(errorLine).toBeVisible({ timeout: 30000 });
    await expect(errorLine).toContainText("try a smaller distance");
    // The user-facing text, not Electron's IPC wrapper around it.
    await expect(errorLine).not.toContainText("invoking remote method");
    // Not crammed into the bar itself, not riding up over it, and not hidden
    // behind the status line that normally sits at the bottom.
    await expect(overlay.locator(".tool-error-line")).toHaveCount(0);
    const bar = await overlay.boundingBox();
    const line = await errorLine.boundingBox();
    expect(line.y, "error line overlaps the bar").toBeGreaterThanOrEqual(
      bar.y + bar.height - 0.5,
    );
    await expect(page.locator(".status-line")).toBeHidden();
    const shot = testInfo.outputPath("chamfer-error-line.png");
    await page.screenshot({ path: shot, timeout: 15_000 });
    await testInfo.attach("chamfer-error-line", {
      path: shot,
      contentType: "image/png",
    });

    const runsBefore = starts.length;
    await page.locator(tip("Confirm — apply the chamfer")).click();
    await page.waitForTimeout(1500);
    expect(starts.length, "Confirm re-ran the failed op").toBe(runsBefore);
    await expect(errorLine).toContainText("try a smaller distance");
    expect(
      await page.evaluate(() => window.__store.getState().history.length),
    ).toBe(entriesBefore);

    // Changing the value clears the complaint.
    await overlay.locator("input").first().fill("2");
    await expect(errorLine).toBeHidden();
    await page.evaluate(() =>
      window.__store.getState().setChamferSelectMode(null),
    );
  });

  // Selecting the flat top of an extrude, the dialog says how big a bevel that
  // face could possibly take -- an upper bound from its outline: half the
  // narrower side of a 40 x 8 mm rectangle is 4 mm.
  test("the top of an extrude shows the largest bevel it could take", async ({}, testInfo) => {
    const SKETCH = 503;
    const res = await page.evaluate(async (id) => {
      const s = window.__store.getState();
      s.addItem({
        id,
        type: "sketch",
        name: "Bar sketch",
        children: [],
        parentId: null,
        position: { x: 0, y: 0, z: 6 },
        rotation: { x: -Math.PI / 2, y: 0, z: 0 },
        scale: { x: 1, y: 1, z: 1 },
        shapes: [
          { type: "line", x1: 0, y1: 0, x2: 4, y2: 0 },
          { type: "line", x1: 4, y1: 0, x2: 4, y2: 0.8 },
          { type: "line", x1: 4, y1: 0.8, x2: 0, y2: 0.8 },
          { type: "line", x1: 0, y1: 0.8, x2: 0, y2: 0 },
        ],
        constraints: [0, 1, 2, 3].map((k) => ({
          type: "coincident",
          shapeAIdx: k,
          pointA: "end",
          shapeBIdx: (k + 1) % 4,
          pointB: "start",
        })),
      });
      return window.__api.call("feature.extrude", { sketchId: id, depth: 5 });
    }, SKETCH);
    expect(res.ok, JSON.stringify(res.error)).toBe(true);
    await page.evaluate((id) => {
      const s = window.__store.getState();
      s.setSelectedSubGeometry({
        itemId: id,
        edges: [],
        faces: [{ nx: 0, ny: 0, nz: 1 }],
      });
      s.setChamferSelectMode("fillet");
    }, res.result.id);
    const hint = page.locator(".sketch-placement-hint");
    await expect(hint).toContainText("This face takes at most 4.00 mm");
    const overlay = page.locator(".sketch-distance-input-overlay");
    await overlay.locator("input").first().fill("5");
    await expect(hint).toContainText(
      "5 mm won't fit this face — at most 4.00 mm",
    );
    const shot = testInfo.outputPath("chamfer-limit-hint.png");
    await page.screenshot({ path: shot, timeout: 15_000 });
    await testInfo.attach("chamfer-limit-hint", {
      path: shot,
      contentType: "image/png",
    });
    await page.evaluate(() =>
      window.__store.getState().setChamferSelectMode(null),
    );
  });

  // A full round has no distance: the radius is half the picked faces'
  // width, so the dialog hides the field, and the step it commits (and the
  // Timeline Edit that reopens it) carries the choice.
  test("Full round rounds a wall's top off, and Edit reopens it ticked", async () => {
    const res = await page.evaluate(async () => {
      const s = window.__store.getState();
      // The next free id: the tests before this one have taken some.
      const id = Math.max(0, ...s.items.map((i) => i.id)) + 1;
      s.addItem({
        id,
        type: "sketch",
        name: "Ring sketch",
        children: [],
        parentId: null,
        position: { x: 3, y: 0, z: -3 },
        rotation: { x: -Math.PI / 2, y: 0, z: 0 },
        scale: { x: 1, y: 1, z: 1 },
        shapes: [
          { type: "circle", cx: 0, cy: 0, r: 0.9 },
          { type: "circle", cx: 0, cy: 0, r: 0.7 },
        ],
        constraints: [],
      });
      const r = await window.__api.call("feature.extrude", {
        sketchId: id,
        depth: 10,
      });
      return { ...r, volume: r.result?.volumeMm3 };
    });
    expect(res.ok, JSON.stringify(res.error)).toBe(true);
    const ringId = res.result.id;
    await page.evaluate((id) => {
      const s = window.__store.getState();
      s.setSelectedSubGeometry({
        itemId: id,
        edges: [],
        faces: [{ nx: 0, ny: 0, nz: 1 }],
      });
      s.setChamferSelectMode("fillet");
    }, ringId);
    const overlay = page.locator(".sketch-distance-input-overlay");
    await overlay.getByLabel("Full round").check();
    await expect(overlay.getByText("Distance (mm):")).toHaveCount(0);
    await expect(page.locator(".sketch-placement-hint")).toContainText(
      "half the faces' width",
    );
    await page.locator(tip("Confirm — apply the fillet")).click();

    await expect
      .poll(() =>
        page.evaluate(
          (id) =>
            window.__store.getState().items.find((i) => i.id === id)
              ?.regenerator?.fullRound ?? null,
          ringId,
        ),
      )
      .toBe(true);
    // A 2 mm wall 8 mm out loses r^2 (2 - pi/2) per mm round it: 21.57 mm3.
    // Measured off the mesh, so loosely.
    const after = await page.evaluate(async (id) => {
      const r = await window.__api.call("body.list", {});
      return r.result.bodies.find((b) => b.id === id)?.volumeMm3;
    }, ringId);
    const lost = res.volume - after;
    expect(lost, `lost ${lost} mm3 of ${res.volume}`).toBeGreaterThan(18);
    expect(lost, `lost ${lost} mm3 of ${res.volume}`).toBeLessThan(25);
    const label = await page.evaluate(
      () => window.__store.getState().history.at(-1).label,
    );
    expect(label).toBe("Rounded off");

    await page
      .locator(tip("Edit fillet — reopens the creation overlay", { exact: false }))
      .last()
      .click();
    await expect(overlay.getByLabel("Full round")).toBeChecked();
    await overlay.getByRole("button", { name: "Cancel" }).click();
  });
});

// A body built by a union is rebuilt from its inputs as they were at its own
// step.  In the Pi 3 case "Filleted Cut 14" comes AFTER "Base" (the union that
// consumed Cut 14), so Base is drawn with sharp corners -- yet every op on
// Base rebuilt it with Cut 14's 2 mm fillet, and a 1 mm fillet on Base's
// corner ran 1 mm on the skirt and 2 mm above it.  Recalculated in the app, the
// last step's fillet must be the same 1 mm the whole height of the corner.
// Loads the Pi 3 fixture and recalculates it, returning once a pass has been
// SEEN to start and has then finished.  The fixture's caches match the default
// resolution, so loading starts no recalc and the click is the first import of
// the orchestrator chunk.  The tests used to wait a fixed 500 ms and then poll
// for idle; when the pass had not started by then the poll passed at once and
// they measured the fixture's STORED meshes -- a fillet reaching 0.2 up part of
// the corner and a Base of 47379.0 mm3, the exact numbers both tests failed
// with, intermittently, in full container runs.
async function loadAndRecalculate(page) {
  const doc = JSON.parse(
    fs.readFileSync("test-files/pi3-base-fillet.pcad", "utf8"),
  );
  await page.evaluate((d) => window.__store.getState().loadDocument(d), doc);
  await expect.poll(() => storeIdle(page), { timeout: 120000 }).toBe(true);
  await page.evaluate(() => {
    window.__recalcStartMs = null;
    const armed = performance.now();
    const stop = window.__store.subscribe((s) => {
      if (s.regenProgress == null) return;
      window.__recalcStartMs = performance.now() - armed;
      stop();
    });
  });
  await page.locator(tip("Recalculate every step from the beginning")).click();
  await expect
    .poll(() => page.evaluate(() => window.__recalcStartMs), {
      timeout: 60000,
      message: "Recalculate never started a pass",
    })
    .not.toBeNull();
  const startMs = await page.evaluate(() => window.__recalcStartMs);
  console.log(
    `pi3 recalculation started ${Math.round(startMs)} ms after the click`,
  );
  await expect.poll(() => storeIdle(page), { timeout: 240000 }).toBe(true);
}

const storeIdle = (page) =>
  page.evaluate(() => {
    const s = window.__store.getState();
    return s.pendingOperations === 0 && s.regenProgress == null;
  });

test.describe("a fillet on a union after a later step changed one of its inputs", () => {
  test("runs the whole corner at the size asked for", async () => {
    test.setTimeout(300000);
    const app = await launchApp();
    try {
      const page = await app.firstWindow();
      await expect(page.locator(".toolbar")).toBeVisible();
      await loadAndRecalculate(page);
      // How far the rounding reaches in from Base's +x +z corner, per height.
      const r = await page.evaluate(() => {
        const it = window.__store.getState().items.find((i) => i.id === 15);
        const P = it.geometryData.positions;
        const hi = [-1e9, -1e9, -1e9];
        for (let i = 0; i < P.length; i += 3)
          for (let k = 0; k < 3; k++) hi[k] = Math.max(hi[k], P[i + k]);
        const reach = {};
        for (let i = 0; i < P.length; i += 3) {
          const dx = hi[0] - P[i];
          const dz = hi[2] - P[i + 2];
          if (dx < 0.25 && dz < 0.25) {
            const y = P[i + 1].toFixed(3);
            reach[y] = Math.max(reach[y] ?? 0, dx, dz);
          }
        }
        // Volumes in mm3 of Base at its own step and after the fillet.
        const vol = (g) => {
          const Q = g.positions;
          const I = g.indices;
          let v = 0;
          for (let t = 0; t < I.length; t += 3) {
            const [a, b, c] = [I[t] * 3, I[t + 1] * 3, I[t + 2] * 3];
            v +=
              Q[a] * (Q[b + 1] * Q[c + 2] - Q[b + 2] * Q[c + 1]) -
              Q[a + 1] * (Q[b] * Q[c + 2] - Q[b + 2] * Q[c]) +
              Q[a + 2] * (Q[b] * Q[c + 1] - Q[b + 1] * Q[c]);
          }
          return (v / 6) * 1000;
        };
        const made = window.__store
          .getState()
          .history.find(
            (e) =>
              e.instruction.type === "create" && e.instruction.item.id === 15,
          ).instruction.item;
        return {
          failed: !!it.regenerator.regenFailed,
          reach,
          before: vol(made.geometryData),
          after: vol(it.geometryData),
        };
      });
      expect(r.failed, "Base's fillet step rebuilt").toBe(false);
      for (const [y, d] of Object.entries(r.reach))
        expect(
          d,
          `rounding at height ${y}: ${JSON.stringify(r.reach)} (1 mm = 0.1)`,
        ).toBeCloseTo(0.1, 3);
      // A fillet on an outside corner only removes material -- about 4 mm3
      // here.  Cut 14's port once came back filled in (the rebuilt input took
      // a stale profile in the Electron bridge), and Base GREW by 90 mm3.
      const removed = r.before - r.after;
      expect(
        removed,
        `Base ${r.before.toFixed(1)} mm3 -> ${r.after.toFixed(1)} mm3 after the fillet`,
      ).toBeGreaterThan(0);
      expect(removed, "removed by a 1 mm fillet up one corner").toBeLessThan(
        10,
      );
    } finally {
      await app.close();
    }
  });

  // OCC fillets Base's last vertical corner into a closed, sound solid whose
  // new faces fail BRepCheck as unorientable -- at every radius, while a
  // chamfer there and a fillet on any other corner pass.  ShapeFix repairs
  // the flags; without the repair the fillet was refused as "doesn't fit".
  test("a fillet on the corner OCC leaves misflagged is repaired, not refused", async () => {
    test.setTimeout(300000);
    const app = await launchApp();
    try {
      const page = await app.firstWindow();
      await expect(page.locator(".toolbar")).toBeVisible();
      // The fixture's stored meshes predate the union fix: rebuild them first.
      await loadAndRecalculate(page);
      const idle = () => storeIdle(page);
      const volume = () =>
        page.evaluate(() => {
          const g = window.__store
            .getState()
            .items.find((i) => i.id === 15).geometryData;
          const Q = g.positions;
          const I = g.indices;
          let v = 0;
          for (let t = 0; t < I.length; t += 3) {
            const [a, b, c] = [I[t] * 3, I[t + 1] * 3, I[t + 2] * 3];
            v +=
              Q[a] * (Q[b + 1] * Q[c + 2] - Q[b + 2] * Q[c + 1]) -
              Q[a + 1] * (Q[b] * Q[c + 2] - Q[b + 2] * Q[c]) +
              Q[a + 2] * (Q[b] * Q[c + 1] - Q[b + 1] * Q[c]);
          }
          return (v / 6) * 1000;
        });
      const before = await volume();
      const steps = await page.evaluate(
        () => window.__store.getState().history.length,
      );
      // Base's +x -z corner, in the frame of Base as drawn after its first
      // fillet (bbox-centred: 1.95 tall), as a click on it records it.
      await page.evaluate(() => {
        const s = window.__store.getState();
        s.setSelectedSubGeometry({
          itemId: 15,
          edges: [
            { ax: 5.4, ay: -0.975, az: -5.536, bx: 5.4, by: 0.975, bz: -5.536 },
          ],
          faces: [],
        });
        s.setChamferSelectMode("fillet");
      });
      await page
        .locator(tip(/Size of the chamfer or fillet/))
        .last()
        .fill("1");
      await expect
        .poll(() => page.evaluate(() => window.__store.getState().toolError), {
          timeout: 60000,
        })
        .toBeNull();
      await expect(page.locator(tip("Confirm — apply the fillet"))).toBeEnabled(
        {
          timeout: 60000,
        },
      );
      await page.locator(tip("Confirm — apply the fillet")).click();
      await expect
        .poll(
          () => page.evaluate(() => window.__store.getState().history.length),
          { timeout: 60000 },
        )
        .toBe(steps + 1);
      await expect.poll(idle, { timeout: 120000 }).toBe(true);
      const after = await volume();
      expect(
        before - after,
        `Base ${before.toFixed(1)} mm3 -> ${after.toFixed(1)} mm3`,
      ).toBeGreaterThan(0);
      expect(before - after, "a 1 mm fillet up one more corner").toBeLessThan(
        10,
      );
    } finally {
      await app.close();
    }
  });
});
