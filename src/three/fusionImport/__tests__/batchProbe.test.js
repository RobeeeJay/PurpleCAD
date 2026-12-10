import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";

// The batch probe is a Fusion script in Python, kept in the repo only.  Its
// tests run it against a stand-in for Fusion's API; running them here means a
// change to it, or to the PurpleCADProbe it loads, is checked with the rest.
describe("the Fusion batch probe script", () => {
  it("passes its own tests against a stand-in Fusion API", () => {
    // Windows usually names the interpreter python, not python3.
    const run = (exe) =>
      spawnSync(exe, ["tools/fusion-probe/test_batch_probe.py"], {
        encoding: "utf8",
        env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
      });
    let r = run("python3");
    if (r.error?.code === "ENOENT") r = run("python");
    expect(r.error, "no python3 or python on PATH").toBeUndefined();
    expect(r.status, r.stderr).toBe(0);
  });
});
