"""Build cases whose rule no sample design shows, and probe them.

Asks which set to build, and makes a new design of small blocks, one per case:

  fillets   rounds that run out of room, meet, or end awkwardly, at several
            radii each (fillet_probe.py, from fillet-cases.json)
  chamfers  two-distance chamfers: no sample design had one, so which face
            Fusion puts the first distance on couldn't be measured

What it finds goes to fusion-exports/rule-probes in the repo: a cases file
saying what each body was asked for and what Fusion made, and STEP files.
The design is left open and unsaved; close it without saving.

Repo only.  Add it to Fusion from the repo's tools/fusion-probe folder.
"""
import importlib.util
import json
import math
import os
import sys
import traceback

import adsk.core
import adsk.fusion

TITLE = "PurpleCAD rule probe"
HERE = os.path.dirname(os.path.abspath(__file__))
PROBE = os.path.join(os.path.dirname(HERE), "PurpleCADProbe", "PurpleCADProbe.py")
OUT = os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(HERE))),
                   "fusion-exports", "rule-probes")
NAME = "two-distance-chamfers"

T20 = math.tan(math.pi / 9)

# Lengths in cm (Fusion's internal unit); distances in mm.  Each case's block
# sits 3 cm along x from the last.  `edge` names the chamfered edge by its two
# end points (either order) or, for "rim", the top circle.
CASES = [
    # Control: a distance-and-angle chamfer, whose rule was measured off real
    # designs.  If the import gets this one wrong, the pipeline is wrong.
    {"name": "DA top front 60", "shape": "block", "kind": "angle",
     "d1": 1, "deg": 60, "flipped": False,
     "edge": [(0, 0, 0.5), (2, 0, 0.5)]},
    {"name": "TD top front", "shape": "block", "kind": "two", "d1": 1, "d2": 2,
     "flipped": False, "edge": [(0, 0, 0.5), (2, 0, 0.5)]},
    {"name": "TD top front flipped", "shape": "block", "kind": "two", "d1": 1,
     "d2": 2, "flipped": True, "edge": [(0, 0, 0.5), (2, 0, 0.5)]},
    {"name": "TD top back", "shape": "block", "kind": "two", "d1": 1, "d2": 2,
     "flipped": False, "edge": [(0, 1, 0.5), (2, 1, 0.5)]},
    {"name": "TD top left", "shape": "block", "kind": "two", "d1": 1, "d2": 2,
     "flipped": False, "edge": [(0, 0, 0.5), (0, 1, 0.5)]},
    {"name": "TD bottom front", "shape": "block", "kind": "two", "d1": 1,
     "d2": 2, "flipped": False, "edge": [(0, 0, 0), (2, 0, 0)]},
    {"name": "TD front right upright", "shape": "block", "kind": "two",
     "d1": 1, "d2": 2, "flipped": False, "edge": [(2, 0, 0), (2, 0, 0.5)]},
    # The right side leaned out 20 degrees: the front meets it at 110.
    {"name": "TD wedge upright", "shape": "wedge", "kind": "two", "d1": 1,
     "d2": 2, "flipped": False, "edge": [(2, 0, 0), (2, 0, 0.5)]},
    {"name": "TD rim", "shape": "cylinder", "kind": "two", "d1": 1, "d2": 2,
     "flipped": False, "edge": "rim"},
    {"name": "TD rim flipped", "shape": "cylinder", "kind": "two", "d1": 1,
     "d2": 2, "flipped": True, "edge": "rim"},
]


def load(name, path):
    # Loaded afresh each run: Fusion keeps one Python going, so an import
    # would go on using the file as it was the first time.
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    before = sys.dont_write_bytecode
    sys.dont_write_bytecode = True
    try:
        spec.loader.exec_module(module)
    finally:
        sys.dont_write_bytecode = before
    return module


def p3(x, y, z=0.0):
    return adsk.core.Point3D.create(x, y, z)


def xyz(p):
    return [p.x, p.y, p.z]


def make_body(root, case, ox):
    sketch = root.sketches.add(root.xYConstructionPlane)
    sketch.name = case["name"]
    curves = sketch.sketchCurves
    if case["shape"] == "cylinder":
        curves.sketchCircles.addByCenterRadius(p3(ox + 1, 0.5), 0.5)
    else:
        right = 2 + (T20 if case["shape"] == "wedge" else 0)
        pts = [p3(ox, 0), p3(ox + 2, 0), p3(ox + right, 1), p3(ox, 1)]
        # Chained through their sketch points, so the loop is closed by
        # construction rather than by coincidence.
        lines = curves.sketchLines
        first = lines.addByTwoPoints(pts[0], pts[1])
        last = first
        for p in pts[2:]:
            last = lines.addByTwoPoints(last.endSketchPoint, p)
        lines.addByTwoPoints(last.endSketchPoint, first.startSketchPoint)
    profile = sketch.profiles.item(0)
    extrude = root.features.extrudeFeatures.addSimple(
        profile,
        adsk.core.ValueInput.createByReal(0.5),
        adsk.fusion.FeatureOperations.NewBodyFeatureOperation,
    )
    body = extrude.bodies.item(0)
    body.name = case["name"]
    return body


