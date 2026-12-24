"""Dump the active Fusion design's parameters, timeline and sketches to JSON.

A probe for a PurpleCAD importer: it records what Fusion exposes, it does not
translate anything.  Lengths are Fusion's internal units (cm), angles radians.

Version 2 steps the timeline marker to each feature in turn (and puts it back
at the end), because Fusion only reports a feature's inputs -- the edges a
fillet takes, a combine's bodies -- with the timeline rolled back to it.  It
also writes a STEP file of the finished design beside the JSON.

Version 3 unpacks plain lists (an extrude's participantBodies came back as an
unreadable vector) and records which axis Fusion is set to treat as up.

Version 4 embeds each canvas's picture as a data URL.  Fusion keeps it only as
a temporary file while the design is open, so the path alone is no use later.

Version 5 writes every profile and body in a list, not the first 25: a medal's
lettering is one extrude of 33 profiles, and 8 of its letters went missing.

Version 6 writes every instance of a pattern too (a cookie cutter's 28 came out
as 25), and no longer writes the feature an instance belongs to inside it: that
repeated the whole pattern in every instance, 25 of each 28 kB.

Version 7 writes the features inside a timeline group, after the group.  The
timeline only lists a collapsed group, so before this they were never written.

Version 8 writes which way each face's surface faces, beside the outward normal
it already wrote: whether Fusion reverses the face against its surface
(isParamReversed), and a plane's own normal.  Which way a face extrude goes
may follow the surface rather than the outside of the body.

Version 9 writes the end and side faces an extrude of body faces made, as
"made" beside its entity.  Version 8 showed the surface doesn't decide which
way such an extrude goes, and nothing else Fusion reports about it does either:
a join on a chess board's base added nothing at 4 mm and went outward at
8 mm, every recorded input otherwise the same.  Where the faces it made are
says which way it went, and no faces at all that it changed nothing.

Version 10 writes them for an extrude whose face it used up.  Version 9 read
the profile back after the feature to tell an extrude of faces from one of a
sketch, and a face the extrude used up can't be read then, so 73 of the 80
face extrudes in a hub came out without them.

Version 11 writes which way an extrude of body faces went, as "sides": for
points half its distance either side of where it starts, whether each of its
bodies held them before the feature and after.  The faces it made settled
the rule but not the exception: the chess board join went inward because of
a direction stored on the feature, which the API has no getter for (set to
8 mm and typed back to 4 mm, it goes outward).  Where material came or went
is the direction, read off Fusion's own result.

Version 12 writes which component each feature is in, by name.  A feature's
geometry is in its component's own frame, and Fusion places the component by
its occurrence's transform, so the importer needs the component to build the
feature where Fusion shows it.  The component itself is still never walked
(parentComponent is in SKIP); only its name is read.

Version 13 writes the point half way along each sketch arc and elliptical
arc, in sketch space.
Start, end and centre don't say which way round the arc goes, and the
importer took them anticlockwise, which held until a Raspberry Pi case's
copied logo had ten arcs that run clockwise: one is 9 degrees in Fusion and
351 the other way round.  The middle settles it without assuming anything about
which end Fusion's own geometry starts from.

Version 14 writes the curve a text along a path follows, by token, and how it
sits on it (above or below, its alignment and spacing).  The sketch's texts
were reflected one level too shallow to show more than the definition's type,
so the importer had no curve to lay them on: a medal's rim lettering was
left out, and the medal came out 10.6% heavy without the cut of it.

Version 15 writes where Fusion's own parametrisation of that curve starts and
which way it runs, and every text's letters as Fusion draws them (the end
points of the curves SketchText.asCurves gives).  A circle's centre and
radius don't say where Fusion starts it, and laid from its leftmost point a
blind's rim suits came in 3 degrees from Fusion's while a medal's matched;
the letters themselves settle that, and which way text runs along a line.

Version 16 writes an Emboss feature's profiles.  "profiles" is skipped
everywhere else (a sketch's are written by sketch()), and that skipped
Emboss's too, so a dump said which faces an emboss raised and by how much
but not what shape: a tape dispenser's two halves each lost an emboss, and
the Offset Faces after it found no pocket to offset.

Version 17 writes the body a box, cylinder, sphere or torus primitive made,
face by face with each face's exact surface (a plane's origin and normal, a
cylinder's axis and radius, a sphere's centre and radius), and its bounding
box and volume.  Fusion's API gives a primitive's sizes as parameters but
nothing about where it is, so 34 primitives in the sample dumps had nothing
to place them by.  It also writes the start and end faces of an extrude
that starts from or runs up to a face, a plane or a vertex: a dump couldn't
say what the entity was for some (a chess board's, a light diffuser's), and
the faces the extrude made say where it ended up.

Version 18 writes mesh bodies.  A mesh is a list of thousands of points and
triangles, and the reflection kept the first 25 of each, so no dump held a
whole mesh: 26 sample designs insert one and convert, repair or reduce it.
Each mesh body is now written once as a binary STL file beside the dump (in
cm, in its component's frame, quads and polygons split into triangles), and
the dump names the file wherever the body turns up: the bodies a mesh
feature such as Convert Mesh takes, every mesh body after each Base Mesh
Feature and mesh feature (an inserted mesh is listed by no property of the
feature that inserted it), and every mesh body at the end, in "meshBodies".
The same mesh read twice is written once.

Version 19 writes the bodies of a step PurpleCAD can't rebuild, as Fusion left
them.  A Base Feature holds bodies made outside the timeline, a feature inside
some groups can't be read at all ("Associated feature is invalid"), and others
(a thicken, a shell, a mirror) have no counterpart in the import yet.  For
each, every solid that is new or changed just after the step is listed in
"solids" with its volume and bounds, and exported to a STEP file per component
beside the dump, with the timeline rolled to just after the step; "gone" lists
the bodies it used up.  Bodies say whether they are shown, since Fusion may
leave a hidden one out of a STEP file.  A mesh's quads are no longer written
twice: its triangle list already has them.

Version 20 opens a timeline group before reading its items.  Fusion can't read
an item of a collapsed group, so versions 7 to 19 wrote each one's name and
"Associated feature is invalid": 226 steps in 20 sample designs.  It also
lights the Bodies folder and the occurrences of a component whose solids it
exports: 10 of version 19's 100 files came out empty, 8 of them for a body
whose own light bulb was on.  It writes the bodies of any other step listed
in a "<dump>.wanted" beside the dump, for one the import knows but couldn't
build, and the volume of each body a feature names just after it.

Version 21 shows every body while it exports the finished design, when the
design has no timeline: 22 bodies of two such samples weren't in their files.
And when a step's body still can't be seen with version 20's lights on, it
lights every occurrence and lifts any isolation.
"""
import base64
import hashlib
import json
import os
import struct
import traceback

