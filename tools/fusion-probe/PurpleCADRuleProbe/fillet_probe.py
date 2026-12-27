"""Fillet small awkward blocks in Fusion and write down what it makes.

The blocks are in fillet-cases.json, which PurpleCAD's own tests build too.
Every block at every radius is a body of its own on a grid, so a body is known
by where it stands.  Fusion refusing a fillet is an answer, not a failure: its
message is recorded and the body stays as it was.
"""
import json
import math
import os

import adsk.core
import adsk.fusion

HERE = os.path.dirname(os.path.abspath(__file__))
CASES = os.path.join(HERE, "fillet-cases.json")
NAME = "fillets"
# Room for a 26 mm block, one reaching 10 mm below its origin included.
PITCH = 50.0
PER_ROW = 12
ON_EDGE = 1e-4  # cm

AXES = {"x": (1, 0, 0), "y": (0, 1, 0), "z": (0, 0, 1)}


def cases(blocks):
    """Every block at every radius (and angle), with where it stands (mm)."""
    out = []
    for block in blocks:
        for angle in block.get("angles", [None]):
            for r in block["radii"]:
                name = block["name"]
                if angle is not None:
                    name += " {:g} deg".format(angle)
                i = len(out)
                out.append({
                    "name": "{} r{:g}".format(name, r),
                    "block": block["name"], "radius": r, "angle": angle,
                    "at": [PITCH * (i % PER_ROW), PITCH * (i // PER_ROW), 0],
                })
    return out


def degrees(v, angle):
    return {"angle": angle, "-angle": -(angle or 0)}.get(v, v)


def turned(v, axis, deg):
    """v turned about an axis through the origin, right-handed."""
    c, s = math.cos(math.radians(deg)), math.sin(math.radians(deg))
    x, y, z = v
    if axis == "x":
        return (x, c * y - s * z, s * y + c * z)
    if axis == "y":
        return (c * x + s * z, y, c * z - s * x)
    return (c * x - s * y, s * x + c * y, z)


def point(p, at):
    return adsk.core.Point3D.create(*[(p[k] + at[k]) / 10 for k in range(3)])


def make_tool(manager, op, at, angle):
    kind, a, b = op[1:4]
    if kind == "cylinder":
        r = op[4] / 10
        return manager.createCylinderOrCone(point(a, at), r, point(b, at), r)
    middle = [(a[k] + b[k]) / 2 for k in range(3)]
    along, across = (1, 0, 0), (0, 1, 0)
    if len(op) > 4:
        turn = op[4]
        deg = degrees(turn["deg"], angle)
        rel = turned([middle[k] - turn["at"][k] for k in range(3)],
                     turn["axis"], deg)
        middle = [rel[k] + turn["at"][k] for k in range(3)]
        along = turned(along, turn["axis"], deg)
        across = turned(across, turn["axis"], deg)
    return manager.createBox(adsk.core.OrientedBoundingBox3D.create(
        point(middle, at),
        adsk.core.Vector3D.create(*along),
        adsk.core.Vector3D.create(*across),
        *[(b[k] - a[k]) / 10 for k in range(3)]))


def make_block(manager, block, at, angle):
    body = None
    kinds = adsk.fusion.BooleanTypes
    for op in block["ops"]:
        tool = make_tool(manager, op, at, angle)
        if not tool:
            raise RuntimeError("could not make {}".format(op))
        if body is None:
            body = tool
            continue
        how = kinds.UnionBooleanType if op[0] == "add" \
            else kinds.DifferenceBooleanType
        if not manager.booleanOperation(body, tool, how):
            raise RuntimeError("could not {} {}".format(op[0], op))
    return body


def edge_at(body, p):
    """The one edge the point is on; more or fewer is a mistake in the case."""
    found = []
    for e in body.edges:
        # A whole circle has no ends to be past, and worked out here it doesn't
        # matter which way round Fusion runs it: a blind hole's floor runs the
        # other way from a peg's rim, and its parameter came back off its own
        # extents, so the pick was refused.
        if e.startVertex == e.endVertex and hasattr(e.geometry, "radius"):
            g = e.geometry
            rel = [a - b for a, b in zip(p.asArray(), g.center.asArray())]
            up = sum(a * b for a, b in zip(rel, g.normal.asArray()))
            out = math.sqrt(max(0, sum(a * a for a in rel) - up * up))
            if math.hypot(up, out - g.radius) < ON_EDGE:
                found.append(e)
            continue
        ok, t = e.evaluator.getParameterAtPoint(p)
        if not ok:
            continue
        ok, low, high = e.evaluator.getParameterExtents()
        if not ok:
            continue
        if t < low - 1e-6 or t > high + 1e-6:
            continue
        ok, q = e.evaluator.getPointAtParameter(t)
        if ok and q.distanceTo(p) < ON_EDGE:
            found.append(e)
    if len(found) != 1:
        raise LookupError("{} edges at the pick {}".format(
            len(found), [round(v * 10, 4) for v in p.asArray()]))
    return found[0]


def cell(body):
    """Which place on the grid a body stands at."""
    lo, hi = body.boundingBox.minPoint, body.boundingBox.maxPoint
    column = round((lo.x + hi.x) / 2 * 10 / PITCH)
    row = round((lo.y + hi.y) / 2 * 10 / PITCH)
    return row * PER_ROW + column


def add_fillet(root, body, sets, radius, at, setback):
    feats = root.features.filletFeatures
    inp = feats.createInput()
    inp.isRollingBallCorner = not setback
    for s in sets:
        edges = adsk.core.ObjectCollection.create()
        for p in s["picks"]:
            edges.add(edge_at(body, point(p, at)))
        inp.edgeSetInputs.addConstantRadiusEdgeSet(
            edges,
            adsk.core.ValueInput.createByReal(s.get("r", radius) / 10),
            True)
    feature = feats.add(inp)
    if not feature:
        raise RuntimeError("no feature made")
    return feature


def describe(probe, body):
    """The body face by face: Fusion's units (cm), where it stands."""
    faces = []
    for f in body.faces:
        row = probe.face(f, with_edges=True)
        row.pop("entityToken", None)
        probe.attempt(row, "geometry", lambda: probe.surface(f.geometry))
        faces.append(row)
    edges = []
    for e in body.edges:
        row = probe.edge(e)
        row.pop("entityToken", None)
        # The faces are listed once already; here only which two they are.
        row["faces"] = [f.tempId for f in e.faces]
        edges.append(row)
    for row, f in zip(faces, body.faces):
        row["tempId"] = f.tempId
    return {"volume": body.volume, "area": body.area,
            "solid": body.isSolid, "lumps": body.lumps.count,
            "faces": faces, "edges": edges}


def round_off(probe, root, body, block, record):
    """Every stage of the case, stopping at the first Fusion won't make."""
    record["stages"] = []
    for sets in block["stages"]:
        stage = {}
        record["stages"].append(stage)
        try:
            feature = add_fillet(root, body, sets, record["radius"],
                                 record["at"], block.get("corner") == "setback")
        except LookupError as e:
            stage["badPick"] = str(e)
            return
        except Exception as e:
            stage["refused"] = str(e)
            return
        feature.name = record["name"]
        # A fillet can be made with a warning, or left in error; both are said
        # here and nowhere else.
        probe.attempt(stage, "health", lambda: feature.healthState)
        probe.attempt(stage, "message", lambda: feature.errorOrWarningMessage)
        stage["volume"] = body.volume


def run(app, probe, out):
    """Build and fillet every case; returns what to tell the user."""
    with open(CASES) as f:
        blocks = json.load(f)["blocks"]
    by_name = {b["name"]: b for b in blocks}
    records = cases(blocks)
    app.documents.add(adsk.core.DocumentTypes.FusionDesignDocumentType)
    design = adsk.fusion.Design.cast(app.activeProduct)
    design.designType = adsk.fusion.DesignTypes.ParametricDesignType
    root = design.rootComponent
    os.makedirs(out, exist_ok=True)
    result = {"format": "purplecad-fillet-rules", "fusionVersion": app.version,
              "units": "cases mm; faces, edges, volumes cm", "cases": records}

    manager = adsk.fusion.TemporaryBRepManager.get()
    base = root.features.baseFeatures.add()
    base.startEdit()
    try:
        for record in records:
            try:
                root.bRepBodies.add(
                    make_block(manager, by_name[record["block"]],
                               record["at"], record["angle"]), base)
            except Exception as e:
                record["notBuilt"] = str(e)
    finally:
        base.finishEdit()
    # Found again by where they stand: bodies held from inside the edit are the
    # base feature's own copies, not the ones a later feature works on.
    bodies = {cell(b): b for b in root.bRepBodies}
    for i, record in enumerate(records):
        if i in bodies:
            bodies[i].name = record["name"]
    probe.attempt(result, "stepBefore", lambda: probe.export_step(
        design, os.path.join(out, NAME + "-before.step")))

    for i, record in enumerate(records):
        if "notBuilt" in record:
            continue
        body = bodies.get(i)
        if not body:
            record["notBuilt"] = "no body there after the base feature"
            continue
        record["volumeBefore"] = body.volume
        # A seam the build left across a flat side would change the question;
        # the count is compared with the same block built in PurpleCAD.
        record["facesBefore"] = body.faces.count
        round_off(probe, root, body, by_name[record["block"]], record)
        probe.attempt(record, "made", lambda: describe(probe, body))
        adsk.doEvents()
    probe.attempt(result, "stepAfter", lambda: probe.export_step(
        design, os.path.join(out, NAME + "-after.step")))
    # Every body there is, so one a fillet split off or used up shows.
    result["bodies"] = [
        {"name": b.name, "volume": b.volume,
         "min": probe.arr(b.boundingBox.minPoint),
         "max": probe.arr(b.boundingBox.maxPoint)} for b in root.bRepBodies]

    path = os.path.join(out, NAME + "-cases.json")
    with open(path, "w") as f:
        json.dump(result, f, indent=1, default=repr)
    return summary(path, result)


def summary(path, result):
    records = result["cases"]
    last = [(r, (r.get("stages") or [{}])[-1]) for r in records]
    refused = [r["name"] for r, s in last if "refused" in s]
    wrong = [r["name"] for r, s in last if "badPick" in s or "notBuilt" in r]
    lines = ["Wrote {}".format(path), "",
             "{} cases: {} rounded, {} refused by Fusion.".format(
                 len(records), len(records) - len(refused) - len(wrong),
                 len(refused))]
    if wrong:
        lines += ["", "Mistakes in the cases themselves: " + ", ".join(wrong)]
    for key in ("stepBeforeError", "stepAfterError"):
        if key in result:
            lines += ["", "STEP file not written: " + result[key]]
    lines += ["", "Close this design without saving."]
    return "\n".join(lines)
