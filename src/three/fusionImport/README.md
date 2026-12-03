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

You should see a message box like this when it finishes:

```
Wrote 3 timeline steps (0 unreadable) to
.../Box Set Vertical Stand v4-probe.json

STEP: Box Set Vertical Stand v4-probe.step
```

The script only reads. It never calls anything that changes the design, but it does move the timeline marker: Fusion only reports a feature's inputs, such as the edges a fillet takes, with the marker rolled back to that feature. So it steps the marker to each feature in turn, reads it, and puts the marker back where you left it. Fusion recomputes at each step, so a heavy design takes a while, and it may count the marker moves as a change and offer to save when you close. There's nothing to save.

If you keep your dumps in the repo's `fusion-exports/` folder, git ignores them. They're your models, not project files.

## Step Two - Import It into PurpleCAD

Choose **Load / Import > Import Fusion design** and pick the `.json`. The design is built into the open document, one step at a time, and when it's done an alert lists everything that was left out or approximated. Read that list: it's the only place you'll be told that a constraint wasn't carried over.

The same thing is available to an agent as `document.importFusion`:

```js
await window.__api.call("document.importFusion", { probe, up: "Z" });
```

`probe` is the parsed JSON. `up` is the axis your Fusion treats as up, `"Z"` or `"Y"`. It's a preference, not part of the design, so a version 3 probe records the preference as it was when the probe ran, and that's what's used if you leave `up` out. A design made before you changed the preference won't follow it, so if a part arrives lying on its side, which is at least easy to spot, pass `up` yourself. A version 2 dump has no preference recorded and gets Z. The menu always uses the recorded preference.

## What Comes Across

- **User parameters** become variables. Fusion writes a unit after every number (`21.1 mm`, `( ItemWidth + 2 mm ) / 2`), and each one is converted to millimetres where it stands, so a formula keeps its variables. Anything the PurpleCAD formula grammar can't say (a function, an angle) is left out and listed.
- **Sketches** go on the plane Fusion had them on, taken from the sketch's own transform, so they don't have to be on a principal plane. Lines, circles, arcs and construction lines come across exactly. Fusion's arcs run counter-clockwise from start to end; that isn't written down anywhere I could find, so it was checked instead: every profile with an arc in the sample designs matches its PurpleCAD region's area, and a clockwise reading misses the test plate's volume by 62 mm³.
- **Splines** become chains of cubic beziers. Fusion's fitted splines are degree 5 and PurpleCAD only has cubics, so there's no exact conversion. Each spline is fitted to within 1 µm and the largest deviation is reported. On the stand that was 0.0008 mm.
- **Extrudes** by a distance: new bodies, joins and cuts, from any number of profiles, starting at the sketch or at a flat face parallel to it. They're committed the way the Extrude tool commits them: a join or a multi-profile body is one step with its prisms inside it, and a cut is one step per body it cuts. The depth keeps its formula, so the stand's `Thickness` variable still drives it. Each profile is matched to a sketch region by area first and centroid second. Centroid alone was tried first and was wrong for concentric rings, which all have their centroid at the centre (the medal has four of them).
- **Sketch constraints and dimensions** wherever PurpleCAD's solver has a match: horizontal, vertical, parallel, collinear, perpendicular, tangent, equal, concentric, midpoint and point-on-line, plus distance, diameter, radius and offset dimensions with their formulas. So a dimension set by `Width` in Fusion is still set by `Width`, and changing the variable resizes the part. Lines that meet in Fusion share one sketch point and have no constraint saying so; each shared point becomes coincident constraints here. Before a sketch keeps its constraints, the solver runs on it at Fusion's values, and if anything moves by more than 0.1 µm they are ALL left out and the alert says so. That way a mapping I got wrong can't bend a sketch that was right.
- **Constant-radius fillets.** Each edge comes across as two points on it, and each face as a point and its normal, which is how a click in PurpleCAD records them. A Fusion fillet with two radii becomes two fillet steps, because a PurpleCAD fillet has one radius.

Fusion and PurpleCAD both use 10 mm as their internal unit, so lengths cross without scaling. A Z-up Fusion world is PurpleCAD's user frame; a Y-up one is its internal scene frame.

