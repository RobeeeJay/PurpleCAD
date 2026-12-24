"""Probe every design in a Fusion project, or a whole hub, in one run.

For testing the importer on many designs at once.  It lives in the repo only:
the app ships PurpleCADProbe alone, and this runs the PurpleCADProbe beside it
on each design, so the two can't drift apart.  Add it to Fusion from the
repo's tools/fusion-probe folder, not from a copy.

The Data Panel's folders are kept: a design in the folder Parts/Clips of the
project Home is written to <chosen folder>/Home/Parts/Clips/<name>-probe.json,
with its STEP beside it.  Each design is opened, probed and closed without
saving.  One that was already open is probed where it is and left open, so
nothing unsaved in it is lost.

Every design is logged to batch-probe.log in the chosen folder as it goes, so
the record survives Fusion crashing part way.  Run it again into the same
folder and it carries on: a design whose probe is already there is skipped,
unless an older version of PurpleCADProbe wrote it, and so is one that Fusion
died on last time, unless PurpleCADProbe.py has changed since.  A summary of
the run goes to batch-probe.txt.  A folder Fusion won't list is left out
and named there.
"""
import hashlib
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


def designs(folder, path, unlisted):
    """(folder path, data file) for every design under a Data Panel folder.

    A folder whose files or subfolders Fusion won't list is added to
    unlisted with the reason, and the rest of the run goes on without it.
    Listing is a query to Fusion's cloud: offline, every folder refused with
    "InternalValidationError : status.isOk() && files", and a run that
    stopped at the first had nothing to show for it.
    """
    found = []
    where = "/".join(path)
    for which, what in (("dataFiles", "designs"), ("dataFolders", "folders")):
        try:
            coll = getattr(folder, which)
            items = [coll.item(i) for i in range(coll.count)]
        except Exception as e:
            reason = (str(e).strip().splitlines() or [type(e).__name__])[0]
            unlisted.append("{} ({}): {}".format(where, what, reason))
            continue
        for item in items:
            if which == "dataFolders":
                found += designs(item, path + [safe(item.name)], unlisted)
            elif item.fileExtension == "f3d":
                found.append((path, item))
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


def plan(todo, out):
    """(label, data file, probe path) for each design, named before opening.

    The name is the document's, "<name> v<version>", worked out from the data
    file so that a design already probed can be skipped without opening it.
    """
    taken = set()
    planned = []
    for path, data_file in todo:
        name = "{} v{}".format(data_file.name, data_file.versionNumber)
        json_path = unused_path(os.path.join(out, *path), name, taken)
        planned.append(("/".join(path + [name]), data_file, json_path))
    return planned


LOG = "batch-probe.log"


def wanted_since(json_path):
    """Whether a list of steps to bring the bodies of is newer than the dump."""
    wanted = os.path.splitext(json_path)[0] + ".wanted"
    return (
        os.path.exists(wanted)
        and os.path.getmtime(wanted) > os.path.getmtime(json_path)
    )


def probed_version(json_path):
    """The probe version a dump says it was written by, 0 if it doesn't say.

    The probe writes "format" and then "version" first, so the first lines
    are enough, and a hub's dumps run to tens of megabytes each.
    """
    with open(json_path, encoding="utf-8", errors="replace") as f:
        found = re.search(r'"version":\s*(\d+)', f.read(200))
    return int(found.group(1)) if found else 0


def probe_fingerprint():
    """Which PurpleCADProbe.py a crash happened under."""
    with open(PROBE, "rb") as f:
        return hashlib.sha1(f.read()).hexdigest()[:12]


def read_log(out):
    """The last (state, detail) the log records for each relative probe path."""
    last = {}
    try:
        with open(os.path.join(out, LOG)) as f:
            for line in f:
                parts = line.rstrip("\n").split("\t")
                if len(parts) >= 2:
                    last[parts[1]] = (parts[0], parts[2] if len(parts) > 2 else "")
    except FileNotFoundError:
        pass
    return last


def log(out, state, rel, detail=""):
    # Opened and closed per line: a line written before Fusion crashes is
    # already with the OS, which is all a later run needs.
    with open(os.path.join(out, LOG), "a") as f:
        f.write("{}\t{}\t{}\n".format(state, rel, detail))