def find_edge(body, case, ox):
    if case["edge"] == "rim":
        for e in body.edges:
            g = e.geometry
            if g.curveType == adsk.core.Curve3DTypes.Circle3DCurveType and \
                    abs(g.center.z - 0.5) < 1e-6:
                return e
        raise RuntimeError("no top circle")
    want = [(x + ox, y, z) for x, y, z in case["edge"]]
    for e in body.edges:
        if e.geometry.curveType != adsk.core.Curve3DTypes.Line3DCurveType:
            continue
        ends = [xyz(e.startVertex.geometry), xyz(e.endVertex.geometry)]
        for a, b in ((0, 1), (1, 0)):
            if all(abs(ends[a][k] - want[0][k]) < 1e-6 and
                   abs(ends[b][k] - want[1][k]) < 1e-6 for k in range(3)):
                return e
    raise RuntimeError("no edge from {} to {}".format(want[0], want[1]))


def describe_edge(edge):
    out = {"start": xyz(edge.startVertex.geometry),
           "end": xyz(edge.endVertex.geometry), "faces": []}
    for f in edge.faces:
        ok, n = f.evaluator.getNormalAtPoint(f.pointOnFace)
        out["faces"].append({"normal": xyz(n) if ok else None,
                             "point": xyz(f.pointOnFace)})
    return out


def add_chamfer(root, case, edge):
    feats = root.features.chamferFeatures
    edges = adsk.core.ObjectCollection.create()
    edges.add(edge)
    mm = lambda v: adsk.core.ValueInput.createByString("{} mm".format(v))
    inp = feats.createInput2()
    sets = inp.chamferEdgeSets
    if case["kind"] == "two":
        sets.addTwoDistancesChamferEdgeSet(
            edges, mm(case["d1"]), mm(case["d2"]), case["flipped"], False)
    else:
        sets.addDistanceAndAngleChamferEdgeSet(
            edges, mm(case["d1"]),
            adsk.core.ValueInput.createByString("{} deg".format(case["deg"])),
            case["flipped"], False)
    feature = feats.add(inp)
    feature.name = case["name"]
    return feature


def read_back(feature):
    """What Fusion reports about the chamfer it made, for cross-checking."""
    out = {}
    try:
        s = feature.edgeSets.item(0)
        out["setType"] = s.objectType
        for prop in ("distanceOne", "distanceTwo", "distance", "angle"):
            try:
                out[prop] = getattr(s, prop).value
            except Exception:
                pass
        try:
            out["isFlipped"] = s.isFlipped
        except Exception as e:
            out["isFlippedError"] = str(e)
    except Exception as e:
        out["edgeSetError"] = str(e)
    try:
        out["faces"] = [
            [xyz(v.geometry) for v in f.vertices] for f in feature.faces
        ]
    except Exception as e:
        out["facesError"] = str(e)
    return out


def run(context):
    ui = None
    try:
        app = adsk.core.Application.get()
        ui = app.userInterface
        choice = ui.messageBox(
            "Build the fillet blocks?\n\nYes: fillets\nNo: two-distance chamfers",
            TITLE,
            adsk.core.MessageBoxButtonTypes.YesNoCancelButtonType,
        )
        if choice == adsk.core.DialogResults.DialogCancel:
            return
        probe = load("purplecad_probe_rules", PROBE)
        if choice == adsk.core.DialogResults.DialogYes:
            fillets = load("purplecad_fillet_probe",
                           os.path.join(HERE, "fillet_probe.py"))
            ui.messageBox(fillets.run(app, probe, OUT), TITLE)
            return
        doc = app.documents.add(adsk.core.DocumentTypes.FusionDesignDocumentType)
        design = adsk.fusion.Design.cast(app.activeProduct)
        design.designType = adsk.fusion.DesignTypes.ParametricDesignType
        root = design.rootComponent
        results = []
        for i, case in enumerate(CASES):
            ox = 3 * i
            record = {"case": case, "offsetX": ox}
            try:
                body = make_body(root, case, ox)
                edge = find_edge(body, case, ox)
                record["edge"] = describe_edge(edge)
                feature = add_chamfer(root, case, edge)
                record["made"] = read_back(feature)
                record["volume"] = body.volume
            except Exception:
                record["error"] = traceback.format_exc()
            results.append(record)
        os.makedirs(OUT, exist_ok=True)
        json_path = os.path.join(OUT, NAME + "-probe.json")
        probe.probe(app, doc, design, json_path)
        with open(os.path.join(OUT, NAME + "-cases.json"), "w") as f:
            json.dump({"cases": results}, f, indent=1, default=repr)
        failed = [r["case"]["name"] for r in results if "error" in r]
        ui.messageBox(
            "Wrote {} and its STEP and cases file.\n\n{}".format(
                json_path,
                "Failed: " + ", ".join(failed) if failed
                else "All {} cases built.".format(len(results)),
            ),
            TITLE,
        )
    except Exception:
        if ui:
            ui.messageBox("Failed:\n{}".format(traceback.format_exc()), TITLE)
