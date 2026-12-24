// List the steps an import couldn't build, for the probe to bring Fusion's own
// bodies after each of them.
//
//   node scripts/fusion-wanted.mjs [dumps folder]
//
// Reads the records scripts/fusion-survey.mjs left in <dumps folder>/survey/
// and writes "<dump>.wanted" beside each dump with such steps.  The batch
// probe then probes those designs again.
import fs from "fs";
import path from "path";

const root = process.argv[2] ?? "fusion-exports";
const survey = path.join(root, "survey");
let [designs, steps] = [0, 0];
for (const name of fs.readdirSync(survey).sort()) {
  const record = JSON.parse(fs.readFileSync(path.join(survey, name), "utf8"));
  const dump = fs.realpathSync(record.file);
  const timeline = JSON.parse(fs.readFileSync(dump, "utf8")).timeline ?? [];
  const file = dump.replace(/\.json$/, ".wanted");
  // One already listed is kept: the next dump leaves out what isn't here.
  // Not one whose place in the timeline is another step's now, as reading a
  // closed group moves everything after it.
  const listed = fs.existsSync(file);
  const before = (
    listed ? JSON.parse(fs.readFileSync(file, "utf8")).steps : []
  ).filter((w) => timeline[w.index]?.name === w.name);
  // A dump newer than the list has what the listed steps left, and one
  // without bodies there left none (a revolve that made a surface).
  const answered =
    listed && fs.statSync(dump).mtimeMs > fs.statSync(file).mtimeMs
      ? new Set(before.map((w) => w.index))
      : new Set();
  const wanted = (record.unbuilt ?? []).filter(
    (w) => !timeline[w.index].solids?.files && !answered.has(w.index),
  );
  if (!wanted.length) continue;
  const all = new Map([...before, ...record.unbuilt].map((w) => [w.index, w]));
  fs.writeFileSync(file, JSON.stringify({ steps: [...all.values()] }, null, 1));
  designs++;
  steps += wanted.length;
}
console.log(`${steps} steps in ${designs} designs`);