import adsk.core
import adsk.fusion

VERSION = 21
MAX_DEPTH = 3
MAX_ITEMS = 25
MAX_EDGES = 200

# Properties that point back up the tree, or are too heavy to say anything
# useful about a feature.  B-rep edges and faces are NOT here: they are
# summarised by edge() / face() wherever a feature references them.
SKIP = {
    "this", "thisown", "objectType", "classType", "isValid", "attributes",
    "nativeObject", "assemblyContext", "parentDesign", "parentComponent",
    "parentSketch", "parentGroup", "timelineObject", "meshManager",
    "appearance", "material", "sketchCurves", "sketchPoints", "sketchTexts",
    "profiles", "geometricConstraints", "sketchDimensions",
    "physicalProperties", "parentFeature",
    # Computed on every read, not stored; occurrences and mesh bodies have them.
    "orientedMinimumBoundingBox", "preciseBoundingBox",
    # The faces a feature or pattern instance made.  The importer takes its
    # selections from a feature's inputs, never these; they were a sixth of
    # the dumps, and Fusion crashed freeing one design's PatternElement.faces.
    # An edge's two faces are still written, by edge().
    "faces", "sideFaces", "startFaces", "endFaces",
}

# Properties of one kind of object only.  A Derive feature's getters for these
# load the design it derives from, and Fusion can crash doing it: a batch run
# died in DcExternalDerivedFeature::loadSourceComponent reading
# excludedEntities of a derive whose source had to be downloaded first.  The
# other two load the same source.  The importer reads none of them.
SKIP_BY_KIND = {
    "DeriveFeature": {"excludedEntities", "sourceDesign", "sourceEntities"},
}

# Properties SKIP leaves out that one kind of object needs.  An emboss's
# profiles are its shape, and only readable rolled back to it, so they reach
# the dump as the feature's inputs.
KEEP_BY_KIND = {
    "EmbossFeature": {"profiles"},
}

# Objects written as a name, never walked.
# Documents and the cloud data behind them: a Derive feature's or a
# referenced occurrence's documentReference leads to the DataFile, whose
# milestones, versions and thumbnail are queries to the cloud; counting
# milestones crashed Fusion inside its MilestoneService.  A Design reached
# through a property is another design, or this one again.
# Components: every construction plane and axis points to one, and walking it
# recomputed its bounding boxes and re-walked its features and occurrences
# each time -- 195 MB of 328 MB of dumps, and a crash in
# orientedMinimumBoundingBox.  Bodies and components are listed once at the
# top level instead.
NAME_ONLY = {
    "Document", "FusionDocument", "DocumentReference", "DocumentReferences",
    "DataFile", "DataFiles", "DataFolder", "DataFolders", "DataProject",
    "DataProjects", "DataHub", "DataHubs", "DataObject", "DataObjectFuture",
    "Milestone", "Milestones", "User", "SharedLink", "Design", "Component",
}

VECTORISH = {
    "Point2D", "Point3D", "Vector2D", "Vector3D", "Matrix2D", "Matrix3D",
}


def short_error(e):
    text = str(e).strip().splitlines()
    return (text[0] if text else type(e).__name__)[:200]


def kind_of(obj):
    return obj.objectType.rpartition("::")[2]


def arr(p):
    return list(p.asArray())


def downcast(obj):
    # Collections hand back base classes; cast to the class objectType names so
    # the derived class's properties are visible to reflection.
    try:
        ns, _, cls = obj.objectType.rpartition("::")
    except Exception:
        return obj
    mod = {"adsk::fusion": adsk.fusion, "adsk::core": adsk.core}.get(ns)
    klass = getattr(mod, cls, None) if mod else None
    if klass is not None and hasattr(klass, "cast"):
        try:
            cast = klass.cast(obj)
            if cast:
                return cast
        except Exception:
            pass
    return obj


def ref(obj):
    out = {"type": getattr(obj, "objectType", type(obj).__name__)}
    for key in ("name", "entityToken"):
        try:
            v = getattr(obj, key)
            if isinstance(v, str):
                out[key] = v
        except Exception:
            pass
    return out


def attempt(out, key, fn):
    try:
        out[key] = fn()
    except Exception as e:
        out[key + "Error"] = short_error(e)


def param(p):
    out = {"type": p.objectType}
    for key in ("name", "expression", "value", "unit", "comment", "role"):
        try:
            out[key] = getattr(p, key)
        except Exception:
            pass
    try:
        if p.createdBy:
            out["createdBy"] = ref(p.createdBy)
    except Exception:
        pass
    return out


def profile(p):
    out = ref(p)
    attempt(out, "sketch", lambda: p.parentSketch.name)

    def area():
        props = p.areaProperties(
            adsk.fusion.CalculationAccuracy.MediumCalculationAccuracy
        )
        out["centroid"] = arr(props.centroid)
        return props.area

    attempt(out, "area", area)
    attempt(out, "loops", lambda: p.profileLoops.count)
    return out


