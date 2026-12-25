import { test, expect } from "./fixtures.js";
import { launchApp } from "./launch.js";
import fs from "node:fs";
import { tip } from "./tip.js";

// "To…" in the extrude dialog: click a face and the distance is set so the
// extrusion reaches it.  Driven with real clicks, alongside "Start from…",
// which shares its face pick.
let app;
let page;

test.beforeAll(async () => {
  app = await launchApp();
  page = await app.firstWindow();
  await expect(page.locator(".toolbar")).toBeVisible();
});

test.afterAll(async () => {
  await app?.close();
});

const project = (x, y, z) =>
  page.evaluate(
    ([x, y, z]) =>
      window.__store.getState()._cameraControls.worldToScreen(x, y, z),
    [x, y, z],
  );
// Where a world point is on screen once the camera has stopped moving (Reset
// view tweens it); a point projected mid-tween is where the face WAS.
const screen = async (x, y, z) => {
  let prev = await project(x, y, z);
  for (let i = 0; i < 50; i++) {
    await page.waitForTimeout(100);
    const cur = await project(x, y, z);
    if (Math.abs(cur.x - prev.x) < 0.5 && Math.abs(cur.y - prev.y) < 0.5)
      return cur;
    prev = cur;
  }
  throw new Error(`the camera never settled: ${JSON.stringify(prev)}`);
};

// Click a viewport point, first checking it is the 3D canvas under it: a
// click that lands off-screen, behind the camera, or on a panel does nothing,
// and the test would only time out later with no clue why.
const clickView = async (p, what) => {
  const under = await page.evaluate(({ x, y }) => {
    const el = document.elementFromPoint(x, y);
    return {
      tag: el?.tagName ?? null,
      cls: el?.className?.baseVal ?? el?.className ?? null,
      mode: window.__store.getState().extrudeSelectMode,
      size: [window.innerWidth, window.innerHeight],
    };
  }, p);
  expect(
    under.tag,
    `${what} at ${JSON.stringify(p)}: ${JSON.stringify(under)}`,
  ).toBe("CANVAS");
  await page.mouse.click(p.x, p.y);
};

test("To… sets the distance so the extrusion reaches the clicked face", async () => {
  // A circle on the ground, and beside it a 20 mm cube standing 5 mm up:
  // its top face is 25 mm above the ground (y = 2.5 internally).
  await page.evaluate(() =>
    window.__api.call("document.new", { discardCurrent: true }),
  );
  const sketch = await page.evaluate(() =>
    window.__api.call("sketch.create", {
      plane: "XY",
      shapes: [{ type: "circle", cx: 0, cy: 0, r: 5 }],
    }),
  );
  expect(sketch.ok, JSON.stringify(sketch.error)).toBe(true);
  await page.evaluate(() => {
    window.__store.getState().addItem({
      id: 500,
      name: "Target",
      type: "cube",
      children: [],
      position: { x: 3, y: 1.5, z: 0 },
      rotation: { x: 0, y: 0, z: 0 },
      scale: { x: 1, y: 1, z: 1 },
    });
    window.__store.getState().selectItem(null);
  });
  // Frame the whole scene.  The new document's camera reset frames whatever
  // exists when it runs: on a slow machine that was the 10 mm circle alone,
  // close enough that the cube's top sat BEHIND the camera and the click on
  // it landed nowhere (found by clickView's check, on a full container run).
  await page.locator(tip("Reset view")).click();
  await page.evaluate(() =>
    window.__store.getState().setExtrudeSelectMode("profile"),
  );
  await page.waitForTimeout(600); // region fills materialise
  let p = await screen(0, 0, 0);
  await clickView(p, "the circle");
  const overlay = page.locator(".sketch-distance-input-overlay");
  await expect(overlay).toBeVisible({ timeout: 5000 });
  const offset = page.locator("#extrude-offset");
  const distance = page.locator("#extrude-distance");

  // Start from the cube's top face: the offset reads 25 mm.
  await page.locator(tip("Start from…", { exact: false })).click();
  p = await screen(3, 2.5, 0);
  await clickView(p, "the cube's top (Start from)");
  await expect(offset).toHaveValue("25.00");

  // Reaching the face the extrude starts from is no distance at all.
  await page.locator(tip("To… — click a face", { exact: false })).click();
  await clickView(p, "the cube's top (To, on the start face)");
  await expect
    .poll(() => page.evaluate(() => window.__store.getState().notification))
    .toMatch(/where the extrude starts/);

  // A fresh extrude from the ground (Start from also fuses into the solid it
  // picked, which this check is not about): To… the cube's top face reads
  // exactly 25 mm.
  await page.keyboard.press("Escape");
  await expect(overlay).toBeHidden();
  await page.evaluate(() =>
    window.__store.getState().setExtrudeSelectMode("profile"),
  );
  await page.waitForTimeout(600);
  const centre = await screen(0, 0, 0);
  await clickView(centre, "the circle again");
  await expect(overlay).toBeVisible({ timeout: 5000 });
  await page.locator(tip("To… — click a face", { exact: false })).click();
  p = await screen(3, 2.5, 0);
  await clickView(p, "the cube's top (To)");
  await expect(distance).toHaveValue("25");

  await distance.press("Enter");
  await expect
    .poll(
      () =>
        page.evaluate(
          () =>
            window.__store.getState().items.find((i) => i.type === "extrude")
              ?.depth ?? null,
        ),
      { timeout: 30000 },
    )
    .not.toBeNull();
  const depth = await page.evaluate(
    () =>
      window.__store.getState().items.find((i) => i.type === "extrude").depth,
  );
  expect(Number(depth)).toBe(25);
});

