# Import a Fusion Design

PurpleCAD rebuilds a Fusion design's history (its user parameters, sketches, extrudes, fillets and the rest) from a file written by a small add-in that runs inside Fusion. It can't read `.f3d` files themselves.

**Install the add-in once:**

1. Put the add-in in your Documents folder with the button below. It goes in `Documents/PurpleCAD/PurpleCADProbe`, and the button opens that folder for you.
2. In Fusion, open **Utilities > Scripts and Add-Ins**, click **+** and pick the `PurpleCADProbe` folder.

**Then, for each design:**

1. Open the design in Fusion, select **PurpleCADProbe** in Scripts and Add-Ins, and click **Run**.
2. Save the `.json` it offers. A `.step` of the finished design is written beside it, and if the design has mesh bodies, a `-mesh-1.stl` and so on for each.
3. Choose that `.json` here, with its `.stl` files if it has any. It opens as a new project, and an alert lists everything that wasn't carried over.

After an update to PurpleCAD, put the add-in in your Documents folder again: the import tells you when a file was written by an older version of it.
