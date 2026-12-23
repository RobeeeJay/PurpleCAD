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
  const has = new Set(
    (JSON.parse(fs.readFileSync(dump, "utf8")).timeline ?? []).flatMap(
      (e, i) => (e.solids?.files ? [i] : []),
    ),
  );
  // The probe has already said what bodies these left, if any.
  const wanted = (record.unbuilt ?? []).filter((w) => !has.has(w.index));
  if (!wanted.length) continue;
  const file = dump.replace(/\.json$/, ".wanted");
  // One already listed is kept: the next dump leaves out what isn't here.
  const before = fs.existsSync(file)
    ? JSON.parse(fs.readFileSync(file, "utf8")).steps
    : [];
  const all = new Map([...before, ...record.unbuilt].map((w) => [w.index, w]));
  fs.writeFileSync(file, JSON.stringify({ steps: [...all.values()] }, null, 1));
  designs++;
  steps += wanted.length;
}
console.log(`${steps} steps in ${designs} designs`);
