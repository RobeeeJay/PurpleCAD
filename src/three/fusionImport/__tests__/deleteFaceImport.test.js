// Fusion's Delete Face on a faceted body: a converted mesh loses single
// triangles, the faces round them extended over the gap.  The body is a
// block with a wedge whose end wall lies in the block's side, so the import
// sew would merge that wall into the side unless the triangles a later
// Delete Face removes are kept apart.
import { describe, it, expect } from "vitest";
import { useStore } from "../../../store";
import { planFromProbe, PROBE_VERSION } from "../plan.js";
import { executeFusionPlan } from "../execute.js";
import { meshVolume } from "../meshes.js";
import { recalculateTimeline } from "../../regenerateOrchestrator.js";
import { flushWedgeMesh } from "../../occ/__tests__/fixtures/flushWedge.js";

const state = () => useStore.getState();
const wedge = flushWedgeMesh();

// The wedge mesh as a binary STL, in Fusion's frame (cm, Z up).
function wedgeStl() {
  const n = wedge.idx.length / 3;
  const buf = new ArrayBuffer(84 + 50 * n);
  const view = new DataView(buf);
  view.setUint32(80, n, true);
  for (let t = 0; t < n; t++)
    for (let j = 0; j < 3; j++)
      for (let k = 0; k < 3; k++)
        view.setFloat32(
          84 + 50 * t + 12 + 12 * j + 4 * k,
          wedge.pos[wedge.idx[t * 3 + j] * 3 + k],
          true,
        );
  return buf;
}

const mesh = {
  type: "adsk::fusion::MeshBody",
  name: "Scan",
  file: "d-mesh-1.stl",
  triangles: wedge.idx.length / 3,
  isClosed: true,
  volume: 16.25,
  component: "Part",
};

// Fusion's point on each face is one of its corners, which lies on the
// triangles beside it too; the centroid is inside it.
const deleted = wedge.faces.map((f) => ({
  type: "adsk::fusion::BRepFace",
  surface: "Plane",
  centroid: [f.cx, f.cy, f.cz],
  normal: [f.nx, f.ny, f.nz],
  point: [2, 1, 1],
  edges: 3,
}));

const probe = () => ({
  format: "purplecad-fusion-probe",
  version: PROBE_VERSION,
  userParameters: [],
  occurrences: [],
  timeline: [
    {
      name: "Base Mesh Feature1",
      entityType: "adsk::fusion::Feature",
      component: "Part",
      entity: { bodies: { items: [] } },
      meshBodies: [mesh],
    },
    {
      name: "Convert Mesh1",
      entityType: "adsk::fusion::MeshConvertFeature",
      component: "Part",
      entity: {
        meshConvertMethodType: 0,
        inputBodies: [mesh],
        bodies: { items: [{ type: "adsk::fusion::BRepBody", name: "Scan" }] },
      },
    },
    {
      name: "DeleteFace1",
      entityType: "adsk::fusion::DeleteFaceFeature",
      component: "Part",
      entity: {
        bodies: { items: [{ type: "adsk::fusion::BRepBody", name: "Scan" }] },
        deletedFaces: { error: "3 : Didn't roll editing feature back." },
      },
      inputs: { deletedFaces: deleted },
    },
  ],
});

const body = () =>
  state().items.find((i) => i.name === "Scan" && i.visible !== false);
// Height of the drawn body along the scene's Y, Fusion's Z.
const height = (item) => {
  const p = item.geometryData.positions;
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = 1; i < p.length; i += 3) {
    lo = Math.min(lo, p[i]);
    hi = Math.max(hi, p[i]);
  }
  return hi - lo;
};

describe("Fusion Delete Face", () => {
  it("deletes a faceted body's triangles and leaves the block they stood on", async () => {
    state().newDocument();
    const plan = planFromProbe(probe());
    expect(plan.report).toEqual([]);
    expect(plan.steps.map((s) => s.kind)).toEqual([
      "mesh",
      "meshConvert",
      "deleteFaces",
    ]);
    const files = new Map([["d-mesh-1.stl", wedgeStl()]]);
    const result = await executeFusionPlan(plan, { meshFiles: files });
    expect(result.failed, result.notes.join("\n")).toEqual([]);
    const v = Math.abs(meshVolume(body().geometryData));
    expect(v, `volume ${v}`).toBeCloseTo(16, 6);
    expect(height(body()), "the wedge is gone").toBeCloseTo(1, 6);
    expect(body().regenerator.kind).toBe("deleteFaces");

    // A recalculation rebuilds it from the mesh, sewn the same way.
    await recalculateTimeline(true);
    expect(body().regenerator.regenFailed, "rebuilt").toBe(false);
    const after = Math.abs(meshVolume(body().geometryData));
    expect(after, `volume after a recalc ${after}`).toBeCloseTo(16, 6);
  }, 60000);

  it("fails the step when the triangles aren't kept apart, saying why", async () => {
    // Why the mesh step carries them: merged, the end wall is part of the
    // block's side and can't be deleted alone.
    state().newDocument();
    const plan = planFromProbe(probe());
    for (const s of plan.steps) delete s.keepApart;
    const files = new Map([["d-mesh-1.stl", wedgeStl()]]);
    const result = await executeFusionPlan(plan, { meshFiles: files });
    expect(result.failed).toEqual(["DeleteFace1"]);
    expect(result.notes.join("\n")).toMatch(
      /DeleteFace1: The faces around them can't be extended/,
    );
  }, 60000);
});
