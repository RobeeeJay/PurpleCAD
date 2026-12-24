"""Tests for PurpleCADProbeBatch against a stand-in for Fusion's API.

Fusion can't run outside its own app, so this checks the batch's own logic --
which designs it finds, where it writes them, what it opens and closes -- with
small fakes shaped like the parts of adsk.core the script touches.  Whether
the real API behaves like the fakes is only known from a run in Fusion.

    PYTHONDONTWRITEBYTECODE=1 python3 tools/fusion-probe/test_batch_probe.py
"""
import importlib.util
import json
import os
import sys
import tempfile
import types
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.dont_write_bytecode = True


class Results:
    DialogOK, DialogCancel, DialogYes, DialogNo = range(4)


def install_adsk():
    adsk = types.ModuleType("adsk")
    core = types.ModuleType("adsk.core")
    fusion = types.ModuleType("adsk.fusion")
    core.DialogResults = Results
    core.MessageBoxButtonTypes = types.SimpleNamespace(YesNoCancelButtonType=3)
    core.MessageBoxIconTypes = types.SimpleNamespace(QuestionIconType=1)
    core.Application = types.SimpleNamespace(get=lambda: core.app)
    core.Point3D = types.SimpleNamespace(create=lambda *xyz: Vec(*xyz))
    fusion.Design = types.SimpleNamespace(cast=lambda x: x)
    fusion.DesignTypes = types.SimpleNamespace(ParametricDesignType=1)
    adsk.core, adsk.fusion = core, fusion
    adsk.doEvents = lambda: None
    sys.modules.update({"adsk": adsk, "adsk.core": core, "adsk.fusion": fusion})
    return core


CORE = install_adsk()
spec = importlib.util.spec_from_file_location(
    "batch_under_test",
    os.path.join(HERE, "PurpleCADProbeBatch", "PurpleCADProbeBatch.py"),
)
batch = importlib.util.module_from_spec(spec)
spec.loader.exec_module(batch)


class Coll:
    def __init__(self, items):
        self.items = list(items)
        self.count = len(self.items)

    def item(self, i):
        return self.items[i]


class File:
    # fails: False, True (the probe raises) or "crash" (Fusion dies).
    def __init__(self, name, ext="f3d", fails=False):
        self.name, self.fileExtension, self.fails = name, ext, fails
        self.id = "urn:" + name
        self.versionNumber = 3


class Crash(BaseException):
    """Fusion dying mid-probe: nothing after it runs, not even except blocks."""


class Folder:
    def __init__(self, name, files=(), folders=()):
        self.name = name
        self.dataFiles = Coll(files)
        self.dataFolders = Coll(folders)


class Refusing:
    """A listing Fusion's cloud refuses, as it does while Fusion is offline."""

    @property
    def count(self):
        raise RuntimeError("2 : InternalValidationError : status.isOk() && files")


class Vec:
    def __init__(self, *xyz):
        self.xyz = xyz

    def asArray(self):
        return self.xyz


def fake_face(surface="Plane", reversed_=False, normal=None, at=(0, 0, 0)):
    geometry = types.SimpleNamespace(objectType="adsk::core::" + surface)
    if normal:
        geometry.normal = Vec(*normal)
    return types.SimpleNamespace(
        objectType="adsk::fusion::BRepFace",
        geometry=geometry,
        area=1.0,
        centroid=Vec(*at),
        pointOnFace=Vec(*at),
        # The face's evaluator: its normal points out of the body.
        evaluator=types.SimpleNamespace(getNormalAtPoint=lambda p: (True, Vec(0, 0, 1))),
        isParamReversed=reversed_,
    )


class Doc:
    def __init__(self, data_file):
        self.dataFile = data_file
        self.name = data_file.name + " v3"
        self.closed = None
        design = types.SimpleNamespace(fails=data_file.fails)
        self.products = types.SimpleNamespace(
            itemByProductType=lambda t: design if t == "DesignProductType" else None
        )

    def activate(self):
        pass

    def close(self, save):
        self.closed = "saved" if save else "discarded"


class Documents(Coll):
    def __init__(self, already_open=()):
        super().__init__(already_open)
        self.opened = []

    def open(self, data_file, visible):
        doc = Doc(data_file)
        self.opened.append(doc)
        return doc


class Progress:
    # stop_after: Stop is clicked while that many designs have been started.
    def __init__(self, stop_after=None):
        self.stop_after = stop_after
        self.checks = 0
        self.message, self.progressValue = "", 0
        self.cancelButtonText = ""

    @property
    def wasCancelled(self):
        self.checks += 1
        return self.stop_after is not None and self.checks > self.stop_after

    def show(self, *args):
        pass

    def hide(self):
        pass


class UI:
    def __init__(self, answer, out, progress):
        self.answer, self.out, self.progress = answer, out, progress
        self.messages = []

    def messageBox(self, text, *args):
        self.messages.append(text)
        return self.answer if len(self.messages) == 1 else Results.DialogOK

    def createFolderDialog(self):
        return types.SimpleNamespace(
            title="", folder=self.out, showDialog=lambda: Results.DialogOK
        )

    def createProgressDialog(self):
        return self.progress


FAKE_VERSION = 7


def fake_probe():
    def probe(app, doc, design, json_path):
        if design.fails == "crash":
            raise Crash()
        if design.fails:
            raise RuntimeError("Fusion refused\nsecond line")
        # Laid out as the real probe writes it: format and version first.
        data = {
            "format": "purplecad-fusion-probe",
            "version": FAKE_VERSION,
            "document": doc.name,
            "step": "x.step",
        }
        with open(json_path, "w") as f:
            json.dump(data, f, indent=1)
        return data

    return types.SimpleNamespace(
        probe=probe,
        short_error=lambda e: str(e).splitlines()[0],
        VERSION=FAKE_VERSION,
    )


