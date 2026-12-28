import { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useStore } from "../store";
import "../styles/ProjectsDialog.css";
import SvgIcon from "./icons/SvgIcon.jsx";
import FusionImportHelp from "./FusionImportHelp.jsx";
import {
  fusionHelpWanted,
  projectsView,
  saveProjectsView,
} from "../store/internals.js";
import { planFromProbe, fusionDesignName } from "../three/fusionImport/plan.js";
import { executeFusionPlan } from "../three/fusionImport/execute.js";
import { importSolidFile, SOLID_FILE_TYPES } from "../three/importSolidFile.js";

const dateText = (ms) =>
  ms
    ? new Date(ms).toLocaleString(undefined, {
        dateStyle: "medium",
        timeStyle: "short",
      })
    : "\u2014";

// Projects manager: a grid of project cards (viewport thumbnail + name + active
// badge), or a list with their dates.  Click a project to switch, "New project" to create, rename inline,
// delete (never the last one).  All backed by the per-project DB tables.
// A Fusion design, or a STEP or STL file, can also be opened here as a new
// project named after it; the toolbar's Load / Import brings STEP and STL
// into the project that is open instead.
const ProjectsDialog = () => {
  const open = useStore((s) => s.projectsDialogOpen);
  const setOpen = useStore((s) => s.setProjectsDialogOpen);
  const projects = useStore((s) => s.projects);
  const activeProjectId = useStore((s) => s.activeProjectId);
  const switchProject = useStore((s) => s.switchProject);
  const createProject = useStore((s) => s.createProject);
  const renameProject = useStore((s) => s.renameProject);
  const deleteProject = useStore((s) => s.deleteProject);
  const duplicateProject = useStore((s) => s.duplicateProject);

  const [renamingId, setRenamingId] = useState(null);
  const [draftName, setDraftName] = useState("");
  const [helpOpen, setHelpOpen] = useState(false);
  const [view, setView] = useState(projectsView);
  // null while the search field is closed.
  const [query, setQuery] = useState(null);
  const fusionInputRef = useRef(null);
  const solidInputRef = useRef(null);
  const dialogRef = useRef(null);
  const [heldHeight, setHeldHeight] = useState(null);

  // Held from the moment the search opens, while every project still shows, or
  // the window would shrink and jump with each letter typed.
  const searching = query !== null;
  useLayoutEffect(() => {
    setHeldHeight(
      searching ? getComputedStyle(dialogRef.current).height : null,
    );
  }, [searching]);

  if (!open) return null;

  const close = () => {
    setQuery(null);
    setOpen(false);
  };

  const wanted = (query ?? "").trim().toLowerCase();
  const shown = projects.filter((p) => p.name.toLowerCase().includes(wanted));

  const otherView = view === "list" ? "thumbnails" : "list";
  const switchView = () => {
    saveProjectsView(otherView);
    setView(otherView);
  };

  const pick = async (id) => {
    if (id !== activeProjectId) await switchProject(id);
    close();
  };

  // Electron has no window.prompt, so create with a default name and drop the
  // new (now-active) card straight into inline rename instead of prompting.
  const create = async () => {
    await createProject("Untitled");
    const id = useStore.getState().activeProjectId;
    // A search would hide the new project, and its rename field with it.
    setQuery(null);
    setRenamingId(id);
    setDraftName("Untitled");
  };

  const pickFile = (ref) => {
    setHelpOpen(false);
    ref.current.value = "";
    ref.current.click();
  };
  // The add-in's install steps first, until they're turned off.
  const importFusion = () =>
    fusionHelpWanted() ? setHelpOpen(true) : pickFile(fusionInputRef);

  const openFusionFile = async (e) => {
    // The dump, and the mesh and STEP files the probe wrote beside it, if
    // chosen too.
    const chosen = [...(e.target.files ?? [])];
    const file = chosen.find((f) => f.name.toLowerCase().endsWith(".json"));
    if (!file) return;
    close();
    try {
      const probe = JSON.parse(await file.text());
      const meshFiles = new Map();
      for (const f of chosen)
        if (f !== file) meshFiles.set(f.name, await f.arrayBuffer());
      // Planned first, so a dump that can't be read leaves no empty project.
      const plan = planFromProbe(probe);
      await createProject(fusionDesignName(probe, file.name));
      const result = await executeFusionPlan(plan, { meshFiles });
      const built = new Set(result.built.map((b) => b.step)).size;
      const failed = result.failed.length;
      // A report of several lines, which the 4-second toast is too small
      // and too alarming for, and a native alert too tall for when there
      // are many.
      useStore.getState().showImportReport({
        title: result.ok
          ? `Rebuilt ${built} steps of the Fusion design.`
          : `Rebuilt ${built} steps of the Fusion design. ${failed === 1 ? "One step" : `${failed} steps`} failed, and what was built on ${failed === 1 ? "it" : "them"} was left out.`,
        notes: result.notes,
      });
    } catch (err) {
      console.error("Fusion import failed:", err);
      alert("Import failed: " + err.message);
    }
  };

  const openSolidFile = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    close();
    const before = useStore.getState().activeProjectId;
    await createProject(file.name.replace(/\.[^.]+$/, "") || "Imported");
    const made = useStore.getState().activeProjectId;
    try {
      await importSolidFile(file);
    } catch (err) {
      // Back where it was, without the empty project.
      console.error("Import failed:", err);
      await switchProject(before);
      await deleteProject(made);
      alert("Import failed: " + err.message);
    }
  };

  const commitRename = (id) => {
    const name = draftName.trim();
    if (name) renameProject(id, name);
    setRenamingId(null);
  };

  const nameOf = (p) =>
    renamingId === p.id ? (
      <input
        className="project-rename"
        autoFocus
        value={draftName}
        onFocus={(e) => e.target.select()}
        onClick={(e) => e.stopPropagation()}
        onChange={(e) => setDraftName(e.target.value)}
        onBlur={() => commitRename(p.id)}
        onKeyDown={(e) => {
          if (e.key === "Enter") commitRename(p.id);
          if (e.key === "Escape") setRenamingId(null);
        }}
      />
    ) : (
      <div
        className="project-name"
        data-tooltip="Double-click to rename"
        onDoubleClick={(e) => {
          e.stopPropagation();
          setRenamingId(p.id);
          setDraftName(p.name);
        }}
      >
        {p.name}
      </div>
    );

  const actionsFor = (p) => (
    <div className="project-actions">
      <button
        className="project-icon-btn"
        data-tooltip="Rename project"
        aria-label="Rename project"
        onClick={(e) => {
          e.stopPropagation();
          setRenamingId(p.id);
          setDraftName(p.name);
        }}
      >
        <SvgIcon name="rename" size={15} />
      </button>
      <button
        className="project-icon-btn"
        data-tooltip="Duplicate project"
        aria-label="Duplicate project"
        onClick={(e) => {
          e.stopPropagation();
          duplicateProject(p.id);
        }}
      >
        <SvgIcon name="duplicate" size={15} />
      </button>
      {projects.length > 1 && (
        <button
          className="project-icon-btn project-danger"
          data-tooltip="Delete project"
          aria-label="Delete project"
          onClick={(e) => {
            e.stopPropagation();
            if (
              window.confirm(
                `Delete project "${p.name}"? This cannot be undone.`,
              )
            )
              deleteProject(p.id);
          }}
        >
          <SvgIcon name="delete" size={15} />
        </button>
      )}
    </div>
  );

  return createPortal(
    <div className="projects-backdrop" onPointerDown={close}>
      <div
        ref={dialogRef}
        className="projects-dialog"
        style={{ height: heldHeight ?? undefined }}
        onPointerDown={(e) => e.stopPropagation()}
      >
        <div className="projects-header">
          <h2>Projects</h2>
          <div className="projects-header-actions">
            <button
              className="projects-tool-btn"
              onClick={() => setQuery(query === null ? "" : null)}
              data-tooltip="Search projects by name"
              aria-label="Search projects by name"
              aria-pressed={query !== null}
            >
              <SvgIcon name="search" size={18} />
            </button>
            <button
              className="projects-tool-btn"
              onClick={switchView}
              data-tooltip={`Show as ${otherView === "list" ? "a list" : "thumbnails"}`}
              aria-label={`Show as ${otherView === "list" ? "a list" : "thumbnails"}`}
            >
              <SvgIcon name={`view-${otherView}`} size={18} />
            </button>
            <button
              className="projects-import-btn"
              onClick={importFusion}
              data-tooltip="Rebuild a Fusion design as a new project, from the .json the PurpleCAD add-in writes"
            >
              Import Fusion design
            </button>
            <button
              className="projects-help-btn"
              onClick={() => setHelpOpen(true)}
              data-tooltip="How to install the Fusion add-in"
              aria-label="How to install the Fusion add-in"
            >
              ?
            </button>
            <button
              className="projects-import-btn"
              onClick={() => pickFile(solidInputRef)}
              data-tooltip="Open a STEP or STL file as a new project"
            >
              Import STEP / STL
            </button>
            <button
              className="projects-new-btn"
              onClick={create}
              data-tooltip="Create a new project"
            >
              + New project
            </button>
            <button
              className="projects-close"
              onClick={close}
              data-tooltip="Close"
            >
              ×
            </button>
          </div>
        </div>
        <input
          ref={fusionInputRef}
          type="file"
          accept=".json,.stl,.step"
          multiple
          style={{ display: "none" }}
          onChange={openFusionFile}
        />
        <input
          ref={solidInputRef}
          type="file"
          accept={SOLID_FILE_TYPES}
          style={{ display: "none" }}
          onChange={openSolidFile}
        />
        {helpOpen && (
          <FusionImportHelp
            onChoose={() => pickFile(fusionInputRef)}
            onClose={() => setHelpOpen(false)}
          />
        )}
        {query !== null && (
          <div className="projects-search">
            <input
              type="search"
              autoFocus
              placeholder="Search projects by name"
              aria-label="Search projects by name"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.key === "Escape") setQuery(null);
              }}
            />
          </div>
        )}
        {shown.length === 0 && (
          <div className="projects-none">
            No project has &ldquo;{query.trim()}&rdquo; in its name.
          </div>
        )}
        {view === "list" ? (
          <div className="projects-list">
            <table>
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Created</th>
                  <th>Modified</th>
                  <th aria-label="Actions" />
                </tr>
              </thead>
              <tbody>
                {shown.map((p) => (
                  <tr
                    key={p.id}
                    className={`project-row${p.id === activeProjectId ? " active" : ""}`}
                    onClick={() => pick(p.id)}
                  >
                    <td>
                      <div className="project-row-name">
                        {nameOf(p)}
                        {p.id === activeProjectId && (
                          <span className="project-badge">Active</span>
                        )}
                      </div>
                    </td>
                    <td className="project-date">{dateText(p.createdAt)}</td>
                    <td className="project-date">{dateText(p.updatedAt)}</td>
                    <td>{actionsFor(p)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="projects-grid">
            {shown.map((p) => (
              <div
                key={p.id}
                className={`project-card${p.id === activeProjectId ? " active" : ""}`}
                onClick={() => pick(p.id)}
              >
                <div className="project-thumb">
                  {p.thumbnail ? (
                    <img src={p.thumbnail} alt="" />
                  ) : (
                    <div className="project-thumb-empty" />
                  )}
                  {p.id === activeProjectId && (
                    <span className="project-badge">Active</span>
                  )}
                </div>
                <div className="project-footer">
                  {nameOf(p)}
                  {actionsFor(p)}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
};

export default ProjectsDialog;
