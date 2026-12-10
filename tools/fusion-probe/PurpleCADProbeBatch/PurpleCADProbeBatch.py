"""Probe every design in a Fusion project, or a whole hub, in one run.

For testing the importer on many designs at once.  It lives in the repo only:
the app ships PurpleCADProbe alone, and this runs the PurpleCADProbe beside it
on each design, so the two can't drift apart.  Add it to Fusion from the
repo's tools/fusion-probe folder, not from a copy.

The Data Panel's folders are kept: a design in the folder Parts/Clips of the
project Home is written to <chosen folder>/Home/Parts/Clips/<name>-probe.json,
with its STEP beside it.  Each design is opened, probed and closed without
saving.  One that was already open is probed where it is and left open, so
nothing unsaved in it is lost.  A list of what was written and what failed
goes to batch-probe.txt in the chosen folder.
"""
import importlib.util
import os
import re
import sys
import traceback

import adsk.core
import adsk.fusion

TITLE = "PurpleCAD batch probe"
PROBE = os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
    "PurpleCADProbe",
    "PurpleCADProbe.py",
)


def load_probe():
    """PurpleCADProbe.py from beside this script, read afresh."""
    if not os.path.isfile(PROBE):
        raise RuntimeError(
            "PurpleCADProbe.py isn't at {}. Run this script from the repo's "
            "tools/fusion-probe folder.".format(PROBE)
        )
    # By path and under a name of its own: Fusion keeps one Python for the
    # session, and an import by name could return a PurpleCADProbe loaded
    # earlier from another copy (the one the app puts in Documents).
    spec = importlib.util.spec_from_file_location("purplecad_probe_batch", PROBE)
    module = importlib.util.module_from_spec(spec)
    # No __pycache__ in the probe's folder: the app ships that folder whole.
    before = sys.dont_write_bytecode
    sys.dont_write_bytecode = True
    try:
        spec.loader.exec_module(module)
    finally:
        sys.dont_write_bytecode = before
    return module


def safe(name):
    # Fusion allows characters in a name that Windows or macOS refuse in a
    # file name, and Windows drops trailing dots and spaces.
    return re.sub(r'[\\/:*?"<>|]', "_", name).strip(" .") or "_"


def designs(folder, path):
    """(folder path, data file) for every design under a Data Panel folder."""
    found = []
    for i in range(folder.dataFiles.count):
        data_file = folder.dataFiles.item(i)
        if data_file.fileExtension == "f3d":
            found.append((path, data_file))
    for i in range(folder.dataFolders.count):
        sub = folder.dataFolders.item(i)
        found += designs(sub, path + [safe(sub.name)])
    return found


def open_design(app, data_file):
    """The document for data_file, and whether this run opened it."""
    for i in range(app.documents.count):
        doc = app.documents.item(i)
        if doc.dataFile and doc.dataFile.id == data_file.id:
            doc.activate()
            return doc, False
    return app.documents.open(data_file, True), True


def unused_path(folder, name, taken):
    # Fusion allows two designs of the same name in one folder; neither may
    # overwrite the other's probe.
    base = safe(name)
    path = os.path.join(folder, base + "-probe.json")
    n = 2
    while path in taken:
        path = os.path.join(folder, "{} ({})-probe.json".format(base, n))
        n += 1
    taken.add(path)
    return path


def probe_all(app, probe, todo, out, progress):
    """Probe each design: (written, failed, left open, how many were tried)."""
    written, failed, left_open = [], [], []
    taken = set()
    for k, (path, data_file) in enumerate(todo):
        if progress.wasCancelled:
            return written, failed, left_open, k
        where = "/".join(path + [data_file.name])
        progress.message = "{} ({} of {})".format(where, k + 1, len(todo))
        progress.progressValue = k
        adsk.doEvents()
        doc, opened = None, False
        try:
            doc, opened = open_design(app, data_file)
            design = adsk.fusion.Design.cast(
                doc.products.itemByProductType("DesignProductType")
            )
            if not design:
                raise RuntimeError("no design in this document")
            folder = os.path.join(out, *path)
            os.makedirs(folder, exist_ok=True)
            json_path = unused_path(folder, doc.name, taken)
            data = probe.probe(app, doc, design, json_path)
            note = "" if "step" in data else " (no STEP: {})".format(
                data.get("stepError")
            )
            written.append(os.path.relpath(json_path, out) + note)
            if not opened:
                left_open.append(where)
        except Exception as e:
            failed.append("{}: {}".format(where, probe.short_error(e)))
        finally:
            if doc and opened:
                doc.close(False)
    progress.progressValue = len(todo)
    return written, failed, left_open, len(todo)


def run(context):
    ui = None
    progress = None
    try:
        app = adsk.core.Application.get()
        ui = app.userInterface
        probe = load_probe()
        hub = app.data.activeHub
        project = app.data.activeProject
        answer = ui.messageBox(
            "Probe every design in every project of {}?\n\n"
            "Yes: every project.\nNo: only {}.".format(hub.name, project.name),
            TITLE,
            adsk.core.MessageBoxButtonTypes.YesNoCancelButtonType,
            adsk.core.MessageBoxIconTypes.QuestionIconType,
        )
        if answer == adsk.core.DialogResults.DialogYes:
            projects = [hub.dataProjects.item(i) for i in range(hub.dataProjects.count)]
        elif answer == adsk.core.DialogResults.DialogNo:
            projects = [project]
        else:
            return

        dlg = ui.createFolderDialog()
        dlg.title = "Folder to write the probes into"
        if dlg.showDialog() != adsk.core.DialogResults.DialogOK:
            return
        out = dlg.folder

        todo = []
        for p in projects:
            todo += designs(p.rootFolder, [safe(p.name)])
        if not todo:
            ui.messageBox("No designs found.", TITLE)
            return

        progress = ui.createProgressDialog()
        progress.cancelButtonText = "Stop"
        progress.show(TITLE, "Opening designs", 0, len(todo))
        written, failed, left_open, tried = probe_all(app, probe, todo, out, progress)
        progress.hide()
        progress = None

        report = []
        if tried < len(todo):
            report += ["Stopped after {} of {} designs.".format(tried, len(todo)), ""]
        report += ["Written ({}):".format(len(written))] + written
        report += ["", "Failed ({}):".format(len(failed))] + failed
        if left_open:
            report += ["", "Already open, so left open:"] + left_open
        report_path = os.path.join(out, "batch-probe.txt")
        with open(report_path, "w") as f:
            f.write("\n".join(report) + "\n")
        ui.messageBox(
            "Probed {} of {} designs into\n{}\n\n{} failed{}. The list is in "
            "batch-probe.txt there.".format(
                len(written),
                len(todo),
                out,
                len(failed),
                "" if tried == len(todo) else ", and you stopped it",
            ),
            TITLE,
        )
    except Exception:
        if progress:
            progress.hide()
        if ui:
            ui.messageBox("Batch probe failed:\n{}".format(traceback.format_exc()))
