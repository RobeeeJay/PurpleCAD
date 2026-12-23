// Screenshots for the website (the gh-pages branch), taken from the real app.
//
//   VITE_E2E=1 npx vite build            # the agent API needs an e2e renderer
//   node scripts/site-shots.mjs OUT [scene ...]
//
// The models come from test-results/parts/*.pcad, so run the e2e suite first.
// Images are written to OUT as the site uses them: app views 1600 wide, models
// cropped square to 800 x 800, all WebP. Copy them into the site's img/.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { launchApp } from "../e2e/launch.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PARTS = path.join(ROOT, "test-results", "parts");
const [OUT, ...only] = process.argv.slice(2);
if (!OUT) {
  console.error("usage: node scripts/site-shots.mjs OUT [scene ...]");
  process.exit(1);
}
fs.mkdirSync(OUT, { recursive: true });
const want = (n) => !only.length || only.includes(n);
// "smooth" overexposed every body to white; shaded with a set material reads.
const MATERIAL = {
  color: process.env.COLOR || "#aea4ee",
  metalness: 0,
  roughness: 0.45,
  opacity: 1,
  clearcoat: 0.3,
  clearcoatRoughness: 0.3,
};

const app = await launchApp();
const page = await app.firstWindow();
await page.locator(".toolbar").waitFor({ timeout: 60000 });
await app.evaluate(({ BrowserWindow }) => {
  const w = BrowserWindow.getAllWindows()[0];
  w.setSize(1600, 1000);
  w.center();
});
await page.waitForTimeout(1500);

// A loaded document recalculates; wait for three quiet polls in a row.
async function settled() {
  for (let quiet = 0, t = 0; quiet < 3 && t < 600; t++) {
    const busy = await page.evaluate(
      () => !!window.__store.getState().regenProgress,
    );
    quiet = busy ? 0 : quiet + 1;
    await page.waitForTimeout(500);
  }
}

async function load(name, { material = MATERIAL } = {}) {
  const text = fs.readFileSync(path.join(PARTS, `${name}.pcad`), "utf8");
  await page.evaluate(
    (t) => window.__store.getState().loadDocument(JSON.parse(t)),
    text,
  );
  await page.waitForTimeout(2000);
  await settled();
  await page.evaluate((material) => {
    const st = window.__store.getState();
    st.selectItem(null);
    for (const i of st.items)
      if (i.type === "sketch" && i.visible !== false)
        st.toggleItemVisibility(i.id);
    if (!st.hideHiddenItems) st.toggleHideHiddenItems();
    st.setRenderMode("shaded");
    // setDefaultMaterial only reaches bodies made after it, so set each one.
    for (const i of window.__store.getState().items)
      if (i.type !== "sketch" && i.visible !== false)
        st.setItemMaterial(i.id, material);
  }, material);
  await page.locator(".home-button").click();
  await page.waitForTimeout(2000);
}