def curve_summary(g, out):
    # Exact shape of an edge's curve, so a circular rim or a straight side can
    # be matched to PurpleCAD's edges by geometry, not only by position.
    kind = kind_of(g)
    out["curve"] = kind
    if kind in ("Circle3D", "Arc3D"):
        out["center"] = arr(g.center)
        out["radius"] = g.radius
        out["axis"] = arr(g.normal)
    elif kind == "Ellipse3D" or kind == "EllipticalArc3D":
        out["center"] = arr(g.center)
        out["majorRadius"] = g.majorRadius
        out["minorRadius"] = g.minorRadius


def face(f, with_edges=False):
    out = ref(f)
    attempt(out, "surface", lambda: kind_of(f.geometry))
    attempt(out, "area", lambda: f.area)
    attempt(out, "centroid", lambda: arr(f.centroid))

    def point_and_normal():
        p = f.pointOnFace
        ok, n = f.evaluator.getNormalAtPoint(p)
        out["normal"] = arr(n) if ok else None
        return arr(p)

    attempt(out, "point", point_and_normal)
    # The evaluator's normal always points out of the body; the surface under
    # the face can face the other way.  A plane's normal is written as well as
    # the flag, so a dump can check the flag means what the API says.
    attempt(out, "isParamReversed", lambda: f.isParamReversed)
    if out.get("surface") == "Plane":
        attempt(out, "surfaceNormal", lambda: arr(f.geometry.normal))
    if with_edges:
        attempt(out, "edges", lambda: f.edges.count)
    return out


def edge(e):
    out = ref(e)
    attempt(out, "length", lambda: e.length)

    def ends():
        out["end"] = arr(e.endVertex.geometry)
        return arr(e.startVertex.geometry)

    attempt(out, "start", ends)

    def mid():
        ok, a, b = e.evaluator.getParameterExtents()
        ok, p = e.evaluator.getPointAtParameter((a + b) / 2)
        return arr(p)

    attempt(out, "mid", mid)
    try:
        curve_summary(e.geometry, out)
    except Exception as err:
        out["curveError"] = short_error(err)
    attempt(out, "faces", lambda: [face(f) for f in each(e.faces)])
    return out


# How many items of a list to write, from what the first one is.  Profiles,
# bodies and pattern instances are what the importer rebuilds from, so all of
# them; a fillet's edge set can be a whole rim; anything else is detail, capped.
def list_limit(first):
    try:
        kind = kind_of(downcast(first))
    except Exception:
        return MAX_ITEMS
    if kind in ("Profile", "BRepBody", "PatternElement"):
        return None
    if kind == "BRepEdge":
        return MAX_EDGES
    return MAX_ITEMS


def is_collection(v):
    try:
        return isinstance(v.count, int) and callable(getattr(v, "item", None))
    except Exception:
        return False


def value(v, depth):
    if v is None or isinstance(v, (bool, int, float, str)):
        return v
    if isinstance(v, (list, tuple)):
        limit = list_limit(v[0]) if len(v) else MAX_ITEMS
        return [value(x, depth) for x in v[:limit]]
    if not isinstance(getattr(v, "objectType", None), str):
        # Some properties return a plain vector (participantBodies), not a
        # collection with count and item.
        try:
            items = list(v)
            limit = list_limit(items[0]) if items else MAX_ITEMS
            return [value(x, depth) for x in items[:limit]]
        except TypeError:
            return repr(v)
    v = downcast(v)
    kind = kind_of(v)
    if kind in NAME_ONLY:
        return ref(v)
    if kind in VECTORISH:
        return {"type": v.objectType, "array": arr(v)}
    if kind.endswith("Parameter"):
        return param(v)
    if kind == "Profile":
        return profile(v)
    if kind == "BRepEdge":
        return edge(v)
    if kind == "BRepFace":
        return face(v, with_edges=True)
    if kind == "BRepBody":
        # Bodies are summarised once in the top-level "bodies" list.
        return ref(v)
    if kind == "MeshBody":
        return mesh_body(v)
    if is_collection(v):
        n = v.count
        limit = list_limit(v.item(0)) if n else MAX_ITEMS
        if limit is None:
            limit = n
        return {
            "type": v.objectType,
            "count": n,
            "items": [value(v.item(i), depth + 1) for i in range(min(n, limit))],
        }
    if depth >= MAX_DEPTH:
        return ref(v)
    return reflect(v, depth + 1)


def reflect(obj, depth):
    out = ref(obj)
    cls = type(obj)
    kind = kind_of(obj)
    skip = (SKIP - KEEP_BY_KIND.get(kind, set())) | SKIP_BY_KIND.get(kind, set())
    for name in sorted(dir(cls)):
        if name.startswith("_") or name in skip:
            continue
        # Only properties: calling methods could modify the design.
        if not isinstance(getattr(cls, name, None), property):
            continue
        try:
            out[name] = value(getattr(obj, name), depth)
        except Exception as e:
            out[name] = {"error": short_error(e)}
    return out


def each(coll):
    for i in range(coll.count):
        yield coll.item(i)


def sketch_point(sp):
    return {"token": sp.entityToken, "xyz": arr(sp.geometry)}


def nurbs(g):
    ok, points, degree, knots, rational, weights, periodic = g.getData()
    return {
        "degree": degree,
        "controlPoints": [arr(p) for p in points],
        "knots": list(knots),
        "rational": rational,
        "weights": list(weights) if rational else None,
        "periodic": periodic,
    }


