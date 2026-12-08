// Timeline navigation: reorder and delete history entries, and global
// undo / redo.  Spread into the store by createHistorySlice.

import {
  replayUpTo,
  withUndo,
  withOrphanFlags,
  saveTimeline,
  saveVariables,
  markCsgDirtyReached,
  relinkSourceChain,
  dirtyReached,
  UNDO_LIMIT,
} from "./internals.js";
import { entryWrites, reachedEntries } from "./timelineDeps.js";

export const createHistoryNavSlice = (set) => ({
  reorderHistory: (fromId, beforeId) =>
    set((state) => {
      const fromIdx = state.history.findIndex((h) => h.id === fromId);
      if (fromIdx <= 0) return {};

      let toIdx =
        beforeId === null
          ? state.history.length
          : state.history.findIndex((h) => h.id === beforeId);
      if (toIdx === 0) return {};
      if (toIdx === fromIdx || toIdx === fromIdx + 1) return {};

      let rawHistory = [...state.history];
      const [moved] = rawHistory.splice(fromIdx, 1);
      const insertAt = toIdx > fromIdx ? toIdx - 1 : toIdx;
      rawHistory.splice(insertAt, 0, moved);

      // A reorder changes what each op in the affected span builds ON — but the
      // ops carry FROZEN source snapshots from the old order (a chamfer moved
      // before an emboss still holds the embossed body as its source, and the
      // emboss then re-stamps on top of it: doubled relief).  Re-bind the moved
      // item's source chain to the NEW accumulation order and flag the steps
      // the move reaches so the recalc genuinely replays the new order instead
      // of trusting stale snapshots/baked meshes (mirrors deleteHistoryEntry).
      // Only a step on the same body changes that chain: moving a chamfer past
      // a step on another body rebuilds nothing.
      const movedInst = moved.instruction;
      const affectedId =
        movedInst?.type === "modify"
          ? movedInst.itemId
          : (movedInst?.item?.id ?? null);
      const firstAffected = Math.min(fromIdx, insertAt);
      const crossed = rawHistory
        .slice(firstAffected, Math.max(fromIdx, insertAt) + 1)
        .filter((e) => e !== moved);
      if (
        affectedId != null &&
        crossed.some((e) => entryWrites(e.instruction).includes(affectedId))
      )
        rawHistory = relinkSourceChain(rawHistory, affectedId, firstAffected);
      const { history: dirtied, reached } = dirtyReached(
        state.history,
        rawHistory,
      );
      rawHistory = dirtied;

      const activeIdx =
        state.activeHistoryId !== null
          ? rawHistory.findIndex((h) => h.id === state.activeHistoryId)
          : rawHistory.length - 1;
      const items = markCsgDirtyReached(
        replayUpTo(
          rawHistory,
          activeIdx !== -1 ? activeIdx : rawHistory.length - 1,
        ),
        rawHistory,
        reached,
      );

      saveTimeline(rawHistory, state.activeHistoryId);
      return Object.assign(
        { history: withOrphanFlags(rawHistory), items },
        withUndo(state),
      );
    }),

  deleteHistoryEntry: (historyId) =>
    set((state) => {
      if (state.history.length <= 1) return {};
      const deletedIndex = state.history.findIndex((h) => h.id === historyId);
      if (deletedIndex <= 0) return {};

      // If the deleted step was an in-place op on an item (chamfer, emboss, …),
      // re-point the sources of any LATER ops on that same item so the deleted
      // layer is spliced out of their frozen source chains — otherwise a
      // downstream emboss keeps rebuilding the removed chamfer.
      const deletedInst = state.history[deletedIndex].instruction;
      const affectedId =
        deletedInst?.type === "modify" ? deletedInst.itemId : null;

      let rawHistory = state.history.filter((h) => h.id !== historyId);
      if (affectedId != null)
        rawHistory = relinkSourceChain(rawHistory, affectedId, deletedIndex);
      // The steps that built on what the deleted one wrote rebuild from the
      // shortened chain.
      const { history: dirtied, reached } = dirtyReached(
        state.history,
        rawHistory,
      );
      rawHistory = dirtied;

      let newActiveId = state.activeHistoryId;
      if (newActiveId === historyId) {
        const fallback = rawHistory[Math.max(0, deletedIndex - 1)];
        newActiveId = fallback ? fallback.id : null;
      }
      if (
        rawHistory.length > 0 &&
        newActiveId === rawHistory[rawHistory.length - 1].id
      ) {
        newActiveId = null;
      }

      const activeIdx =
        newActiveId !== null
          ? rawHistory.findIndex((h) => h.id === newActiveId)
          : rawHistory.length - 1;
      const items = markCsgDirtyReached(
        replayUpTo(rawHistory, activeIdx),
        rawHistory,
        reached,
      );

      saveTimeline(rawHistory, newActiveId);
      return Object.assign(
        {
          history: withOrphanFlags(rawHistory),
          activeHistoryId: newActiveId,
          items,
        },
        withUndo(state),
      );
    }),

  undo: () =>
    set((state) => {
      if (state.undoStack.length === 0) return {};
      const snapshot = state.undoStack[state.undoStack.length - 1];
      const idx =
        snapshot.activeHistoryId !== null
          ? snapshot.history.findIndex((h) => h.id === snapshot.activeHistoryId)
          : snapshot.history.length - 1;
      // The restored timeline carries its own geometry; only the bodies of
      // the steps it differs at, and of what builds on them, can be stale.
      const items = markCsgDirtyReached(
        replayUpTo(
          snapshot.history,
          idx !== -1 ? idx : snapshot.history.length - 1,
        ),
        snapshot.history,
        reachedEntries(state.history, snapshot.history),
      );
      saveTimeline(snapshot.history, snapshot.activeHistoryId);
      // Older snapshots (pre-variable-undo) have no `variables` — keep current.
      const variables = snapshot.variables ?? state.variables;
      saveVariables(variables);
      return {
        history: snapshot.history,
        activeHistoryId: snapshot.activeHistoryId,
        items,
        variables,
        selectedId: null,
        selectedIds: [],
        undoStack: state.undoStack.slice(0, -1),
        redoStack: [
          ...state.redoStack,
          {
            history: state.history,
            activeHistoryId: state.activeHistoryId,
            variables: state.variables,
          },
        ].slice(-UNDO_LIMIT),
      };
    }),

  redo: () =>
    set((state) => {
      if (state.redoStack.length === 0) return {};
      const snapshot = state.redoStack[state.redoStack.length - 1];
      const idx =
        snapshot.activeHistoryId !== null
          ? snapshot.history.findIndex((h) => h.id === snapshot.activeHistoryId)
          : snapshot.history.length - 1;
      // The restored timeline carries its own geometry; only the bodies of
      // the steps it differs at, and of what builds on them, can be stale.
      const items = markCsgDirtyReached(
        replayUpTo(
          snapshot.history,
          idx !== -1 ? idx : snapshot.history.length - 1,
        ),
        snapshot.history,
        reachedEntries(state.history, snapshot.history),
      );
      saveTimeline(snapshot.history, snapshot.activeHistoryId);
      const variables = snapshot.variables ?? state.variables;
      saveVariables(variables);
      return {
        history: snapshot.history,
        activeHistoryId: snapshot.activeHistoryId,
        items,
        variables,
        selectedId: null,
        selectedIds: [],
        redoStack: state.redoStack.slice(0, -1),
        undoStack: [
          ...state.undoStack,
          {
            history: state.history,
            activeHistoryId: state.activeHistoryId,
            variables: state.variables,
          },
        ].slice(-UNDO_LIMIT),
      };
    }),
});
