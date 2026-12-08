// Phase machines for the tools that CREATE or place geometry -- box,
// measure, plane, 3D pattern, mirror, boolean, project, split, point-to-point
// and sweep/loft.  Pick/param bookkeeping that replaces its own slot; `get`
// is only for the timeline Edits, which move the timeline as they open and
// close.

import { TOOL_RESET_PATCH } from "./uiToolReset.js";

// A timeline Edit of a step that makes bodies opens its tool on the step
// BEFORE it, so the view shows that step's inputs rather than the result
// being changed.  Confirming lands back on the edited step
// (updateCreatedEntry); returns the step's instruction, or null.
export const openOnStepBefore = (get, entryId, isKind) => {
  const { history, restoreToHistory } = get();
  const idx = history.findIndex((h) => h.id === entryId);
  const inst = history[idx]?.instruction;
  if (idx < 1 || !isKind(inst)) return null;
  restoreToHistory(history[idx - 1].id);
  return inst;
};

// ...and a cancel puts the user back on it.  After a confirm the timeline is
// already there (null when it is the tip), so this does nothing.
export const leaveEdit = (get, tool) => {
  const { activeHistoryId, restoreToHistory } = get();
  if (
    tool?.editEntryId != null &&
    activeHistoryId != null &&
    activeHistoryId !== tool.editEntryId
  )
    restoreToHistory(tool.editEntryId);
};

const recipeOf = (inst) => inst?.type === "create" && inst.item?.regenerator;