def sketch_curve(c):
    c = downcast(c)
    kind = kind_of(c)
    out = {"type": c.objectType, "token": c.entityToken}
    try:
        out["construction"] = c.isConstruction
        out["fixed"] = c.isFixed
    except Exception:
        pass
    try:
        if kind == "SketchLine":
            out["start"] = sketch_point(c.startSketchPoint)
            out["end"] = sketch_point(c.endSketchPoint)
        elif kind == "SketchCircle":
            out["center"] = sketch_point(c.centerSketchPoint)
            out["radius"] = c.radius
        elif kind == "SketchArc":
            out["center"] = sketch_point(c.centerSketchPoint)
            out["start"] = sketch_point(c.startSketchPoint)
            out["end"] = sketch_point(c.endSketchPoint)
            out["radius"] = c.radius
            ev = c.geometry.evaluator
            ok, a, b = ev.getParameterExtents()
            ok, p = ev.getPointAtParameter((a + b) / 2)
            out["mid"] = arr(p)
        elif kind in ("SketchEllipse", "SketchEllipticalArc"):
            out["center"] = sketch_point(c.centerSketchPoint)
            out["majorRadius"] = c.majorAxisRadius
            out["minorRadius"] = c.minorAxisRadius
            out["majorAxis"] = arr(c.majorAxis)
            if kind == "SketchEllipticalArc":
                out["start"] = sketch_point(c.startSketchPoint)
                out["end"] = sketch_point(c.endSketchPoint)
                ev = c.geometry.evaluator
                ok, a, b = ev.getParameterExtents()
                ok, p = ev.getPointAtParameter((a + b) / 2)
                out["mid"] = arr(p)
        elif kind == "SketchFittedSpline":
            pts = c.fitPoints
            out["fitPoints"] = [sketch_point(p) for p in each(pts)]
            out["nurbs"] = nurbs(c.geometry)
        elif kind in ("SketchControlPointSpline", "SketchFixedSpline"):
            out["nurbs"] = nurbs(c.geometry)
        elif kind == "SketchConicCurve":
            out["start"] = sketch_point(c.startSketchPoint)
            out["end"] = sketch_point(c.endSketchPoint)
            out["nurbs"] = nurbs(c.geometry.asNurbsCurve)
        else:
            out["note"] = "geometry not dumped for this curve type"
    except Exception as e:
        out["error"] = short_error(e)
    return out


def sketch_text(t):
    out = reflect(t, MAX_DEPTH)
    # The text's list reflects its definition too shallow to show anything
    # but its type, so a text along a curve is written by hand: the curve,
    # by token, and how the text sits on it.
    try:
        d = downcast(t.definition)
        if "Path" in kind_of(d):
            path = {"type": d.objectType}
            attempt(path, "path", lambda: ref(downcast(d.path)))
            for key in ("isAbovePath", "horizontalAlignment", "characterSpacing"):
                attempt(path, key, lambda key=key: getattr(d, key))
            attempt(path, "start", lambda: curve_start(downcast(d.path)))
            out["pathDefinition"] = path
    except Exception as e:
        out["pathDefinitionError"] = short_error(e)
    attempt(out, "outline", lambda: text_outline(t))
    return out


def curve_start(c):
    # Where the curve's parameter starts, and which way it runs from there.
    ev = c.geometry.evaluator
    ok, a, b = ev.getParameterExtents()
    ok, p = ev.getPointAtParameter(a)
    ok, v = ev.getFirstDerivative(a)
    return {"point": arr(p), "tangent": arr(v)}


MAX_OUTLINE = 5000


def text_outline(t):
    # Each curve of the letters as [kind, x0, y0, x1, y1]: enough to see where
    # every letter stands, without the size of the curves themselves.
    out = []
    for c in t.asCurves():
        if len(out) == MAX_OUTLINE:
            break
        ok, a, b = c.evaluator.getEndPoints()
        out.append([kind_of(c)] + [round(x, 6) for x in arr(a)[:2] + arr(b)[:2]])
    return out


def sketch(sk):
    out = {"type": sk.objectType, "name": sk.name, "token": sk.entityToken}
    try:
        out["plane"] = value(sk.referencePlane, MAX_DEPTH)
    except Exception as e:
        out["plane"] = {"error": short_error(e)}
    attempt(out, "transform", lambda: arr(sk.transform))
    out["points"] = [sketch_point(p) for p in each(sk.sketchPoints)]
    out["curves"] = [sketch_curve(c) for c in each(sk.sketchCurves)]
    # At MAX_DEPTH every referenced entity collapses to a ref, which carries the
    # entityToken that matches the curves and points above.
    out["constraints"] = [
        reflect(downcast(c), MAX_DEPTH) for c in each(sk.geometricConstraints)
    ]
    out["dimensions"] = [
        reflect(downcast(d), MAX_DEPTH) for d in each(sk.sketchDimensions)
    ]
    out["texts"] = [sketch_text(downcast(t)) for t in each(sk.sketchTexts)]
    out["profiles"] = [profile(p) for p in each(sk.profiles)]
    return out


def roll(o, before):
    # rollTo(True) puts the marker just before the feature, where its inputs
    # exist; rollTo(False) just after it, where its results do.
    if not o.rollTo(before):
        raise RuntimeError("rollTo({}) refused".format(before))
    return downcast(o.entity)


IMAGE_TYPES = {
    ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png",
    ".bmp": "image/bmp", ".gif": "image/gif", ".tif": "image/tiff",
    ".tiff": "image/tiff", ".webp": "image/webp",
}


def canvas_image(canvas):
    path = canvas.imageFilename
    ext = os.path.splitext(path)[1].lower()
    with open(path, "rb") as f:
        data = base64.b64encode(f.read()).decode("ascii")
    return "data:{};base64,{}".format(
        IMAGE_TYPES.get(ext, "application/octet-stream"), data
    )


def first_faces(coll):
    return {
        "count": coll.count,
        "items": [face(coll.item(i)) for i in range(min(coll.count, MAX_ITEMS))],
    }


# Extent definitions that name a face, plane or vertex the extrude meets.
ENTITY_EXTENTS = ("ToEntityExtentDefinition", "FromEntityStartDefinition")


def entity_extent(e):
    for key in ("extentOne", "extentTwo", "startExtent"):
        try:
            d = getattr(e, key)
        except Exception:
            continue
        if d is not None and kind_of(downcast(d)) in ENTITY_EXTENTS:
            return True
    return False