// A sketch placed on a body keeps cutting into it after a cut has consumed
// that body.  Sketch 16 sits on the Pi 3 case's Lid; Cut 19 drilled two holes
// from it, which hid the Lid and made Cut 19 in its place.  A second cut from
// the sketch -- the counterbore ring round a hole, 1 mm deep -- found its host
// hidden and was folded away without a word.  It must cut into Cut 19.
test("a second cut from a sketch goes into the body the first cut made", async () => {
  test.setTimeout(240000);
  const doc = JSON.parse(
    fs.readFileSync("test-files/pi3-lid-counterbore.pcad", "utf8"),
  );
  await page.evaluate((d) => window.__store.getState().loadDocument(d), doc);
  const idle = () =>
    page.evaluate(() => {
      const s = window.__store.getState();
      return s.pendingOperations === 0 && s.regenProgress == null;
    });
  await expect.poll(idle, { timeout: 120000 }).toBe(true);
  const volume = (id) =>
    page.evaluate((id) => {
      const g = window.__store
        .getState()
        .items.find((i) => i.id === id).geometryData;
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
    }, id);
  const before = await volume(19);
  await page.locator(tip("Reset view")).click();
  await page.evaluate(() =>
    window.__store.getState().setExtrudeSelectMode("profile"),
  );
  await page.waitForTimeout(600);
  // The ring between the 1.5 and 3.3 mm circles round the first hole, on
  // Sketch 16: sketch (x, y) is world (pos.x + x, pos.y, pos.z - y).
  const ring = await page.evaluate(() => {
    const s = window.__store.getState().items.find((i) => i.id === 16);
    const c = s.shapes[10];
    return {
      x: s.position.x + c.cx + 0.24,
      y: s.position.y,
      z: s.position.z - c.cy,
    };
  });
  await clickView(await screen(ring.x, ring.y, ring.z), "the counterbore ring");
  await expect(page.locator(".sketch-distance-input-overlay")).toBeVisible({
    timeout: 5000,
  });
  if (
    !(await page.evaluate(
      () => window.__store.getState().extrudeDepthInput?.cut,
    ))
  )
    await page
      .locator(
        tip("Cut — subtract this solid from the target instead of adding it"),
      )
      .click();
  await page.locator("#extrude-distance").fill("-1");
  await page
    .locator(tip("Confirm — create the extrude at this distance"))
    .click();
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const s = window.__store.getState();
          const i = s.history[s.history.length - 1].instruction;
          // The prism is the cut's other input.
          return i.type === "create"
            ? !!i.item.regenerator?.inputIds?.includes(19)
            : false;
        }),
      { timeout: 60000 },
    )
    .toBe(true);
  await expect.poll(idle, { timeout: 60000 }).toBe(true);
  const cut = await page.evaluate(() => {
    const s = window.__store.getState();
    return s.history[s.history.length - 1].instruction.item.id;
  });
  const after = await volume(cut);
  // One 1 mm deep ring: pi * (3.3^2 - 1.5^2) mm2 * 1 mm = 27 mm3.
  expect(
    before - after,
    `Cut 19 ${before.toFixed(1)} mm3 -> ${after.toFixed(1)} mm3`,
  ).toBeGreaterThan(20);
  expect(before - after).toBeLessThan(35);
});

