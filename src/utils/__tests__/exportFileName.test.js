import { describe, it, expect } from "vitest";
import { exportFileName } from "../exportFileName.js";

describe("exportFileName", () => {
  // An exported file used to be "scene.png" whatever the project was, so
  // every image from every project landed under the same name.
  it("names a whole-scene export after the project", () => {
    expect(exportFileName("Project Box")).toBe("Project Box");
  });

  it("adds each selected object's name after a minus", () => {
    expect(exportFileName("Project Box", ["Lid"])).toBe("Project Box-Lid");
    expect(exportFileName("Project Box", ["Lid", "Base"])).toBe(
      "Project Box-Lid-Base",
    );
  });

  it("falls back to scene for a project with no name", () => {
    expect(exportFileName("", ["Lid"])).toBe("scene-Lid");
    expect(exportFileName(undefined)).toBe("scene");
  });

  // A name with a slash would otherwise be read as a folder.
  it("replaces characters a file name can't hold", () => {
    expect(exportFileName("A/B", ['C:"D"'])).toBe("A_B-C_D_");
  });

  it("keeps a long selection under the file-name limit", () => {
    const names = Array.from({ length: 40 }, (_, i) => `Bracket ${i + 1}`);
    const name = exportFileName("Shelving", names);
    expect(name.length, name).toBeLessThanOrEqual(200);
    expect(name.startsWith("Shelving-Bracket 1-Bracket 2")).toBe(true);
  });
});