def made_faces(e):
    """The end and side faces an extrude of body faces made, else None."""
    # Read with the marker just after the feature: a later one can take them.
    if kind_of(e) != "ExtrudeFeature":
        return None
    if entity_extent(e):
        out = {}
        attempt(out, "startFaces", lambda: first_faces(e.startFaces))
        attempt(out, "endFaces", lambda: first_faces(e.endFaces))
        attempt(out, "sideFaces", lambda: first_faces(e.sideFaces))
        return out
    # A face the extrude used up can't be read back now, so only a profile
    # that reads back as sketch profiles and text throughout is passed over.
    try:
        profile = e.profile
        if is_collection(profile):
            found = [profile.item(i) for i in range(profile.count)]
        else:
            found = [profile]
        if found and all(
            kind_of(downcast(p)) in ("Profile", "SketchText") for p in found
        ):
            return None
    except Exception:
        pass
    out = {}
    attempt(out, "endFaces", lambda: first_faces(e.endFaces))
    attempt(out, "sideFaces", lambda: first_faces(e.sideFaces))
    return out


PRIMITIVES = ("BoxFeature", "CylinderFeature", "SphereFeature", "TorusFeature")


def surface(g):
    """A face's surface exactly, for the kinds a primitive is made of."""
    kind = kind_of(g)
    out = {"surface": kind}
    if kind == "Plane":
        out["origin"] = arr(g.origin)
        out["normal"] = arr(g.normal)
        out["uDirection"] = arr(g.uDirection)
    elif kind in ("Cylinder", "Cone"):
        out["origin"] = arr(g.origin)
        out["axis"] = arr(g.axis)
        out["radius"] = g.radius
        if kind == "Cone":
            out["halfAngle"] = g.halfAngle
    elif kind == "Sphere":
        out["origin"] = arr(g.origin)
        out["radius"] = g.radius
    elif kind == "Torus":
        out["origin"] = arr(g.origin)
        out["axis"] = arr(g.axis)
        out["majorRadius"] = g.majorRadius
        out["minorRadius"] = g.minorRadius
    return out


def made_primitive(e):
    """The bodies a primitive feature made, face by face, else None."""
    # Read with the marker just after the feature, before anything changes them.
    if kind_of(e) not in PRIMITIVES:
        return None
    found = []
    for b in each(e.bodies):
        out = {"name": b.name}
        faces = []
        for f in each(b.faces):
            row = face(f)
            attempt(row, "geometry", lambda: surface(f.geometry))
            faces.append(row)
        out["faces"] = faces
        attempt(out, "min", lambda: arr(b.boundingBox.minPoint))
        attempt(out, "max", lambda: arr(b.boundingBox.maxPoint))
        attempt(out, "volume", lambda: b.volume)
        found.append(out)
    return {"bodies": found}


# BRepBody.pointContainment's answers, in the order of Fusion's enum.
CONTAINMENT = ("inside", "on", "outside", "unknown")
MAX_SIDE_FACES = 4


def names_of(v):
    found = [v.item(i) for i in range(v.count)] if is_collection(v) else list(v or [])
    return [b.name for b in found]


def side_points(e):
    """For an extrude of body faces a distance from its start, points half
    that distance either side of the start on each face's normal, else None."""
    # Read with the marker before the feature, where its faces still exist.
    if kind_of(e) != "ExtrudeFeature":
        return None
    profile = e.profile
    if is_collection(profile):
        found = [downcast(profile.item(i)) for i in range(profile.count)]
    else:
        found = [downcast(profile)]
    if not found or any(kind_of(f) != "BRepFace" for f in found):
        return None
    extent = downcast(e.extentOne)
    if kind_of(extent) != "DistanceExtentDefinition":
        return None
    half = abs(extent.distance.value) / 2
    start = downcast(e.startExtent)
    out = []
    for f in found[:MAX_SIDE_FACES]:
        p = arr(f.pointOnFace)
        ok, n = f.evaluator.getNormalAtPoint(f.pointOnFace)
        if not ok:
            return None
        n = arr(n)
        # Where it starts along the normal, as the importer reads it.
        k = kind_of(start)
        if k == "ProfilePlaneStartDefinition":
            at = 0.0
        elif k == "OffsetStartDefinition":
            at = start.offset.value
        elif (
            k == "FromEntityStartDefinition"
            and kind_of(downcast(start.entity)) == "BRepFace"
        ):
            q = arr(downcast(start.entity).pointOnFace)
            at = sum((a - b) * c for a, b, c in zip(q, p, n)) + start.offset.value
        else:
            return None
        ts = (at + half, at - half)
        points = [
            adsk.core.Point3D.create(*[a + t * c for a, c in zip(p, n)])
            for t in ts
        ]
        out.append({"point": p, "normal": n, "t": list(ts), "points": points})
    return out


def containment(component, names, points):
    """Which of the named bodies of component hold each point, as it is now."""
    out = []
    for pt in points:
        here = {}
        for name in names:
            b = component.bRepBodies.itemByName(name)
            if b:
                here[name] = CONTAINMENT[b.pointContainment(pt)]
        out.append(here)
    return out


def sides(o, e, after_names):
    """Whether the bodies of an extrude of body faces held points either side
    of where it starts, before it and after it, else None."""
    # Called with the marker before the feature; leaves it after.
    found = side_points(e)
    if found is None:
        return None
    names = list(after_names)
    try:
        names += [n for n in names_of(e.participantBodies) if n not in names]
    except Exception:
        pass
    component = e.parentComponent
    before = [containment(component, names, s["points"]) for s in found]
    roll(o, False)
    out = []
    for s, was in zip(found, before):
        now = containment(component, names, s["points"])
        out.append({
            "point": s["point"], "normal": s["normal"],
            "samples": [
                {"t": t, "before": b, "after": a} for t, b, a in zip(s["t"], was, now)
            ],
        })
    return {"bodies": names, "faces": out}


