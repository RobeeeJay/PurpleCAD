// Import every Fusion probe dump under a folder, headless, one process per
// dump, and leave a JSON record of each beside the others.
//
//   node scripts/fusion-survey.mjs [dumps folder] [--jobs 4] [--minutes 15] [--force]
//
// The records go to <dumps folder>/survey/; a dump already recorded there is
// skipped unless --force.  Each import runs in its own vitest process because
// a native OCC call cannot be interrupted: past --minutes the process is
// killed and its record says how far it got.
import { spawn } from "child_process";
import fs from "fs";
import path from "path";

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(name);
  return i < 0 ? fallback : Number(args[i + 1]);
};
const root =
  args.find(
    (a, i) => !a.startsWith("--") && !String(args[i - 1]).startsWith("--"),
  ) ?? "fusion-exports";
const jobs = flag("--jobs", 4);
const minutes = flag("--minutes", 15);
const force = args.includes("--force");
const outDir = path.join(root, "survey");
fs.mkdirSync(outDir, { recursive: true });

function dumps(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const p = path.join(dir, d.name);
    if (d.isDirectory()) return d.name === "survey" ? [] : dumps(p);
    return d.name.endsWith("-probe.json") ? [p] : [];
  });
}

const recordFor = (dump) =>
  path.join(outDir, path.relative(root, dump).replaceAll(path.sep, "__"));

const todo = dumps(root).filter((d) => force || !fs.existsSync(recordFor(d)));
console.log(`${todo.length} dumps to import, ${jobs} at a time`);

let done = 0;
function run(dump) {
  return new Promise((resolve) => {
    const record = recordFor(dump);
    const started = Date.now();
    const child = spawn(
      "./scripts/with-display.sh",
      [
        "vitest",
        "run",
        "src/three/fusionImport/__tests__/fusionSurvey.test.js",
      ],
      {
        env: {
          ...process.env,
          // As npm sets it, for with-display.sh to find vitest.
          PATH: `${path.resolve("node_modules/.bin")}${path.delimiter}${process.env.PATH}`,
          FUSION_DUMP: dump,
          FUSION_SURVEY_OUT: record,
        },
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let log = "";
    child.stdout.on("data", (d) => (log += d));
    child.stderr.on("data", (d) => (log += d));
    const timer = setTimeout(
      () => {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {}
      },
      minutes * 60 * 1000,
    );
    child.on("exit", (code, signal) => {
      clearTimeout(timer);
      let r = {};
      try {
        r = JSON.parse(fs.readFileSync(record, "utf8"));
      } catch {}
      if (r.phase !== "done") {
        r = {
          file: dump,
          ...r,
          killed: signal ? `after ${minutes} min` : undefined,
          exit: code,
          tail: log.slice(-2000),
          ms: Date.now() - started,
        };
        fs.writeFileSync(record, JSON.stringify(r, null, 1));
      }
      done++;
      console.log(
        `[${done}/${todo.length}] ${path.relative(root, dump)}: ${r.phase}${r.failed?.length ? ` (${r.failed.length} failed)` : ""}${signal ? " KILLED" : ""} ${(r.ms / 1000).toFixed(0)}s`,
      );
      resolve();
    });
  });
}

const queue = [...todo];
await Promise.all(
  Array.from({ length: jobs }, async () => {
    while (queue.length) await run(queue.shift());
  }),
);
