// Brings an STL or STEP file into the current project as a solid body.  The
// toolbar's Load / Import menu calls it to add to the open project, and the
// Projects dialog calls it after opening a new project named after the file.

import { useStore } from "../store";
import { maxItemId } from "../store/internals.js";
import { importStep } from "./occClient.js";
import { activePrecision } from "./resolution.js";
import { parseStl, finalizeImportedMesh } from "./importGeometry.js";
import { weldForImport, openMeshWarning } from "./importWeld.js";

export const SOLID_FILE_TYPES = ".stl,.step,.stp";

// Returns the new body's id.  Throws for a file it can't read.
export async function importSolidFile(file) {
  const ext = file.name.toLowerCase().split(".").pop();
  const baseName = file.name.replace(/\.[^.]+$/, "");
  if (ext === "stl") {
    const name = `${baseName} (STL)`;
    const { geometryData, report } = await weldForImport(
      parseStl(await file.arrayBuffer()).geometryData,
    );
    const id = addSolid(geometryData, name);
    const warning = openMeshWarning(name, report);
    if (warning) useStore.getState().showNotification(warning);
    return id;
  }
  if (ext === "step" || ext === "stp") {
    const res = await importStep({
      stepText: await file.text(),
      printPrecision: activePrecision(useStore.getState()),
    });
    const { geometryData } = finalizeImportedMesh(res.positions, res.indices);
    // The shape keeps its exact surfaces as the body's recipe; the mesh is
    // its drawing, at the current Resolution.
    return addSolid(
      { ...geometryData, edges: res.edges },
      `${baseName} (STEP)`,
      res.brep
        ? {
            kind: "importedShape",
            brep: res.brep,
            regeneratedAt: activePrecision(useStore.getState()),
          }
        : null,
    );
  }
  throw new Error(`${file.name} is not an STL or STEP file.`);
}

// `regenerator`: an imported STEP body's recipe, its exact shape.
function addSolid(geometryData, name, regenerator) {
  const s = useStore.getState();
  const id = maxItemId(s.history) + 1;
  s.addItem({
    id,
    name,
    type: "csg",
    children: [],
    geometryData,
    ...(regenerator ? { regenerator } : null),
    position: { x: 0, y: 0, z: 0 },
    rotation: { x: 0, y: 0, z: 0 },
    scale: { x: 1, y: 1, z: 1 },
  });
  useStore.getState().selectItem(id);
  return id;
}