def timeline_entry(o, index, design=None):
    entry = {"index": index}
    for key in (
        "name", "isSuppressed", "isGroup", "healthState",
        "errorOrWarningMessage", "isRolledBack",
    ):
        try:
            entry[key] = getattr(o, key)
        except Exception:
            pass
    try:
        if o.parentGroup:
            entry["group"] = o.parentGroup.name
    except Exception:
        pass
    if entry.get("isGroup"):
        return entry
    try:
        e = roll(o, False)
        if not e:
            return entry
        entry["entityType"] = e.objectType
        # By name only: walking the component re-walks every feature in it.
        try:
            entry["component"] = e.parentComponent.name
        except Exception:
            pass
        if e.objectType == "adsk::fusion::Sketch":
            entry["entity"] = sketch(e)
        elif e.objectType == "adsk::fusion::Canvas":
            entry["entity"] = reflect(e, 0)
            attempt(entry["entity"], "imageData", lambda: canvas_image(e))
        else:
            after = reflect(e, 0)
            entry["entity"] = after
            attempt(entry, "made", lambda: made_faces(e))
            if entry.get("made") is None:
                entry.pop("made", None)
            # An inserted mesh is on no property of the feature inserting it.
            if e.objectType == "adsk::fusion::Feature" or "Mesh" in e.objectType:
                attempt(
                    entry, "meshBodies",
                    lambda: mesh_bodies(e.parentComponent.parentDesign),
                )
            attempt(entry, "primitive", lambda: made_primitive(e))
            if entry.get("primitive") is None:
                entry.pop("primitive", None)
            after_names = []
            try:
                after_names = names_of(e.bodies)
            except Exception:
                pass
            # What each body measured after the step, to find the first one an
            # import gets wrong.
            attempt(entry, "volumes", lambda: volumes_after(e))
            rolled_back = roll(o, True)
            before = reflect(rolled_back, 0)
            # Only what differs: the inputs that exist solely before the
            # feature (edges it consumes, bodies it combines).
            entry["inputs"] = {
                k: v for k, v in before.items() if after.get(k) != v
            }
            attempt(entry, "sides", lambda: sides(o, rolled_back, after_names))
            if entry.get("sides") is None:
                entry.pop("sides", None)
    except Exception as e:
        entry["entityError"] = short_error(e)
    if (
        design is not None
        and not entry.get("isSuppressed")
        and (
            entry.get("entityType") not in REBUILT
            or (index, entry.get("name")) in WANTED
        )
    ):
        attempt(entry, "solids", lambda: brought_solids(o, design))
        if entry.get("solids") is None:
            entry.pop("solids", None)
    return entry


def group_of(o):
    try:
        return o.parentGroup
    except Exception:
        return None


def timeline(design):
    # The timeline lists a collapsed group but not what is in it, so each group
    # is followed by its own items, read from the group.  It has to be open
    # while they are: an item of a collapsed group isn't in the timeline, and
    # neither its feature nor rollTo can be had ("Associated feature is
    # invalid", all 226 steps in groups up to version 19).  An open group is not
    # in the timeline itself, only its items are, so the first of them brings
    # the group and the rest are passed over.
    items = []
    groups = []
    tl = design.timeline
    marker = tl.markerPosition
    try:
        i = 0
        # The count is read afresh: a group that won't close again leaves its
        # items in the timeline, and a count from before would miss the end.
        while i < tl.count:
            o = tl.item(i)
            i += 1
            if group_of(o):
                o = group_of(o)
                if o in groups:
                    continue
            entry = timeline_entry(o, len(items), design)
            items.append(entry)
            if not entry.get("isGroup"):
                continue
            groups.append(o)
            group = downcast(o)
            collapsed = False
            try:
                collapsed = group.isCollapsed
                if collapsed:
                    group.isCollapsed = False
                for j in range(group.count):
                    items.append(timeline_entry(group.item(j), len(items), design))
            except Exception as e:
                entry["groupError"] = short_error(e)
            finally:
                try:
                    if collapsed:
                        # Out of the group before it closes over the marker.
                        tl.markerPosition = tl.count
                        group.isCollapsed = True
                except Exception:
                    pass
    finally:
        tl.markerPosition = marker
    return items


def bodies(design):
    out = []
    for comp in each(design.allComponents):
        for b in each(comp.bRepBodies):
            entry = {"component": comp.name, "name": b.name, "token": b.entityToken}
            try:
                entry["isSolid"] = b.isSolid
                entry["volume"] = b.volume
                bb = b.boundingBox
                entry["min"] = arr(bb.minPoint)
                entry["max"] = arr(bb.maxPoint)
                entry["faces"] = b.faces.count
                entry["edges"] = b.edges.count
                entry["shown"] = b.isLightBulbOn
            except Exception as e:
                entry["error"] = short_error(e)
            out.append(entry)
    return out


# Where mesh bodies are written while a design is probed: the dump's path
# less ".json", and each mesh's file by the hash of its points and triangles.
MESH_FILES = {"stem": None, "written": {}}

# Steps whose bodies are wanted though the import rebuilds their kind: it
# couldn't build these.  (index, name) in the timeline as a dump lists it,
# from the "<dump>.wanted" beside the dump (scripts/fusion-wanted.mjs).
WANTED = set()


def read_wanted(stem):
    WANTED.clear()
    try:
        with open(stem + ".wanted", encoding="utf-8") as f:
            WANTED.update((w["index"], w["name"]) for w in json.load(f)["steps"])
    except FileNotFoundError:
        pass

# What the import rebuilds from the feature itself, and what holds no solid.
# Any other step's bodies are written out (brought_solids).
REBUILT = {"adsk::fusion::" + k for k in (
    "Sketch", "Canvas", "ConstructionPlane", "ConstructionAxis",
    "ConstructionPoint", "Snapshot", "Joint", "AsBuiltJoint", "RigidGroup",
    "ExtrudeFeature", "RevolveFeature", "SweepFeature", "PipeFeature",
    "LoftFeature", "BoxFeature", "CylinderFeature", "SphereFeature",
    "TorusFeature", "EmbossFeature", "FilletFeature", "ChamferFeature",
    "CombineFeature", "CopyPasteBody", "CutPasteBody", "OffsetFacesFeature",
    "DeleteFaceFeature", "MoveFeature", "SplitBodyFeature", "RemoveFeature",
    "CircularPatternFeature", "RectangularPatternFeature",
    "MeshConvertFeature",
)}