export const createUiConstructToolsSlice = (set, get) => ({
  openBoxDialog: (id) => set({ boxDialog: { id } }),
  openBoxCreate: (type, position) =>
    set({ boxDialog: { create: { type, position } } }),
  closeBoxDialog: () => set({ boxDialog: null }),

  startMeasureTool: () =>
    set({ ...TOOL_RESET_PATCH, measureTool: { picks: [] } }),
  cancelMeasureTool: () => set({ measureTool: null }),
  // Add a clicked entity (3D); keep at most the last two so a third click starts
  // a fresh distance from the previous pick.
  addMeasurePick: (entity) =>
    set((s) => {
      if (!s.measureTool || !entity) return {};
      const picks = [...s.measureTool.picks, entity];
      while (picks.length > 2) picks.shift();
      return { measureTool: { ...s.measureTool, picks } };
    }),
  clearMeasurePicks: () =>
    set((s) => (s.measureTool ? { measureTool: { picks: [] } } : {})),
  setPlanePickActive: (v) => set({ planePickActive: v || false }),
  // A base picked by 3 points or a face during an Edit stays that Edit.
  startPlaneTool: (base) =>
    set((state) => ({
      ...TOOL_RESET_PATCH,
      planeTool: {
        base,
        rot: { x: 0, y: 0, z: 0 },
        offset: 0,
        ...(state.planeTool?.editEntryId != null && {
          editEntryId: state.planeTool.editEntryId,
        }),
      },
    })),
  updatePlaneTool: (partial) =>
    set((state) =>
      state.planeTool ? { planeTool: { ...state.planeTool, ...partial } } : {},
    ),
  cancelPlaneTool: () => {
    leaveEdit(get, get().planeTool);
    set({ planeTool: null });
  },
  // A plane remembers the base and adjustments it was made from
  // (`planeInputs`); one from before that starts from where it is.
  beginPlaneEdit: (entryId) => {
    const inst = openOnStepBefore(
      get,
      entryId,
      (i) => i?.type === "create" && i.item?.type === "plane",
    );
    if (!inst) return;
    const it = inst.item;
    const saved = it.planeInputs;
    set({
      ...TOOL_RESET_PATCH,
      planeTool: {
        base: saved?.base ?? { position: it.position, rotation: it.rotation },
        rot: saved?.rot ?? { x: 0, y: 0, z: 0 },
        offset: saved?.offset ?? 0,
        editEntryId: entryId,
      },
    });
  },
  // Mirror / circular / rectangular patterns all act on whole objects, so they
  // lock the selection widget to Object mode while active.
  startPattern3d: (v) =>
    set({
      ...TOOL_RESET_PATCH,
      pattern3dTool: v,
      selectionOverride: ["object"],
    }),
  updatePattern3d: (partial) =>
    set((state) =>
      state.pattern3dTool
        ? { pattern3dTool: { ...state.pattern3dTool, ...partial } }
        : {},
    ),
  cancelPattern3d: () => {
    leaveEdit(get, get().pattern3dTool);
    set({
      pattern3dTool: null,
      circularAxisPick: false,
      selectionOverride: null,
    });
  },
  // A circular or rectangular pattern reopens Pattern3dDialog, a mirror
  // MirrorDialog, each seeded from the step's recipe.
  beginPatternEdit: (entryId) => {
    const inst = openOnStepBefore(get, entryId, (i) =>
      ["circular", "rectangular", "mirror"].includes(
        recipeOf(i)?.kind === "pattern3d" && recipeOf(i).patternType,
      ),
    );
    if (!inst) return;
    const r = inst.item.regenerator;
    if (r.patternType === "mirror") {
      set({
        ...TOOL_RESET_PATCH,
        mirror3dTool: {
          editEntryId: entryId,
          objectIds: [r.sourceId],
          planeId: r.planeId,
        },
        selectionOverride: ["object"],
        selectedId: r.sourceId,
        selectedIds: [r.sourceId],
      });
      return;
    }
    set({
      ...TOOL_RESET_PATCH,
      pattern3dTool: {
        editEntryId: entryId,
        recipe: r,
        patternType: r.patternType,
        sourceId: r.sourceId,
        ...(r.patternType === "circular" && {
          axis: { origin: r.axisOrigin, dir: r.axisDir },
        }),
      },
      selectionOverride: ["object"],
    });
  },
  setCircularAxisPick: (v) => set({ circularAxisPick: !!v }),
  startMirror3d: (seed) =>
    set({
      ...TOOL_RESET_PATCH,
      mirror3dTool: seed || {},
      selectionOverride: ["object"],
    }),
  cancelMirror3d: () => {
    leaveEdit(get, get().mirror3dTool);
    set({ mirror3dTool: null, selectionOverride: null });
  },

  startBooleanTool: (operation) =>
    set({
      ...TOOL_RESET_PATCH,
      booleanTool: { operation },
      selectionOverride: ["object"],
      additiveObjectPick: true,
    }),
  cancelBooleanTool: () => {
    leaveEdit(get, get().booleanTool);
    set({
      booleanTool: null,
      selectionOverride: null,
      additiveObjectPick: false,
      booleanCutIds: [],
    });
  },
  // The inputs come selected, target first, as the dialog seeds from them.
  beginBooleanEdit: (entryId) => {
    const inst = openOnStepBefore(
      get,
      entryId,
      (i) => recipeOf(i)?.kind === "boolean",
    );
    if (!inst) return;
    const r = inst.item.regenerator;
    set({
      ...TOOL_RESET_PATCH,
      booleanTool: {
        operation: r.op,
        editEntryId: entryId,
        inputIds: r.inputIds,
      },
      selectionOverride: ["object"],
      additiveObjectPick: true,
      selectedId: r.inputIds[0],
      selectedIds: [...r.inputIds],
    });
  },
  // An Edit can change the operation; `inputIds` carries the picks across.
  setBooleanOperation: (operation, inputIds) =>
    set((state) =>
      state.booleanTool
        ? { booleanTool: { ...state.booleanTool, operation, inputIds } }
        : {},
    ),
  setAdditiveObjectPick: (v) => set({ additiveObjectPick: !!v }),
  setBooleanCutIds: (ids) => set({ booleanCutIds: [...ids] }),
  startProjectTool: () =>
    set({ ...TOOL_RESET_PATCH, projectTool: { shapes: [] } }),
  addProjectShapes: (shapes) =>
    set((state) =>
      state.projectTool
        ? { projectTool: { shapes: [...state.projectTool.shapes, ...shapes] } }
        : {},
    ),
  cancelProjectTool: () => set({ projectTool: null }),

  startSplit3d: (seed) =>
    set({
      ...TOOL_RESET_PATCH,
      splitTool: {
        objectId: null,
        objectName: null,
        cutFrame: null,
        cutLabel: null,
        ...(seed || {}),
      },
      splitPick: "object",
    }),
  updateSplit3d: (partial) =>
    set((state) =>
      state.splitTool ? { splitTool: { ...state.splitTool, ...partial } } : {},
    ),
  cancelSplit3d: () => {
    leaveEdit(get, get().splitTool);
    set({ splitTool: null, splitPick: null, toolError: null });
  },
  // Only a plane cut has a recipe to edit; separating a union's pieces has
  // nothing to change.
  beginSplitEdit: (entryId) => {
    const inst = openOnStepBefore(
      get,
      entryId,
      (i) =>
        i?.type === "createGroup" &&
        i.items?.[0]?.regenerator?.kind === "split",
    );
    if (!inst) return;
    const r = inst.items[0].regenerator;
    const source = get().items.find((i) => i.id === r.sourceId);
    set({
      ...TOOL_RESET_PATCH,
      splitTool: {
        editEntryId: entryId,
        objectId: r.sourceId,
        objectName: source?.name ?? null,
        cutFrame: r.plane,
        cutLabel: "as before",
        consumed: [r.sourceId],
      },
      splitPick: null,
    });
  },
  setSplitPick: (v) => set({ splitPick: v || null }),

  startPointToPointTool: () =>
    set({
      ...TOOL_RESET_PATCH,
      pointToPointTool: { picking: "A", a: null, b: null },
    }),
  cancelPointToPointTool: () => set({ pointToPointTool: null }),
  // Arm one of the two picks (toggles off if already armed).
  setPointToPointPicking: (which) =>
    set((s) =>
      s.pointToPointTool
        ? {
            pointToPointTool: {
              ...s.pointToPointTool,
              picking: s.pointToPointTool.picking === which ? null : which,
            },
          }
        : {},
    ),
  // Store a picked vertex { itemId, point } for A or B; auto-advance A→B.
  setPointToPointPoint: (which, itemId, point) =>
    set((s) => {
      if (!s.pointToPointTool) return {};
      const t = {
        ...s.pointToPointTool,
        [which === "A" ? "a" : "b"]: { itemId, point },
      };
      t.picking = which === "A" && !t.b ? "B" : null;
      return { pointToPointTool: t };
    }),
  // Face to Ground: works on one body. It starts on the selected body when
  // there is one (straight into the face pick), else asks for a body first.
  // `picking` is "object", "face" or null.
  startFaceToGroundTool: () =>
    set((s) => {
      const it = s.items.find((i) => i.id === s.selectedId);
      const itemId = it && it.type !== "sketch" ? it.id : null;
      return {
        ...TOOL_RESET_PATCH,
        faceToGroundTool: {
          picking: itemId != null ? "face" : "object",
          itemId,
          face: null,
        },
      };
    }),
  cancelFaceToGroundTool: () => set({ faceToGroundTool: null }),
  setFaceToGroundPicking: (mode) =>
    set((s) =>
      s.faceToGroundTool
        ? { faceToGroundTool: { ...s.faceToGroundTool, picking: mode } }
        : {},
    ),
  // A new body becomes the selection too, and drops any face picked on the
  // old one.
  setFaceToGroundObject: (itemId) =>
    set((s) =>
      s.faceToGroundTool
        ? {
            selectedId: itemId,
            selectedIds: [itemId],
            faceToGroundTool: { picking: "face", itemId, face: null },
          }
        : {},
    ),
  setFaceToGroundFace: (itemId, normal, point) =>
    set((s) =>
      s.faceToGroundTool
        ? {
            faceToGroundTool: {
              picking: null,
              itemId,
              face: { itemId, normal, point },
            },
          }
        : {},
    ),
  setSweepSelectMode: (v) =>
    set({
      sweepSelectMode: v,
      // A sweep tool is exclusive with the face-select tools.
      ...(v
        ? {
            chamferSelectMode: null,
            pushPullSelectMode: null,
            selectionOverride: null,
          }
        : null),
    }),
  startSweepTool: (kind) =>
    set({
      ...TOOL_RESET_PATCH,
      sweepSelectMode: {
        kind,
        profile: null,
        axis: null,
        secondProfile: null,
        params: { rotations: 1, offsetPerRotation: 0, prism: false, sides: 6 },
      },
    }),
  cancelSweepTool: () =>
    set({ sweepSelectMode: null, sweepRetargetTarget: null }),
  setSweepProfile: (profile) =>
    set((state) =>
      state.sweepSelectMode
        ? { sweepSelectMode: { ...state.sweepSelectMode, profile } }
        : {},
    ),
  setSweepAxis: (axis) =>
    set((state) =>
      state.sweepSelectMode
        ? { sweepSelectMode: { ...state.sweepSelectMode, axis } }
        : {},
    ),
  // Pipe path: { sketchId, shapeIdx } of a line in the path sketch.
  setSweepPath: (path) =>
    set((state) =>
      state.sweepSelectMode
        ? { sweepSelectMode: { ...state.sweepSelectMode, path } }
        : {},
    ),
  // Loft second profile (the loop to loft to, on a parallel plane).
  setSweepSecondProfile: (secondProfile) =>
    set((state) =>
      state.sweepSelectMode
        ? { sweepSelectMode: { ...state.sweepSelectMode, secondProfile } }
        : {},
    ),
  // Which loft profile the next click sets ("start" | "end") — driven by the loft
  // dialog's pick buttons so either end can be (re)chosen.
  setSweepLoftPick: (loftPick) =>
    set((state) =>
      state.sweepSelectMode
        ? { sweepSelectMode: { ...state.sweepSelectMode, loftPick } }
        : {},
    ),
  setSweepParams: (partial) =>
    set((state) =>
      state.sweepSelectMode
        ? {
            sweepSelectMode: {
              ...state.sweepSelectMode,
              params: { ...state.sweepSelectMode.params, ...partial },
            },
          }
        : {},
    ),
  setSweepRetargetTarget: (target) => set({ sweepRetargetTarget: target }),
});