## How Well It Works

The stand is one sketch with two fitted splines, an extrude by `Thickness` and a fillet with two edge sets. Rebuilt and measured off the mesh, against what Fusion's API reports for the same body:

| | PurpleCAD | Fusion |
| --- | --- | --- |
| Volume | 7731.657 mm³ | 7730.698 mm³ |
| X extent | −0.7012 to 72.4012 mm | −0.7024 to 72.4024 mm |
| Y, Z extent | 0 to 10, 0 to 24 mm | 0 to 10, 0 to 24 mm |

That's 0.012% on the volume. PurpleCAD's figure comes from the triangle mesh rather than the exact solid, so some of that is tessellation. The 1.2 µm on X is at the spline's widest point. If a fillet had missed, you'd know: the two 3 mm ones alone take out *about 39 mm³ (est)*, worked out from a 3 mm fillet's cross-section times the 10 mm thickness, assuming both edges are convex. This is one design measured once, on macOS.

`executeFusionPlan.test.js` checks the same thing on every run where the stand's dump is in `fusion-exports/`, and skips otherwise. The test that always runs uses a synthetic block (`test-files/fusion-block-probe.json`) whose filleted volume is known exactly.

## Known Limitations

- **Some constraints have no PurpleCAD equivalent** and are left out, with a count in the alert: symmetry (the stand uses fourteen), angular dimensions, polygons, offset curves, horizontal or vertical dimensions between points that differ on both axes, and anything on a spline's inner fit points or on geometry outside the sketch. On the sample designs that ranged from none (the chess set's second sketch, all polygons and offsets) to all of them (the medal's text and centre). Where symmetry is missing, the mirrored half of a sketch has nothing tying it to the half a variable moves, and the result is worse than doing nothing. On the stand, changing `ItemWidth` from 21.1 to 31.1 mm doesn't widen the slot at all: the `d5` dimension stretches the left half's two centre lines 5 mm past the symmetry line, over the right half's, and both slot walls stay where they were. BE CAREFUL changing a variable in an imported sketch whose alert lists dropped symmetry constraints.
- **Splines don't move.** PurpleCAD's solver holds a bezier's points fixed, so a spline keeps its shape while the lines around it follow their variables.
- **Ellipses and text are left out** of sketches, and listed.
- **A curve that ends partway along another isn't a junction in PurpleCAD** unless both are lines. Fusion splits a circle where a line ends on it, and a line where an arc ends on it; PurpleCAD's region finder doesn't, so a profile bounded that way has no region. The medal's hook is one, and the import takes the nearest region by area instead, which is wrong. That's a region-finder change, not an importer one.
- **Two-sided, symmetric, thin, tapered and to-object extrudes** are reported and skipped, and so is anything that depends on them.
- **Which bodies a join or cut works on** comes from `participantBodies`, which a version 2 probe couldn't read (Fusion returns it as a plain list, and only version 3 unpacks it). When it's empty, which in Fusion means "whatever the extrude meets", or the dump is version 2, the importer takes the bodies Fusion reports afterwards. Whether those ever differ from what Fusion actually cut isn't known yet.
- **No revolve, chamfer, move, copy, combine, shell, pattern or hole** yet.
- **Mesh-based bodies never will be.** A body that starts as an imported mesh in Fusion (the chess set's pieces) has nothing to rebuild from. Import the STEP file the probe wrote instead.
- **A fillet radius is a number**, not the formula it had in Fusion.
- **Text placement can't be read.** Fusion throws an internal error when asked for the layout of text along a curve, so no version of the probe can get it.

## Future Work

The order is set by the sample designs: what blocks the most real steps goes first.

1. **Junctions where a curve ends on another**, in the region finder. This is what stops the medal.
2. **Chamfer, move, copy and combine**, which finish the coaster holder.
3. **A symmetry constraint in the solver**, then splines it can move. Both are solver changes rather than importer ones, and the stand needs both before `ItemWidth` drives it properly.
4. **Revolve**, for the chess pieces that aren't meshes.

If an import goes wrong, the useful thing to send is the `.json` and the alert's text. The alert names every step it skipped, and the `.json` is all the importer ever saw.
