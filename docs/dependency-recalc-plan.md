# Recalculating Only What an Edit Reaches

Change the depth of one extrude near the top of a timeline, and the recalc rebuilds every geometry step after it. That includes the chamfer on a completely different body, the texture on the lid, and the Split of an imported STL that took four seconds the first time and takes four seconds again. Not one of those steps reads the extrude you changed. Reordering is worse: drag a step one place up past a step it has nothing to do with, and everything after it rebuilds, although the two could have swapped without anything changing at all.

This note asks whether the timeline could rebuild only the steps an edit actually reaches. It's done by following the dependencies each step already names, a per-entry dependency graph. It measures what that would save on real documents and checks the rule against a real recalc. The recommendation at the end has since been built; [What Was Built](#what-was-built) says how, and what the guard test found on the way.

## How It Works Today

Every timeline entry carries a `dirty` flag, and the recalc (`regenerateOrchestrator.js#runRecalcPass`) rebuilds a geometry step when it is dirty. It reuses the step's cached result when it isn't (`entryCacheValid`). Only steps that cost OCC time count as geometry steps here: a Boolean, a fused or cut extrude, a Split, and any modify step that carries a regenerator (chamfer, shell, emboss, texture and the rest). A plain extrude or a primitive is drawn by the scene and costs nothing to "rebuild".

The flag is set by forward invalidation: an edit marks its entry and every entry after it.

- `invalidateEdit` (internals.js) dirties from `firstChangedIndex`, the first entry the edit rewrote.
- `commitEntryEdit` dirties from the entry after a timeline Edit.
- `reorderHistory` and `deleteHistoryEntry` dirty from the first index the move or delete touched.
- `setVariables` dirties from `firstEntryNaming`, the first entry whose strings name a changed variable (or one computed from it).

Two things already keep this from being as bad as it sounds. The recalc only runs up to the step you're looking at, the JIT bound, so steps after it wait until you go there. And a body deleted before anything reads it is skipped (`unseenBeforeDelete`). The invalidation itself is still "everything after this point", though. A `firstChangedIndex` rather than a "mark everything" was the last round of this (see `dirtyFromStep.test.js`); a dependency rule is the next.

## Basic Design: Follow the Ids

A step only ever builds on something it names. The timeline doesn't hold live references; it holds ids. An extrude names its sketch (`profile.sketchId`), and a fused extrude names one per prism (`extrudeDefs[].profile.sketchId`) plus its hosts (`inputIds`). A Boolean names its inputs, and a pattern or mirror its `sourceId` and `planeId`. A Split's pieces name their `sourceId`. A modify step names the body it changes (`itemId`). An emboss names the sketches of its `profiles`. A variable is named in a formula string. And every step writes the ids it creates or changes.

So "does step B depend on step A?" has a mechanical answer, and the whole graph falls out of one forward pass. Here is the rule as the measurements below ran it:

```js
// reads(e): every id under a key ending "Id"/"Ids" (except id, parentId,
//   hostSolidId), plus the body a modify/transform/delete acts on, plus the
//   variables its strings name.
// writes(e): the ids it creates (create, createGroup) or changes (modify,
//   transform, delete).
const tainted = new Set();
for (let j = first; j < history.length; j++) {
  if (isRoot(j) || reads(j).some((id) => tainted.has(id))) {
    markDirty(j);
    for (const id of writes(j)) tainted.add(id);
  }
}
```

An edited entry is a root. It taints what it writes, and any later step that reads a tainted id rebuilds and taints what *it* writes. A step on the same body as a root is caught by the same rule, since a modify reads the body it changes. `hostSolidId` is left out on purpose: a sketch placed on a face takes a copy of the frame, and the host id is only used when an extrude is made, to pick the body to cut or join, which is then stored as that extrude's `inputIds`. The plane case, where the copy *should* follow, is handled by rewriting the sketch's entry when the plane is edited (`carrySketchesWithPlane`). That makes the sketch a root in its own right.

### Reorders, Inserts and Deletes

An edit has an obvious root. A reorder doesn't: nothing was "changed", only moved. The general version is an input signature per step: the step's own instruction, plus, for each id it reads, which entry last wrote that id before it. A step needs rebuilding exactly when its signature differs between the old order and the new. That covers insert and delete in the same breath. Two steps that share no ids can swap without either signature changing, so the swap rebuilds nothing. Two that do share an id rebuild, along with everything downstream of them. The measurements below use the simpler check for an adjacent swap (do the two steps touch a common id?), which gives the same answer for that case.