// Combine joins every visible body the new extrusion meets, wherever its
// sketch was placed.  It used to join only the body the sketch was ON: Sketch
// 2 sits on the imported Pi board (hidden, and not in this fixture), so a
// frame extruded from it 20 mm up into Base stood alone (Extrude 22 in the
// Pi 3 case).
async function extrudePlate(hidden) {
  const doc = JSON.parse(
    fs.readFileSync("test-files/pi3-lid-counterbore.pcad", "utf8"),
  );
  await page.evaluate((d) => window.__store.getState().loadDocument(d), doc);
  const idle = () =>
    page.evaluate(() => {
      const s = window.__store.getState();
      return s.pendingOperations === 0 && s.regenProgress == null;
    });
  await expect.poll(idle, { timeout: 120000 }).toBe(true);
  await page.evaluate((ids) => {
    for (const id of ids) window.__store.getState().toggleItemVisibility(id);
    window.__store.setState({ notification: null });
  }, hidden);
  const steps = await page.evaluate(
    () => window.__store.getState().history.length,
  );
  await page.locator(tip("Reset view")).click();
  await page.evaluate(() =>
    window.__store.getState().setExtrudeSelectMode("profile"),
  );
  await page.waitForTimeout(600);
  // Inside Sketch 2's outer rectangle, on the -y side: sketch (x, y) is world
  // (pos.x + x, pos.y, pos.z + y).
  const at = await page.evaluate(() => {
    const s = window.__store.getState().items.find((i) => i.id === 2);
    return { x: s.position.x - 1.88, y: s.position.y, z: s.position.z - 7.7 };
  });
  await clickView(await screen(at.x, at.y, at.z), "Sketch 2's plate");
  await expect(page.locator(".sketch-distance-input-overlay")).toBeVisible({
    timeout: 5000,
  });
  expect(
    await page.evaluate(() => window.__store.getState().extrudeDepthInput?.cut),
    "an add, not a cut",
  ).toBeFalsy();
  await page.locator("#extrude-distance").fill("-20");
  await page
    .locator(tip("Confirm — create the extrude at this distance"))
    .click();
  await expect
    .poll(() => page.evaluate(() => window.__store.getState().history.length), {
      timeout: 60000,
    })
    .toBe(steps + 1);
  await expect.poll(idle, { timeout: 60000 }).toBe(true);
  return page.evaluate(() => {
    const s = window.__store.getState();
    const i = s.history[s.history.length - 1].instruction;
    const g = i.item?.geometryData;
    let v = 0;
    for (let t = 0; t < (g?.indices.length ?? 0); t += 3) {
      const [a, b, c] = [0, 1, 2].map((k) => g.indices[t + k] * 3);
      const Q = g.positions;
      v +=
        Q[a] * (Q[b + 1] * Q[c + 2] - Q[b + 2] * Q[c + 1]) -
        Q[a + 1] * (Q[b] * Q[c + 2] - Q[b + 2] * Q[c]) +
        Q[a + 2] * (Q[b] * Q[c + 1] - Q[b + 1] * Q[c]);
    }
    return {
      kind: i.item?.regenerator?.kind ?? i.type,
      inputs: i.item?.regenerator?.inputIds ?? [],
      volume: v / 6,
      shown: s.items
        .filter((x) => x.type !== "sketch" && x.visible !== false)
        .map((x) => x.id),
      note: s.notification,
    };
  });
}

test("an extrusion combines with the visible body it runs into", async () => {
  test.setTimeout(240000);
  // Without Extrude 18, which the next test is about.
  const made = await extrudePlate([18]);
  expect(made.kind, "fused into Base").toBe("extrudeUnion");
  // Base, and not the lid (19) it doesn't touch.
  expect(made.inputs).toEqual([15]);
  // The plate's 203.19 and Base's 34.62: they touch and share nothing.
  expect(made.volume).toBeGreaterThan(237);
  expect(made.volume).toBeLessThan(239);
});

// Extrude 18 is a frame that meets Base only along the edges of its rim, and
// OCC's fuse of the plate, Base and the frame comes back with nothing in it,
// without an error.  The app took that for a result: Base and the frame were
// used up and an empty body took their place, which this file's test passed,
// having only looked at the recipe.
test("an extrusion OCC can't join leaves the bodies it met alone", async () => {
  test.setTimeout(240000);
  const made = await extrudePlate([]);
  expect(made.kind, "added on its own").toBe("createGroup");
  expect(made.shown).toEqual(expect.arrayContaining([15, 18, 19]));
  expect(made.note).toContain("couldn't be merged");
});