def volumes_after(feature):
    """The volume of each solid the feature names, just after it."""
    try:
        own = each(feature.bodies)
    except Exception:
        return []
    return [{**ref(b), "volume": b.volume} for b in own if b.isSolid]


def solid_states(design):
    """Each solid body by component, name and place among its namesakes, with
    the numbers that change when the body does."""
    out = {}
    for comp in each(design.allComponents):
        for b in each(comp.bRepBodies):
            if not b.isSolid:
                continue
            n = sum(1 for k in out if k[:2] == (comp.name, b.name))
            bb = b.boundingBox
            out[(comp.name, b.name, n)] = {
                "component": comp, "body": b, "ref": ref(b),
                "state": [
                    float("%.7g" % b.volume), b.faces.count, b.edges.count,
                    *[round(x, 6) for x in arr(bb.minPoint) + arr(bb.maxPoint)],
                ],
            }
    return out


def turned(settings, changed):
    """Set each (owner, property, value), noting in `changed` what each was."""
    for owner, name, value in settings:
        try:
            was = getattr(owner, name)
            if was != value:
                setattr(owner, name, value)
                changed.append((owner, name, was))
        except Exception:
            pass


def turned_back(changed):
    for owner, name, was in reversed(changed):
        setattr(owner, name, was)


def every_occurrence_seen(design):
    """What shows every occurrence.  Isolating one hides everything else,
    whatever its light bulb says."""
    placed = list(each(design.rootComponent.allOccurrences))
    return [(o, "isIsolated", False) for o in placed] + [
        (o, "isLightBulbOn", True) for o in placed
    ]


def export_solids(design, component, bodies, written):
    """The component's STEP file as the timeline stands, `bodies` shown;
    `written` is what the dump says of each, and is told which could be seen."""
    files = MESH_FILES["solids"] = MESH_FILES.get("solids", 0) + 1
    path = "{}-solids-{}.step".format(MESH_FILES["stem"], files)
    # Fusion leaves out a body that can't be seen, whichever light bulb hides
    # it: its own, its Bodies folder's or an occurrence's of its component.
    lights = [(b, "isLightBulbOn", True) for b in bodies]
    lights.append((component, "isBodiesFolderLightBulbOn", True))
    try:
        placed = design.rootComponent.allOccurrencesByComponent(component)
        lights += [(o, "isLightBulbOn", True) for o in each(placed)]
    except Exception:
        pass
    changed = []
    try:
        turned(lights, changed)
        # Something further off hides it: an occurrence around its
        # component's, or another one isolated.
        if not all(b.isVisible for b in bodies):
            turned(every_occurrence_seen(design), changed)
        for b, w in zip(bodies, written):
            attempt(w, "visible", lambda: b.isVisible)
        em = design.exportManager
        if not em.execute(em.createSTEPExportOptions(path, component)):
            raise RuntimeError("STEP export returned false")
    finally:
        turned_back(changed)
    return os.path.basename(path)


def brought_solids(o, design):
    """The solids a step made or changed, exported, and those it used up."""
    if MESH_FILES["stem"] is None:
        return None
    if not o.rollTo(True):
        raise RuntimeError("rollTo(True) refused")
    before = solid_states(design)
    if not o.rollTo(False):
        raise RuntimeError("rollTo(False) refused")
    after = solid_states(design)
    changed = {
        k: s for k, s in after.items()
        if k not in before or before[k]["state"] != s["state"]
    }
    gone = {k: s for k, s in before.items() if k not in after}
    # A body moved into another component, unchanged, is the same body.
    for k in list(gone):
        moved = next(
            (c for c in changed
             if c not in before and changed[c]["state"] == gone[k]["state"]),
            None,
        )
        if moved:
            del gone[k], changed[moved]
    if not changed and not gone:
        return None
    out = {"files": [], "gone": [s["ref"] for s in gone.values()]}
    for name in dict.fromkeys(k[0] for k in changed):
        own = [s for k, s in changed.items() if k[0] == name]
        entry = {"component": name, "bodies": []}
        for s in own:
            b, bb = s["body"], s["body"].boundingBox
            entry["bodies"].append({
                **s["ref"], "component": name, "isSolid": True,
                "volume": b.volume,
                "min": arr(bb.minPoint), "max": arr(bb.maxPoint),
                "shown": b.isLightBulbOn,
            })
        attempt(
            entry, "file",
            lambda: export_solids(
                design, own[0]["component"], [s["body"] for s in own], entry["bodies"]
            ),
        )
        out["files"].append(entry)
    return out


def mesh_triangles(m):
    """A PolygonMesh's points (flat, cm) and its faces as triangles (flat)."""
    points = list(m.nodeCoordinatesAsDouble)
    # Each list getter raises when its list is empty, so the counts decide.
    # The triangle list already holds every quad as two triangles, though the
    # API doesn't say so: a closed mesh with 17 quads had two triangles for
    # each of its 122 nodes before them.  Version 18 added the quads again.
    if m.triangleCount:
        return points, list(m.triangleNodeIndices)
    tris = []
    if m.quadCount:
        q = list(m.quadNodeIndices)
        for i in range(0, len(q), 4):
            a, b, c, d = q[i:i + 4]
            tris += [a, b, c, a, c, d]
    if m.polygonCount:
        p = list(m.polygonNodeIndices)
        at = 0
        for n in m.nodeCountPerPolygon:
            ring = p[at:at + n]
            at += n
            for k in range(1, n - 1):
                tris += [ring[0], ring[k], ring[k + 1]]
    return points, tris