// Resizes or crops a PNG in the renderer and encodes it there as WebP, which
// Chromium can do and Node can't without another dependency.
async function save(name, png, model) {
  const url = await page.evaluate(
    async ({ b64, model }) => {
      const img = new Image();
      img.src = `data:image/png;base64,${b64}`;
      await img.decode();
      const src = document.createElement("canvas");
      src.width = img.width;
      src.height = img.height;
      const sc = src.getContext("2d");
      sc.drawImage(img, 0, 0);
      const out = document.createElement("canvas");
      const oc = out.getContext("2d");
      if (!model) {
        out.width = 1600;
        out.height = Math.round((img.height * 1600) / img.width);
        oc.imageSmoothingQuality = "high";
        oc.drawImage(img, 0, 0, out.width, out.height);
        return out.toDataURL("image/webp", 0.82);
      }
      // Crop to the model, then pad with the background so it sits centred:
      // a plain square crop ran off the render's edge and left a black strip.
      const { data, width, height } = sc.getImageData(
        0,
        0,
        img.width,
        img.height,
      );
      const bg = [...data.slice((5 * width + 5) * 4, (5 * width + 5) * 4 + 3)];
      let x0 = width,
        y0 = height,
        x1 = 0,
        y1 = 0;
      for (let y = 0; y < height; y++)
        for (let x = 0; x < width; x++) {
          const k = (y * width + x) * 4;
          const d = Math.max(
            Math.abs(data[k] - bg[0]),
            Math.abs(data[k + 1] - bg[1]),
            Math.abs(data[k + 2] - bg[2]),
          );
          if (d > 18) {
            x0 = Math.min(x0, x);
            y0 = Math.min(y0, y);
            x1 = Math.max(x1, x + 1);
            y1 = Math.max(y1, y + 1);
          }
        }
      const side = Math.round(Math.max(x1 - x0, y1 - y0) * 1.16);
      const k = 800 / side;
      out.width = out.height = 800;
      oc.fillStyle = `rgb(${bg.join(",")})`;
      oc.fillRect(0, 0, 800, 800);
      oc.imageSmoothingQuality = "high";
      const w = (x1 - x0) * k,
        h = (y1 - y0) * k;
      oc.drawImage(
        img,
        x0,
        y0,
        x1 - x0,
        y1 - y0,
        (800 - w) / 2,
        (800 - h) / 2,
        w,
        h,
      );
      return out.toDataURL("image/webp", 0.82);
    },
    { b64: png.toString("base64"), model },
  );
  const file = path.join(OUT, `${name}.webp`);
  fs.writeFileSync(file, Buffer.from(url.split(",")[1], "base64"));
  console.log("wrote", file);
}

const shot = async (n) => save(n, await page.screenshot(), false);
async function render(n, view = "iso") {
  const r = await page.evaluate(
    (view) =>
      window.__api.call("view.render", { view, width: 1600, height: 1200 }),
    view,
  );
  await save(n, Buffer.from(r.result.data, "base64"), true);
}

const scenes = {
  trophy: async () => {
    await load("trophy");
    await shot("app-trophy");
    await render("model-trophy");
  },
  box: async () => {
    await load("project-box");
    await render("model-box");
  },
  sketch: async () => {
    await load(process.env.SKETCH_DOC || "queen");
    // The most constrained sketch shows the dimensions off best.
    await page.evaluate(() => {
      const st = window.__store.getState();
      const sk = st.items
        .filter((i) => i.type === "sketch")
        .sort(
          (a, b) => (b.constraints?.length ?? 0) - (a.constraints?.length ?? 0),
        )[0];
      st.toggleItemVisibility(sk.id);
      st.selectItem(sk.id);
    });
    await page.waitForTimeout(3000);
    await shot("app-sketch");
    await page.keyboard.press("Escape");
  },
  variables: async () => {
    await load("project-box");
    await page.locator('[data-tooltip="Variables"]').click();
    await page.waitForTimeout(1500);
    await shot("app-variables");
    // Escape leaves the dialog open, and it then blocks every later click.
    await page.getByRole("button", { name: "Cancel" }).click();
  },
  pathtrace: async () => {
    await load("queen", {
      material: {
        ...MATERIAL,
        roughness: 0.15,
        clearcoat: 1,
        clearcoatRoughness: 0.05,
      },
    });
    await page.evaluate(() => window.__store.getState().setPathTraceView(true));
    await page.waitForTimeout(Number(process.env.PT_MS || 30000));
    await shot("app-pathtrace");
    await page.evaluate(() =>
      window.__store.getState().setPathTraceView(false),
    );
  },
  models: async () => {
    for (const n of [
      "medal",
      "queen",
      "king",
      "knight",
      "rook",
      "bishop",
      "vase",
    ]) {
      await load(n);
      await render(`model-${n}`);
    }
  },
};

for (const [n, run] of Object.entries(scenes)) {
  if (!want(n)) continue;
  try {
    await run();
  } catch (e) {
    console.log("failed", n, e.message.split("\n")[0]);
  }
}
await app.close();
