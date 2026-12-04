# Importing a Fusion Design

You can export a STEP file from Fusion and PurpleCAD will open it as exact geometry, but what you get is a dead solid. The sketches, the timeline and the parameters that made the part are all gone, so changing a wall thickness means drawing it again. This importer brings the history across instead: your user parameters become variables, and the sketches, extrudes and fillets are rebuilt as PurpleCAD steps you can edit.

It doesn't read `.f3d` files. Autodesk publishes no specification for them, the geometry inside is in ShapeManager's own binary format, and OpenCASCADE can't read it. So the work is split in two: a script that runs inside Fusion and writes out what Fusion's API can see, and an importer in PurpleCAD that rebuilds from that.

This is the first version. It rebuilds one real design so far, the box set stand, and the list of what it can't do yet is longer than the list of what it can. Read Known Limitations before you try anything ambitious.

## Step One - Dump the Design from Fusion

The script is in `tools/fusion-probe/PurpleCADProbe/`. Fusion wants a script in a folder of the same name, which is why it's a folder with one `.py` and one `.manifest` in it.

1. In Fusion, open **Utilities > Scripts and Add-Ins**.
2. Click **+** and pick the `PurpleCADProbe` folder.
3. Open the design you want, select **PurpleCADProbe** and run it.
4. Save the `.json` where you like. A `.step` of the finished design is written beside it.

If you ran an earlier version of the script, run version 4 again on any design with a canvas. Fusion keeps a canvas's picture only as a temporary file while the design is open, so the older dumps point at a file that's probably gone. Version 4 puts the picture inside the `.json` instead, as base64, so the dump grows by the picture's size plus a third: the chess set's 1.09 MB photo adds 1.45 MB.

You don't have to remember which version wrote a dump. When it isn't the current probe (version 5), the import's alert opens with a line saying which version it was, so a step noted as left out further down may only need the probe run again. A dump from a newer probe than this PurpleCAD knows gets a line too, saying to update PurpleCAD if anything looks wrong. The importer reads version 2 onwards and refuses anything older.

You should see a message box like this when it finishes:

```
Wrote 3 timeline steps (0 unreadable) to
.../Box Set Vertical Stand v4-probe.json

STEP: Box Set Vertical Stand v4-probe.step
```

The script only reads. It never calls anything that changes the design, but it does move the timeline marker: Fusion only reports a feature's inputs, such as the edges a fillet takes, with the marker rolled back to that feature. So it steps the marker to each feature in turn, reads it, and puts the marker back where you left it. Fusion recomputes at each step, so a heavy design takes a while, and it may count the marker moves as a change and offer to save when you close. There's nothing to save.

If you keep your dumps in the repo's `fusion-exports/` folder, git ignores them. They're your models, not project files.

## Step Two - Import It into PurpleCAD

Choose **Load / Import > Import Fusion design** and pick the `.json`. The design opens as a new project named after it, the way a `.pcad` does, so the project you had open is left alone. The name is the one Fusion gives the document ("Box Set Vertical Stand v4"), or the file's name without `-probe` for a dump that doesn't record it. It's built one step at a time, and when it's done an alert lists everything that was left out or approximated. Read that list: it's the only place you'll be told that a constraint wasn't carried over.

The same thing is available to an agent as `document.importFusion`:

```js
await window.__api.call("document.importFusion", { probe, up: "Z" });
```

`probe` is the parsed JSON. `up` is the axis your Fusion treats as up, `"Z"` or `"Y"`. It's a preference, not part of the design, so a version 3 probe records the preference as it was when the probe ran, and that's what's used if you leave `up` out. A design made before you changed the preference won't follow it, so if a part arrives lying on its side, which is at least easy to spot, pass `up` yourself. A version 2 dump has no preference recorded and gets Z. The menu always uses the recorded preference. The agent command builds into the current document unless you pass `newProject: true`, which opens a new project named after the design first, as the menu does.

## What Comes Across