def run_batch(
    projects, active, answer, documents=None, progress=None, out=None, summary=True
):
    out = out or tempfile.mkdtemp()
    hub = types.SimpleNamespace(name="Hub", dataProjects=Coll(projects))
    app = types.SimpleNamespace(
        data=types.SimpleNamespace(activeHub=hub, activeProject=active),
        documents=documents or Documents(),
    )
    ui = UI(answer, out, progress or Progress())
    app.userInterface = ui
    CORE.app = app
    real = batch.load_probe
    batch.load_probe = fake_probe
    try:
        batch.run(None)
    finally:
        batch.load_probe = real
    written = sorted(
        os.path.relpath(os.path.join(d, f), out)
        for d, _, files in os.walk(out)
        for f in files
    )
    if not summary:
        return written, None, app, ui
    # The run writes no summary when it stops on an error it didn't expect.
    if "batch-probe.txt" not in written:
        raise AssertionError("no batch-probe.txt; the batch said: " + ui.messages[-1])
    with open(os.path.join(out, "batch-probe.txt")) as f:
        report = f.read()
    return written, report, app, ui


def read(out, name):
    with open(os.path.join(out, name)) as f:
        return f.read()


def project(name, root):
    return types.SimpleNamespace(name=name, rootFolder=root)


class BatchProbe(unittest.TestCase):
    def test_keeps_the_data_panel_folders_and_skips_what_isnt_a_design(self):
        home = project(
            "Home",
            Folder(
                "root",
                [File("Top"), File("Sheet", ext="f2d")],
                [Folder("Parts", [File("Bolt")], [Folder("Clips", [File("Clip")])])],
            ),
        )
        written, _, app, _ = run_batch([home], home, Results.DialogNo)
        self.assertEqual(
            written,
            [
                os.path.join("Home", "Parts", "Bolt v3-probe.json"),
                os.path.join("Home", "Parts", "Clips", "Clip v3-probe.json"),
                os.path.join("Home", "Top v3-probe.json"),
                "batch-probe.log",
                "batch-probe.txt",
            ],
            written,
        )
        # Every design it opened was closed again, and none was saved: the
        # probe rolls the timeline, which must never reach the user's file.
        closed = [d.closed for d in app.documents.opened]
        self.assertEqual(closed, ["discarded"] * 3, closed)

    def test_a_folder_fusion_wont_list_is_reported_and_the_rest_still_run(self):
        broken = Folder("Broken", folders=[Folder("Inner", [File("Deep")])])
        broken.dataFiles = Refusing()
        home = project(
            "Home", Folder("root", [File("Top")], [broken, Folder("Parts", [File("Bolt")])])
        )
        written, report, _, ui = run_batch([home], home, Results.DialogNo)
        # A hub run stopped whole on one such folder, before any design.
        self.assertEqual(
            written,
            [
                os.path.join("Home", "Broken", "Inner", "Deep v3-probe.json"),
                os.path.join("Home", "Parts", "Bolt v3-probe.json"),
                os.path.join("Home", "Top v3-probe.json"),
                "batch-probe.log",
                "batch-probe.txt",
            ],
            written,
        )
        self.assertIn(
            "Home/Broken (designs): 2 : InternalValidationError : "
            "status.isOk() && files",
            report,
        )
        self.assertIn("Fusion wouldn't list some folders (1)", ui.messages[-1])

    def test_a_hub_that_lists_nothing_asks_whether_fusion_is_offline(self):
        # Offline, every folder of every project refused, while the Data
        # Panel still showed its cached files.
        root = Folder("root")
        root.dataFiles = root.dataFolders = Refusing()
        home = project("Home", root)
        written, _, _, ui = run_batch([home], home, Results.DialogNo, summary=False)
        self.assertEqual(written, [], written)
        said = ui.messages[-1]
        self.assertIn("No designs found.", said)
        self.assertIn("Is Fusion offline?", said)
        self.assertIn("Home (folders): 2 : InternalValidationError", said)

    def test_yes_takes_every_project_of_the_hub(self):
        a = project("A", Folder("root", [File("One")]))
        b = project("B", Folder("root", [File("Two")]))
        written, _, _, _ = run_batch([a, b], a, Results.DialogYes)
        self.assertEqual(
            written,
            [
                os.path.join("A", "One v3-probe.json"),
                os.path.join("B", "Two v3-probe.json"),
                "batch-probe.log",
                "batch-probe.txt",
            ],
            written,
        )

    def test_a_design_already_open_is_probed_and_left_open(self):
        mine = File("Mine")
        open_doc = Doc(mine)
        home = project("Home", Folder("root", [mine, File("Other")]))
        written, report, app, _ = run_batch(
            [home], home, Results.DialogNo, documents=Documents([open_doc])
        )
        self.assertIn(os.path.join("Home", "Mine v3-probe.json"), written)
        self.assertIsNone(open_doc.closed, "the user's open design was closed")
        self.assertEqual([d.name for d in app.documents.opened], ["Other v3"])
        self.assertIn("Already open, so left open:\nHome/Mine v3", report, report)

    def test_a_failing_design_is_reported_and_the_rest_still_run(self):
        home = project(
            "Home", Folder("root", [File("Good"), File("Bad", fails=True), File("Last")])
        )
        written, report, app, ui = run_batch([home], home, Results.DialogNo)
        self.assertIn(os.path.join("Home", "Last v3-probe.json"), written)
        self.assertIn("Failed (1):\nHome/Bad v3: Fusion refused", report, report)
        bad = [d for d in app.documents.opened if d.name == "Bad v3"][0]
        self.assertEqual(bad.closed, "discarded", "a failed design stayed open")
        self.assertIn("1 failed,", ui.messages[-1], ui.messages[-1])

    def test_names_a_file_system_refuses_are_made_safe_and_same_names_kept_apart(self):
        home = project(
            "Home: 2",
            Folder("root", [File("Same"), File("Same")], [Folder("a/b.", [File("x")])]),
        )
        written, _, _, _ = run_batch([home], home, Results.DialogNo)
        self.assertEqual(
            written,
            [
                os.path.join("Home_ 2", "Same v3 (2)-probe.json"),
                os.path.join("Home_ 2", "Same v3-probe.json"),
                os.path.join("Home_ 2", "a_b", "x v3-probe.json"),
                "batch-probe.log",
                "batch-probe.txt",
            ],
            written,
        )

    def test_stop_ends_the_run_between_designs_and_says_so(self):
        home = project("Home", Folder("root", [File("One"), File("Two"), File("Three")]))
        written, report, _, ui = run_batch(
            [home], home, Results.DialogNo, progress=Progress(stop_after=1)
        )
        self.assertEqual(
            written,
            [
                os.path.join("Home", "One v3-probe.json"),
                "batch-probe.log",
                "batch-probe.txt",
            ],
        )
        self.assertTrue(report.startswith("Stopped after 1 of 3 designs."), report)
        self.assertIn("you stopped it", ui.messages[-1], ui.messages[-1])

    def test_a_second_run_into_the_same_folder_carries_on_where_the_first_stopped(self):
        files = [File("One"), File("Bad", fails=True), File("Two"), File("Three")]
        home = project("Home", Folder("root", files))
        _, _, _, _ = run_batch(
            [home], home, Results.DialogNo, progress=Progress(stop_after=2)
        )
        out = CORE.app.userInterface.out
        written, report, app, _ = run_batch([home], home, Results.DialogNo, out=out)
        # One is on disk already, so it isn't opened again; Bad only failed,
        # so it is worth another go.
        opened = [d.name for d in app.documents.opened]
        self.assertEqual(opened, ["Bad v3", "Two v3", "Three v3"], opened)
        self.assertIn("Already probed into this folder (1):\nHome/One v3", report, report)
        self.assertIn(os.path.join("Home", "Three v3-probe.json"), written)

    def test_a_dump_is_probed_again_for_steps_the_import_could_not_build(self):
        home = project("Home", Folder("root", [File("Asked"), File("Answered")]))
        out = tempfile.mkdtemp()
        os.makedirs(os.path.join(out, "Home"))
        # The list is newer than one dump and older than the other, which was
        # written from it: probing that again would bring nothing new.
        for name, dumped, listed in (("Asked", 100, 200), ("Answered", 200, 100)):
            path = os.path.join(out, "Home", name + " v3-probe")
            for ext, data, at in (
                (".json", {"format": "purplecad-fusion-probe", "version": FAKE_VERSION}, dumped),
                (".wanted", {"steps": []}, listed),
            ):
                with open(path + ext, "w") as f:
                    json.dump(data, f, indent=1)
                os.utime(path + ext, (at, at))
        _, report, app, _ = run_batch([home], home, Results.DialogNo, out=out)
        opened = [d.name for d in app.documents.opened]
        self.assertEqual(opened, ["Asked v3"], report)

    def test_a_dump_from_an_older_probe_is_probed_again_over_the_top(self):
        files = [File("Old"), File("Current"), File("Newer")]
        home = project("Home", Folder("root", files))
        out = tempfile.mkdtemp()
        os.makedirs(os.path.join(out, "Home"))
        for name, version in (
            ("Old", FAKE_VERSION - 1),
            ("Current", FAKE_VERSION),
            ("Newer", FAKE_VERSION + 1),
        ):
            with open(os.path.join(out, "Home", name + " v3-probe.json"), "w") as f:
                json.dump({"format": "purplecad-fusion-probe", "version": version}, f, indent=1)
        written, report, app, _ = run_batch([home], home, Results.DialogNo, out=out)
        # Version 7 writes what version 6 left out (a timeline group's
        # features), and the dumps a hub already had were all version 6: a
        # run that skipped them by name could never bring that across.
        opened = [d.name for d in app.documents.opened]
        self.assertEqual(opened, ["Old v3"], opened)
        dump = json.loads(read(out, os.path.join("Home", "Old v3-probe.json")))
        self.assertEqual(dump["version"], FAKE_VERSION, dump)
        self.assertIn(
            "{} (was version {})".format(
                os.path.join("Home", "Old v3-probe.json"), FAKE_VERSION - 1
            ),
            report,
            report,
        )
        self.assertIn(
            "Already probed into this folder (2):\nHome/Current v3\nHome/Newer v3",
            report,
            report,
        )

    def test_a_design_fusion_died_on_is_logged_and_not_tried_again_by_the_same_probe(self):
        files = [File("One"), File("Boom", fails="crash"), File("Two")]
        home = project("Home", Folder("root", files))
        out = tempfile.mkdtemp()
        with self.assertRaises(Crash):
            run_batch([home], home, Results.DialogNo, out=out)
        # The log is all a crash leaves behind, so it must already say what
        # was written and which design was in hand.
        log = read(out, "batch-probe.log").splitlines()
        self.assertEqual(
            [line.split("\t")[:2] for line in log],
            [
                ["started", os.path.join("Home", "One v3-probe.json")],
                ["written", os.path.join("Home", "One v3-probe.json")],
                ["started", os.path.join("Home", "Boom v3-probe.json")],
            ],
            log,
        )
        written, report, app, ui = run_batch([home], home, Results.DialogNo, out=out)
        opened = [d.name for d in app.documents.opened]
        self.assertEqual(opened, ["Two v3"], opened)
        self.assertIn("with this same PurpleCADProbe.py (1)", report, report)
        self.assertIn("delete their lines from batch-probe.log:\nHome/Boom v3", report, report)
        self.assertIn("1 skipped for crashing Fusion", ui.messages[-1], ui.messages[-1])
        # A changed probe is presumably a fix for the crash, so it tries again
        # without anyone editing the log.
        real = batch.probe_fingerprint
        batch.probe_fingerprint = lambda: "changed"
        try:
            with self.assertRaises(Crash):
                run_batch([home], home, Results.DialogNo, out=out)
        finally:
            batch.probe_fingerprint = real

    def test_the_probe_never_reads_what_makes_a_derive_load_its_source(self):
        probe = batch.load_probe()
        read_names = []

        def prop(name):
            def get(self):
                read_names.append(name)
                return name == "isParametric"

            return property(get)

        names = ["isParametric", "excludedEntities", "sourceDesign", "sourceEntities"]
        Derive = type("DeriveFeature", (), {n: prop(n) for n in names})
        derive = Derive()
        derive.objectType = "adsk::fusion::DeriveFeature"
        out = probe.reflect(derive, 0)
        # Reading these made Fusion load the source design, and once crash.
        self.assertEqual(read_names, ["isParametric"], read_names)
        self.assertEqual(out["isParametric"], True, out)

    def test_the_probe_writes_documents_and_components_as_names_without_walking_them(self):
        probe = batch.load_probe()
        # Walking a document reference reached the DataFile's milestones, a
        # cloud query that crashed Fusion; walking a component recomputed its
        # bounding boxes for every plane that points to it, and crashed too.
        for kind, ns in (("DocumentReference", "core"), ("Component", "fusion")):
            with self.subTest(kind):
                read_names = []

                class Watched:
                    # Every attribute asked for is recorded.
                    def __getattr__(self, name):
                        read_names.append(name)
                        raise AttributeError(name)

                target = Watched.__new__(Watched)
                object.__setattr__(target, "objectType", "adsk::{}::{}".format(ns, kind))
                Feature = type("Feature", (), {"link": property(lambda self: target)})
                feature = Feature()
                feature.objectType = "adsk::fusion::ExtrudeFeature"
                out = probe.reflect(feature, 0)
                self.assertEqual(out["link"], {"type": target.objectType}, out)
                # ref() may ask for a name and token, nothing more.
                self.assertEqual(
                    set(read_names) - {"name", "entityToken"}, set(), read_names
                )

    def test_the_probe_never_reads_bounding_boxes_fusion_computes_on_each_read(self):
        probe = batch.load_probe()
        read_names = []

        def prop(name):
            def get(self):
                read_names.append(name)
                return 1

            return property(get)

        names = ["isGrounded", "orientedMinimumBoundingBox", "preciseBoundingBox"]
        Occurrence = type("Occurrence", (), {n: prop(n) for n in names})
        occurrence = Occurrence()
        occurrence.objectType = "adsk::fusion::Occurrence"
        probe.reflect(occurrence, 0)
        self.assertEqual(read_names, ["isGrounded"], read_names)

    def test_the_probe_never_reads_the_faces_a_feature_made(self):
        probe = batch.load_probe()
        read_names = []

        def prop(name):
            def get(self):
                read_names.append(name)
                return 1

            return property(get)

        # Fusion crashed freeing one design's PatternElement.faces, and the
        # importer reads only an element's transform.
        names = ["isSuppressed", "faces", "sideFaces", "startFaces", "endFaces"]
        Element = type("PatternElement", (), {n: prop(n) for n in names})
        element = Element()
        element.objectType = "adsk::fusion::PatternElement"
        probe.reflect(element, 0)
        self.assertEqual(read_names, ["isSuppressed"], read_names)

    def test_the_probe_writes_a_mesh_body_once_as_an_stl_of_triangles(self):
        import struct

        probe = batch.load_probe()

        def empty():
            # Fusion's list getters raise on an empty list.
            raise RuntimeError("2 : InternalValidationError : return_size > 0")

        class Mesh:
            nodeCoordinatesAsDouble = [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0, 2, 0, 0]
            # The quad is in the triangle list too, as Fusion has it.
            triangleCount = 3
            triangleNodeIndices = [1, 4, 2, 0, 1, 2, 0, 2, 3]
            quadCount, quadNodeIndices = 1, [0, 1, 2, 3]
            polygonCount = 0
            polygonNodeIndices = property(lambda self: empty())

        class MeshBody:
            objectType = "adsk::fusion::MeshBody"
            name, entityToken = "Scan", "tok"
            isClosed, isOriented, area, volume, isLightBulbOn = False, True, 1.5, 0, True
            parentComponent = types.SimpleNamespace(name="Root")
            boundingBox = types.SimpleNamespace(minPoint=Vec(0, 0, 0), maxPoint=Vec(2, 1, 0))
            mesh = Mesh()

        body = MeshBody()
        # The probe reflects properties only, as Fusion's API objects have.
        Feature = type(
            "Feature",
            (),
            {
                "mesh": property(lambda self: body),
                "inputBodies": property(lambda self: [body]),
            },
        )
        feature = Feature()
        feature.objectType = "adsk::fusion::MeshRepairFeature"
        with tempfile.TemporaryDirectory() as d:
            probe.MESH_FILES.update(stem=os.path.join(d, "design-probe"), written={})
            try:
                out = probe.reflect(feature, 0)
            finally:
                probe.MESH_FILES["stem"] = None
            # The reflection used to keep the first 25 points and nothing
            # else; the body is now a summary naming the file that holds it.
            self.assertEqual(out["mesh"]["file"], "design-probe-mesh-1.stl", out)
            self.assertEqual(out["inputBodies"][0]["file"], "design-probe-mesh-1.stl")
            self.assertEqual(out["mesh"]["triangles"], 3, out)
            self.assertEqual(sorted(os.listdir(d)), ["design-probe-mesh-1.stl"])
            with open(os.path.join(d, "design-probe-mesh-1.stl"), "rb") as f:
                data = f.read()
        (count,) = struct.unpack_from("<I", data, 80)
        self.assertEqual(count, 3)
        corners = [
            struct.unpack_from("<9f", data, 84 + 50 * i + 12) for i in range(count)
        ]
        # Each triangle once: the quad is not added again.
        self.assertEqual(
            corners,
            [
                (1, 0, 0, 2, 0, 0, 1, 1, 0),
                (0, 0, 0, 1, 0, 0, 1, 1, 0),
                (0, 0, 0, 1, 1, 0, 0, 1, 0),
            ],
        )

    def test_a_step_the_import_cannot_rebuild_brings_the_bodies_it_changed(self):
        probe = batch.load_probe()
        marker = []

        class Body:
            objectType = "adsk::fusion::BRepBody"
            isSolid = True
            faces, edges = Coll([1] * 6), Coll([1] * 12)

            def __init__(self, name, volume, shown=True):
                self.name, self.entityToken = name, "token " + name
                self.volume, self.isLightBulbOn = volume, shown
                self.boundingBox = types.SimpleNamespace(
                    minPoint=Vec(0, 0, 0), maxPoint=Vec(volume, 1, 1)
                )

            # Another occurrence isolated hides this body whatever is lit.
            @property
            def isVisible(self):
                return self.isLightBulbOn and not other.isIsolated

        class Component:
            def __init__(self, name, before, after):
                self.name, self.before, self.after = name, before, after

            @property
            def bRepBodies(self):
                return Coll(self.before if marker[-1] else self.after)

        class Item:
            name, isSuppressed, isGroup, parentGroup = "Thicken1", False, False, None

            @property
            def entity(self):
                raise RuntimeError("3 : Associated feature is invalid.")

            def rollTo(self, before):
                marker.append(before)
                return True

        exported = []
        grown = Body("Lid", 3, shown=False)
        lid = Component("Lid", [Body("Lid", 2), Body("Used", 1)], [grown])
        same = Body("Moved", 7)
        root = Component("Root", [Body("Base", 5), same], [Body("Base", 5)])
        away = Component("Away", [], [same])

        def execute(options):
            # A hidden body has to be shown for Fusion to write it.
            shown = grown.isVisible, lid.isBodiesFolderLightBulbOn, placed.isLightBulbOn
            exported.append((*options, marker[-1], *shown))
            return True

        # Hidden by the folder and the occurrence as well as its own bulb.
        lid.isBodiesFolderLightBulbOn = False
        placed = types.SimpleNamespace(isLightBulbOn=False, isIsolated=False)
        other = types.SimpleNamespace(isLightBulbOn=True, isIsolated=True)
        root.allOccurrences = Coll([placed, other])
        root.allOccurrencesByComponent = lambda c: Coll([placed] if c is lid else [])
        design = types.SimpleNamespace(
            allComponents=Coll([root, lid, away]),
            rootComponent=root,
            exportManager=types.SimpleNamespace(
                createSTEPExportOptions=lambda path, c: (os.path.basename(path), c.name),
                execute=execute,
            ),
        )
        probe.MESH_FILES.update(stem="/x/design-probe", solids=0)
        try:
            entry = probe.timeline_entry(Item(), 0, design)
        finally:
            probe.MESH_FILES["stem"] = None
        self.assertIn("solids", entry, entry)
        [f] = entry["solids"]["files"]
        self.assertEqual((f["component"], f["file"]), ("Lid", "design-probe-solids-1.step"))
        self.assertEqual(
            [(b["name"], b["volume"], b["shown"], b["visible"]) for b in f["bodies"]],
            [("Lid", 3, False, True)],
        )
        # The body only moved to another component is neither new nor gone.
        self.assertEqual([b["name"] for b in entry["solids"]["gone"]], ["Used"])
        self.assertEqual(exported, [("design-probe-solids-1.step", "Lid", False, True, True, True)])
        left = grown.isLightBulbOn, lid.isBodiesFolderLightBulbOn, placed.isLightBulbOn
        self.assertEqual(left, (False, False, False), "left shown")
        self.assertTrue(other.isIsolated, "left out of isolation")

    def test_the_bodies_of_a_step_the_import_rebuilds_are_not_exported(self):
        probe = batch.load_probe()

        class Item:
            name, isSuppressed, isGroup, parentGroup = "Move1", False, False, None
            entity = types.SimpleNamespace(objectType="adsk::fusion::MoveFeature")

            def rollTo(self, before):
                return True

        # A design whose components can't be walked would raise.
        entry = probe.timeline_entry(Item(), 0, object())
        self.assertNotIn("solids", entry)
        self.assertNotIn("solidsError", entry)

        # Unless the import couldn't build this very step, by place and name:
        # another step's place may be its own in a dump written since.
        stem = os.path.join(tempfile.mkdtemp(), "design-probe")
        with open(stem + ".wanted", "w") as f:
            json.dump({"steps": [{"index": 4, "name": "Move1"}]}, f)
        probe.read_wanted(stem)
        asked = []
        probe.brought_solids = lambda o, design: asked.append(o.name) or {"files": []}
        self.assertNotIn("solids", probe.timeline_entry(Item(), 0, object()))
        self.assertIn("solids", probe.timeline_entry(Item(), 4, object()))
        self.assertEqual(asked, ["Move1"])
        # The next design has no list, and this one's must not carry over.
        probe.read_wanted(stem + " other")
        self.assertNotIn("solids", probe.timeline_entry(Item(), 4, object()))

    def test_the_probe_writes_what_each_body_measures_after_a_step(self):
        probe = batch.load_probe()
        body = lambda name, volume, solid: types.SimpleNamespace(
            objectType="adsk::fusion::BRepBody", name=name, isSolid=solid, volume=volume
        )

        class Item:
            name, isSuppressed, isGroup, parentGroup = "Move1", False, False, None
            entity = types.SimpleNamespace(
                objectType="adsk::fusion::MoveFeature",
                bodies=Coll([body("Lid", 3, True), body("Skin", 0, False)]),
            )

            def rollTo(self, before):
                return True

        entry = probe.timeline_entry(Item(), 0)
        got = [(v["name"], v["volume"]) for v in entry["volumes"]]
        self.assertEqual(got, [("Lid", 3)], entry)

    def test_a_direct_modelling_design_is_probed_without_its_parameters(self):
        probe = batch.load_probe()

        class Direct:
            designType = 0
            allComponents = Coll([])
            rootComponent = types.SimpleNamespace(allOccurrences=Coll([]))

            @property
            def userParameters(self):
                raise RuntimeError("3 : this is not a parametric design")

            allParameters = userParameters

        app = types.SimpleNamespace(version="test")
        doc = types.SimpleNamespace(name="Mesh v1")
        path = os.path.join(tempfile.mkdtemp(), "Mesh v1-probe.json")
        data = probe.probe(app, doc, Direct(), path)
        # Nine designs of a real hub failed whole on this, bodies and STEP
        # included, because the parameters were read before anything else.
        self.assertEqual((data["userParameters"], data["allParameters"]), ([], []))
        self.assertNotIn("timeline", data)
        self.assertTrue(os.path.exists(path), "no dump written")

    def test_a_design_with_no_timeline_is_exported_with_its_hidden_bodies_shown(self):
        probe = batch.load_probe()
        on = types.SimpleNamespace
        body = on(isLightBulbOn=False)
        part = on(isBodiesFolderLightBulbOn=False, bRepBodies=Coll([body]))
        hidden = on(isLightBulbOn=False, isIsolated=False)
        alone = on(isLightBulbOn=True, isIsolated=True)

        def state():
            return (
                body.isLightBulbOn, part.isBodiesFolderLightBulbOn,
                hidden.isLightBulbOn, alone.isIsolated,
            )

        seen = []

        def execute(options):
            seen.append(state())
            return True

        design = on(
            allComponents=Coll([part]),
            rootComponent=on(allOccurrences=Coll([hidden, alone])),
            exportManager=on(createSTEPExportOptions=lambda *a: a, execute=execute),
        )
        was = state()
        probe.export_step(design, "/x/OLED-probe.step", hidden_too=True)
        # A parametric design's file is the design as it is shown.
        probe.export_step(design, "/x/OLED-probe.step")
        self.assertEqual(seen, [(True, True, True, False), was])
        self.assertEqual(state(), was)

    def grouped_timeline(self, expanded):
        # Sketch1, then Group1 holding Sketch2 and Extrude1, then Extrude2.
        class Feature:
            objectType = "adsk::fusion::FakeFeature"

            def __init__(self, name):
                self.name = name

        class Item:
            isSuppressed = False
            isGroup = False
            parentGroup = None

            def __init__(self, name, timeline):
                self.name, self.timeline = name, timeline

            # As Fusion has it: nothing of an item in a collapsed group works.
            def in_timeline(self):
                if self.parentGroup and self.parentGroup.isCollapsed:
                    raise RuntimeError("3 : Associated feature is invalid.")

            @property
            def entity(self):
                self.in_timeline()
                return Feature(self.name)

            def rollTo(self, before):
                self.in_timeline()
                self.timeline.markerPosition = ("before " if before else "") + self.name
                return True

        class Group(Coll):
            objectType = "adsk::fusion::TimelineGroup"
            isGroup = True
            isSuppressed = False
            parentGroup = None

            def __init__(self, name, items):
                Coll.__init__(self, items)
                self.name, self.isCollapsed = name, not expanded
                for i in items:
                    i.parentGroup = self

        class Timeline:
            markerPosition = "end"

            # A closed group is in the timeline without its items, an open
            # one's items without the group.
            def now(self):
                return Coll([
                    i for i in everything
                    if (i.isCollapsed if i.isGroup
                        else not (i.parentGroup and i.parentGroup.isCollapsed))
                ])

            @property
            def count(self):
                return self.now().count

            def item(self, i):
                return self.now().item(i)

        tl = Timeline()
        inside = [Item("Sketch2", tl), Item("Extrude1", tl)]
        group = Group("Group1", inside)
        everything = [Item("Sketch1", tl), group, *inside, Item("Extrude2", tl)]
        return types.SimpleNamespace(timeline=tl), group

    def test_the_probe_writes_the_features_inside_a_timeline_group(self):
        probe = batch.load_probe()
        for expanded in (False, True):
            design, group = self.grouped_timeline(expanded)
            items = probe.timeline(design)
            listed = [(i["name"], i.get("group")) for i in items]
            # Up to version 6 a collapsed group's features were never written:
            # not one of the 20 grouped designs in a hub listed any of them.
            self.assertEqual(
                listed,
                [
                    ("Sketch1", None),
                    ("Group1", None),
                    ("Sketch2", "Group1"),
                    ("Extrude1", "Group1"),
                    ("Extrude2", None),
                ],
                "expanded={}: {}".format(expanded, listed),
            )
            # Read, not just named: versions 7 to 19 left the group closed.
            self.assertEqual([i.get("entityError") for i in items], [None] * 5)
            self.assertEqual([i["index"] for i in items], list(range(5)))
            self.assertEqual(design.timeline.markerPosition, "end")
            self.assertEqual(group.isCollapsed, not expanded)

    def test_the_probe_writes_which_way_a_faces_surface_faces(self):
        probe = batch.load_probe()

        # A face extrude on a chess board's base joined INTO the body in
        # Fusion; the outward normal alone can't say whether its positive
        # direction follows the surface instead.
        out = probe.face(fake_face("Plane", True, (0, 0, -1)))
        got = (out.get("normal"), out.get("isParamReversed"), out.get("surfaceNormal"))
        self.assertEqual(got, ([0, 0, 1], True, [0, 0, -1]), out)

        # Only a plane has one normal to write; nothing else gets an error.
        out = probe.face(fake_face("Cylinder", False))
        self.assertEqual(out.get("isParamReversed"), False, out)
        self.assertFalse(
            [k for k in out if k.startswith("surfaceNormal")], out
        )

    def test_the_probe_writes_where_a_path_texts_curve_starts_and_every_texts_letters(self):
        probe = batch.load_probe()
        ns = types.SimpleNamespace
        # A circle's centre and radius don't say where Fusion starts it: a
        # blind's rim suits, laid from the circle's leftmost point, came in
        # 3 degrees from Fusion's.
        rim = ns(
            objectType="adsk::fusion::SketchCircle",
            entityToken="rim",
            geometry=ns(
                evaluator=ns(
                    getParameterExtents=lambda: (True, 0.0, 6.28),
                    getPointAtParameter=lambda t: (True, Vec(-3, 0, 0)),
                    getFirstDerivative=lambda t: (True, Vec(0, 3, 0)),
                )
            ),
        )
        stroke = ns(
            objectType="adsk::core::Line3D",
            evaluator=ns(getEndPoints=lambda: (True, Vec(1.0000004, 2, 0), Vec(3, 4, 0))),
        )
        text = lambda definition: ns(
            objectType="adsk::fusion::SketchText",
            entityToken="words",
            definition=definition,
            asCurves=lambda: [stroke],
        )
        out = probe.sketch_text(
            text(
                ns(
                    objectType="adsk::fusion::FitOnPathTextDefintion",
                    path=rim,
                    isAbovePath=True,
                )
            )
        )
        self.assertEqual(
            out["pathDefinition"].get("start"),
            {"point": [-3, 0, 0], "tangent": [0, 3, 0]},
            out,
        )
        self.assertEqual(out.get("outline"), [["Line3D", 1.0, 2, 3, 4]], out)
        # A box text has no curve, and still writes its letters.
        out = probe.sketch_text(
            text(ns(objectType="adsk::fusion::MultiLineTextDefinition"))
        )
        self.assertNotIn("pathDefinition", out)
        self.assertEqual(out.get("outline"), [["Line3D", 1.0, 2, 3, 4]], out)

    def test_the_probe_writes_an_embosss_profiles_and_still_skips_other_profiles(self):
        probe = batch.load_probe()
        ns = types.SimpleNamespace
        fusion = sys.modules["adsk.fusion"]
        fusion.CalculationAccuracy = ns(MediumCalculationAccuracy=1)
        try:
            region = ns(
                objectType="adsk::fusion::Profile",
                entityToken="region",
                parentSketch=ns(name="Sketch2"),
                areaProperties=lambda accuracy: ns(area=1.5, centroid=Vec(1, 2, 0)),
                profileLoops=ns(count=1),
            )
            Emboss = type(
                "EmbossFeature",
                (),
                {
                    "profiles": property(lambda self: [region]),
                    "isTangentChain": property(lambda self: True),
                },
            )
            emboss = Emboss()
            emboss.objectType = "adsk::fusion::EmbossFeature"
            # Without its profiles a dump said which faces an emboss raised
            # but not what shape, and nothing could be built.
            out = probe.reflect(emboss, 0)
            self.assertEqual(
                out.get("profiles"),
                [
                    {
                        "type": "adsk::fusion::Profile",
                        "entityToken": "region",
                        "sketch": "Sketch2",
                        "centroid": [1, 2, 0],
                        "area": 1.5,
                        "loops": 1,
                    }
                ],
                out,
            )
            # A sketch's profiles are written by sketch(); reflected, they
            # would be every region of it again.
            Other = type(
                "Sketch", (), {"profiles": property(lambda self: [region])}
            )
            other = Other()
            other.objectType = "adsk::fusion::Sketch"
            self.assertNotIn("profiles", probe.reflect(other, 0))
        finally:
            del fusion.CalculationAccuracy

    def test_the_probe_writes_the_faces_an_extrude_of_body_faces_made(self):
        probe = batch.load_probe()
        rolled = []

        class Item:
            name, isSuppressed, isGroup, parentGroup = "Extrude30", False, False, None

            def __init__(self, entity):
                self.entity = entity

            def rollTo(self, before):
                rolled.append(before)
                return True

        def extrude(profile, end, side):
            def faces(made):
                # Records whether the marker was before the feature when read.
                return property(lambda self: (reads.append(rolled[-1]), Coll(made))[1])

            props = {
                "profile": property(lambda self: profile),
                "endFaces": faces(end),
                "sideFaces": faces(side),
            }
            x = type("ExtrudeFeature", (), props)()
            x.objectType = "adsk::fusion::ExtrudeFeature"
            return x

        # Nothing Fusion reports says which way a face extrude goes: a chess
        # board join added nothing at 4 mm and went outward at 8 mm.  Where
        # the faces it made are says.
        reads = []
        cap = fake_face(at=(0, 0, -1.3))
        walls = [fake_face(at=(0, 0, -0.9)) for _ in range(30)]
        entry = probe.timeline_entry(Item(extrude(fake_face(at=(0, 0, -0.5)), [cap], walls)), 0)
        self.assertIn("made", entry, "no made faces; entry has {}".format(sorted(entry)))
        made = entry["made"]
        self.assertEqual(made["endFaces"]["count"], 1, made)
        self.assertEqual(made["endFaces"]["items"][0]["point"], [0, 0, -1.3], made)
        # Capped like other lists, with the count kept.
        self.assertEqual(
            (made["sideFaces"]["count"], len(made["sideFaces"]["items"])),
            (30, probe.MAX_ITEMS),
        )
        # Read just after the feature: a later one can take them.
        self.assertEqual(reads, [False, False], reads)

        # A face the extrude used up can't be read back after it; version 9
        # lost the faces of 73 of a hub's 80 face extrudes that way.
        class UsedUp(Coll):
            def item(self, i):
                raise RuntimeError("2 : InternalValidationError : res")

        reads = []
        entry = probe.timeline_entry(Item(extrude(UsedUp([None]), [cap], walls)), 0)
        self.assertIn("made", entry, "no made faces; entry has {}".format(sorted(entry)))
        self.assertEqual(entry["made"]["endFaces"]["count"], 1, entry["made"])

        # An extrude of sketch profiles goes by its sketch: nothing written.
        # Profiles and faces together still get theirs.
        reads = []
        sketch_profile = types.SimpleNamespace(objectType="adsk::fusion::Profile")
        mixed = Coll([sketch_profile, fake_face()])
        entry = probe.timeline_entry(Item(extrude(mixed, [cap], walls)), 0)
        self.assertIn("made", entry, "no made faces; entry has {}".format(sorted(entry)))
        reads = []
        sketch_profile = Coll([sketch_profile, sketch_profile])
        entry = probe.timeline_entry(Item(extrude(sketch_profile, [cap], walls)), 0)
        self.assertNotIn("made", entry, entry)
        self.assertNotIn("madeError", entry, entry)
        self.assertEqual(reads, [], reads)

    def test_the_probe_writes_which_component_a_feature_is_in_by_name(self):
        probe = batch.load_probe()

        class Item:
            name, isSuppressed, isGroup, parentGroup = "Extrude5", False, False, None

            def __init__(self, entity):
                self.entity = entity

            def rollTo(self, before):
                return True

        class Component:
            # Walking a component re-walks its features; only the name may
            # be read.
            name = "Catch"

            def __getattr__(self, key):
                raise AssertionError("read {} of a component".format(key))

        feature = types.SimpleNamespace(
            objectType="adsk::fusion::ExtrudeFeature", parentComponent=Component()
        )
        entry = probe.timeline_entry(Item(feature), 0)
        self.assertEqual(entry.get("component"), "Catch", entry)
        self.assertNotIn("parentComponent", entry.get("entity", {}), entry)
        # A timeline item with no component (an occurrence) has no key.
        bare = types.SimpleNamespace(objectType="adsk::fusion::Occurrence")
        self.assertNotIn("component", probe.timeline_entry(Item(bare), 0))

    def test_the_probe_writes_where_material_came_or_went_beside_a_face_extrude(self):
        probe = batch.load_probe()
        rolled = []

        class Item:
            name, isSuppressed, isGroup, parentGroup = "Extrude30", False, False, None

            def __init__(self, entity):
                self.entity = entity

            def rollTo(self, before):
                rolled.append(before)
                return True

        class Body:
            # Holds the points `held(z, rolled_before)` says, and records
            # where the marker was each time it was asked.
            def __init__(self, name, held):
                self.name, self.held = name, held
                self.objectType = "adsk::fusion::BRepBody"

            def pointContainment(self, pt):
                asked.append((self.name, rolled[-1]))
                return 0 if self.held(pt.xyz[2], rolled[-1]) else 2

        def extrude(face, distance, start, bodies, participants=()):
            names = {b.name: b for b in bodies}
            component = types.SimpleNamespace(
                bRepBodies=types.SimpleNamespace(itemByName=lambda n: names.get(n))
            )
            return types.SimpleNamespace(
                objectType="adsk::fusion::ExtrudeFeature",
                profile=face,
                extentOne=types.SimpleNamespace(
                    objectType="adsk::fusion::DistanceExtentDefinition",
                    distance=types.SimpleNamespace(value=distance),
                ),
                startExtent=start,
                participantBodies=[names[n] for n in participants],
                parentComponent=component,
                bodies=Coll([b for b in bodies if b.name not in participants]),
            )

        plane_start = types.SimpleNamespace(
            objectType="adsk::fusion::ProfilePlaneStartDefinition"
        )

        # The chess board join: 4 mm on the base's bottom face (outward
        # normal down), which went INTO a pocket the base had above it,
        # because of a direction stored on the feature that the API can't
        # read.  Where the base gained material says so.
        bottom = fake_face(at=(0, 0, -0.5))
        bottom.evaluator = types.SimpleNamespace(
            getNormalAtPoint=lambda p: (True, Vec(0, 0, -1))
        )
        base = Body("Base", lambda z, before: not before and -0.5 < z < -0.1)
        asked = []
        entry = probe.timeline_entry(
            Item(extrude(bottom, 0.4, plane_start, [base])), 0
        )
        self.assertIn("sides", entry, "no sides; entry has {}".format(sorted(entry)))
        face = entry["sides"]["faces"][0]
        got = [
            (round(x["t"], 9), x["before"], x["after"]) for x in face["samples"]
        ]
        self.assertEqual(
            got,
            [
                (0.2, {"Base": "outside"}, {"Base": "outside"}),
                (-0.2, {"Base": "outside"}, {"Base": "inside"}),
            ],
            entry["sides"],
        )
        self.assertEqual((face["point"], face["normal"]), ([0, 0, -0.5], [0, 0, -1]))
        # Asked with the marker before the feature, then after it.
        self.assertEqual(
            asked, [("Base", True), ("Base", True), ("Base", False), ("Base", False)]
        )

        # A cut starting from another face is measured from that face, as
        # the importer measures it: the cable guard's profile is the top at
        # z 0.15 and its 0.5 mm cut runs up from the bottom at z 0.
        top = fake_face(at=(0, 0, 0.15))
        from_bottom = types.SimpleNamespace(
            objectType="adsk::fusion::FromEntityStartDefinition",
            entity=fake_face(at=(0, 0, 0)),
            offset=types.SimpleNamespace(value=0.0),
        )
        guard = Body("Body1", lambda z, before: 0 <= z <= 0.15 and (before or z > 0.05))
        tool = Body("Tool", lambda z, before: False)
        asked = []
        entry = probe.timeline_entry(
            Item(extrude(top, 0.05, from_bottom, [guard, tool], participants=["Tool"])), 0
        )
        self.assertIn("sides", entry, "no sides; entry has {}".format(sorted(entry)))
        self.assertEqual(entry["sides"]["bodies"], ["Body1", "Tool"], entry["sides"])
        got = [
            (round(x["t"], 9), x["before"]["Body1"], x["after"]["Body1"])
            for x in entry["sides"]["faces"][0]["samples"]
        ]
        self.assertEqual(
            got, [(-0.125, "inside", "outside"), (-0.175, "outside", "outside")], got
        )

        # Sketch profiles, and a distance that isn't one, get nothing.
        asked = []
        sketch_profile = types.SimpleNamespace(objectType="adsk::fusion::Profile")
        entry = probe.timeline_entry(
            Item(extrude(sketch_profile, 0.4, plane_start, [base])), 0
        )
        self.assertFalse([k for k in entry if k.startswith("sides")], entry)
        to_face = extrude(bottom, 0.4, plane_start, [base])
        to_face.extentOne.objectType = "adsk::fusion::ToEntityExtentDefinition"
        entry = probe.timeline_entry(Item(to_face), 0)
        self.assertFalse([k for k in entry if k.startswith("sides")], entry)
        self.assertEqual(asked, [], asked)

    def test_loads_the_probe_beside_it_in_the_repo(self):
        probe = batch.load_probe()
        self.assertTrue(callable(probe.probe), "PurpleCADProbe has no probe()")
        self.assertEqual(probe.__file__, batch.PROBE)


if __name__ == "__main__":
    unittest.main()