def write_stl(path, points, tris):
    with open(path, "wb") as f:
        f.write(b"PurpleCAD probe mesh, cm".ljust(80, b" "))
        f.write(struct.pack("<I", len(tris) // 3))
        for i in range(0, len(tris), 3):
            a, b, c = (points[3 * t:3 * t + 3] for t in tris[i:i + 3])
            u = [b[k] - a[k] for k in range(3)]
            w = [c[k] - a[k] for k in range(3)]
            n = [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2],
                 u[0] * w[1] - u[1] * w[0]]
            size = sum(x * x for x in n) ** 0.5 or 1.0
            f.write(struct.pack("<12fH", *[x / size for x in n], *a, *b, *c, 0))


def mesh_body(b):
    """A mesh body by name, its counts and bounds, and the STL holding it."""
    out = ref(b)
    for key in ("isClosed", "isOriented", "area", "volume", "isLightBulbOn"):
        attempt(out, key, lambda key=key: getattr(b, key))
    attempt(out, "component", lambda: b.parentComponent.name)
    try:
        bb = b.boundingBox
        out["min"], out["max"] = arr(bb.minPoint), arr(bb.maxPoint)
    except Exception:
        pass
    if MESH_FILES["stem"] is None:
        return out
    try:
        m = b.mesh
        points, tris = mesh_triangles(m)
        out["nodes"] = len(points) // 3
        out["triangles"] = len(tris) // 3
        out["quads"], out["polygons"] = m.quadCount, m.polygonCount
        key = hashlib.sha1(
            struct.pack("<%dd" % len(points), *points)
            + struct.pack("<%dI" % len(tris), *tris)
        ).hexdigest()
        written = MESH_FILES["written"]
        if key not in written:
            path = "{}-mesh-{}.stl".format(MESH_FILES["stem"], len(written) + 1)
            write_stl(path, points, tris)
            written[key] = os.path.basename(path)
        out["file"] = written[key]
    except Exception as e:
        out["meshError"] = short_error(e)
    return out


def mesh_bodies(design):
    return [
        mesh_body(b)
        for comp in each(design.allComponents)
        for b in each(comp.meshBodies)
    ]


def occurrences(design):
    out = []
    for occ in each(design.rootComponent.allOccurrences):
        entry = {"name": occ.name, "component": occ.component.name}
        try:
            entry["transform"] = arr(occ.transform2)
        except Exception:
            try:
                entry["transform"] = arr(occ.transform)
            except Exception:
                pass
        out.append(entry)
    return out


def export_step(design, path, hidden_too=False):
    """The finished design's STEP file.  Fusion leaves out what is hidden,
    unless `hidden_too` shows it all for as long as the export takes."""
    changed = []
    try:
        if hidden_too:
            for c in each(design.allComponents):
                turned(
                    [(c, "isBodiesFolderLightBulbOn", True)]
                    + [(b, "isLightBulbOn", True) for b in each(c.bRepBodies)],
                    changed,
                )
            turned(every_occurrence_seen(design), changed)
        em = design.exportManager
        opts = em.createSTEPExportOptions(path, design.rootComponent)
        if not em.execute(opts):
            raise RuntimeError("STEP export returned false")
    finally:
        turned_back(changed)
    return os.path.basename(path)


def up_preference(app):
    # The user's CURRENT preference, which a design made before it changed
    # may not follow; the importer uses it only when not told otherwise.
    orientation = app.preferences.generalPreferences.defaultModelingOrientation
    z_up = adsk.core.DefaultModelingOrientations.ZUpModelingOrientation
    return "Z" if orientation == z_up else "Y"


def probe(app, document, design, json_path):
    """Write the probe of an open design to json_path, its STEP beside it."""
    # A direct-modelling design has no timeline and no parameters: asking
    # for either throws "this is not a parametric design".
    parametric = design.designType == adsk.fusion.DesignTypes.ParametricDesignType
    data = {
        "format": "purplecad-fusion-probe",
        "version": VERSION,
        "units": "Fusion internal: lengths cm, angles radians",
        "fusionVersion": app.version,
        "document": document.name,
        "designType": design.designType,
        "userParameters": (
            [param(p) for p in each(design.userParameters)] if parametric else []
        ),
        "allParameters": (
            [param(p) for p in each(design.allParameters)] if parametric else []
        ),
        "components": [c.name for c in each(design.allComponents)],
        "occurrences": occurrences(design),
    }
    attempt(data, "upPreference", lambda: up_preference(app))
    MESH_FILES["stem"] = os.path.splitext(json_path)[0]
    MESH_FILES["written"] = {}
    MESH_FILES["solids"] = 0
    read_wanted(MESH_FILES["stem"])
    try:
        if parametric:
            data["timeline"] = timeline(design)
        data["bodies"] = bodies(design)
        data["meshBodies"] = mesh_bodies(design)
    finally:
        MESH_FILES["stem"] = None
    step_path = os.path.splitext(json_path)[0] + ".step"
    # With no timeline the file is all the import has to build from.
    attempt(
        data, "step",
        lambda: export_step(design, step_path, hidden_too=not parametric),
    )

    with open(json_path, "w") as f:
        json.dump(data, f, indent=1, default=repr)
    return data


def run(context):
    ui = None
    try:
        app = adsk.core.Application.get()
        ui = app.userInterface
        design = adsk.fusion.Design.cast(app.activeProduct)
        if not design:
            ui.messageBox("Open a Fusion design first.")
            return

        dlg = ui.createFileDialog()
        dlg.title = "Save PurpleCAD probe"
        dlg.filter = "JSON (*.json)"
        dlg.initialFilename = app.activeDocument.name + "-probe.json"
        if dlg.showSave() != adsk.core.DialogResults.DialogOK:
            return

        data = probe(app, app.activeDocument, design, dlg.filename)
        steps = data.get("timeline", [])
        failed = sum(1 for s in steps if "entityError" in s)
        ui.messageBox(
            "Wrote {} timeline steps ({} unreadable) to\n{}\n\nSTEP: {}".format(
                len(steps), failed, dlg.filename,
                data.get("step") or data.get("stepError"),
            )
        )
    except Exception:
        if ui:
            ui.messageBox("Probe failed:\n{}".format(traceback.format_exc()))
