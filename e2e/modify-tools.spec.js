import { test, expect } from "./fixtures.js";
import { launchApp } from "./launch.js";
import fs from "node:fs";
import * as THREE from "three";
import { tip } from "./tip.js";

// The remaining modify tools driven end-to-end through their REAL dialogs:
// Boolean (union via BooleanDialog), Shell, Hole, Draft, and Split.  Picks
// are seeded through the store (raycast picking isn't DOM-addressable), but
// the dialog UI, Confirm wiring, OCC round-trip, and timeline entry are all
// the real thing.

let app;
let page;

const addCube = (id, x = 0) =>
  page.evaluate(
    ({ id, x }) => {
      window.__store.getState().addItem({
        id,
        name: `Cube ${id}`,
        type: "cube",
        children: [],
        position: { x, y: 1, z: 0 },
        rotation: { x: 0, y: 0, z: 0 },
        scale: { x: 1, y: 1, z: 1 },
      });
    },
    { id, x },
  );

const item = (id) =>
  page.evaluate((id) => {
    const it = window.__store.getState().items.find((i) => i.id === id);
    return it
      ? {
          type: it.type,
          kind: it.regenerator?.kind ?? null,
          tris: it.geometryData ? it.geometryData.indices.length / 3 : 0,
        }
      : null;
  }, id);

