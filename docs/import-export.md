# Importing & Exporting

[← Timeline & History](timeline-and-history.md) · [Contents](README.md)

PurpleCAD reads and writes several formats: its own editable `.pcad` documents,
plus STL and STEP for exchange with slicers and other CAD tools.

## The Document menus

Both live in the **Document** group at the far left of the toolbar:

![The Save / Export menu](assets/save-menu.png)

- **Save / Export** — write the document or export geometry.
- **Load / Import** — open a document, or import a mesh or solid into the
  project that's open.

The **Projects** dialog opens files as projects of their own instead: a Fusion
design, or a STEP or STL file, becomes a new project named after it.

## Saving & opening documents (`.pcad`)

- **Save as `.pcad`** — the native format. It stores everything: sketches,
  constraints, the full [timeline](timeline-and-history.md), variables, and
  materials. Re-open it and every step is still editable.
- **Open a saved `.pcad`** — from the Load / Import menu.

Use `.pcad` as your working format and only export STL/STEP when you need to
print or share.

## Exporting geometry

| Export | Use it for |
| --- | --- |
| **STL** | 3D printing — a triangle mesh of the visible bodies |
| **STEP** | Handing a solid model to other CAD software |
| **PNG** | A snapshot image of the viewport |

Notes:

- Exports include the **visible** bodies only — hide helper geometry first (see
  [Navigating & Viewing](navigation.md)).
- STL/STEP export at the current **print precision**, straight from the mesh
  you see on screen, so what you export matches what's displayed.
- Exports rotate into the **Z-up** convention every CAD reader and slicer
  expects, so parts land the right way up.

## Importing geometry

| Import | Result |
| --- | --- |
| **STL mesh** | Brought in as a solid body |
| **STEP file** | Brought in as a solid body |

Imported bodies join the Objects list and the timeline like any other body, so
you can boolean, fillet, or pattern against them. (A round-trip STEP export →
import reproduces the solid.)

**Load / Import** adds the body to the project that's open. To start a new
project from the file instead, use **Import STEP / STL** in the **Projects**
dialog: the project is named after the file, and if the file can't be read, no
project is left behind.

## Importing a Fusion design

**Import Fusion design**, in the **Projects** dialog, rebuilds a design from
Fusion with its history: the user parameters become variables, and the
sketches, extrudes, fillets and the rest become timeline steps you can edit.
Fusion's own files can't be read, so a small add-in that runs inside Fusion
writes out what it can see. The first time, the dialog shows how to install it,
and its **Put the add-in in my Documents folder** button copies the add-in to
`Documents/PurpleCAD/PurpleCADProbe` and opens that folder; tick **Don't show
this again** to go straight to choosing the file next time (**Reset all
settings**, in the Settings dialog, brings the steps back). The design opens as a new project, and an alert
lists everything that wasn't carried over. What comes across, and what doesn't
yet, is in the importer's notes beside its code
(`src/three/fusionImport/README.md`).

An STL that isn't a closed solid — one with holes in its surface — is still
imported, with a warning saying how many open edges it has. A boolean with such
a body goes ahead but warns too: where the surface is open, the result can have
holes.

### Simplifying a mesh

A detailed STL can carry far more triangles than its shape needs, and every one
of them slows booleans on it. **Simplify** (in Modify, with a mesh body
selected) removes triangles in one of two ways:

- **Deviation** — as many as possible while no point of the new surface lies
  further than the distance you set (default 0.05 mm) from the original, or the
  other way round. The distance is measured over the whole surface, not
  estimated, so it holds.
- **Triangle count** — down to the number you give. The dialog then tells you
  how far that moved the surface.

The preview shows the result's triangles over the body and the count before and
after. Simplify keeps the body closed if it was, and never joins two separate
parts of its surface. It adds a step to the timeline; **Edit** on that step
reopens the dialog.

A mesh over 50,000 triangles is too detailed to go into a boolean, and the
message saying so offers **Simplify to fit**: it opens Simplify on that mesh,
set to triangle count just under the limit. Simplify, then repeat the
operation.

## Projects

The **Projects** button (Document group) manages multiple documents and switches
between them, and can **duplicate** a project — handy for trying a variation
without touching the original.

With more than a screenful of them, the magnifying glass at the top of the
dialog finds projects by name. The button beside it switches between thumbnails
and a list with each project's name, when it was created and when it was last
modified, and the dialog remembers which one you chose. Either way, the project
you changed most recently comes first.

---

That's the full tour. Jump back to the **[Contents](README.md)**, or revisit
the workflow overview there to see how sketching, extruding, refining, combining,
and exporting fit together.