## What It Would Save

So is it worth it? I ran the rule over 37 documents: the 27 in `test-files/` and the 10 part documents the e2e suite saves (`test-results/parts/`, from the run on this branch). Fusion imports weren't included, since those files are private. For every create, group or modify step I counted the geometry steps each rule would rebuild, assuming you're viewing the tip. I did the same for every adjacent pair swapped, and for every variable changed.

Over all 37 documents:

| Change | Possible | Steps rebuilt today | By dependency | Saving |
|---|---|---|---|---|
| Edit a step | 247 edits | 817 | 555 | 32% |
| Swap two adjacent steps | 264 swaps | 922 | 396 | 57% |
| Change a variable | 114 changes | 48 | 44 | 8% |

The saving isn't spread evenly. **24 of the 37 documents save nothing on an edit**: they are one body built up step by step, and every later step really does depend on the edit. The chess pieces, the vase, the medal and most of the emboss and chamfer repro files are like that. All of the gain is in documents with several bodies that are built separately and combined or left apart. Reorders are the bigger win: 122 of the 264 swaps touch nothing in common and would rebuild nothing at all. Variables gain little because `firstEntryNaming` already starts at the first step that names the variable.

### In Time

Step counts treat a 13 ms chamfer and a 4 s Split the same, so I also timed every geometry step in a forced recalc of the eleven documents where the rule makes a difference. That was vitest, forked, on the arm64 Mac, OCC 8.0.2, two runs each, with the rows' "today" and "by dependency" columns being the average over every possible edit or swap in that document:

| Document | Full recalc | Per edit, today | Per edit, by dependency | Per swap, today | Per swap, by dependency | Swaps that rebuild nothing |
|---|---|---|---|---|---|---|
| chamfer-fail | 8.2 s | 4.9 s | 2.7 s | 4.6 s | 1.6 s | 5 of 13 |
| multisystem2 | 8.3 s | 4.1 s | 1.4 s | 4.1 s | 0.6 s | 11 of 13 |
| oom-crash | 5.4 s | 5.0 s | 1.5 s | 5.4 s | 0.7 s | 18 of 24 |
| recalc-overload | 8.7 s | 3.8 s | 2.1 s | 4.0 s | 1.3 s | 7 of 18 |
| slow-updates-after-move | 5.9 s | 5.3 s | 1.4 s | 5.1 s | 0.5 s | 22 of 29 |
| trophy | 1.8 s | 1.4 s | 1.4 s | 1.5 s | 0.5 s | 7 of 12 |
| pi3-lid-counterbore | 0.5 s | 0.4 s | 0.2 s | 0.4 s | 0.1 s | 12 of 19 |
| pi3-base-fillet | 0.3 s | 0.2 s | 0.1 s | 0.2 s | 0.1 s | 8 of 16 |
| pi3-lid-shell | 0.1 s | 0.07 s | 0.04 s | 0.07 s | 0.02 s | 10 of 16 |
| project-box | 36 ms | 33 ms | 19 ms | 34 ms | 7 ms | 7 of 10 |
| circle-sketch-move | 67 ms | 52 ms | 50 ms | 58 ms | 48 ms | 1 of 7 |

Summed over those eleven documents, an average edit goes from 25.3 s of rebuilding to 10.8 s, and an average swap from 25.5 s to 5.4 s. In the documents with an imported mesh, the expensive steps are the Split of the import and the cut or texture on it. The dependency rule mostly stops paying for those when you edit something else.

**These times are each step's FASTER reading of the two runs, not an average.** The two runs did not agree. In five documents a step took between 108 s and 940 s in one run and 2 to 7 s in the other: the import's Split and the cut on it in multisystem2 and chamfer-fail, the cut in recalc-overload, a texture in oom-crash and slow-updates-after-move. Three of those documents had such a step in BOTH runs, just not the same step. Averaging those in would have made every saving look enormous and meant nothing. The step counts above don't have this problem, since they come from the documents and not the clock.

An earlier version of this note said the cause of those slow readings was not found, and that the runs being overnight "may matter (untested)". It was the whole cause: **the Mac was asleep.** The power log (`pmset -g log`) has it entering sleep at 23:42 and then waking for about 20 seconds every 15.5 minutes ("DarkWake"), all night. A step caught by the sleep only finished in one of those wakes, and Node's clock counts the time asleep: since boot, `process.hrtime` and the wall clock agree to the hundredth of an hour across 385 sleeps. The worst step read 937.5 s, and the gaps between wakes that night were 935 and 936 s. The shorter outliers are steps that started part of the way through a gap. The container e2e run from the same night agrees: its log was last written at 06:16:58, the very second of a DarkWake. So run a long measurement under `caffeinate -i`, or not overnight.

