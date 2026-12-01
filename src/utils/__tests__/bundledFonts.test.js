// The app ships its own typefaces so text looks the same on every OS. Two
// ways that quietly stops being true: a font file or its licence goes
// missing, or new code names a generic family ("monospace", "sans-serif") and
// gets whatever the OS maps it to -- a canvas label does so silently.
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(__dirname, "../../..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");

function sourceFiles(dir) {
  const out = [];
  for (const e of fs.readdirSync(path.join(root, dir), {
    withFileTypes: true,
  })) {
    // posix separators on every OS, so the allow-list below matches on
    // Windows too (path.join gave "src\\utils\\appFonts.js" there).
    const p = path.posix.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== "__tests__") out.push(...sourceFiles(p));
    } else if (/\.(js|jsx|css)$/.test(e.name)) out.push(p);
  }
  return out;
}

describe("bundled fonts", () => {
  it("every font file fonts.css names is in the repo", () => {
    const css = read("src/styles/fonts.css");
    const urls = [...css.matchAll(/url\("([^"]+)"\)/g)].map((m) => m[1]);
    expect(urls.length, "font files named").toBe(4);
    const missing = urls.filter(
      (u) => !fs.existsSync(path.join(root, "src/styles", u)),
    );
    expect(missing, "named but not in the repo").toEqual([]);
  });

  // The OFL requires its text to travel with the fonts; licenses/ is copied
  // into the packaged app.
  it("ships each font's licence", () => {
    for (const f of ["Figtree-OFL.txt", "RobotoMono-OFL.txt"])
      expect(read(`licenses/fonts/${f}`), f).toMatch(
        /SIL OPEN FONT LICENSE Version 1\.1/,
      );
  });

  it("no source names a generic family except as a fallback", () => {
    // A generic family is fine only after a named font in the same stack:
    // appFonts.js and theme.css's stacks.
    const allowed = new Set(["src/utils/appFonts.js", "src/styles/theme.css"]);
    const strays = [];
    for (const f of sourceFiles("src")) {
      if (allowed.has(f)) continue;
      read(f)
        .split("\n")
        .forEach((line, i) => {
          if (/^\s*(\/\/|\/?\*)/.test(line)) return; // comments
          if (/["'`;:\s](monospace|sans-serif|serif)\s*["'`;,]/.test(line))
            strays.push(`${f}:${i + 1}: ${line.trim()}`);
        });
    }
    expect(strays, "generic font families in use").toEqual([]);
  });
});
