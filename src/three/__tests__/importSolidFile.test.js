// The import both the toolbar and the Projects dialog use for STL and STEP.
// What matters: the body lands in the project that is open, under the file's
// name, with an id no other item has, and a file it can't take is refused
// rather than imported as something else.

import { describe, it, expect, beforeAll } from "vitest";
import { ensureOcc } from "../occ/init.js";
import { useStore } from "../../store";
import { importSolidFile } from "../importSolidFile.js";

beforeAll(async () => {
  await ensureOcc();
}, 60000);

// A closed 20 mm binary-STL cube.
function cubeStl() {
  const tris = [];
  const quad = (a, b, c, d) => tris.push([a, b, c], [a, c, d]);
  const v = (x, y, z) => [x * 10, y * 10, z * 10];
  quad(v(-1, -1, 1), v(1, -1, 1), v(1, 1, 1), v(-1, 1, 1));
  quad(v(1, -1, -1), v(-1, -1, -1), v(-1, 1, -1), v(1, 1, -1));
  quad(v(1, -1, 1), v(1, -1, -1), v(1, 1, -1), v(1, 1, 1));
  quad(v(-1, -1, -1), v(-1, -1, 1), v(-1, 1, 1), v(-1, 1, -1));
  quad(v(-1, 1, 1), v(1, 1, 1), v(1, 1, -1), v(-1, 1, -1));
  quad(v(-1, -1, -1), v(1, -1, -1), v(1, -1, 1), v(-1, -1, 1));
  const buf = new ArrayBuffer(84 + tris.length * 50);
  const view = new DataView(buf);
  view.setUint32(80, tris.length, true);
  let o = 84;
  for (const t of tris) {
    o += 12;
    for (const p of t)
      for (const c of p) {
        view.setFloat32(o, c, true);
        o += 4;
      }
    o += 2;
  }
  return buf;
}

// Just what the import reads of a browser File.
const fileOf = (name, buffer) => ({
  name,
  arrayBuffer: async () => buffer,
  text: async () => new TextDecoder().decode(buffer),
});

describe("importSolidFile", () => {
  it("adds an STL as a body named after the file, with the next free id", async () => {
    useStore.getState().newDocument();
    useStore.getState().addItem({
      id: 7,
      name: "Cube 7",
      type: "cube",
      children: [],
      position: { x: 0, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0 },
      scale: { x: 1, y: 1, z: 1 },
    });

    const id = await importSolidFile(fileOf("bracket.stl", cubeStl()));

    const s = useStore.getState();
    const body = s.items.find((i) => i.id === id);
    expect(id, `ids ${s.items.map((i) => i.id)}`).toBe(8);
    expect(body.name).toBe("bracket (STL)");
    expect(body.type).toBe("csg");
    expect(body.geometryData.positions.length).toBeGreaterThan(0);
    expect(s.selectedId).toBe(id);
  }, 60000);

  it("refuses a file that is neither STL nor STEP, adding nothing", async () => {
    useStore.getState().newDocument();
    await expect(
      importSolidFile(fileOf("design.json", new ArrayBuffer(4))),
    ).rejects.toThrow("design.json is not an STL or STEP file.");
    expect(useStore.getState().items).toHaveLength(0);
  });
});
