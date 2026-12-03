// Find an element by its tooltip.  The app's tooltips live in data-tooltip,
// not title (a title also raised the native macOS tooltip, so two showed at
// once), and Playwright's getByTitle reads only title.  The "tip" engine
// gives data-tooltip getByTitle's rules: a string matches any part, ignoring
// case and runs of whitespace; { exact: true } matches the whole value; a
// RegExp is tested as written.
//
//   page.locator(tip("Save / Export"))
//   bar.locator(tip(/^Horizontal/))
import { selectors } from "@playwright/test";

const engine = () => {
  const norm = (s) => s.replace(/\s+/g, " ").trim();
  const matcher = (q) => {
    if (q.re) {
      const re = new RegExp(q.re, q.flags);
      return (v) => re.test(v);
    }
    const want = norm(q.s);
    return q.exact
      ? (v) => norm(v) === want
      : (v) => norm(v).toLowerCase().includes(want.toLowerCase());
  };
  const all = (root, selector) => {
    const match = matcher(JSON.parse(selector));
    const els = [...root.querySelectorAll("[data-tooltip]")];
    if (root.matches?.("[data-tooltip]")) els.unshift(root);
    return els.filter((e) => match(e.getAttribute("data-tooltip")));
  };
  return {
    query: (root, selector) => all(root, selector)[0] ?? null,
    queryAll: all,
  };
};

// Once per worker process: a second register throws.
await selectors.register("tip", engine);

export const tip = (text, { exact = false } = {}) =>
  `tip=${JSON.stringify(
    text instanceof RegExp
      ? { re: text.source, flags: text.flags }
      : { s: String(text), exact },
  )}`;
