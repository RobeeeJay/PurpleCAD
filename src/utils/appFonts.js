// The app's bundled typefaces (styles/fonts.css), for code that names a font
// itself -- canvas labels and inline styles -- rather than inheriting it.
export const UI_FONT = '"Figtree", sans-serif';
export const MONO_FONT = '"Roboto Mono", monospace';

// A canvas draws with whatever font has LOADED when it draws, and never
// redraws: a label drawn before the font arrives keeps the fallback for good.
// main.jsx waits for this before the app renders. Each face is one variable
// file, so one weight per family loads every weight.
export function loadAppFonts() {
  return Promise.all([
    document.fonts.load(`16px ${UI_FONT}`),
    document.fonts.load(`16px ${MONO_FONT}`),
  ]);
}
