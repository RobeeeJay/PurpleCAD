// The suggested name for an exported file, without its extension: the
// project's name, and for an export of only some objects, a minus and each
// selected object's name ("Project-Lid-Base").  Characters no OS accepts in
// a file name become "_".

// Leaves room for the extension and for a browser's " (1)" under the
// 255-byte file-name limit of macOS, Windows and Linux.
const MAX_LENGTH = 200;

const fileSafe = (name) => name.replace(/[\\/:*?"<>|]+/g, "_").trim();

export function exportFileName(projectName, selectedNames = null) {
  const parts = [projectName?.trim() || "scene"];
  if (selectedNames) parts.push(...selectedNames.filter(Boolean));
  return fileSafe(parts.join("-")).slice(0, MAX_LENGTH);
}