test.describe.serial("modify tools through their dialogs", () => {
  test.beforeAll(async () => {
    app = await launchApp();
    page = await app.firstWindow();
    await expect(page.locator(".toolbar")).toBeVisible();
  });

  test.afterAll(async () => {
    await app?.close();
  });

  test("boolean union fuses two cubes via the dialog", async () => {
    await addCube(1, 0);
    await addCube(2, 1.5);
    const entriesBefore = await page.evaluate(
      () => window.__store.getState().history.length,
    );
    await page.evaluate(() => {
      const s = window.__store.getState();
      s.startBooleanTool("union");
      window.__store.setState({ selectedIds: [1, 2] });
    });
    await expect(page.locator(".sketch-distance-input-overlay")).toBeVisible();
    await page.locator(tip("Apply Union")).click();
    // The union consumes both inputs into a NEW csg item.
    await expect
      .poll(
        () =>
          page.evaluate(
            () =>
              window.__store
                .getState()
                .items.find((i) => i.regenerator?.kind === "boolean")?.id ??
              null,
          ),
        { timeout: 30000 },
      )
      .not.toBe(null);
    const after = await page.evaluate(() => {
      const s = window.__store.getState();
      return {
        solids: s.items.filter((i) => i.type === "csg").length,
        entries: s.history.length,
        toolOpen: !!s.booleanTool,
      };
    });
    expect(after.solids).toBe(1); // inputs consumed into one body
    expect(after.entries).toBeGreaterThan(entriesBefore);
    expect(after.toolOpen).toBe(false);
  });

  test("shell hollows a cube via the dialog", async () => {
    await addCube(11);
    await page.evaluate(() =>
      window.__store.getState().setShellTarget({ itemId: 11 }),
    );
    const overlay = page.locator(".sketch-distance-input-overlay");
    await expect(overlay).toBeVisible();
    await overlay.locator("input").first().fill("2");
    await page.locator(tip("Apply the shell")).click();
    await expect.poll(() => item(11).then((i) => i.kind)).toBe("shell");
    expect((await item(11)).tris).toBeGreaterThan(12);
  });

  test("shell leaves a clicked face open, and its Edit reopens with it", async () => {
    await addCube(15, 0);
    await page.evaluate(() =>
      window.__store.setState({
        items: window.__store
          .getState()
          .items.map((i) =>
            i.id === 15 ? { ...i, position: { x: 0, y: 1, z: -4 } } : i,
          ),
      }),
    );
    await page.locator(".home-button").click();
    await page.waitForTimeout(600);
    await page.evaluate(() =>
      window.__store.getState().setShellTarget({ itemId: 15 }),
    );
    const overlay = page.locator(".sketch-distance-input-overlay");
    await overlay.locator("input").first().fill("2");
    await overlay.locator(".shell-pick-faces").click();
    // The top face's centre, (0, 2, -4) in the world, on screen.
    const at = await page.evaluate(() => {
      const { cam } = window.__store
        .getState()
        ._cameraControls.getOrbitIndicator();
      cam.updateMatrixWorld();
      const p = new cam.position.constructor(0, 2, -4).project(cam);
      const r = document
        .querySelector(".viewport canvas")
        .getBoundingClientRect();
      return {
        x: r.left + ((p.x + 1) / 2) * r.width,
        y: r.top + ((1 - p.y) / 2) * r.height,
      };
    });
    // While picking, the selection widget is locked to faces.
    const faceBtn = page.locator(
      '.selection-widget-btn[data-tooltip^="Select faces"]',
    );
    await expect(faceBtn).toHaveClass(/active/);
    await expect(faceBtn).toBeDisabled();
    await expect(
      page.locator('.selection-widget-btn[data-tooltip^="Select objects"]'),
    ).not.toHaveClass(/active/);

    // Another body's face can't be picked: cube 11's top, at (0, 2, 0).
    const onScreen = (x, y, z) =>
      page.evaluate(
        ([x, y, z]) => {
          const { cam } = window.__store
            .getState()
            ._cameraControls.getOrbitIndicator();
          cam.updateMatrixWorld();
          const p = new cam.position.constructor(x, y, z).project(cam);
          const r = document
            .querySelector(".viewport canvas")
            .getBoundingClientRect();
          return {
            x: r.left + ((p.x + 1) / 2) * r.width,
            y: r.top + ((1 - p.y) / 2) * r.height,
          };
        },
        [x, y, z],
      );
    const other = await onScreen(0, 2, 0);
    await page.mouse.click(other.x, other.y);
    expect(
      await page.evaluate(
        () => window.__store.getState().shellTarget.openFaces.length,
      ),
      "a click on another body picked one of its faces",
    ).toBe(0);

    await page.mouse.click(at.x, at.y);
    const picked = await page.evaluate(
      () => window.__store.getState().shellTarget.openFaces,
    );
    expect(picked.length, JSON.stringify(picked)).toBe(1);
    expect(picked[0].ny, "the picked face faces up").toBeGreaterThan(0.99);
    await expect(overlay.locator(".shell-pick-faces")).toHaveText(
      "Open faces (1)",
    );

    // Turning the pick off gives the user's own selection kinds back.
    await overlay.locator(".shell-pick-faces").click();
    await expect(faceBtn).toBeEnabled();

    await page.locator(tip("Apply the shell")).click();
    await expect.poll(() => item(15).then((i) => i.kind)).toBe("shell");
    const committed = await page.evaluate(() => {
      const s = window.__store.getState();
      const it = s.items.find((i) => i.id === 15);
      const entry = s.history.findLast((h) => h.itemId === 15);
      return {
        open: it.regenerator.openFaces.length,
        entryId: entry.id,
        open2: entry.instruction.patches.regenerator.openFaces.length,
      };
    });
    expect(committed.open).toBe(1);
    expect(committed.open2).toBe(1);

    // Edit from the timeline: the face is still listed as open.
    await page.evaluate(
      (entryId) =>
        window.__store.getState().setShellTarget({ itemId: 15, entryId }),
      committed.entryId,
    );
    await expect(overlay.locator(".shell-pick-faces")).toHaveText(
      "Open faces (1)",
    );
    await page.locator(tip("Cancel")).click();
  });

  test("hole cuts a plain bore via the dialog", async () => {
    await addCube(12, 5);
    await page.evaluate(() => {
      const s = window.__store.getState();
      s.startHoleTool();
      // Picks are recorded in the ITEM-LOCAL frame (the cube spans ±1
      // locally regardless of its world position).
      s.setHoleFace(12, {
        normal: { x: 0, y: 1, z: 0 },
        point: { x: 0, y: 1, z: 0 },
      });
      s.setHolePoint({ x: 0, y: 1, z: 0 });
      s.updateHoleParams({ threaded: false, lengthMm: 12, diameterMm: 6 });
    });
    await expect(page.locator(".sketch-distance-input-overlay")).toBeVisible();
    await page.locator(tip("Cut the hole")).click();
    await expect
      .poll(() => item(12).then((i) => i.kind), { timeout: 30000 })
      .toBe("hole");
    expect((await item(12)).tris).toBeGreaterThan(20); // bore wall added
  });

  test("draft tapers a face via the dialog", async () => {
    await addCube(13, -5);
    await page.evaluate(() => {
      const s = window.__store.getState();
      s.startDraftTool();
      s.setDraftNeutral({ nx: 0, ny: 1, nz: 0, cx: -5, cy: 2, cz: 0 }, 13);
      s.toggleDraftFace({ nx: 1, ny: 0, nz: 0, cx: -4, cy: 1, cz: 0 });
    });
    const overlay = page.locator(".sketch-distance-input-overlay");
    await expect(overlay).toBeVisible();
    await page.locator(tip("Apply the draft")).click();
    await expect
      .poll(() => item(13).then((i) => i.kind), { timeout: 30000 })
      .toBe("draft");
  });

  // A boss on a block: deleting the boss's five faces extends the block's top
  // over its foot and leaves the block.  The top is clicked in the view (the
  // tool's own pick); the four sides are seeded through the store.
  test("delete face removes a boss through its dialog, and its Edit reopens on the step before", async () => {
    for (const [id, position, scale] of [
      [40, { x: 20, y: 0.5, z: 0 }, { x: 3, y: 0.5, z: 3 }],
      [41, { x: 20, y: 1.5, z: 0 }, { x: 0.5, y: 0.5, z: 0.5 }],
    ])
      await page.evaluate(
        ({ id, position, scale }) =>
          window.__store.getState().addItem({
            id,
            name: `Cube ${id}`,
            type: "cube",
            children: [],
            position,
            rotation: { x: 0, y: 0, z: 0 },
            scale,
          }),
        { id, position, scale },
      );
    await page.evaluate(() => {
      window.__store.getState().startBooleanTool("union");
      window.__store.setState({ selectedIds: [40, 41] });
    });
    await page.locator(tip("Apply Union")).click();
    const bodyId = await expect
      .poll(
        () =>
          page.evaluate(
            () =>
              window.__store
                .getState()
                .items.find(
                  (i) =>
                    i.regenerator?.kind === "boolean" &&
                    i.regenerator.inputIds?.includes(40),
                )?.id ?? null,
          ),
        { timeout: 30000 },
      )
      .not.toBe(null)
      .then(() =>
        page.evaluate(
          () =>
            window.__store
              .getState()
              .items.find(
                (i) =>
                  i.regenerator?.kind === "boolean" &&
                  i.regenerator.inputIds?.includes(40),
              ).id,
        ),
      );
    const height = () =>
      page.evaluate((id) => {
        const p = window.__store.getState().items.find((i) => i.id === id)
          .geometryData.positions;
        let lo = Infinity;
        let hi = -Infinity;
        for (let i = 1; i < p.length; i += 3) {
          lo = Math.min(lo, p[i]);
          hi = Math.max(hi, p[i]);
        }
        return hi - lo;
      }, bodyId);
    expect(await height(), "the block with its boss").toBeCloseTo(2, 3);

    await page.locator(".home-button").click();
    await page.waitForTimeout(600);
    await page
      .locator(tip("Delete Face — remove faces", { exact: false }))
      .click();
    const overlay = page.locator(".sketch-distance-input-overlay");
    await expect(overlay.locator(".delete-faces-pick")).toHaveText("Faces (0)");
    const at = await page.evaluate(() => {
      const { cam } = window.__store
        .getState()
        ._cameraControls.getOrbitIndicator();
      cam.updateMatrixWorld();
      const p = new cam.position.constructor(20, 2, 0).project(cam);
      const r = document
        .querySelector(".viewport canvas")
        .getBoundingClientRect();
      return {
        x: r.left + ((p.x + 1) / 2) * r.width,
        y: r.top + ((1 - p.y) / 2) * r.height,
      };
    });
    await page.mouse.click(at.x, at.y);
    const picked = await page.evaluate(
      () => window.__store.getState().deleteFacesTool,
    );
    expect(picked.itemId, JSON.stringify(picked)).toBe(bodyId);
    expect(picked.faces.length, JSON.stringify(picked.faces)).toBe(1);
    expect(picked.faces[0].ny, "the boss's top faces up").toBeGreaterThan(0.99);
    // The boss's sides, in the body's frame: world less its position.
    await page.evaluate((id) => {
      const s = window.__store.getState();
      const o = s.items.find((i) => i.id === id).position;
      for (const [n, c] of [
        [
          [1, 0, 0],
          [20.5, 1.5, 0],
        ],
        [
          [-1, 0, 0],
          [19.5, 1.5, 0],
        ],
        [
          [0, 0, 1],
          [20, 1.5, 0.5],
        ],
        [
          [0, 0, -1],
          [20, 1.5, -0.5],
        ],
      ])
        s.toggleDeleteFace(
          {
            nx: n[0],
            ny: n[1],
            nz: n[2],
            cx: c[0] - o.x,
            cy: c[1] - o.y,
            cz: c[2] - o.z,
          },
          id,
        );
    }, bodyId);
    await expect(overlay.locator(".delete-faces-pick")).toHaveText("Faces (5)");
    await page.locator(tip("Delete the faces")).click();
    await expect
      .poll(() => item(bodyId).then((i) => i.kind), { timeout: 30000 })
      .toBe("deleteFaces");
    expect(await height(), "the block alone").toBeCloseTo(1, 3);
    const committed = await page.evaluate(() => {
      const s = window.__store.getState();
      const at = s.history.findIndex(
        (h) => h.instruction?.patches?.regenerator?.kind === "deleteFaces",
      );
      return {
        entries: s.history.length,
        entryId: s.history[at].id,
        before: s.history[at - 1].id,
        label: s.history[at].label,
      };
    });
    expect(committed.label).toBe("Deleted faces");

    // Edit from the timeline: the tool reopens on the step before, where the
    // boss is still there to pick from, with its five faces listed.
    await page
      .locator(tip("Edit deleted faces", { exact: false }))
      .first()
      .click();
    await expect(overlay.locator(".delete-faces-pick")).toHaveText("Faces (5)");
    expect(
      await page.evaluate(() => window.__store.getState().activeHistoryId),
    ).toBe(committed.before);
    expect(await height(), "the boss is back while editing").toBeCloseTo(2, 3);
    // Updating rewrites the step in place: no new step.
    await page.locator(tip("Update the deleted faces")).click();
    await expect
      .poll(() =>
        page.evaluate(() => !!window.__store.getState().deleteFacesTool),
      )
      .toBe(false);
    const after = await page.evaluate(() => {
      const s = window.__store.getState();
      return {
        entries: s.history.length,
        active: s.activeHistoryId,
      };
    });
    expect(after.entries).toBe(committed.entries);
    expect([null, committed.entryId]).toContain(after.active);
    expect(await height(), "the block alone after the update").toBeCloseTo(
      1,
      3,
    );
  });

  // Shell only starts on a selected body, and the other face tools often do,
  // so the body's transform gizmo is drawn while their faces are being
  // picked -- and a press on a handle starts a drag before any tool sees the
  // click.  Sample the visible faces of a selected cube with each tool open
  // and count the points a press would hand to the gizmo instead.
  test("no face- or edge-picking tool leaves the transform gizmo over what it picks", async () => {
    await page.evaluate(() =>
      window.__store.getState().addItem({
        id: 50,
        name: "Cube 50",
        type: "cube",
        children: [],
        position: { x: 0, y: 1, z: 12 },
        rotation: { x: 0, y: 0, z: 0 },
        scale: { x: 1, y: 1, z: 1 },
      }),
    );
    await page.locator(".home-button").click();
    await page.waitForTimeout(600);
    const covered = () =>
      page.evaluate(() => {
        const cc = window.__store.getState()._cameraControls;
        const { cam } = cc.getOrbitIndicator();
        cam.updateMatrixWorld();
        const V = cam.position.constructor;
        const r = document
          .querySelector(".viewport canvas")
          .getBoundingClientRect();
        const centre = new V(0, 1, 12);
        const grabs = (p) => {
          const q = new V(...p).project(cam);
          return cc.handleAt(
            r.left + ((q.x + 1) / 2) * r.width,
            r.top + ((1 - q.y) / 2) * r.height,
          );
        };
        const steps = [-0.8, -0.4, 0, 0.4, 0.8];
        const facePoints = [];
        // Keyed by position: two visible faces share an edge.
        const edgePoints = new Map();
        for (const n of [
          [1, 0, 0],
          [-1, 0, 0],
          [0, 1, 0],
          [0, -1, 0],
          [0, 0, 1],
          [0, 0, -1],
        ]) {
          const normal = new V(...n);
          const onFace = centre.clone().add(normal);
          // Only the faces turned towards the camera can be clicked.
          if (cam.position.clone().sub(onFace).dot(normal) <= 0) continue;
          const [u, v] = [0, 1, 2].filter((k) => n[k] === 0);
          const at = (a, b) => {
            const p = onFace.toArray();
            p[u] += a;
            p[v] += b;
            return p;
          };
          for (const a of steps) {
            for (const b of steps) facePoints.push(at(a, b));
            for (const side of [-1, 1])
              for (const p of [at(a, side), at(side, a)])
                edgePoints.set(p.map((c) => c.toFixed(3)).join(), p);
          }
        }
        const edges = [...edgePoints.values()];
        return `faces ${facePoints.filter(grabs).length} of ${facePoints.length}, edges ${edges.filter(grabs).length} of ${edges.length}`;
      });
    const select = () =>
      page.evaluate(() =>
        window.__store.setState({ selectedId: 50, selectedIds: [50] }),
      );
    // The control: with no tool open, the gizmo is there and covers faces.
    await select();
    await expect
      .poll(covered, { message: "the gizmo is drawn over the selected cube" })
      .not.toMatch(/faces 0 of/);

    for (const [name, open, close] of [
      [
        "Shell",
        async () => {
          await page.locator(tip("Shell — hollow", { exact: false })).click();
          await page
            .locator(".sketch-distance-input-overlay .shell-pick-faces")
            .click();
        },
        () => window.__store.getState().setShellTarget(null),
      ],
      [
        "Draft",
        () => page.locator(tip("Draft — taper", { exact: false })).click(),
        () => window.__store.getState().cancelDraftTool(),
      ],
      [
        "Delete Face",
        () =>
          page.locator(tip("Delete Face — remove", { exact: false })).click(),
        () => window.__store.getState().cancelDeleteFacesTool(),
      ],
      [
        "Hole",
        () => page.locator(tip("Hole — pick", { exact: false })).click(),
        () => window.__store.getState().cancelHoleTool(),
      ],
      [
        "Emboss",
        async () => {
          await page.locator(tip("Emboss — stamp", { exact: false })).click();
          // It opens on picking the sketch geometry; the faces come second.
          await page.evaluate(() =>
            window.__store.getState().setEmbossPicking("faces"),
          );
        },
        () => window.__store.getState().cancelEmbossTool(),
      ],
      [
        "Texture",
        () => page.locator(tip("Texture — displace", { exact: false })).click(),
        () => window.__store.getState().cancelTextureTool(),
      ],
      [
        "Push/Pull",
        () => page.locator(tip("Push/Pull — select", { exact: false })).click(),
        () => window.__store.getState().setPushPullSelectMode(null),
      ],
      [
        "Chamfer",
        () => page.locator(tip("Chamfer — select", { exact: false })).click(),
        () => window.__store.getState().setChamferSelectMode(null),
      ],
      [
        "Bevel",
        () => page.locator(tip("Bevel — select", { exact: false })).click(),
        () => window.__store.getState().setChamferSelectMode(null),
      ],
    ]) {
      await select();
      await open();
      // A tool that dropped the selection would have no gizmo to measure.
      expect(
        await page.evaluate(() => window.__store.getState().selectedId),
        `${name} keeps the body selected`,
      ).toBe(50);
      // Soft, so every tool is measured even when one fails.
      await expect
        .configure({ soft: true })
        .poll(covered, {
          message: `${name}: points a press would give the gizmo`,
          // Short, so every tool failing still fits in the test's minute.
          timeout: 3000,
        })
        .toMatch(/faces 0 of \d+, edges 0 of/);
      await page.evaluate(close);
    }
  });

  test("material dialog applies a colour to the selected body", async () => {
    await addCube(15, -10);
    await page.evaluate(() => window.__store.getState().selectItem(15));
    await page
      .locator(tip("Material — edit the material for", { exact: false }))
      .click();
    const dialog = page.locator(".variables-dialog");
    await expect(dialog).toBeVisible();
    await dialog.locator("input[type='color']").first().fill("#00ff00");
    await dialog.getByRole("button", { name: "Apply", exact: true }).click();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            window.__store.getState().items.find((i) => i.id === 15)?.material
              ?.color ?? null,
        ),
      )
      .toBe("#00ff00");
    await page.evaluate(() => window.__store.getState().selectItem(null));
  });

  test("split cuts a cube into two bodies via the dialog", async () => {
    await addCube(14, 10);
    const countBefore = await page.evaluate(
      () => window.__store.getState().items.length,
    );
    await page.evaluate(() => {
      const s = window.__store.getState();
      s.startSplit3d({ objectId: 14, objectName: "Cube 14" });
      s.updateSplit3d({
        cutFrame: {
          position: { x: 10, y: 1, z: 0 },
          rotation: { x: 0, y: 0, z: 0 },
        },
        cutLabel: "plane",
      });
    });
    await expect(page.locator(".sketch-distance-input-overlay")).toBeVisible();
    await page.locator(tip("Split the object")).click();
    // The cut yields two csg halves carrying the source's name.
    await expect
      .poll(
        () =>
          page.evaluate(
            () =>
              window.__store
                .getState()
                .items.filter(
                  (i) => i.type === "csg" && /Cube 14/.test(i.name || ""),
                ).length,
          ),
        { timeout: 30000 },
      )
      .toBe(2);
    const halves = await page.evaluate(() =>
      window.__store
        .getState()
        .items.filter((i) => i.type === "csg" && /Cube 14/.test(i.name || ""))
        .map((i) => i.geometryData.indices.length / 3),
    );
    for (const tris of halves) expect(tris).toBeGreaterThan(4);
    expect(
      await page.evaluate(() => window.__store.getState().items.length),
    ).toBeGreaterThan(countBefore);
    // Recorded as ONE Split step.  It used to add each half as its own "Added"
    // step and hide the cube with no step at all, so nothing said it was split.
    // (The old path ended on "Added" for the second half.)  The step holds both
    // halves and names the cube it came from.
    const last = await page.evaluate(() => {
      const h = window.__store.getState().history.at(-1);
      return {
        label: h.label,
        pieces: h.instruction.items?.length,
        splitFrom: h.instruction.splitFrom,
      };
    });
    expect(last).toEqual({ label: "Split", pieces: 2, splitFrom: 14 });
  });

  // A Split's halves used to be stored as finished meshes, so a resolution
  // change left them as blocky as when they were cut while the rest of the
  // model went fine.  They now carry a recipe the recalculation re-cuts.
  test("split halves follow a change of resolution", async () => {
    await page.evaluate(() => {
      const s = window.__store.getState();
      s.newDocument();
      s.addItem({
        id: 60,
        name: "Post",
        type: "cylinder",
        children: [],
        parentId: null,
        position: { x: 0, y: 1, z: 0 },
        rotation: { x: 0, y: 0, z: 0 },
        scale: { x: 1, y: 1, z: 1 },
      });
      s.startSplit3d({ objectId: 60, objectName: "Post" });
      // Across the post's middle: normal +y.
      s.updateSplit3d({
        cutFrame: {
          position: { x: 0, y: 1, z: 0 },
          rotation: { x: -Math.PI / 2, y: 0, z: 0 },
        },
        cutLabel: "plane",
      });
    });
    await page.locator(tip("Split the object")).click();
    const halves = () =>
      page.evaluate(() =>
        window.__store
          .getState()
          .items.filter((i) => /^Post \(/.test(i.name))
          .map((i) => ({
            kind: i.regenerator?.kind ?? null,
            tris: i.geometryData.indices.length / 3,
          })),
      );
    await expect.poll(async () => (await halves()).length).toBe(2);
    const before = await halves();
    expect(before.map((h) => h.kind)).toEqual(["split", "split"]);

    await page.evaluate(() => {
      window.__store.getState().setResolutionMm(0.01);
    });
    await page.locator(".timeline-recalc-btn").click();
    // How many times over the half that grew least has its triangles.
    const growth = async () => {
      const after = await halves();
      return Math.min(...after.map((h, k) => h.tris / before[k].tris));
    };
    await expect
      .poll(growth, {
        timeout: 60000,
        message: `halves had ${before.map((h) => h.tris)} triangles`,
      })
      .toBeGreaterThan(2);
    await page.evaluate(() => window.__store.getState().setResolutionMm(0.05));
  });

  // The test above sets the cut directly, which is how a face-pick problem went
  // unseen: the cut phase stayed locked to whole objects, so the widget greyed
  // out faces and hover lit whole bodies, and clicking the body's own face --
  // the natural first try -- "worked" but cut nothing and returned a copy.
  // Everything here is picked with real clicks.
  test("split takes its cut from a face picked in the view", async ({}, testInfo) => {
    await page.evaluate(() => {
      const s = window.__store.getState();
      s.newDocument();
      const box = (id, name, x, y, sy) => ({
        id,
        name,
        type: "cube",
        children: [],
        parentId: null,
        position: { x, y, z: 0 },
        rotation: { x: 0, y: 0, z: 0 },
        scale: { x: 1, y: sy, z: 1 },
      });
      s.addItem(box(40, "Block", 0, 1, 1)); // spans y 0..2
      s.addItem(box(41, "Step", 3, 0.5, 0.5)); // spans y 0..1: top face is y = 1
      s.selectItem(null);
    });
    await page.waitForTimeout(800);
    const at = (x, y, z) =>
      page.evaluate(
        ([x, y, z]) =>
          window.__store.getState()._cameraControls.worldToScreen(x, y, z),
        [x, y, z],
      );
    const tool = () =>
      page.evaluate(() => {
        const s = window.__store.getState();
        return {
          pick: s.splitPick,
          cut: s.splitTool?.cutLabel ?? null,
          error: s.toolError,
        };
      });
    const widgetOn = (title) =>
      page
        .locator(`.selection-widget-btn[data-tooltip^="${title}"]`)
        .evaluate((b) => b.classList.contains("active"));

    await page.locator(tip(/^Split object/)).click();
    expect(await widgetOn("Select objects")).toBe(true);
    let p = await at(0, 1, 1);
    await page.mouse.click(p.x, p.y);
    await expect.poll(async () => (await tool()).pick).toBe("cut");

    // Picking the cut: the widget now offers faces, not whole objects.
    expect(await widgetOn("Select faces")).toBe(true);
    expect(await widgetOn("Select objects")).toBe(false);

    // The block's own top face lies on its surface and cuts nothing: refused,
    // with the reason on the tool's error line, and the pick stays live.
    p = await at(0.3, 2, 0.3);
    await page.mouse.click(p.x, p.y);
    await expect
      .poll(async () => (await tool()).error)
      .toMatch(/doesn't pass through Block/);
    expect((await tool()).cut).toBeNull();
    await expect(page.locator(".tool-error-line")).toContainText(
      "doesn't pass through Block",
    );
    const file = testInfo.outputPath("split-refused.png");
    await page.screenshot({ path: file, timeout: 15_000 });
    await testInfo.attach("split-refused", {
      path: file,
      contentType: "image/png",
    });

    // The step's top face runs through the block's middle: accepted.
    p = await at(3, 1, 0);
    await page.mouse.click(p.x, p.y);
    await expect.poll(async () => (await tool()).cut).toBe("face of Step");
    expect((await tool()).error).toBeNull();

    await page.locator(tip("Split the object")).click();
    await expect
      .poll(
        () =>
          page.evaluate(() => window.__store.getState().history.at(-1).label),
        { timeout: 30000 },
      )
      .toBe("Split");
    // Named by the body it cut -- it used to read "Split 2 extrusions".
    await expect(page.getByText("Split Block", { exact: true })).toBeVisible();
    // Cut at y = 1: one half above, one below.
    const halves = await page.evaluate(() =>
      window.__store
        .getState()
        .items.filter((i) => /^Block \(/.test(i.name))
        .map((i) => i.position.y)
        .sort(),
    );
    expect(halves).toHaveLength(2);
    expect(halves[0]).toBeCloseTo(0.5, 2);
    expect(halves[1]).toBeCloseTo(1.5, 2);
  });

  test("simplify reduces a mesh body, and its timeline Edit re-runs it", async () => {
    // A dense closed sphere standing in for an imported STL, selected, in a
    // new document: the split test before this one uses ids 40 and 41.
    await page.evaluate(() => {
      window.__store.getState().newDocument();
      const seg = 48;
      const positions = [0, 1, 0];
      for (let i = 1; i < seg; i++)
        for (let j = 0; j < seg; j++) {
          const v = (i / seg) * Math.PI;
          const u = (j / seg) * 2 * Math.PI;
          positions.push(
            Math.sin(v) * Math.cos(u),
            Math.cos(v),
            Math.sin(v) * Math.sin(u),
          );
        }
      positions.push(0, -1, 0);
      const south = positions.length / 3 - 1;
      const at = (i, j) =>
        i === 0 ? 0 : i === seg ? south : 1 + (i - 1) * seg + (j % seg);
      const indices = [];
      for (let i = 0; i < seg; i++)
        for (let j = 0; j < seg; j++) {
          if (i !== 0) indices.push(at(i, j), at(i + 1, j), at(i, j + 1));
          if (i !== seg - 1)
            indices.push(at(i, j + 1), at(i + 1, j), at(i + 1, j + 1));
        }
      const s = window.__store.getState();
      s.addItem({
        id: 60,
        name: "Ball (STL)",
        type: "csg",
        children: [],
        position: { x: 0, y: 1, z: -6 },
        rotation: { x: 0, y: 0, z: 0 },
        scale: { x: 1, y: 1, z: 1 },
        geometryData: { positions, indices, normals: null, flat: true },
      });
      window.__store.setState({ selectedId: 60, selectedIds: [60] });
    });
    const tris = () =>
      page.evaluate(() => {
        const it = window.__store.getState().items.find((i) => i.id === 60);
        return it.geometryData ? it.geometryData.indices.length / 3 : null;
      });
    const before = await tris();

    await page
      .locator(tip("Simplify — fewer triangles", { exact: false }))
      .click();
    await page.locator("#simplify-tolerance").fill("0.2");
    // The preview runs the op through IPC and reports what it would do.
    await expect(page.locator(".sketch-placement-hint")).toContainText(
      "triangles, within",
      { timeout: 30000 },
    );
    await page.locator(tip("Apply the simplify")).click();
    await expect
      .poll(
        () =>
          page.evaluate(() => window.__store.getState().history.at(-1).label),
        { timeout: 30000 },
      )
      .toBe("Simplified");
    const first = await tris();
    expect(first, `${before} triangles before`).toBeLessThan(before / 2);

    // Edit re-opens the same dialog on the step, and saving re-runs it.
    const steps = await page.evaluate(
      () => window.__store.getState().history.length,
    );
    await page
      .locator(tip("Edit simplify — deviation or triangle count"))
      .click();
    await page
      .getByRole("button", { name: "Triangle count", exact: true })
      .click();
    await page.locator("#simplify-triangles").fill("300");
    await page.locator(tip("Apply the simplify")).click();
    await expect.poll(tris, { timeout: 60000 }).toBeLessThanOrEqual(300);
    expect(
      await page.evaluate(() => window.__store.getState().history.length),
    ).toBe(steps);

    // The simplified body still booleans: the app's OCC bridge sews its mesh.
    // A cube over half the ball, so the union keeps the other half's surface.
    await page.evaluate(() => {
      window.__store.getState().addItem({
        id: 61,
        name: "Cube 61",
        type: "cube",
        children: [],
        position: { x: 1, y: 1, z: -6 },
        rotation: { x: 0, y: 0, z: 0 },
        scale: { x: 1, y: 1, z: 1 },
      });
      window.__store.getState().startBooleanTool("union");
      window.__store.setState({ selectedIds: [60, 61] });
    });
    await page.locator(tip("Apply Union")).click();
    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const r = window.__store
              .getState()
              .items.find(
                (i) =>
                  i.regenerator?.kind === "boolean" &&
                  i.regenerator.inputIds?.includes(60),
              );
            return r?.geometryData ? r.geometryData.indices.length / 3 : 0;
          }),
        { timeout: 30000 },
      )
      // Far more than a cube's 12: the ball's half is in it.
      .toBeGreaterThan(60);
  });

  test("convert to surfaces rebuilds a mesh body as exact faces, and its Edit re-runs it", async () => {
    // A sixteen-sided cylinder standing in for an imported STL, selected, in a
    // new document.
    await page.evaluate(() => {
      window.__store.getState().newDocument();
      const SIDES = 16;
      const positions = [0, -1, 0, 0, 1, 0];
      for (let i = 0; i < SIDES; i++) {
        const a = (i / SIDES) * 2 * Math.PI;
        positions.push(
          Math.cos(a),
          -1,
          Math.sin(a),
          Math.cos(a),
          1,
          Math.sin(a),
        );
      }
      const lo = (i) => 2 + 2 * (i % SIDES),
        hi = (i) => 3 + 2 * (i % SIDES);
      const indices = [];
      for (let i = 0; i < SIDES; i++) {
        indices.push(0, lo(i), lo(i + 1), 1, hi(i + 1), hi(i));
        indices.push(lo(i), hi(i), hi(i + 1), lo(i), hi(i + 1), lo(i + 1));
      }
      window.__store.getState().addItem({
        id: 70,
        name: "Rod (STL)",
        type: "csg",
        children: [],
        position: { x: 0, y: 1, z: -6 },
        rotation: { x: 0, y: 0, z: 0 },
        scale: { x: 1, y: 1, z: 1 },
        geometryData: { positions, indices, normals: null, flat: true },
      });
      window.__store.setState({ selectedId: 70, selectedIds: [70] });
    });
    const recipe = () =>
      page.evaluate(() => {
        const r = window.__store
          .getState()
          .items.find((i) => i.id === 70)?.regenerator;
        return r
          ? {
              kind: r.kind,
              tol: r.toleranceMm,
              faceTypes: r.stats?.faceTypes ?? null,
              brep: !!r.brep,
            }
          : null;
      });

    await page
      .locator(tip("Convert to Surfaces — rebuild", { exact: false }))
      .click();
    await page.locator("#convert-tolerance").fill("0.01");
    // The preview recognises the surfaces through IPC and says what it found.
    await expect(page.locator(".sketch-placement-hint")).toContainText(
      "3 faces: 2 planes, 1 cylinder",
      { timeout: 30000 },
    );
    await page.locator(tip("Rebuild the body as exact faces")).click();
    await expect
      .poll(
        () =>
          page.evaluate(() => window.__store.getState().history.at(-1).label),
        { timeout: 30000 },
      )
      .toBe("Converted to surfaces");
    const first = await recipe();
    expect(first.kind).toBe("meshToSurfaces");
    expect(first.brep, "the exact shape kept as the recipe").toBe(true);
    expect(first.faceTypes).toMatchObject({
      plane: 2,
      cylinder: 1,
      triangle: 0,
    });

    // Edit re-opens the same dialog on the step, and saving re-runs it in
    // place.
    const steps = await page.evaluate(
      () => window.__store.getState().history.length,
    );
    await page.locator(tip("Edit convert to surfaces — tolerance")).click();
    await page.locator("#convert-tolerance").fill("0.02");
    await page.locator(tip("Rebuild the body as exact faces")).click();
    await expect
      .poll(async () => (await recipe())?.tol, { timeout: 60000 })
      .toBe(0.02);
    await expect
      .poll(async () => (await recipe())?.faceTypes?.cylinder, {
        timeout: 60000,
      })
      .toBe(1);
    expect(
      await page.evaluate(() => window.__store.getState().history.length),
    ).toBe(steps);

    // The converted body booleans from its BREP through the app's OCC bridge.
    await page.evaluate(() => {
      window.__store.getState().addItem({
        id: 71,
        name: "Cube 71",
        type: "cube",
        children: [],
        position: { x: 1, y: 1, z: -6 },
        rotation: { x: 0, y: 0, z: 0 },
        scale: { x: 1, y: 1, z: 1 },
      });
      window.__store.getState().startBooleanTool("union");
      window.__store.setState({ selectedIds: [70, 71] });
    });
    await page.locator(tip("Apply Union")).click();
    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const r = window.__store
              .getState()
              .items.find(
                (i) =>
                  i.regenerator?.kind === "boolean" &&
                  i.regenerator.inputIds?.includes(70),
              );
            return r?.geometryData ? r.geometryData.indices.length / 3 : 0;
          }),
        { timeout: 30000 },
      )
      // Far more than a cube's 12: the rod's exact wall is in it.
      .toBeGreaterThan(60);
  });

  test("a too-detailed refusal offers to simplify the mesh to fit", async () => {
    // The refusal names the mesh by its triangle count; the offer opens
    // Simplify on that body, set a tenth under the boolean limit.
    await page.evaluate(() => {
      const s = window.__store.getState();
      s.newDocument();
      // A closed tetrahedron is enough: only its count is matched.
      s.addItem({
        id: 62,
        name: "Dense part (STL)",
        type: "csg",
        children: [],
        position: { x: 0, y: 1, z: 0 },
        rotation: { x: 0, y: 0, z: 0 },
        scale: { x: 1, y: 1, z: 1 },
        geometryData: {
          positions: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1],
          indices: [0, 2, 1, 0, 1, 3, 0, 3, 2, 1, 2, 3],
          normals: null,
          flat: true,
        },
      });
      s.selectItem(null);
      s.showNotification(
        "The extrusion couldn't be merged with the body it starts on, so it was added as a separate body. Imported mesh is too detailed (4 triangles) to use in a boolean. Simplify or decimate it first.",
      );
    });
    await page.getByRole("button", { name: "Simplify to fit" }).click();
    await expect(page.locator("#simplify-triangles")).toHaveValue("45000");
    expect(
      await page.evaluate(() => {
        const s = window.__store.getState();
        return {
          target: s.simplifyTarget?.itemId,
          selected: s.selectedId,
          note: s.notification,
        };
      }),
    ).toEqual({ target: 62, selected: 62, note: null });
    await page.locator(tip("Cancel")).click();
  });

  test("Drop to Ground drops the selection straight down at once", async () => {
    await addCube(71, -15);
    await page.evaluate(() => {
      const s = window.__store.getState();
      s.setItemsTransform([{ id: 71, position: { x: -15, y: 6, z: 0 } }]);
      s.selectItem(71);
    });
    // The mesh's lowest and its x, read off what is drawn.
    const placed = () =>
      page.evaluate(() => {
        const d = window.__store.getState()._cameraControls.meshWorldData(71);
        const m = d.matrix;
        let low = Infinity;
        for (let i = 0; i < d.positions.length; i += 3) {
          const [x, y, z] = [
            d.positions[i],
            d.positions[i + 1],
            d.positions[i + 2],
          ];
          const w = m[3] * x + m[7] * y + m[11] * z + m[15];
          low = Math.min(low, (m[1] * x + m[5] * y + m[9] * z + m[13]) / w);
        }
        return { low, x: m[12] };
      });
    await expect.poll(async () => (await placed()).low).toBeGreaterThan(1);
    const before = await placed();

    await page.locator(tip(/^Ground —/)).click();
    await page.locator(tip(/^Drop to Ground/)).click();
    await expect.poll(async () => (await placed()).low).toBeCloseTo(0, 6);
    expect((await placed()).x, "no sideways move").toBeCloseTo(before.x, 9);
    expect(
      await page.evaluate(() => window.__store.getState().history.at(-1).label),
    ).toBe("Moved");
    expect(
      await page.evaluate(() => window.__store.getState().faceToGroundTool),
      "no dialog for the plain drop",
    ).toBeNull();
  });

  // A cylinder is drawn by a shader inside a box, so its faces aren't mesh
  // triangles: an end is taken from the click test's own normal, and the
  // curved side is refused rather than dropped by the box's corner.
  test("Face to Ground lays a cylinder on its flat end, not its side", async () => {
    await page.evaluate(() => {
      const s = window.__store.getState();
      s.addItem({
        id: 72,
        name: "Cylinder 72",
        type: "cylinder",
        children: [],
        position: { x: -25, y: 5, z: 0 },
        rotation: { x: 0, y: 0, z: 0 },
        scale: { x: 1, y: 1, z: 1 },
      });
      s.selectItem(72);
    });
    await page.locator(tip(/^Ground —/)).click();
    await page.locator(tip(/^Face to Ground/)).click();
    await expect(
      page.getByText("Click the face to lay on the ground"),
    ).toBeVisible();
    await page.evaluate(() =>
      window.__store.getState()._cameraControls.frameObject(72),
    );
    await expect
      .poll(() =>
        page.evaluate(() =>
          window.__store.getState()._cameraControls.isCameraAnimating(),
        ),
      )
      .toBe(false);
    // On screen: a point of the curved side facing the camera (radius 1),
    // and the centre of the top end (height 2).
    const { side, top } = await page.evaluate(() => {
      const cc = window.__store.getState()._cameraControls;
      const cam = cc.getCameraPosition();
      const dx = cam.x + 25,
        dz = cam.z;
      const k = 1 / Math.hypot(dx, dz);
      return {
        side: cc.worldToScreen(-25 + 0.98 * dx * k, 4.5, 0.98 * dz * k),
        top: cc.worldToScreen(-25, 6, 0),
      };
    });

    await page.mouse.click(side.x, side.y);
    await expect
      .poll(() => page.evaluate(() => window.__store.getState().notification))
      .toContain("only on a flat end");
    expect(
      await page.evaluate(
        () => window.__store.getState().faceToGroundTool.face,
      ),
      "no face from the curved side",
    ).toBeNull();

    expect(
      await page.evaluate(
        () => window.__store.getState().faceToGroundTool.picking,
      ),
      "a refused click leaves the face pick on",
    ).toBe("face");
    await page.mouse.click(top.x, top.y);
    await expect
      .poll(() =>
        page.evaluate(
          () => window.__store.getState().faceToGroundTool?.face?.normal,
        ),
      )
      .toEqual({ x: 0, y: 1, z: 0 });
    await page.locator(tip("Lay the body on the face")).click();

    // Upside down, resting on the end that was on top.
    const pose = await page.evaluate(() => {
      const d = window.__store.getState()._cameraControls.meshWorldData(72);
      const m = d.matrix;
      let low = Infinity;
      for (let i = 0; i < d.positions.length; i += 3) {
        const [x, y, z] = [
          d.positions[i],
          d.positions[i + 1],
          d.positions[i + 2],
        ];
        low = Math.min(low, m[1] * x + m[5] * y + m[9] * z + m[13]);
      }
      return { low, axisY: m[5] / Math.hypot(m[4], m[5], m[6]) };
    });
    expect(pose.axisY, "the cylinder's axis points down").toBeCloseTo(-1, 6);
    expect(pose.low, "its end on the ground").toBeCloseTo(0, 6);
    expect(
      await page.evaluate(() => window.__store.getState().history.at(-1).label),
    ).toBe("Laid on face");
  });

  test("Face to Ground lays a tilted body on the picked face", async () => {
    // Where the cube's +Y face looks, and how low the body reaches, read off
    // the mesh on screen -- which is what the preview moves.
    const pose = () =>
      page.evaluate(() => {
        const d = window.__store.getState()._cameraControls.meshWorldData(70);
        return { positions: Array.from(d.positions), matrix: d.matrix };
      });
    const faceY = ({ matrix }) =>
      new THREE.Vector3(0, 1, 0)
        .applyMatrix3(
          new THREE.Matrix3().getNormalMatrix(
            new THREE.Matrix4().fromArray(matrix),
          ),
        )
        .normalize().y;
    const lowest = ({ positions, matrix }) => {
      const m = new THREE.Matrix4().fromArray(matrix);
      let min = Infinity;
      for (let i = 0; i < positions.length; i += 3)
        min = Math.min(
          min,
          new THREE.Vector3(
            positions[i],
            positions[i + 1],
            positions[i + 2],
          ).applyMatrix4(m).y,
        );
      return min;
    };
    const openFaceToGround = async () => {
      await page.locator(tip(/^Ground —/)).click();
      await page.locator(tip(/^Face to Ground/)).click();
    };
    const seedFace = () =>
      page.evaluate(() =>
        window.__store
          .getState()
          .setFaceToGroundFace(
            70,
            { x: 0, y: 1, z: 0 },
            { x: 0, y: 0.5, z: 0 },
          ),
      );

    await addCube(70, 15);
    await page.evaluate(() =>
      window.__store.getState().setItemsTransform([
        {
          id: 70,
          position: { x: 15, y: 3, z: 0 },
          rotation: { x: 0.4, y: 0.2, z: 0.6 },
        },
      ]),
    );
    const historyBefore = await page.evaluate(
      () => window.__store.getState().history.length,
    );

    // Face to Ground is the second entry of the Move group's Ground menu.
    // Nothing is selected, so it asks for a body first, and the face pick
    // and Confirm wait for one.
    await page.evaluate(() => window.__store.getState().selectItem(null));
    await openFaceToGround();
    await expect(
      page.getByText("Click the body to lay on the ground"),
    ).toBeVisible();
    await expect(page.locator(tip("Select an object first"))).toBeDisabled();
    await expect(page.locator(tip("Select a face first"))).toBeDisabled();

    // Real clicks on the body: the first takes the body, the second a face
    // of it.
    await page.evaluate(() =>
      window.__store.getState()._cameraControls.frameObject(70),
    );
    await expect
      .poll(() =>
        page.evaluate(() =>
          window.__store.getState()._cameraControls.isCameraAnimating(),
        ),
      )
      .toBe(false);
    const centre = await page.evaluate(() =>
      window.__store.getState()._cameraControls.worldToScreen(15, 3, 0),
    );
    await page.mouse.click(centre.x, centre.y);
    await expect(
      page.getByText("Click the face to lay on the ground"),
    ).toBeVisible();
    expect(
      await page.evaluate(() => {
        const s = window.__store.getState();
        return [s.faceToGroundTool.itemId, s.selectedId];
      }),
      "the clicked body is the tool's body and the selection",
    ).toEqual([70, 70]);
    // The first click selected the body; its transform gizmo must not come up
    // over the faces, or the press grabs a handle instead of picking a face.
    const atPress = await page.evaluate(
      ([x, y]) => ({
        handle: window.__store.getState()._cameraControls.handleAt(x, y),
        element: document.elementFromPoint(x, y)?.tagName,
      }),
      [centre.x, centre.y],
    );
    expect(atPress, "what a press on the face meets").toEqual({
      handle: false,
      element: "CANVAS",
    });
    await page.mouse.click(centre.x, centre.y);
    const afterClick = () =>
      page.evaluate(() => {
        const s = window.__store.getState();
        return JSON.stringify({
          tool: s.faceToGroundTool,
          note: s.notification,
          rotation: s.items.find((i) => i.id === 70)?.rotation,
        });
      });
    await expect(
      page.getByText("Confirm to lay the body on this face"),
      `at the press: ${JSON.stringify(atPress)}; after: ${await afterClick()}`,
    ).toBeVisible();
    expect(
      await page.evaluate(
        () => window.__store.getState().faceToGroundTool.face?.itemId,
      ),
    ).toBe(70);

    // From here a known face (+Y) so the pose can be checked exactly.
    await seedFace();
    // The preview turns the real mesh but leaves the model alone.
    await expect.poll(async () => faceY(await pose())).toBeCloseTo(-1, 6);
    expect(
      await page.evaluate(
        () => window.__store.getState().items.find((i) => i.id === 70).rotation,
      ),
    ).toEqual({ x: 0.4, y: 0.2, z: 0.6 });

    // Cancel puts the mesh back where the model says it is.
    await page.locator(tip("Cancel")).click();
    await expect.poll(async () => faceY(await pose())).not.toBeCloseTo(-1, 2);

    await openFaceToGround();
    await seedFace();
    await page.locator(tip("Lay the body on the face")).click();
    await expect(
      page.getByText("Confirm to lay the body on this face"),
    ).toHaveCount(0);
    const after = await pose();
    expect(faceY(after), "the picked face looks straight down").toBeCloseTo(
      -1,
      6,
    );
    expect(lowest(after), "the body's lowest point").toBeCloseTo(0, 6);
    const history = await page.evaluate(() =>
      window.__store.getState().history.map((h) => h.label),
    );
    expect(history.length, `timeline: ${history.join(", ")}`).toBe(
      historyBefore + 1,
    );
    expect(history.at(-1)).toBe("Laid on face");
  });

  // A step rebuilt when its input step is clean (after a reload, say, so that
  // step's solid isn't cached) used to build on the input's SEWN mesh.  For an
  // exact result that is a faceted copy: the Pi 3 case's lid shell offset the
  // fillet's flat strips and came out stepped -- 248 drawn edges against 136
  // from the fillet's exact solid.  An exact input is now rebuilt from its
  // recipe, the sewn mesh kept as the fallback.
  test("a shell rebuilt after a reload offsets the exact fillet, not facets", async () => {
    test.setTimeout(240000);
    const doc = JSON.parse(
      fs.readFileSync("test-files/pi3-lid-shell.pcad", "utf8"),
    );
    await page.evaluate((d) => window.__store.getState().loadDocument(d), doc);
    const idle = () =>
      page.evaluate(() => {
        const s = window.__store.getState();
        return s.pendingOperations === 0 && s.regenProgress == null;
      });
    await expect.poll(idle, { timeout: 120000 }).toBe(true);
    // Rebuild the shell alone, as an edit to it after a reload does.
    await page.evaluate(() => {
      const s = window.__store.getState();
      const k = s.history.findIndex((e) => e.label === "Shelled");
      window.__store.setState({
        history: s.history.map((e, i) => (i === k ? { ...e, dirty: true } : e)),
        items: s.items.map((it) =>
          it.id === 8
            ? {
                ...it,
                regenerator: { ...it.regenerator, regeneratedAt: "dirty" },
              }
            : it,
        ),
      });
    });
    await page.waitForTimeout(500);
    await expect.poll(idle, { timeout: 120000 }).toBe(true);
    const edges = await page.evaluate(() => {
      const e = window.__store
        .getState()
        .history.find((h) => h.label === "Shelled");
      return e.dirty
        ? null
        : e.instruction.patches.geometryData.edges.length / 2;
    });
    expect(edges, `drawn edges on the shelled lid: ${edges}`).not.toBeNull();
    expect(edges, `drawn edges on the shelled lid: ${edges}`).toBeLessThan(180);
  });
});