## Checking It Misses Nothing

A rule that rebuilds too much is merely slow. A rule that rebuilds too little leaves a step showing geometry from before the edit, which is the bug class CLAUDE.md spends most of its length on. So the rule needs checking against a real recalc, not just against itself.

The probe loaded each document into the real store, ran a forced recalc and recorded every step's result (an order-free checksum of the mesh, plus the body's position). Then it moved every shape of one sketch 0.37 along the sketch's x, ran a forced recalc again, and listed the steps whose result changed. Every step that changed must be in the rule's set. Only edits where the rule would skip something were tried: 15 sketch edits across six documents (circle-sketch-move, the three Pi 3 case files, project-box, trophy), each run twice.

**No step outside the rule's set changed, in any of the 30 runs.** Some steps inside the set didn't change either (32 in all). That's expected, since a step that depends on the sketch can still come out the same, or fail and keep its old mesh.

What that does NOT cover:

- **Only sketch edits were run.** Feature parameter edits, reorders, deletes and variable changes were analysed statically and not checked against a recalc.
- **The queen and the rook couldn't be measured.** Their saved documents didn't rebuild under vitest: the revolve, whose profile edge lies on its axis, was refused with "the axis may cross the profile". An earlier version of this note guessed that occOps and the Electron bridge disagreed. They didn't: both refused the queen. Its profile edge is constrained onto the axis line, and after the e2e test changed the variables the solver re-settled them 3.9e-6 across each other, which is inside its tolerance but more than OCC accepts. The addon now puts profile vertices that close to the axis onto it (`MakeRevolve`, occ_build.cc), and both documents rebuild through both paths. The rook already did by then, after the fix that bakes live polygons in vitest too. Neither is in the measurements above.
- **Implicit reads.** The rule only sees dependencies that are written down as ids or variable names. I checked the obvious suspects: a sketch's host (a copy of the frame), projected sketch shapes (copied into the sketch), and a cut's target (stored as `inputIds` when the cut is made). None reads anything live by another route. But "I didn't find one" is not "there isn't one".

## Risks

The failure mode is stale geometry with no error, which is about the worst thing this codebase can do. Three things make it manageable.

The rule fails safe in one direction. An id it reads that isn't really a dependency only costs a rebuild. The only dangerous gap is a dependency with no id. A new op that reads another body without naming it would be exactly that, so the rule wants a test, not just a comment.

The machinery downstream already copes with partial recalcs. The orchestrator rebuilds a dirty step and reuses a clean one today, and its source-refresh logic (`recomputedItems`) works per body, so fewer recomputed steps doesn't break it. `relinkSourceChain` still has to run on every reorder and delete, as now. The dependency rule decides what is dirty; it doesn't replace the relink.

A resolution change still marks everything. That's a different kind of invalidation (every mesh is the wrong density), and the rule leaves it alone.

## Recommendation

Do it, starting with reorders and deletes, where it saves most (57% of steps, and nearly half of all adjacent swaps rebuild nothing). Then edits. Concretely: one pure helper beside `dirtyEntriesFrom`, deriving the graph from the instructions on each change instead of storing it; swap it in at the call sites listed under How It Works Today, with reorder and delete using the input signatures; and, before it ships, a vitest that edits real documents, recalcs incrementally under the new rule, recalcs everything with force, and requires identical results.

Single-body parts, which are most of what the e2e suite builds, will not get faster. If those are the documents that feel slow, this is the wrong lever, and the time is in the ops themselves.

## What Was Built

The rule lives in `src/store/timelineDeps.js`, in its own file rather than beside `dirtyEntriesFrom`, because internals.js would have gone past the 900-line ceiling. It does one thing for every kind of change: `reachedEntries(prev, next, roots)` compares the history before a change with the history after it. It matches steps by entry id, so a moved step is still the same step. A step is reached when:

- its instruction is new or was rewritten;
- an id it reads was last written, before it, by a step that is reached;
- an id it reads was last written by a different step than before (the input signature, which is what makes reorders, inserts and deletes work without a root of their own);
- it is one of the `roots`, which is how a variable change passes in the steps naming it.