// A click on a body's flat face extrudes that face, read from the body's
// exact shape: a plate's bored top extrudes as a bored slab, the bore an exact
// circle.  It used to take the convex hull of the face's mesh vertices, which
// filled the bore.
test("a clicked face extrudes as itself, bore and all", async () => {
  await page.evaluate(() =>
    window.__api.call("document.new", { discardCurrent: true }),
  );
  // A 40 mm square plate, 10 mm thick, its top 5 mm up (world y = 0.5),
  // bored through by a 5 mm radius cylinder.  The Extrude tool picks faces of
  // bodies other than extrusions, so the plate is a Boolean of primitives.
  const plate = await page.evaluate(async () => {
    const s = window.__store.getState();
    const base = { children: [], rotation: { x: 0, y: 0, z: 0 } };
    s.addItem({
      ...base,
      id: 600,
      name: "Plate",
      type: "cube",
      position: { x: 0, y: 0, z: 0 },
      scale: { x: 2, y: 0.5, z: 2 },
    });
    s.addItem({
      ...base,
      id: 601,
      name: "Bore",
      type: "cylinder",
      position: { x: 0, y: 0, z: 0 },
      scale: { x: 0.5, y: 1, z: 0.5 },
    });
    return window.__api.call("feature.boolean", {
      operation: "difference",
      target: 600,
      tools: [601],
    });
  });
  expect(plate.ok, JSON.stringify(plate.error)).toBe(true);
  await page.evaluate(() => window.__store.getState().selectItem(null));
  await page.locator(tip("Reset view")).click();
  await page.evaluate(() =>
    window.__store.getState().setExtrudeSelectMode("profile"),
  );
  // A face whose outline can't be read is refused with a notification and
  // adds no profile, and Confirm then makes nothing: record what the tool
  // says, so that failure names itself instead of timing out on a missing
  // body.  (The plate's stretch once made its flat top read as not flat.)
  await page.evaluate(() => {
    window.__faceNotes = [];
    window.__store.subscribe((s, prev) => {
      if (s.notification && s.notification !== prev.notification)
        window.__faceNotes.push(s.notification);
    });
  });
  await clickView(
    await screen(1.5, 0.5, 1.5),
    "the plate's top, beside the bore",
  );
  const overlay = page.locator(".sketch-distance-input-overlay");
  await expect(overlay).toBeVisible({ timeout: 5000 });
  await page.locator("#extrude-distance").fill("5");
  // Confirm at once, as a quick user would, while the face's outline may
  // still be on its way back from the OCC worker: Confirm waits for it.  It
  // used to find no profile yet and do nothing, leaving the bar open.
  await page
    .locator(tip("Confirm — create the extrude at this distance"))
    .click();
  // Combine fuses the slab into the plate: one body, the slab's profile the
  // face's own -- one hole, an exact 5 mm circle -- and the volume of the
  // bored square 15 mm deep (the hull's slab would add 393 mm3 more).
  const body = () =>
    page.evaluate(() => {
      const it = window.__store
        .getState()
        .items.find((i) => i.regenerator?.kind === "extrudeUnion");
      if (!it?.geometryData)
        return window.__faceNotes.length ? { notes: window.__faceNotes } : null;
      const p = it.regenerator.extrudeDefs[0].profile;
      const Q = it.geometryData.positions;
      const I = it.geometryData.indices;
      let v = 0;
      for (let t = 0; t < I.length; t += 3) {
        const [a, b, c] = [I[t] * 3, I[t + 1] * 3, I[t + 2] * 3];
        v +=
          Q[a] * (Q[b + 1] * Q[c + 2] - Q[b + 2] * Q[c + 1]) -
          Q[a + 1] * (Q[b] * Q[c + 2] - Q[b + 2] * Q[c]) +
          Q[a + 2] * (Q[b] * Q[c + 1] - Q[b + 1] * Q[c]);
      }
      return {
        holes: p.holes.length,
        bore: p.curves2D?.holes?.[0]?.[0]?.type ?? null,
        r: p.curves2D?.holes?.[0]?.[0]?.r ?? null,
        mm3: Math.abs(v / 6) * 1000,
      };
    });
  await expect.poll(body, { timeout: 30000 }).not.toBeNull();
  const got = await body();
  expect({ notes: got.notes, holes: got.holes, bore: got.bore }).toEqual({
    notes: undefined,
    holes: 1,
    bore: "arc",
  });
  expect(got.r).toBeCloseTo(0.5, 6);
  // The mesh's bore is a polygon inside the circle, so it reads a little
  // over: about 16 mm3 at the default 0.05 mm Resolution *(est: from the
  // chords' sagitta)*, against the hull's 393.
  const exact = (1600 - 25 * Math.PI) * 15;
  expect(got.mm3 - exact, `volume ${got.mm3} mm3`).toBeGreaterThan(-1);
  expect(got.mm3 - exact, `volume ${got.mm3} mm3`).toBeLessThan(150);
});