- **User parameters** become variables. Fusion writes a unit after every number (`21.1 mm`, `( ItemWidth + 2 mm ) / 2`), and each one is converted to millimetres where it stands, so a formula keeps its variables. Anything the PurpleCAD formula grammar can't say (a function, an angle) is left out and listed.
- **Sketches** go on the plane Fusion had them on, taken from the sketch's own transform, so they don't have to be on a principal plane. Lines, circles, arcs and construction lines come across exactly. Fusion's arcs run counter-clockwise from start to end; that isn't written down anywhere I could find, so it was checked instead: every profile with an arc in the sample designs matches its PurpleCAD region's area, and a clockwise reading misses the test plate's volume by 62 mm³.
- **Splines** become chains of cubic beziers. Fusion's fitted splines are degree 5 and PurpleCAD only has cubics, so there's no exact conversion. Each spline is fitted to within 1 µm and the largest deviation is reported. On the stand that was 0.0008 mm.
- **Extrudes** by a distance, or up to a flat face parallel to the sketch: new bodies, joins and cuts, from any number of profiles, starting at the sketch or at a flat face parallel to it. One that runs up to a face becomes a plain extrude by the distance from its start to that face, less Fusion's offset; the medal's centre boss runs from 3.6 mm to 0.5 mm short of the rim's 5 mm top, 0.9 mm. That depth is a number fixed at the import: Fusion's follows the face if the face later moves, PurpleCAD's doesn't, and the alert says so. They're committed the way the Extrude tool commits them: a join or a multi-profile body is one step with its prisms inside it, and a cut is one step per body it cuts. The depth keeps its formula, so the stand's `Thickness` variable still drives it. Each profile is matched to the sketch region with both its area (within 2%) and its centroid (within 5% of the profile's size), measured on regions sampled to 0.001 mm so a small bore's polygon doesn't read a few percent small. If no region matches, the import stops there and says how near the nearest came. Centroid alone was tried first and was wrong for concentric rings, which all have their centroid at the centre (the medal has four of them). Area alone was wrong too, and quietly: the medal's hook band had no region, the hole inside it was within 1.1% of its area, and the hole was extruded as a solid disc. The import didn't fail until a fillet two steps later couldn't find the hook's edges. An earlier version also took the nearest region by area when nothing matched, with a note in the alert; that's how the synthetic plate's 4 mm bore was passing, at 3% under because the resolution sampled it coarsely. It no longer guesses. When one extrude makes several bodies, Fusion doesn't say which prism became which. A body that nothing changes later still has its prism's volume, so an exact volume match names it first; the rest take the nearest of Fusion's finished bodies. Position alone was the first try, and it swapped the medal's spindle and ring: both prisms sit where the finished ring is, because the spindle only grows taller later on.
- **Sketch constraints and dimensions** wherever PurpleCAD's solver has a match: horizontal, vertical, parallel, collinear, perpendicular, tangent, equal, concentric, midpoint and point-on-line, plus distance, diameter, radius and offset dimensions with their formulas. So a dimension set by `Width` in Fusion is still set by `Width`, and changing the variable resizes the part. Lines that meet in Fusion share one sketch point and have no constraint saying so; each shared point becomes coincident constraints here. Before a sketch keeps its constraints, the solver runs on it at Fusion's values, and if anything moves by more than 0.1 µm they are ALL left out and the alert says so. That way a mapping I got wrong can't bend a sketch that was right.
- **Symmetry, as mirror copies.** Fusion's symmetry constraint holds two single points mirror-image about a line; PurpleCAD has no such constraint, but its Mirror tool makes a whole shape the reflection of another and keeps it that way. So where every end of one curve is held symmetric to an end of another curve of the same kind, about the same line, the later curve comes in as a mirror copy of the earlier one. The copy is built as the exact reflection, and only if that reflection lies on Fusion's own curve (within 0.1 µm for lines and arcs, 2 µm for a spline's cubic chain), so the sketch doesn't move when the mirror takes over. Its ends are matched to Fusion's by position, not by name: a reflection reverses an arc, and Fusion is free to draw the copy of a line from the other end. All of the stand's right half comes in this way (five lines and a spline's fourteen cubics), which is what lets `ItemWidth` drive it. See below for what a copy can't do.
- **Canvases**, as sketch underlays. A canvas is a picture on a plane; PurpleCAD's nearest thing is a sketch's underlay, which only shows while that sketch is being edited. So the picture goes under every imported sketch lying on the canvas's plane, which is normally the one you traced over it, at Fusion's size, position, angle and opacity. If no sketch is on that plane, it gets an empty sketch of its own, named after the canvas. Fusion places the image by mapping its unit square onto the plane, with (0, 0) at the picture's bottom-left corner. I didn't find that written down either, so I checked it by drawing the chess set's traced profiles over its photo: with the bottom-left corner they sit on the pieces, and with the top-left they float in the background.
- **Moves of whole bodies**, as transform steps on the body, the same as moving it with the gizmo: a free move from Fusion's matrix, and a rotation about its axis's line. One that turns a body records its position and rotation together (the step says "Moved and turned"); a plain shift records only the position. The medal's two moves are lifts of 1 mm and 2.6 mm, and its Washer now sits at 1.00 to 2.53 mm as in Fusion. Moving faces, or a point-to-point move, is skipped with its kind.
- **Copied bodies**, through the Duplicate button's own path: the copy is a separate body in the same place, under the name Fusion gave it, and it rebuilds from its source on a recalculation. Fusion's CopyPasteBody names both the source and the copy, so nothing is guessed, but only a copy of one body is brought across: when one copy takes several bodies, the dump doesn't say which copy came from which, and the step is skipped with a note. On the coaster holder, Cutout (1) lands on Fusion's bounding box to the hundredth of a millimetre, before and after Move1 turns it 90 degrees.
- **Sketch text**, as PurpleCAD text laid along a dashed construction line, in the same font found among this machine's installed fonts (PurpleCAD runs where Fusion runs) at the same height. Fusion places a text as a box with a corner, an angle and a size; PurpleCAD lays the text on a line along the box's baseline, with its letters' ink centred in the box, so a turned text (the medal's spindle lettering is upside down) comes in turned. An extrude of a text object takes every letter, with counters such as the inside of an O left open. The import notes Fusion's box size beside the size of PurpleCAD's letters.
- **Constant-radius fillets.** Each edge comes across as two points on it, and each face as a point and its normal, which is how a click in PurpleCAD records them. A Fusion fillet with two radii becomes two fillet steps, because a PurpleCAD fillet has one radius.
- **Equal-distance chamfers**, the same way as fillets: a chamfer is PurpleCAD's bevel with one segment. Picking a face chamfers all its edges, as in Fusion; the coaster's Chamfer1 takes its bottom face 1 mm. On the synthetic block the bottom-face chamfer removes exactly (a + b) d² - 4d³/3, 28.667 mm³.

Fusion and PurpleCAD both use 10 mm as their internal unit, so lengths cross without scaling. A Z-up Fusion world is PurpleCAD's user frame; a Y-up one is its internal scene frame.

## How Well It Works

The stand is one sketch with two fitted splines, an extrude by `Thickness` and a fillet with two edge sets. Rebuilt and measured off the mesh, against what Fusion's API reports for the same body:

| | PurpleCAD | Fusion |
| --- | --- | --- |
| Volume | 7731.657 mm³ | 7730.698 mm³ |
| X extent | −0.7012 to 72.4012 mm | −0.7024 to 72.4024 mm |
| Y, Z extent | 0 to 10, 0 to 24 mm | 0 to 10, 0 to 24 mm |

That's 0.012% on the volume, unchanged by the symmetry mapping. PurpleCAD's figure comes from the triangle mesh rather than the exact solid, so some of that is tessellation. The 1.2 µm on X is at the spline's widest point. If a fillet had missed, you'd know: the two 3 mm ones alone take out *about 39 mm³ (est)*, worked out from a 3 mm fillet's cross-section times the 10 mm thickness, assuming both edges are convex. This is one design measured once, on macOS.

Changing `ItemWidth` from 21.1 to 31.1 mm now does what it does in Fusion. The slot goes from 21.7 to 31.7 mm wide, the centre line moves 5 mm right, the right half follows it, and the whole stand is 10 mm wider after the recalculation.

`executeFusionPlan.test.js` checks both on every run where the stand's dump is in `fusion-exports/`, and skips otherwise. The test that always runs uses a synthetic block (`test-files/fusion-block-probe.json`) whose filleted volume is known exactly.

## Known Limitations

- **Some constraints have no PurpleCAD equivalent** and are left out, with a count in the alert: angular dimensions, polygons, offset curves, horizontal or vertical dimensions between points that differ on both axes, anything on a spline's inner fit points or on geometry outside the sketch, and symmetry between points that don't make up whole curves (the stand has four: three pairs of spline tangent handles, which the mirrored spline keeps symmetric anyway, and a loose point). On the sample designs that ranged from none (the chess set's second sketch, all polygons and offsets) to all of them (the medal's text and centre).
- **A mirror copy is the reflection and nothing else.** PurpleCAD redraws it from its original after every change, so the importer leaves out every constraint and dimension that touches a copy; on the stand that's seven (coincidents, midpoints, a vertical and a perpendicular on the right half), all of which the reflection keeps true by itself. A dimension that exists ONLY on the copied half would be left out the same way and would stop driving anything; none of the sample designs has one. In the sketch, a copy can't be dragged or given constraints of its own, the same as a copy made with the Mirror tool. Deleting its mirror constraint frees it.
- **Earlier versions of this doc said** that changing `ItemWidth` on the stand stretched the left half over the right and didn't widen the slot. That was true while symmetry was dropped, and it's why the import now maps symmetry to mirror copies.
- **Splines don't move.** PurpleCAD's solver holds a bezier's points fixed, so a spline keeps its shape while the lines around it follow their variables.
- **Ellipses are left out** of sketches, and listed.
- **The medal needs a version 5 dump for its lettering.** On a version 4 dump the ring came out 138.7 mm³ heavier than Fusion's. That was eight letters. Before version 5 the probe wrote at most 25 items of any list, and the lettering is one extrude of 33 profiles, so eight letters were never in the dump. Nothing said so. They were found by casting vertical rays through PurpleCAD's ring and through the probe's STEP file on a 0.25 mm grid and drawing where the two differ: eight red letters, 148 mm³ that only PurpleCAD had. A dump that says a list holds more than it lists now stops that step with a note, and version 5 writes every profile and body. Against a version 5 dump the whole medal builds, all 19 steps including the spindle's lettering, and every body comes out between 0.03% and 0.3% under Fusion's volume (the Outer Ring 10972.3 mm³ against 10975.3). How much of that is the mesh's chords standing in for curved faces hasn't been measured.
- **Two-sided, symmetric, thin and tapered extrudes**, and ones up to a face that isn't flat and parallel to the sketch, are reported and skipped, and so is anything that depends on them. Earlier versions of this doc said the medal's spindle lettering was skipped because PurpleCAD doesn't have Impact. That was wrong: PurpleCAD runs on the same machine as Fusion and reads its installed fonts, as the Text tool always has. What it lacked was a way to turn text, which is now text on a path (see Sketch Text above).
- **Which bodies a join or cut works on** comes from `participantBodies`, which a version 2 probe couldn't read (Fusion returns it as a plain list, and only version 3 unpacks it). When it's empty, which in Fusion means "whatever the extrude meets", or the dump is version 2, the importer takes the bodies Fusion reports afterwards. Whether those ever differ from what Fusion actually cut isn't known yet.
- **No revolve, combine, shell, pattern or hole** yet, and no chamfer of two distances or of a distance and an angle.
- **Mesh-based bodies never will be.** A body that starts as an imported mesh in Fusion (the chess set's pieces) has nothing to rebuild from. Import the STEP file the probe wrote instead.
- **A fillet radius is a number**, not the formula it had in Fusion.
- **An underlay can't be flipped or sheared.** A canvas seen from the back of a sketch (the sketch's plane faces the other way) would read mirrored, so it isn't put on that sketch, and gets its own if nothing else takes it. A canvas Fusion stretched unevenly comes in at its width, with the height from the picture's own proportions. TIFF pictures are left out, because a browser can't decode them.
- **Text placement inside its box can't be read.** Fusion throws an internal error when asked for a text's layout (its definition), so no version of the probe can get it. The import centres PurpleCAD's letters in Fusion's box and notes both sizes. Text Fusion set along a curve comes in the same way, as a straight box, which is wrong for it. A mirrored text, or one turned too near 45 degrees for its box's size to be read from its bounding box, is left out with a note, and so is one in a font this machine doesn't have; an extrude of text that wasn't placed is skipped rather than built without its letters.

## Future Work

The order is set by the sample designs: what blocks the most real steps goes first.

1. **Combine, keeping its tool bodies**, which is what the coaster holder now stops at: Combine1 cuts both cutouts out of the holder and keeps them. Its Fillet1 then needs the edges that cut makes.
2. **Splines the solver can move.** The stand's splines come across fine because they're only ever moved by the mirror, but a spline with a dimension on it stays put. A two-way symmetry constraint in the solver would also bring across the point pairs that aren't whole curves; nothing in the sample designs needs it yet.
3. **Revolve**, for the chess pieces that aren't meshes.

If an import goes wrong, the useful thing to send is the `.json` and the alert's text. The alert names every step it skipped, and the `.json` is all the importer ever saw.