`dirtyReached` flags the reached steps, and every call site that used to dirty "from index N on" now calls it: the sketch and extrude edits through `invalidateEdit`, the timeline Edits through `commitEntryEdit` (which now takes the history from before the edit, so a step the caller rewrote beside the edited one, like a plane's sketches, counts), reorder, delete, the inserts, and variables. Undo and redo mark stale only the bodies of the steps that differ.

Two details matter more than they look:

- **Instructions are compared, not entries.** `withOrphanFlags` copies every entry on every store write, so entry identity carries no information. Instruction identity does: an untouched step keeps its instruction object. It is also what lets the reads be cached per instruction in a `WeakMap`, so an edit walks only the steps it rewrote.
- **A reorder relinks only when it crosses a step on the same body.** `relinkSourceChain` rewrites every later op's source on the moved step's body, and a rewritten step is reached, so relinking unconditionally made even an independent swap rebuild the moved chamfer and everything after it. If the moved step crosses no other step that writes its body, the body's chain is the same in both orders and the relink is skipped.

The guard test is `src/three/__tests__/dependencyRecalc.test.js`. For five documents in `test-files/` (circle-sketch-move, the three Pi 3 case files, var-change-fail) it makes every change of a few kinds, 84 changes in all: move each sketch, scale each chamfer, shell and push/pull parameter, delete each modify step, scale each variable, and make each adjacent swap a user could make. After each change it runs the normal recalc, then a forced one, and every step must come out of both the same: the same mesh, triangle for triangle in the same order, the same position, and failed or not alike. It takes about 40 s, and `dependencyRecalcBridge.test.js` runs it again through the app's OCC code (below). To check that it can fail, I broke the rule twice: dropping `sketchId` from the reads failed all five documents, and dropping the variable roots failed var-change-fail on its `Height` step.

The guard as first committed compared only the steps the rule skipped, and that was a finding rather than a choice. Comparing every step failed, and it failed in the same places under the old every-later-step rule:

- After a push/pull edit in circle-sketch-move, the incremental recalc put the step 0.03 units from where a forced one did.
- After deleting the Pi 3 lid's first fillet, it put the shell on that body 2.3 units below where Recalculate put it, and the steps after it followed.

This section used to say that was "the incremental recalc's own behaviour", and leave it there. It was a bug, and Recalculate was the one that was right. The shell hollows the body it's given, so its bounds should be the union's, and after the forced recalc they are, to the thousandth (y 0.98 to 1.98, z −5.682 to 5.390). Both steps had kept a position that no longer placed them. A chained op stores the position it was placed at and, on a rebuild, shifts it by however far its source's anchor moved. After a relink, the source is a different object in a different frame: the shell's source went from the fillet, centred on its bounding box, to the union, anchored on its first prism, and the "movement" between them was a frame difference of 2.3 units. A new push/pull distance changes the result's own bounding box, which the stored position was measured on. A forced recalc happened to get both right, because it re-anchors any step whose input it has just rebuilt. Now `relinkSourceChain` and the parameter edits set `regenerator.reanchor`, the orchestrator places a flagged step from scratch the way the forced pass does, and the guard checks where every rebuilt step sits. Turning the flag off in the orchestrator fails four of the five documents with exactly the two differences above, plus the fillet and the union built on the misplaced shell.

The one run of the old rule that compared every step showed one more, on the counterbore lid's last cut after a fillet edit. The new rule doesn't rebuild that step, and the old rule is gone, so it wasn't chased.

Measured over the same 84 changes. Every run gave the same counts: two runs per document under each rule, except var-change-fail under the old rule, which ran once. The re-anchoring changes no counts.

| Document | Changes | Steps rebuilt, old rule | Steps rebuilt, by dependency | Forced recalc |
|---|---|---|---|---|
| circle-sketch-move | 8 | 21 | 15 | 38 |
| pi3-lid-shell | 20 | 82 | 17 | 158 |
| pi3-base-fillet | 23 | 124 | 30 | 226 |
| pi3-lid-counterbore | 27 | 158 | 36 | 293 |
| var-change-fail | 6 | 17 | 17 | 18 |
| **Total** | **84** | **402** | **115** | **733** |

That's 71% fewer steps rebuilt over those changes, against the 32% (edits) to 57% (swaps) the static analysis predicted over 37 documents. The difference is the choice of documents: these five were picked because they're fast and the rule skips steps in them. var-change-fail is one body built step by step, and saves nothing, as predicted.

### Why the Shell Came Out Differently Every Time

For a while a rebuilt step's mesh couldn't be compared with the forced recalc's, which I found by trying. With the counterbore lid's first fillet made smaller, the guard failed on the lid's last fillet, and failed the other way round on the next run: the normal recalc gave 3975 floats where the forced one gave 3978, then the reverse, then the union after it differed instead. Repeating the forced recalc six times on that same state, in one process with nothing changed in between, built the fillet two ways and the union three ways, and every version had the same bounds to 0.0001. Before the edit the same document rebuilt identically every time. So OCC builds some bodies slightly differently from one run to the next.

This note said the cause was "not yet found", and then that it "fits OCC ordering its internal maps by memory address, but that isn't proven". It is now measured, and fixed.

OCC 8 hashes a shape by the address of its `TShape` (`std::hash<TopoDS_Shape>` in `TopoDS_Shape.hxx`), so walking a map of shapes visits them in an order set by where they happen to sit in memory, and the offset code (`BRepOffset_MakeOffset`) walks such maps. The shell is the one op that shows it:

- Recording every OCC call of a counterbore-lid recalc through the bridge and replaying each four times, on fresh copies of its input read from the same BREP text, gave byte-identical results for all 94 extrudes, 166 transforms, 19 Booleans, 11 tessellations and 5 fillets. Only the 2 shells differed. Push/pull and the emboss path (circle-sketch-move, emboss-shift) were identical too, and so was a draft on a holed block.
- The other ops that run on OCC's offset code were replayed later, eight times each on fresh copies: push/pull of a top and a side together (the case that offsets faces with `BRepOffset_MakeOffset`, as the shell does), pushed in and pulled out, a full round of a ring's top and a thread groove. Each gave one mesh. I checked that the push/pulls and the round really changed the body (16.00 to 16.62 and 15.42; 1.00531 to 0.98374) rather than handing back their input, and `shell.test.js` keeps the first two as guards; made to differ by 1e-6 a build, the guard reports 8 meshes from 8.
- Shelling one input object over and over gave the same result every time; shelling fresh copies of it didn't. So what changed was the input's addresses, not its content or its order.
- The fillets downstream depend only on their input's order: the same BREP text always filleted the same way, but the four runs' differently ordered shells gave the lid's fillet three different meshes, 3825 or 3831 floats.

So `MakeShell` (`occ_modify.cc`) now lists each result shell's faces in a fixed order, by centroid and then area, before storing it: the same faces sharing the same edges, only in a different sequence. Sorting the captured shells that way gave the fillet one result from all four. The BREP still differs in one thing, which of an edge's two faces its continuity record names first, which OCC reads both ways round and which changed nothing measured. After the change, six forced recalcs of the counterbore lid with its first fillet at 0.8 built every step identically, triangle for triangle, under occOps and through the bridge; before it, three steps varied on both paths (the shell six ways in six, the fillet after it two or three ways, the union after that two). That is why the guard compares every step's mesh again. Without the sort it fails on all three Pi 3 documents, on the rebuilt shell and the union after it, and `shell.test.js` builds a stepped block eight times and fails with five to eight different shells.

### Moving a Body Partway Along the Timeline

A drag made while viewing an earlier step inserts a transform step there (or rewrites the one a previous drag inserted), and `recordTransformHistory` flagged nothing after it, under either rule. An earlier version of this note said `dirtyReached` would handle it in one line, and that nobody had measured whether re-anchoring already covered it. Measuring showed it was worse than an unflagged step. A move inserted before a body's first op was lost at the tip even after Recalculate: the op's frozen source and its stored position both predate the move, so the op put the body back where it had been. Before a later op the forced recalc did follow the move (it refreshes that op's source from the step before), and the incremental one rebuilt nothing. So the transform needs what a deleted step gets: the later ops on the body relinked to the moved body, and `dirtyReached` to flag them and whatever reads the body. Both the insert and the rewrite do that now.

The test, in the same file, drags each op's body 0.2 and then 0.17 just before the op, so the second drag rewrites the first's step. The op's result must sit exactly 0.37 further along x than in the file as loaded, and the incremental and forced recalcs must agree on every step. Without the change the result doesn't move at all; with the rewrite left out, it moves only 0.2.

### The Lid Fillet That Wasn't Off

An earlier version of this section said the saved fillet on the Pi 3 lid sits 0.136 units off the lid, that Recalculate reproduces it, and that the test therefore had to measure from a drag of nothing. That was wrong. Every number behind it came from vitest, which runs the OCC operations in `occOps.js`, while the app runs the separate implementation in `electron/occ-bridge.cjs`. Run through the bridge, every step of all three Pi 3 files stays on its body, through Recalculate and through an edit of each fillet. The two implementations disagreed about combined bodies (Booleans, fused and cut extrudes) in two ways, and each was wrong in one of them.

- **The anchor.** A combined body is rebuilt in world space and brought back to its own frame by the point its mesh was made at, `regenerator.originalCenter`. occOps did that. The bridge subtracted the body's position instead and never read `originalCenter` at all. In these files the two are 0.136 units apart with no move between them: the recalc used to move the position and leave `originalCenter` behind, until `regenerateItems.js` kept them together. So occOps built the lids' fillets and shells 0.136 units off, and the app didn't. But the bridge was wrong too, because a position is the anchor plus any move. A move made before the first op on a combined body was put back by that op, in the app, with the fix above in place: the move test passed under vitest and failed through the bridge.
- **The outline.** occOps builds each prism of a fused body from the sketch's current outline, but placed it by the centroid of the outline stored in the recipe. The app hands the bridge the current outline baked in, so both agree there. On the Pi 3 base, whose stored outline was stale, occOps put the cut 0.136 units off. The same distance twice made the two look like one bug.

Now the bridge brings combined bodies back by `originalCenter`, as occOps does; `occClient` bakes the current outlines into the arguments on the in-process path as well as the bridge's; and loading repairs the anchors the old recalc left behind (`backfillCombinedAnchors` in `store/internals.js`). That last one needs no version stamp, because every step that builds a combined body makes it with the two equal, and moves are steps of their own. A building step that has them apart was left behind, so every copy of that body, the frozen sources of later ops included, is centred on its own position. That's exactly where the app put it before, so nothing on screen moves. Other bodies keep their anchors, which is what carries a move made before an op on them.

Measured on circle-sketch-move and the three Pi 3 files, a forced recalc's world bounds for every step: the changed bridge matches the old bridge on every step, and so does occOps, which differed from it in nine steps before. `recalcPathsAgree.test.js` now makes that comparison on every run, with var-change-fail added: it recalculates each document through occOps, resets the modules, and recalculates it through the bridge. Without the in-process bake it fails on the Pi 3 base's cut and the union after it. `combinedAnchor.test.js` runs the move test and a load check through the bridge, using a small shim (`bridgeShim.js`) that points `occClient` at it. Restoring the old bridge fails the move test on the first op of each combined body (the result doesn't move); turning the repair off fails the load check on the lids' fillets and shells, at 0.136. The 84-change guard runs through the bridge as well (`dependencyRecalcBridge.test.js`), with the same counts. It costs another 40 s, and with the old bridge it fails on the moved bodies.

### Why the Two Paths Meshed Differently

With the placements agreeing, the meshes still didn't. Of the 37 steps in the five documents that build a mesh, 34 came out with the same bounds under occOps and through the bridge but different triangles. Some had the very same vertices joined into other triangles, and three, near the end of the Pi 3 base and the counterbore lid, had a few vertices more or fewer: 860 against 857, 934 against 930 and 1285 against 1273.

Logging every call into the addon at full precision on both paths, for a forced recalc of circle-sketch-move, gave the same 69 calls in the same order with the same arguments, except for the positions handed to `transformShape`, which differed by at most 3e-14. Those come from `buildBrushTransform`, which places an extrude by its outline's centroid turned by the sketch's rotation. The bridge turns it with a rotation matrix (`applyEulerXYZ`); csgUtils turned it with THREE's `applyEuler`, which goes through a quaternion and rounds differently. That alone is enough: OCC's mesher picks different triangles for bodies placed 3e-14 apart.

csgUtils now turns it with the bridge's arithmetic. occOps already had that function for mapping sketch points, so it moved into csgUtils and both use the one copy. The call logs then match apart from shape ids, and every step of all five documents builds the same mesh on both paths, every coordinate and every index in the same order. `recalcPathsAgree.test.js` checks the meshes now as well as the placements, and with THREE's `applyEuler` put back it fails on those 34 steps.

An earlier draft of this section, never committed, said circle-sketch-move's first union was "39502 floats under occOps and 39769 through the bridge". Those were the lengths of the coordinates written out as text, not counts of floats; the union is 558 vertices on both paths.

## Future Work

- **Remembering results by signature.** With input signatures in place, a step's solid could be cached under its signature rather than its entry id. Undo, redo and setting a value back would then find the old result instead of rebuilding it. That's a bigger change to `solidCache.js` and isn't needed for the rule itself.
