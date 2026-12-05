import { useState } from "react";
import help from "./FusionImportHelp.md?raw";
import { parseMarkdown } from "./licenseMarkdown.js";
import { Block } from "./LicenseDialog.jsx";
import { fusionHelpWanted, setFusionHelpWanted } from "../store/internals.js";
import "../styles/VariablesDialog.css";
import "../styles/AboutDialog.css";

// The text is FusionImportHelp.md, bundled at build time so it can be edited
// as a plain document.  Its first heading is the dialog's title.
const blocks = parseMarkdown(help);
const titleIdx = blocks.findIndex((b) => b.type === "heading");
const TITLE = blocks[titleIdx].text.map((r) => r.v).join("");
const BODY = blocks.filter((_, k) => k !== titleIdx);

// How to install the Fusion add-in, shown before the Fusion import's file
// picker until "Don't show this again".  `onChoose` goes on to the picker.
export default function FusionImportHelp({ onChoose, onClose }) {
  const [hidden, setHidden] = useState(() => !fusionHelpWanted());
  // The folder the add-in was copied to, and why a copy failed.
  const [installed, setInstalled] = useState(null);
  const [failed, setFailed] = useState(null);
  // Absent on the iPad, where Fusion doesn't run.
  const install = window.electronAPI?.installFusionProbe;

  const putInDocuments = async () => {
    setFailed(null);
    try {
      setInstalled(await install());
    } catch (err) {
      setFailed(`The add-in couldn't be copied: ${err.message}`);
    }
  };

  const toggleHidden = (e) => {
    setHidden(e.target.checked);
    setFusionHelpWanted(!e.target.checked);
  };

  return (
    <div className="variables-dialog-backdrop" onPointerDown={onClose}>
      <div
        className="variables-dialog welcome-dialog fusion-help-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={TITLE}
        onPointerDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === "Escape") onClose();
        }}
      >
        <div className="variables-dialog-header">
          <h2>{TITLE}</h2>
        </div>
        <div className="license-body welcome-body">
          {BODY.map((b, k) => (
            <Block key={k} block={b} />
          ))}
          <p className="fusion-help-install">
            {install ? (
              <button className="variables-btn" onClick={putInDocuments}>
                Put the add-in in my Documents folder
              </button>
            ) : (
              "Fusion runs on a Mac or PC: install the add-in there."
            )}
          </p>
          {installed && (
            <p className="fusion-help-status">
              Copied to <code>{installed}</code>
            </p>
          )}
          {failed && <p className="fusion-help-status error">{failed}</p>}
        </div>
        <div className="variables-dialog-footer">
          <label className="fusion-help-hide">
            <input type="checkbox" checked={hidden} onChange={toggleHidden} />
            Don&apos;t show this again
          </label>
          <div className="fusion-help-buttons">
            <button className="variables-btn" onClick={onClose}>
              Cancel
            </button>
            <button
              className="variables-btn primary"
              onClick={onChoose}
              autoFocus
            >
              Choose the .json…
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
