import { useStore } from "../store";
import "../styles/VariablesDialog.css";
import "../styles/AboutDialog.css";

// What a Fusion import rebuilt and what it left out.  It was a native alert,
// which grows with its text: a design with dozens of notes ran off the
// bottom of the screen with its OK button.  This one is held to the window
// and scrolls the notes.
const ImportReportDialog = () => {
  const report = useStore((s) => s.importReport);
  const close = useStore((s) => s.closeImportReport);
  if (!report) return null;

  return (
    <div className="variables-dialog-backdrop" onPointerDown={close}>
      <div
        className="variables-dialog welcome-dialog import-report-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={report.title}
        onPointerDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === "Escape") close();
        }}
      >
        <div className="variables-dialog-header">
          <h2>{report.title}</h2>
        </div>
        <div className="license-body welcome-body">
          {report.notes.map((note, k) => (
            <p key={k}>{note}</p>
          ))}
        </div>
        <div className="variables-dialog-footer">
          <div />
          <button className="variables-btn primary" onClick={close} autoFocus>
            OK
          </button>
        </div>
      </div>
    </div>
  );
};

export default ImportReportDialog;