def probe_all(app, probe, planned, out, progress, fingerprint):
    """Probe each planned design; returns the run's outcome as lists by kind."""
    done = {k: [] for k in ("written", "failed", "crashed", "skipped", "left_open")}
    done["tried"] = len(planned)
    earlier = read_log(out)
    for k, (where, data_file, json_path) in enumerate(planned):
        if progress.wasCancelled:
            done["tried"] = k
            break
        rel = os.path.relpath(json_path, out)
        # A probe started and never finished: Fusion died on this design.
        # The same probe would most likely take Fusion down again; a changed
        # one is presumably a fix, so it gets another go.
        if earlier.get(rel) == ("started", fingerprint):
            done["crashed"].append(where)
            continue
        # A dump from an older probe is missing whatever the newer one
        # writes (version 7 added a timeline group's features), so it is
        # probed again over the top.  So is one the import has since found
        # steps in that it couldn't build.
        older = None
        if os.path.exists(json_path):
            version = probed_version(json_path)
            if version >= probe.VERSION and not wanted_since(json_path):
                done["skipped"].append(where)
                continue
            older = version
        progress.message = "{} ({} of {})".format(where, k + 1, len(planned))
        progress.progressValue = k
        adsk.doEvents()
        log(out, "started", rel, fingerprint)
        doc, opened = None, False
        try:
            doc, opened = open_design(app, data_file)
            design = adsk.fusion.Design.cast(
                doc.products.itemByProductType("DesignProductType")
            )
            if not design:
                raise RuntimeError("no design in this document")
            os.makedirs(os.path.dirname(json_path), exist_ok=True)
            data = probe.probe(app, doc, design, json_path)
            note = "" if "step" in data else "no STEP: {}".format(
                data.get("stepError")
            )
            log(out, "written", rel, note)
            notes = [note] if note else []
            if older is not None:
                notes.append("was version {}".format(older))
            done["written"].append(
                rel + (" ({})".format("; ".join(notes)) if notes else "")
            )
            if not opened:
                done["left_open"].append(where)
        except Exception as e:
            reason = probe.short_error(e)
            log(out, "failed", rel, reason)
            done["failed"].append("{}: {}".format(where, reason))
        finally:
            if doc and opened:
                doc.close(False)
    progress.progressValue = len(planned)
    return done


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

        todo, unlisted = [], []
        for p in projects:
            todo += designs(p.rootFolder, [safe(p.name)], unlisted)
        unlisted_note = (
            ["", "Fusion wouldn't list these, so their designs weren't "
             "tried ({}):".format(len(unlisted))] + unlisted
            if unlisted
            else []
        )
        if not todo:
            # The Data Panel shows what Fusion has cached, so it can look
            # fine while the API, offline, lists nothing at all.
            offline = (
                ["", "Is Fusion offline? It can't list anything then."]
                if unlisted
                else []
            )
            ui.messageBox(
                "\n".join(["No designs found."] + offline + unlisted_note), TITLE
            )
            return
        planned = plan(todo, out)

        progress = ui.createProgressDialog()
        progress.cancelButtonText = "Stop"
        progress.show(TITLE, "Opening designs", 0, len(planned))
        done = probe_all(app, probe, planned, out, progress, probe_fingerprint())
        progress.hide()
        progress = None

        report = []
        if done["tried"] < len(planned):
            report += [
                "Stopped after {} of {} designs.".format(done["tried"], len(planned)),
                "",
            ]
        report += ["Written ({}):".format(len(done["written"]))] + done["written"]
        report += ["", "Failed ({}):".format(len(done["failed"]))] + done["failed"]
        if done["crashed"]:
            report += [
                "",
                "Not tried, because Fusion crashed probing them with this same "
                "PurpleCADProbe.py ({}). A changed probe tries them again, or "
                "delete their lines from {}:".format(
                    len(done["crashed"]), LOG
                ),
            ] + done["crashed"]
        if done["skipped"]:
            report += [
                "",
                "Already probed into this folder ({}):".format(len(done["skipped"])),
            ] + done["skipped"]
        if done["left_open"]:
            report += ["", "Already open, so left open:"] + done["left_open"]
        report += unlisted_note
        with open(os.path.join(out, "batch-probe.txt"), "w") as f:
            f.write("\n".join(report) + "\n")
        ui.messageBox(
            "Probed {} of {} designs into\n{}\n\n{} failed, {} were already "
            "there, {} skipped for crashing Fusion before{}.{} The list is in "
            "batch-probe.txt there.".format(
                len(done["written"]),
                len(planned),
                out,
                len(done["failed"]),
                len(done["skipped"]),
                len(done["crashed"]),
                "" if done["tried"] == len(planned) else ", and you stopped it",
                " Fusion wouldn't list some folders ({}), so their designs "
                "weren't tried.".format(len(unlisted)) if unlisted else "",
            ),
            TITLE,
        )
    except Exception:
        if progress:
            progress.hide()
        if ui:
            ui.messageBox("Batch probe failed:\n{}".format(traceback.format_exc()))
