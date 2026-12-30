# Working notes for Claude

This file captures conventions and expectations established while iterating
on this codebase. Read it before making changes.

## Terminology: "centre of the 3D view"

Whenever this file (or a task) refers to the centre of the 3D view, it means
the centre of the VISIBLE viewport area EXCLUDING the left objects/timeline
panel (`.left-panel`, `250px`, absolutely positioned over the canvas — the
canvas itself spans the full container width). Raw canvas-centre is left of
this point by half the panel width; camera framing, pivot placement, and the
ground ruler must all target the panel-excluded centre, not raw canvas centre.

## Verify Before Reporting Results

Never publish results, tables, or benchmark numbers until the underlying
pipeline has been end-to-end validated on a known-good case. If a result looks
surprising (a test that passes for the wrong reason, a table that changes shape
between runs), treat it as a bug in the harness first, not a finding. State
explicitly which parts were measured vs. assumed.

## Always reformat with Prettier after editing

After every change to `.js` / `.jsx` files, run:

```bash
npm run format
```

(equivalent to `npx prettier --write "src/**/*.{js,jsx}"`).

Prettier is the single source of truth for layout. Don't hand-format; don't
fight it. Run it once when you're done so a stray edit doesn't show up as
whitespace noise in the diff.

## Verify with tests AND build, in that order

```bash
npm test                  # all unit tests (vitest), runs in ~7s
npx vite build            # production bundle, ~3s
npm run test:e2e:podman   # Electron e2e, headless Linux container
npm run test:e2e:gpu      # macOS: only the two GPU specs the container skips
```

**Run the e2e suite through podman** (`npm run test:e2e:podman`), and run the
WHOLE suite -- never a single spec. A spec passing alone says little: the
project-box union failed only in a full run, `undraggable-sketch` passed alone
and failed in the suite, and Playwright wipes `test-results/` on every run, so
a single-spec run deletes the other parts' `.pcad` files. Run one spec only
when explicitly asked to watch a test in action, and then say that is what you
did.

`timeline-walk.spec.js` is the slowest test and its cost genuinely swings:
measured per step, everything settles in 0.4s except two chamfers on an
embossed body at 28.1s and 19.9s, and the same spec on the same code has taken
28.8s, 52.7s and 15.5 minutes on an unloaded machine. Its waits are 240s for
that reason, well clear of a legitimate chamfer -- so a failure THERE is a
genuine wedge worth chasing, not a slow machine. The variance predates the
budget change (it fails the same way at 3e4ea95) and is unexplained; it is a
question about the recalc path, not about the test.

**Check `pmset -g log` before chasing a slow run.** An overnight vitest
measurement had recalc steps of 108-940 s that take seconds: the Mac was
asleep, waking for 20 s every 15.5 minutes, and Node's clock counts the time
asleep (the worst step read 937.5 s; the gaps were 935-936 s). Whether the
`timeline-walk` outliers above were the same can't be checked -- the power log
keeps about a week. Run long measurements under `caffeinate -i`, and know
that it does NOT hold a closed lid on battery: `pmset` logs "Clamshell Sleep"
and the Mac sleeps anyway. That happened mid-way through a Fusion survey under
`caffeinate -i`: the two dumps still running were killed by the survey's
15-minute limit and read as a regression from 3 s to 23 minutes, and three
hours of profiling followed (single OCC ops of 908 s, each spanning one sleep
to the second) before the power log was checked. A run that spans the lid
closing measures nothing.

A test that triggers a recalculation must wait until it has SEEN one start
(subscribe to the store for a non-null `regenProgress`), never a fixed sleep
followed by an idle poll. The Recalculate button imports the orchestrator chunk
first, and the pass started 2.6-4.0 s after the click in full container runs;
a 500 ms sleep let the idle poll pass before it began, and the pi3 fillet tests
measured the fixture's SAVED meshes -- failing intermittently with the same
numbers every time, which looked like a fillet race for weeks
(`chamfer-edit-flow.spec.js#loadAndRecalculate`).

The failure-screenshot fixture (`e2e/fixtures.js`) takes its screenshot with a
TIMEOUT. A test that fails because a recalculation never settled leaves the
renderer busy in a native call, and `page.screenshot()` then never returns --
which does not merely lose the picture, it hangs the whole run. One container
sat like that for six and a half hours, long after the test timeout had fired.
Keep that timeout.

The path-tracer pixel test excludes ITSELF in the container -- it needs a real
GPU and skips on a software renderer (see `e2e/pathtrace.spec.js`), as does the
`visual` snapshot. Both report as skipped, not failed; nothing needs excluding
by hand, and a suite reporting failures is a real problem rather than expected
noise.

It builds the addon, rebuilds better-sqlite3, builds the VITE_E2E renderer and
runs Playwright under xvfb inside the container, so a run doesn't depend on the
state of the host toolchain or steal the desktop's focus. Build the image
once with `npm run e2e:image` (~15 min the first time -- the OCC 8.0.2 source
build is its own layer and is reused by every later app-code rebuild; app
edits rebuild only the COPY layers, ~1 min). The podman VM needs more than
its 2 GiB default: `podman machine set --memory 8192 --cpus 8`.

**Run the GPU specs (`npm run test:e2e:gpu`) locally after finishing a piece
of work and before making its PR -- always, and never on GitHub (owner's
decision).** They are `pathtrace.spec.js` (the path tracer starts and draws)
and `visual.spec.js` (a screenshot of a cube against a saved reference). The
PR check (`addon-build.yml`) runs no e2e at all: on a hosted Mac runner the
full suite failed a dozen tests that pass locally, and the snapshot can never
match a reference taken on a real Mac.

**On macOS, run only the two GPU specs (`npm run test:e2e:gpu`) -- the
owner's decision, to stop duplicating the container.** The container runs the
whole suite; the path-tracer and `visual` specs skip there for want of a GPU,
and are the only thing a full macOS run added routinely. They also launch the
app, which loads the macOS addon -- the clang build linked against the macOS
OCC -- so they catch the failures that have actually been macOS-only (wrong
architecture, rpath, "symbol not found" at require time). Run the FULL macOS
suite (`npm run test:e2e`) before a release, or when chasing a problem that
looks platform-specific: a native op behaving differently on macOS than on
Linux for the same source is the one thing the pair can't see (no case of it is
on record). This is the one standing exception to "never run a single spec".
Like any host Playwright run, never start it while the container suite is
running (see Environment setup), and it wipes `test-results/`, including the
container run's part `.pcad` files. `E2E_NO_SANDBOX=1` (set in the image)
makes `e2e/launch.js` pass `--no-sandbox`, which rootless containers require;
the macOS run keeps the sandbox on.

**vitest runs in forked processes (`pool: "forks"` in `vite.config.js`), not
worker threads.** vitest 5 made threads the default, and with the Mac busy
(Spotlight and Photos indexing) the OCC addon ran 17-45x slower in a worker
thread: the heavy chamfer tests timed out at 900 s that take 14 s forked.
Node 24.15 vs 24.22 and machine load were both ruled out by A/B runs first;
vitest 4 vs 5 on the same test (20 s vs 336 s) found it.

Run tests through the npm scripts, not `npx vitest`/`playwright` directly:
they route through `scripts/with-display.sh`, which runs the command under
`xvfb-run` when it's available (headless Linux/CI) and directly otherwise
(macOS provides its own window server). This gives the Electron e2e tests a
virtual framebuffer on Linux without breaking macOS. On a headless Linux host
install xvfb first (`apt-get install -y xvfb`).

Both must succeed before declaring work done. The build sometimes catches
issues vitest misses (native module leaking into the renderer bundle, etc.).
`vite.config.js` marks `occOps.js` as external so the Node.js
`createRequire` usage doesn't pollute the browser bundle — verify that external
survives any Vite upgrade (grep dist for `Release/occ_addon`; it must be absent -- the bare name is in
the licence text the app shows).

## Environment setup

- **Never run the container suite against a stale image.** `npm run
test:e2e:podman` runs whatever `purple-cad-e2e` currently is -- it does NOT
  rebuild. Run `npm run e2e:image` after ANY change you expect the container to
  see, including changes to `e2e/`, `src/`, and the Containerfile itself.
  Editing the Containerfile and immediately running the suite tests the OLD
  image and silently reports the OLD result.
- **A hung container run does NOT clean itself up, and they stack.** `--rm`
  only fires when the container EXITS, so a run that hangs -- or whose client
  is killed -- leaves the container alive in the VM burning CPU, and the next
  run starts another beside it. Three of them once accumulated (one for three
  days, ~190 hours of CPU) and took the VM to a load average of 14.6 on 8
  CPUs, which is almost certainly what was behind a spell of unreproducible
  input-timing failures in `interactions.spec.js` -- a starved renderer drops
  wheel events and reloads. `test:e2e:podman` now passes
  `--name purple-cad-e2e-run`, so a second run is REFUSED rather than stacked,
  and `npm run e2e:podman:stop` clears a stray and lists anything still
  running. Check `podman ps` before blaming a flaky test on the code.
- **Never run Playwright on the host while the container suite runs.** The
  container bind-mounts `test-results/`, and a host run deletes and recreates
  that directory as it starts -- leaving the container holding a DELETED
  directory. Every write into it then fails (`touch` gives "No such file or
  directory"), and the run does not fail, it HANGS: the worker blocks in the
  file system (`/proc/<pid>/wchan` reads `request_wait_answer`) and the 60s
  test timeout never fires. A two-spec check on the host wedged a full container
  run this way at test 191, on the trophy's `.pcad` save. Check `podman ps`
  before any local e2e run.
- **`ELECTRON_RUN_AS_NODE` makes the packaged app exit silently.** VS Code's
  integrated terminal (and any shell running under Electron) exports it, and
  `open` hands the caller's environment straight to the app -- so launching the
  built app from such a terminal runs the Electron binary as plain Node: it
  quits after about a second with no window and NO output. main.cjs's guard
  cannot help, because packaged Electron-as-Node never loads the app's main
  script at all; the guard only fires for `electron .`. `npm run app`
  (`scripts/open-app.sh`) strips the variable and opens the built app, and
  `e2e/launch.js` deletes it for the same reason. Suspect this before
  suspecting the app: it cost a session's worth of probes once, including a
  wrong turn through code signing.
- If a `docker compose` setup is ever added here, its instructions in READMEs,
  scripts, and terminal commands must use `docker compose up -d --build` (never
  bare `up -d`) so code changes are actually rebuilt into the image. Verify a UI
  change is visible in the running container before calling it done.
- **Keep a long-lived worktree out of `/tmp`, or commit every day.** macOS
  deletes files there that nothing has read for about three days: one midnight
  it took a worktree's `.git` file and 981 tracked files, and left the ones in
  use. The commits were safe in the main repository. To mend it, write
  `gitdir: <repo>/.git/worktrees/<name>` back into `.git` and check out only
  the files `git ls-files -d` lists, so changed ones are kept.

## Stale IDE diagnostics

The IDE's bundled JS parser doesn't accept trailing commas in function
calls. Two specific lines repeatedly trip it (`store.js` line ~91 inside a
`JSON.stringify` call, and `Viewport.jsx` line ~118). The build accepts
them; the runtime accepts them; ignore the parser noise. Don't reformat
files just to make these go away.

## Tone and commenting

- **No emojis** in code or commit messages.
- Comments explain **WHY**, not WHAT. A line that paraphrases the
  identifier ("// increment counter") is noise; a line explaining the
  hidden constraint that motivated the code ("// OCC's `MakeFace_22`
  requires CW inner wires, otherwise the hole fills") is signal.
- Don't reference task numbers, PR numbers, or "this fix is for the
  reported bug from XYZ" — that belongs in the PR description and goes
  stale fast.
- Don't write multi-paragraph docstrings. One short line of intent at the
  top of a function is plenty.

## Part tests save a .pcad document

Any e2e test that BUILDS A SPECIFIC PART calls `exportPartPcad`
(`e2e/exportPart.js`), which writes `test-results/parts/<name>.pcad` and
attaches it to the Playwright report, and then `importPartPcad` from its LAST
test to prove the file reopens.

.pcad rather than a mesh format because it carries the TIMELINE and the
variables, not a triangle soup: reopening it in PurpleCAD gives back the
sketches, the features, their parameters and the whole history, so the part can
be inspected, edited and re-driven. (A 13 MB STEP export of the same box was
180 kB as .pcad.) It goes through the app's real Save button rather than
assembling the JSON, so the test exercises the path a user takes.

This exists because assertions only check what someone thought to assert. The
project-box test twice built a part that passed every dimension and mate check
and was still wrong: a lid that was a hollow frame with no floor (bounding
boxes and the ridge/opening mate both passed on it), and screw holes drilled at
arbitrary points over thin air. Both were caught by LOOKING at the thing.

Save while the model is COHERENT -- before any test that deliberately drives it
into an inconsistent state -- and do the reopen check LAST, since loading
clobbers the current document. The reopen is the check that matters: a document
that cannot be reopened is not a deliverable, and loading replays the timeline
from scratch, so it also proves the features rebuild rather than reading back
baked meshes.

A part's FEATURES should be tied to its geometry by CONSTRAINTS, not by
coordinates, so a parameter change moves them. Holes are the trap: the hole
tool stores resolved NUMBERS, so a tapped hole stays where it was drilled while
the part grows out from under it. A circle in the sketch, pinned to a corner by
a horizontal and a vertical leg (both `WallThickness / 2`), tracks correctly --
axis-aligned legs because the formula grammar is `+ - * / ( )` and identifiers,
with no sqrt for a diagonal. Open legs add no closed loop, so the extrude
profile still sees one outer rectangle with the circles as its holes.

## Test discipline

- **Don't lock in old behavior.** When fixing a bug, if a test's
  assertion encoded the buggy expectation, the test needs to change
  alongside the fix (with a comment near the assertion explaining the new
  expectation).
- New behavior gets a regression test that would have failed before the
  fix. The OCC smoke tests in
  `src/three/occ/__tests__/occ.smoke.test.js` and the buildSceneObjects
  positioning tests in `src/three/__tests__/transformPositions.test.js`
  are the canonical examples.
- Vitest runs in **node** (not jsdom), and `Worker` is unavailable. Don't
  add tests that depend on `@testing-library/react` or DOM globals — they
  won't run. Test the pure modules instead.

## Editing code with a script

Scripted edits (a python `str.replace`, a sed) fail SILENTLY and have cost real
time more than once:

- **Assert that every replacement applied**, and read the diff back. Prettier
  reformats as soon as you save, so a pattern copied from an earlier version of
  the file no longer matches -- the edit vanishes and the run tests the old
  code. Several "fixes" in one session were never applied at all.
- **Never cut a range by searching for a boundary token.** Removing a
  declaration by deleting from its name to the next `;` at the start of a line
  swallowed the following statement, because the line being removed ended in a
  comment rather than a semicolon -- three e2e specs lost their whole dimension
  table. A multi-line arrow function has the same trap in the other direction.
- **`node --check` does not notice.** Both accidents left valid JavaScript with
  a missing binding, and only showed when the test RAN.
- **Run the specs you EDITED, not the ones you were working on.** The suite
  caught the missing tables because the local run beforehand covered the feature
  under development instead of the files the edit had touched.

## Debugging Protocol

Before fixing, state the hypothesis and the cheapest experiment that would
falsify it. Prefer one probe over one speculative edit. Confirm a reading is
stable across at least two independent samples before building on it -- an
intermittent failure that reproduces once is not diagnosed.

This is written from repeated cost: "gcc rejects an incomplete type" and "the
container needs a window manager" were both asserted before testing and both
wrong, and each cost an image rebuild to disprove. Compiling four variants of
the real expression, and running openbox, each took about two minutes and gave
a definite answer. Probe first.

## Version Control

After each self-contained change: run the relevant test suite, then commit with
a descriptive message. Don't batch many features into one commit. If tests are
missing for the area being changed, add a minimal test alongside the change.

Note which suite is sufficient for the change at hand. A store/geometry change
is covered by vitest; anything touching a renderer-side closure, a React
component, or the camera/interaction layer is NOT -- those need e2e, and a
green unit run means nothing there (a factory extraction that dropped a
`renderer` parameter passed 1180 unit tests and a clean bundle build, and broke
every project switch).

## Working Style

When a task's stated goal is met, stop and ship it: commit/push and report.
Don't propose additional refactors, cleanups, or enhancements unless asked. If
you notice further improvements, list them as a short "possible follow-ups"
bullet list after shipping, not before.

## Response style

- Lead with one short sentence stating the change.
- Reference file paths as clickable markdown links:
  `[Viewport.jsx](src/components/Viewport.jsx)` or
  `[Viewport.jsx:118](src/components/Viewport.jsx#L118)`.
- End-of-turn summary: one paragraph (or one bullet per change for
  multi-part work). Cut anything that's just restating what the code
  shows.

## Code style

- Don't add defensive fallback code for situations that can't happen. The
  OCC kernel is a single shared singleton; the store is a single shared
  Zustand instance; defensive `?.` chains on `useStore.getState()` are
  pointless.
- Don't introduce abstractions until the third occurrence demands them.
  Two near-duplicate blocks is fine; three is when you start a helper.
- Prefer editing the existing file to creating a new one. New files have
  the burden of a name that fits, a place in the tree, and an import
  graph that doesn't break the worker bundle.
- **900-line ceiling.** Files in the 500-900 line range are ACCEPTABLE --
  leave them alone; splitting a file that already fits scatters related code
  for no benefit. As soon as a file exceeds ~900 lines, look immediately at
  options for splitting cohesive functionality into sibling modules (and
  re-export from the original if it's an import hub). Test files are exempt
  from the hard ceiling but still benefit from topic-based splitting when
  large. **`src/three/occOps.js` and `electron/occ-bridge.cjs` are exempt
  too (owner's decision):** they are the two parallel OCC op tables, kept in
  lockstep op for op, and splitting either would make that lockstep harder
  to see and to keep.
- **Splitting by NAME, not by line range.** Related declarations are rarely
  contiguous -- selection-filter toggles sit in the middle of uiSlice's tool
  phases, and a chamfer helper sits inside sketchInteraction's drag block.
  Cutting a line range swallows the interlopers silently. Parse out the
  blocks you mean to move and assert their boundaries before writing; a
  block's trailing blank line and the comment above the NEXT declaration
  both belong to the neighbour, not to the block.
- **`node --check` proves nothing about a split.** Every breakage these
  splits have produced was a runtime ReferenceError with valid syntax: an
  import left behind (`loadSnapSettings`), a shared const gone out of scope
  (`TOOL_RESET_PATCH`, `activeSketchForProject`), or a relative dynamic
  `await import("./x.js")` resolving at the wrong depth after a move into a
  subdirectory. Run the unit suite AND the e2e suite after any split, and
  grep for `await import("./` whenever a file changes directory.

## Licensing

**Decision (owner's):** PurpleCAD is licensed under the PolyForm
Noncommercial License 1.0.0 (`LICENSE.md`, verbatim from the PolyForm
project, with three `Required Notice:` lines above it). It replaced MIT on
2026-09-29; copies published before keep MIT. The name, logo and ALL icons
are outside the license and governed by `TRADEMARKS.md`: the app icons
(`app-icons/`, `public/favicon.png`), `cad-icons/`, and every `<svg>` icon
drawn in `src/components/`. Forks rename, redraw the icons, and state they are
forked from PurpleCAD. A new icon is reserved artwork too -- nothing to do but
keep it in `src/components/` or `cad-icons/`, where the policy's list covers
it.

- **A new dependency must be permissive** (MIT, BSD, ISC, Apache-2.0, Zlib,
  BlueOak...) -- anything we may relicense under noncommercial terms. GPL or
  AGPL code cannot be included: its terms forbid adding a noncommercial
  restriction. LGPL is acceptable only dynamically linked, like OCCT.
- **Record it in `THIRD_PARTY_LICENSES.md`** in the same commit, with the
  installed version. Re-run the production-tree licence scan after a
  dependency update (the file says how).
- **The packaged app ships the terms.** `build.extraResources` copies
  `LICENSE.md`, `THIRD_PARTY_LICENSES.md`, `TRADEMARKS.md` and `licenses/`
  (OCCT's LGPL 2.1 and exception texts, from tag `V8_0_2` -- unchanged since
  `V8_0_1`) into the app's
  resources: the license requires every copy to carry its terms and notices.
  Bump `licenses/occt/` with the OCCT tag.

## Third-party libraries: native C++ over WASM

**Decision (owner's standing preference):** when a third-party library offers
both a C++ build and a JavaScript/WASM build, integrate the **C++ build natively,
in the addon (`native/occ-addon`)**, as far as the feature allows -- not the
WASM package in the renderer. This applies to every feature added from now on
(first applied to meshoptimizer).

What that means in practice:

- Vendor the library's sources at a pinned release into the addon tree (with
  its LICENSE) rather than fetching at build time, so the container image and
  the packaged app build reproducibly offline. Add them to `CMakeLists.txt`.
- It must compile cleanly under BOTH clang (macOS) and gcc (the Linux container
  and `dist:linux`) -- see the addon section below. Verify with
  `npm run e2e:image` (the container suite) and `npm run test:e2e:gpu` on
  macOS, which loads the clang build.
- Expose it as addon functions and reach it through the normal OCC op path:
  an op body in `occOps.js` AND `electron/occ-bridge.cjs` (the two-
  implementation rule below applies), a wrapper in `occClient.js`, and a
  `bridgeParity.test.js` case. It then runs in the OCC worker, off the
  renderer thread, and vitest exercises the real native code.
- A native loop that can run long polls `CancelRequested()` like the other hot
  loops in the addon (see "OCC cancellation").
- WASM stays the fallback only where a feature genuinely has to run in the
  renderer; it would also need `'wasm-unsafe-eval'` added to the CSP in
  `index.html`, which currently blocks WebAssembly compilation.

## OCC execution boundary

- `occClient.js` is the only renderer-side surface for OCC calls. In
  Electron it routes through IPC (`window.electronAPI.invokeOcc`); in
  Node/vitest it dynamically imports `occOps.js` in-process.
- Operation bodies live in `occOps.js`. Any new op:
  1. Add a function to `occOps.js`'s `ops` map.
  2. Add an `export` wrapper in `occClient.js` that calls `runOp("name",
args)`.
  3. Call from React via `await occClient.theOp(args)`. The busy
     counter / spinner auto-attaches.
  4. Add the same body to `electron/occ-bridge.cjs` and its exports (see the
     two-implementation rule below), AND add the op name to `OCC_OPS` in
     `electron/main.cjs`. That list registers one IPC channel per name; an op
     missing from it has no handler, so it passes every vitest test (which
     never crosses IPC) and fails in the app.
- **`occOps.js` must never be statically imported** from the renderer
  bundle — it uses Node.js `createRequire` for the native addon.
  `vite.config.js` marks it `external` so Rollup skips bundling it.
  In the Electron renderer the dynamic-import code path in `occClient.js`
  is never reached (IPC is used instead). This is why
  `regenerateOrchestrator.js` exists separately from the store (same
  reason: avoid creating a bundling cycle through `occClient`).

- **⚠️ TWO parallel OCC implementations — keep them in lockstep.** The op
  bodies exist TWICE:
  - `src/three/occOps.js` (+ `src/three/csgUtils.js`) — ESM, used by
    **vitest/Node** (the only path the test suite exercises).
  - `electron/occ-bridge.cjs` — a CommonJS re-implementation that **the
    actual Electron app runs** (main process, via `main.cjs`'s `invokeOcc`
    handler). Its comments say "mirrors occOps.js".

  A change to CSG/transform/scale/extrude logic in `occOps.js`/`csgUtils.js`
  that is NOT also made in `occ-bridge.cjs` **passes every test but does
  nothing in the shipped app** — this cost five rounds of "still broken"
  before it was found. When you touch `buildBrushTransform`, `scaleLocal`,
  `booleanInputLocal`, `buildItemShapeLocal`, `performCsg`, `splitItem`,
  the export builder, or any op body: **edit BOTH files in the same commit**,
  and grep the bridge for the same landmine (`git grep -n "scaleShape\|t.scale\|buildBrushTransform" electron/occ-bridge.cjs`).
  `bridgeParity.test.js` (src/three/occ/**tests**) machine-checks the core
  ops by running BOTH implementations and diffing the geometry — extend it
  when adding an op — and `e2e/bridge-parity.spec.js` covers the real IPC
  path. Those catch result drift; a bridge-only crash or an op the suites
  don't cover still needs this rule + an Electron smoke check.
  A PLACEMENT measured through the store and recalc is measured on occOps
  unless the test imports `src/three/__tests__/bridgeShim.js` first, which
  points occClient at the bridge (`combinedAnchor.test.js`). Confirm a
  placement finding there before building on it: a "fillet 0.136 off the Pi
  3 lid" was once written up from vitest that the app never showed.
  The two must agree to the BIT, not to a tolerance: OCC's mesher picks
  other triangles for a body placed 3e-14 away. csgUtils rotated an
  extrude's centroid with THREE's quaternion `applyEuler` and the bridge by
  matrix, and 34 of 37 steps meshed differently; both now use csgUtils'
  `applyEulerXYZ`, and `recalcPathsAgree.test.js` compares the meshes.

## Native OCC addon (native/occ-addon)

- Built against OpenCASCADE 8.0.2 at `~/occ-8.0.2-arm64`. CMakeLists'
  `find_package` HINTS list that path first, falling back to `~/occ-8.0.1-arm64`,
  `~/occ-8.0-arm64` (8.0.0), then `~/occ-arm64` (7.9.0) and finally system
  Homebrew paths — the
  same source builds against any of them, so an un-upgraded machine keeps
  working. Bump `.github/actions/occ-mac/action.yml`, `release.yml` and the
  Containerfile's clone tag together with this path or they silently keep
  building the old version (the PR check now refuses an addon linked to
  another one).
- **A PR reads only its own GitHub caches and main's.** The PR check used to
  be the only workflow that built OCC, so every PR built it again (22-28
  minutes) and left a copy no other PR could use. `occ-cache.yml` builds it on
  main; both go through `.github/actions/occ-mac`, so their keys match.
- **Pin `-DCMAKE_OSX_ARCHITECTURES=arm64` when building OCC on macOS.** 8.0.1's
  CMake picks x86_64 by default on an arm64 Mac (it lays the build out under
  `mac64/clang/`), and the failure is quiet: the addon still LINKS -- ld only
  warns "ignoring file ... found architecture 'x86_64', required architecture
  'arm64'" -- and only blows up at require() time with `symbol not found in
flat namespace`. 8.0.0 defaulted to arm64, so an upgrade inherits the trap.
  Still pinned for 8.0.2 (its default was not re-measured).  Check with
  `lipo -archs ~/occ-8.0.2-arm64/lib/libTKernel.8.0.2.dylib`.
- **8.0.2's CMake prints an "OCCT license notice"**: for shared OCCT on Apple
  platforms, code signing and library validation may stop a user swapping in a
  modified OCCT, and "shared linking alone does not establish LGPL 2.1 section
  6 compliance".  It applies to the signed Mac app and the iPad app; how
  PurpleCAD meets section 6 there is the owner's call, not settled by a build.
- **Each op is written ONCE, against `src/occ_js.h`; N-API and JavaScriptCore
  are adapters.** The iPad has no Node, so the ops cannot take
  `Napi::CallbackInfo`: each is `Val Op(Js& js)` over a small engine interface
  (`js[0]`, `js.num(v, fallback)`, `js.f64(v)`, `js.makeObject()`...), and
  `napi_binding.cc` (Node/Electron) and `jsc_binding.cc` (iPad) implement that
  interface and register `occjs::Ops()`. The core is split by topic:
  `occ_kernel.cc` (shape store, cancel, tessellation), `occ_select.cc` (edge /
  face matching), `occ_names.cc` (persistent face and edge names),
  `occ_build.cc` (primitives, sweeps,
  transforms), `occ_modify.cc` (boolean, draft, shell, hole, thread),
  `occ_boolean_check.cc` (whether a boolean's volumes add up, and what is
  tried when they don't),
  `occ_bevel.cc` (chamfer/fillet), `occ_bevel_check.cc` (whether one left the
  body sound), `occ_face_end.cc` (a bevel exactly as
  wide as a face), `occ_block_bevel.cc` (a bevel that runs into something),
  `occ_bevel_past.cc` (a bevel with a hollow in its way),
  `occ_bevel_rounds.cc` (a round that ends where earlier ones meet),
  `occ_bevel_along.cc` (a round past a notch, hole or post),
  `occ_bevel_ledge.cc` (a round over a ledge narrower than it, of any outline),
  `occ_bevel_sets.cc` (one fillet of several radii),
  `occ_bevel_jog.cc` (a round past a step back in its wall),
  `occ_bevel_strip.cc` and `occ_bevel_thin.cc` (rounds either side of a face
  too narrow for both),
  `occ_bevel_through.cc` (one that takes a whole face beside its edge),
  `occ_corner_chamfer.cc` (a chamfer as wide as a rounded corner's radius), `occ_round.cc` (full round),
  `occ_wrap.cc` (exact wrapped emboss reliefs),
  `occ_pushpull.cc` (push/pull and Offset Faces), `occ_offset_prism.cc`
  (where Offset Faces is the push/pull prism), `occ_offset_cells.cc` (where
  it is put together from pieces), `occ_io.cc` (STEP, mesh
  sewing, the op table), with
  `occ_core.h` declaring what they share. A new op is a function in the right
  topic file, a declaration in `occ_core.h` and a row in `Ops()` -- never an
  adapter change, and never `napi.h` in a core file (the iPad build compiles
  them without Node). `jscBridge.test.js` (macOS only; the addon build makes
  `build/occ_jsc_host` there) runs the unchanged `occ-bridge.cjs` under both
  engines and requires identical results. Two things it found:
  `JSObjectGetTypedArrayBytesPtr` returns the BUFFER's start, not the view's,
  so a subarray needs its `byteOffset` added (its subarray case fails without
  it); and OCC's face order for some ops (shell) changes from RUN to run in
  one engine, counts unchanged, so meshes are compared as sorted triangle
  sets, exact coordinates and winding kept.
- **`npm run build` goes through `native/occ-addon/build.sh`, not bare
  cmake-js.** macOS 27 removed Rosetta, and this machine's Intel Homebrew
  (`/usr/local/bin/cmake`, `ninja`, `pkg-config`) sits first on PATH, so
  cmake-js died with `spawn Unknown system error -86` (EBADARCH) and
  `electron:start` failed at its first step. The script uses the first cmake
  whose `--version` runs, and passes `--prefer-make` when the PATH ninja
  cannot run (cmake-js picks ninja whenever one exists). An arm64
  `/opt/homebrew/bin/brew install cmake` is the durable fix for the machine.
- **The addon must compile under BOTH clang and gcc.** macOS dev builds with
  clang; the Linux e2e container and `dist:linux` build with gcc, and gcc is
  the stricter of the two. The trap already hit: gcc rejects copy-initialising
  a base handle from a factory's derived return value
  (`Handle(Geom2d_Curve) c = GCE2d_MakeSegment(...).Value();` →
  "conversion from 'handle<Geom2d_TrimmedCurve>' ... requested") while clang
  accepts it, so the short spelling builds green on macOS and breaks Linux
  only. Bind the derived handle to its own name first, then upcast. Verify a
  gcc build (`npm run e2e:image`) after touching the addon's C++.
- **Simplify's deviation is a certified BOUND -- never swap it for sampling.**
  meshoptimizer's own error is an estimate (about 3x over on a real part), and
  probing vertices, centroids and edge midpoints under-read too: 0.050 mm where
  brute force found 0.079 mm inside the triangles. `mesh_tools.cpp` bounds it
  instead (distance to one triangle is convex; seam-split and coplanar-quad
  candidates; halving across the longest edge down to a size bound), and where
  it strays it locks the nearest ORIGINAL vertex and re-runs -- tightening the
  whole request cost two thirds of the reduction, and locking whole triangles
  half of it. `simplifyMesh.test.js` checks the bound against brute force; keep
  that check. The bound runs on `std::thread`s: pure geometry on read-only
  arrays, no OCC state, so safe in the OCC worker (gcc links `Threads`).
- **OCC meshes the same shape differently on ARM and x86-64** -- same vertices,
  other diagonals (402 of 1,580 triangles on a filleted cylinder). A test that
  builds its input with `tessellate` can pass on a Mac and fail on every x86-64
  build, which looks like a compiler or floating-point difference and isn't:
  disabling FMA, and gcc on Linux ARM, both behaved like the Mac. When a mesh
  test differs by architecture, save both meshes and run each on one machine
  (`test-files/fillet-rim-*-mesh.json` and its test in
  `rebuildSurfaces.test.js`). The one it exposed: a triangle that fits two
  surfaces went to whichever region grew first, so a fillet took flat rim
  triangles from the plane beside it; `RecognizePass` (mesh_recognize.cpp) now moves a triangle
  onto a neighbour's surface it LIES on (within 1% of the tolerance) -- only
  "nearer" fragmented a freeform top from 36 leftover triangles to 122.
- **OCC hashes a shape by its ADDRESS** (`std::hash<TopoDS_Shape>`: the
  `TShape` pointer), so an algorithm that walks a map of shapes can return
  its result in an order set by where its input sits in memory. The shell
  did: one body shelled from fresh copies came back in a different face
  order almost every time, and a fillet on it follows the order (three
  meshes from four recalcs of the Pi 3 lid). `MakeShell` now sorts each
  shell's faces by centroid and area (`InFixedFaceOrder`, occ_modify.cc).
  To test an op, replay it on FRESH copies of one input (`shapeFromBrep` of
  the same text): repeating it on the same object is always repeatable and
  proves nothing. Booleans, fillets, chamfers, extrudes, push/pull (also of
  faces offset together), draft, full round, thread and tessellation were
  replayed and don't vary (`shell.test.js`,
  `docs/dependency-recalc-plan.md`).
- OCC 8.0.0 removed `TopTools_ListIteratorOfListOfShape.hxx`. Iterate
  `TopTools_ListOfShape` (an `NCollection_List`) with a range-based `for` loop
  instead of that iterator. If a future OCC bump reintroduces a similar
  removed-header break, prefer the range-based-for fix over re-adding the old
  header.
- `BooleanOp`'s union path (`occ_modify.cc`) sets `SetFuzzyValue(1e-5)` on the
  `BRepAlgoAPI_Fuse` and then runs `ShapeUpgrade_UnifySameDomain` on the
  result (falling back to the raw fuse if unification throws). This is
  required so independently-built abutting solids (e.g. multiple extruded
  prisms) don't leave hairline-gap seams / sliver coplanar faces that a later
  chamfer or fillet rejects with "geometry rejected the operation". Scoped to
  `union` only — `cut`/`intersection` are unaffected and must stay that way.
  Preserve both the fuzzy value and the unify step in any rewrite of this
  function. The unify goes through `UnifyWithinATurn`, which re-runs it with
  the edges kept between any faces it merged into a face going more than a
  full turn round a periodic surface: unified plainly, the medal's backing
  disc wall (open at the hook) and ring wall became one cylinder face from 0
  to 7.67 rad, and its rim wouldn't fillet (below). The bevels' unify retries
  use it too.
  **The unifier can also break a round face it leaves unmerged, and draw it
  right.** Half a part joined to its mirror image, a bore centred on the
  mirror plane, came back invalid with one half-cylinder's area negative (22
  of 28 simple cases; a Fusion chip holder measured 110.7 cm3 for 68.5).
  `UnifyWithinATurn` checks its round faces and keeps the edges of a broken
  one on a second go. Both goes work on COPIES: the unifier writes to the
  body it is given, so a second go on the same body stayed broken, and a
  bevel's retry spoiled the stored body (`filletPicks.test.js`).

- **Two flat faces a hair out of line make OCC's booleans wrong, silently.**
  Planes 1e-8 to 1e-5 rad apart (bodies read back from STEP, whose numbers
  are rounded) cross along a line in the middle of both faces, and OCC cuts
  along it instead of taking them as one. A bar laid along a plate's side
  that far out, 400 at random, where the right volume is known exactly: 59
  joins, 57 commons and 23 cuts wrong, all but a few BRepCheck-valid, and a
  larger fuzzy value cured none of the joins. The tell is a vertex
  tolerance grown to millimetres, or bodies that meet reported as not
  meeting. `BalancedBoolean` (occ_boolean_check.cc) looks for either, checks
  that what is cut away and what is left make up the body, and if not turns
  the tool so each of its flat faces lies in the plane it is within 1e-5 of
  (none of 1,600 bars wrong after), then tries looser fits (an arm's screw
  recess needed 1e-4). A result with neither tell is returned exactly as it
  was. Two traps on the way: OCC widens its INPUTS' tolerances, so a retry
  needs copies taken first, and `SetNonDestructive`, meant for that, gives
  other (worse) answers. "Shares nothing and is whole" also adds up, so it
  isn't believed where a face had to be lined up (`nearlyFlushBoolean.test.js`).
  **A join can leave a whole body out, and its volumes still add up.** A part
  drawn against a curved wall comes from Fusion with its own fit of the curve,
  0.1 to 4 um off the wall's, and OCC then took 17 of 600 such blocks to be
  inside the body they stood on: what they shared came out as the whole block,
  so nothing looked wrong. A body with no face of its own left in a join is
  looked for by a point well inside it (`LeftOut`), and the join tried again at
  looser fits, 1e-4 first: that takes the two walls for one. 1e-5 is the worst
  of them, since it is about the size of the gaps and makes slivers of them.
  Refused when none works, so the bodies stay apart.
  **Not kept: repairing a valid body's face that a boolean broke.** A slug
  tent's join left a leg it never touched with a wire crossing itself, and
  `ShapeFix_Face` cured it exactly; but over the 201 Fusion designs the same
  repair turned a holder that came out right into one 1.3% too big with half
  its fillet missing, and made no other design better.

- **A slow boolean's, loft's or push/pull's result is remembered under its
  inputs' exact shape**
  (`RememberedOr`, occ_kernel.cc).  Every op rebuilds its body from the whole
  recipe, so each later step ran the first slow boolean again: a Fusion
  speaker's import did one 7 s cut nine times in its first two minutes and
  hadn't finished after 18; it takes 124 s now.  The digest is of the shapes
  as written out (`BinTools`), never of ids or addresses, so an answer can't
  go stale, and a copy is kept and a copy handed back, because OCC widens
  tolerances in place.  A test that replays one of these over 0.1 s to see
  whether it varies has to call `clearAll` between runs, or it compares a
  result with itself.

## OCC cancellation (long-op abort) — how it works, what breaks it

A long OCC build is ONE synchronous native call. The worker thread hosting it
(`electron/occ-worker.cjs` → `occ-bridge.cjs` → the addon) is blocked and cannot
receive a "cancel" message. So cancel is **cooperative via shared memory**, and
this is the only shape that works — the two alternatives both failed hard:

- **Do NOT `worker.terminate()` mid-op.** worker_threads share the process
  address space; OCC keeps non-thread-safe globals (`g_shapes`, the shape store,
  BOP internals). Terminating a worker mid-build corrupts them and crashes with
  `libc++abi: terminating due to uncaught exception of type Napi::Error`.
- **Do NOT move the addon to an Electron `utilityProcess`.** It segfaults
  (`EXC_BAD_ACCESS`) loading the native addon in that context — the app quits
  instantly at startup. (Not fully root-caused; if you retry it, it needs live
  debugging of the addon load, not a blind reland.)

The working mechanism (keep all three pieces in lockstep):

1. **Shared flag.** `main.cjs` owns a one-int32 `SharedArrayBuffer`
   (`occCancelBuffer`), passes it to the worker via `workerData`, and flips
   element 0 to 1 in the `occ:cancel` IPC handler. The worker clears it to 0
   before each op (safe — the thread is free between ops). `occClient.cancelOcc`
   (renderer) triggers the IPC; the Viewport `cancelEpoch` effect and the
   `inputs.jsx` preview-supersede call it, each also `clearSolids()`.
2. **Native polls it.** `occ_kernel.cc` aliases the SAB as `g_cancelPtr`
   (`SetCancelBuffer`). `CancelIndicator : Message_ProgressIndicator` returns it
   from `UserBreak()`; `CancelRange()` hands a range rooted at that indicator
   into every heavy `.Build(...)` (boolean, chamfer, fillet, pushpull prism,
   loft, pipe, draft, cylinder) and the meshing (`BRepMesh_IncrementalMesh` via
   the `IMeshTools_Parameters` + range overload). OCC throws at the next
   checkpoint. For OUR OWN hot loops that aren't OCC algorithms (the
   per-triangle face-building loop in `MakeSolidFromMesh`), poll
   `CancelRequested()` directly every ~1024 iterations and throw.
3. **Soft backstop.** `occClient.runOp` still discards a result that lands after
   the cancel epoch changed — for an op that finished before the flag was seen.

**Landmines (each was a real, painful bug):**

- **`BRepBuilderAPI_Sewing` ignores `UserBreak`.** Threading a `Message_Progress-
Range` into `sew.Perform(range)` does NOT make sewing abortable. It was the
  emboss bottleneck. Do not assume passing a range makes a stage cancellable —
  only some algorithms honor it (booleans/meshing do; sewing does not).
- **`MakeSolidFromMesh` has TWO independent knobs — don't conflate them.**
  `(positions, indices, skipCaps, fastSew)`:
  - `skipCaps` — skip the tri/face REJECTION caps (`kMaxTris`/`kMaxFaces`, e.g.
    "too many curved faces"). Those caps guard an IMPORTED mesh from hanging a
    later boolean; they're wrong for export (no boolean) AND for the emboss
    stamp/body (a legitimately dense CURVED wrap that MUST be booleaned — unify
    can't merge curved faces, so at print resolution the count exceeds the cap).
  - `fastSew` — sew with `BRepBuilderAPI_Sewing` cutting OFF and skip the coplanar
    `UnifySameDomain` pass. Near-instant, but the un-cut per-triangle shell won't
    unify and its faces don't share edges — fine when the solid is only
    tessellated/written (EXPORT), fatal when it's booleaned (no unify ⇒ face count
    ~= triangle count ⇒ slow/rejected). Cutting-off also returns nothing for some
    hard meshes, so the `fastSew` branch has a full-sew fallback.
  - So: **import** = `(false,false)` cutting+unify+caps; **export** = `(true,true)`
    fast, no caps; **emboss faceted body** = `(true,false)` cutting+unify, no caps
    (a clean OCC tessellation — cutting is safe); **JIT input-fallback sew**
    (`solidFromMesh` op — the orchestrator sewing an upstream step's baked mesh
    as a downstream op's input) = `(true,false)` for the same reason — with caps
    ON a dense emboss relief was rejected and the throw escaped the recalc
    (stuck regen dialog; the sew is now also try/caught → recipe-rebuild
    fallback, `recalcSewInput.test.js`). The **conform emboss STAMP** is
    the exception: `(true,true)` — cutting-ON _hangs_ resolving the wrapped
    prism's near-touching bent triangles, so it sews cutting-OFF and relies on
    per-shell `OrientClosedSolid` + `ShapeFix_Shell` (in `MakeSolidFromMesh`) to
    fix face orientation instead. Keep cutting ON for any OTHER booleaned solid.
- **Conform emboss on a CLOSED wall must WRAP, not clamp, at the curve seam.**
  `buildDevelopableConformMesh#sampleAt` wraps the arc-length parameter modulo
  the closed loop (closure detected by the small first↔last gap; open S-curve
  walls still clamp). Clamping squashed seam-adjacent text into degenerate
  self-intersecting slivers — missing/garbled letters AND minutes-long booleans,
  triggered by wherever the user happened to click (`embossRingWrap.test.js`
  drives the real repro scene through the op).
- **Conform emboss embosses the EXACT body first.** It used to boolean the
  stamp against a MESHED copy of the body (analytic sphere + faceted stamp
  once silently dropped the sphere for text turned 90/270 degrees), so every
  embossed body was hundreds of flat faces after any recalculation. Now it
  tries the exact body and keeps the result only when its volume is one the
  two solids can make (`embossVolumeHolds`, native `shapeVolume`); otherwise
  the meshed copy, as before. All eight emboss test documents and the rotated
  sphere took the exact path, measured. The lettering stays sewn triangles,
  so the outline skips shallow edges between sewn triangles
  (`SewnTrianglesMeetFlat`).
- **A conform relief on a wall of lines and arcs is built EXACTLY**
  (`makeWrappedRelief`, occ_wrap.cc, from `embossWrap.js`'s recipe): the
  wall's cross-section fitted as lines and arcs (`wallPieces`, to 0.1 um), the
  profile's loops carried with their exact curves into wall coordinates, the
  top and bottom on the wall's offset cylinders or planes, the sides flat or
  ruled. Sewn from the wrapped mesh, every relief face was a triangle, and a
  Fusion push/pull of the pocket a relief leaves found nothing to move. The
  mesh wrap stays the fallback (a spline wall, a profile across a corner).
  Two traps on the way: the face-set slicer (`slicedProfile`) kept the points
  where its cut crossed facet DIAGONALS, which lie on chords inside the
  circle, so no arc fitted -- it keeps only vertices and edges up the wall
  now; and a closed cut gave its first point (also its last) one side's
  normal each, a facet's turn apart, which read as a crease. Check a relief's
  volume with ADAPTIVE integration: by default OCC read a slot's ruled ends
  0.19% off.
- **Conform emboss: the stamp mesh MUST be consistently wound.**
  `prismFromLoops` (`embossTessellate.js`) can emit mixed-handedness triangles for
  holed glyphs (O/A/e); sewn, that's a watertight but inconsistently-oriented
  solid → reversed render normals that OCC's global `OrientClosedSolid` can't fix
  per-face. `orientWindingConsistent` flood-fills a consistent winding at the
  source (regression test in `embossTessellate.test.js`); keep it. A CLEAN stamp
  boolean is ~3s (measured; a clean 12k-face fuse is <1s) — conform emboss is NOT
  inherently O(faces²). If it goes slow, the mesh is DIRTY (self-intersecting /
  non-watertight), not "too many faces": check the boolean's inputs are watertight
  rather than reaching for the `kMaxFaces` cap. (History: a coarsening experiment
  once made this look like an 88s O(faces²) wall — it wasn't; see the
  `conform-emboss-rework` memory.)
- **OCC kernel faults are converted to exceptions — keep `OSD::SetSignal`.**
  `occjs::Init` (`occ_kernel.cc`) calls `OSD::SetSignal(Standard_False)`: hardware faults
  inside OCC algorithms (ChFi3d's chamfer builder NULL-derefs on degenerate
  stripes — observed via `PerformSetOfSurf` after a resolution switch) become
  catchable `Standard_Failure` instead of a SIGSEGV that kills the whole app
  (the addon shares the process via worker_thread). Removing it re-opens
  app-death on any kernel fragility. The faulted op fails like rejected
  geometry; the step settles as `regenFailed`.
  **That was only half true, and the other half crashed the app.** On Unix
  OCCT is built with `OCC_CONVERT_SIGNALS`: a fault jumps to the nearest
  `OCC_CATCH_SIGNALS` handler, and with NONE in scope OCC prints "*** Abort
  *** an exception was raised, but no catch was found" and EXITS. OCC's own
  algorithms carry handlers (hence the ChFi3d case above); our code calling
  OCC did not. Cancelling a recalc mid-emboss killed the app on macOS and
  Linux alike: a cancelled `BooleanOp` stored the EMPTY shape and returned
  its id, and meshing it NULL-dereferenced in the edge pass. Now the op table
  runs every op under `OCC_CATCH_SIGNALS` (`occ_io.cc#Guarded`, with
  `OCC_CONVERT_SIGNALS` defined for the core in CMakeLists), a cancelled or
  empty boolean returns 0, and an empty shape meshes to nothing
  (`cancelSafety.test.js`). Keep all three; check a new op's empty results.
- **`BRepAlgoAPI_Defeaturing` (Delete Face) reports a face it can't remove
  only as a WARNING and returns the body UNCHANGED as success.** `DeleteFaces`
  (occ_modify.cc) refuses on any warning; without that, a delete that did
  nothing passed as done. It also refuses a flat triangle lying in its
  neighbour's plane, which Fusion deletes as a no-op (Yoghurt Top's body keeps
  the mesh's volume to 1.8e-8), so such groups are dropped from the pick first
  (`WithoutFlatGroups`). On a sewn mesh the coplanar merge would make a
  one-triangle pick name the whole merged face: the triangles a delete removes
  are kept apart at the sew (`makeSolidFromMesh`'s fifth argument,
  `keepApart`; a mesh body's `keepTriangles`), and an op that sews such a body
  must not take a cached input sewn without them (`deleteFacesItem`).
- **`BRepAlgoAPI_Fuse`'s two-shape constructor silently DROPS a COMPOUND tool.**
  A multi-letter emboss stamp is a compound (one sewn solid per letter); fusing it
  the two-argument way returns just the body — "missing letters", no error.
  `BooleanOp` explodes compound args/tools into a `TopTools_ListOfShape` and uses
  `SetArguments`/`SetTools` for all three ops. Don't revert to the two-shape ctor.
- **`BRepAlgoAPI_Fuse` can lose a body and say nothing.** An arm cuff joined
  to the cylinder that had cut it came back EMPTY, with no error or warning,
  at every fuzzy value and glue setting tried, and the next body of the join
  was then the whole result. A body turned inside out takes the other one with
  it. A union is never smaller than one of the bodies in it, so `BooleanOp`
  returns 0 when it comes out so (`LostABody`, occ_modify.cc;
  `multiToolCut.test.js`). A body that isn't closed has no volume to compare:
  joins with an open mesh go ahead with a warning, and the first version of
  the check refused them. Why the cuff's fuse is empty isn't found.
  The Pi 3 case's is: Extrude 18 meets Base only along the four edges of its
  rim, so four faces share each of those edges, and OCC can't sew the outer
  faces back into a solid (`BOPAlgo_CellsBuilder` splits the bodies rightly
  and fails at the same step). Every fuzzy value, order, glue setting and a
  cut from the outside came back empty too. The app used up all three bodies
  and kept the empty one; `extrude-to.spec.js` passed on that, since it only
  read the recipe.
- **A union is a COMPOUND, and an offset of a compound is not a solid.**
  `BooleanOp`'s union returns a compound even when it holds one solid (every
  extrudeUnion body). `BRepOffsetAPI_MakeOffsetShape` on that compound returns
  a bare SHELL, so `MakeShell`'s cut of the inner void failed and every wall
  thickness was refused as "too large" -- 0.2 mm on a 10 mm lid. `MakeShell`
  now hollows each solid on its own (`shell.test.js`). Any new op that hands a
  body to an OCC algorithm expecting a solid should unwrap it the same way.
  Offset Faces had the same trap with TWO solids: a cut that splits a body
  leaves both lumps in it when nothing names them apart (a Fusion tape
  dispenser's sliver), and BRepOffset refuses shells that aren't connected
  (`BRepOffset_NotConnectedShell`, reported as "could not be offset
  together"). Each solid holding a picked face is offset on its own
  (`OffsetSolid`) and the rest kept as they are.
- **Offset Faces on a body with a hole through it came back a SHELL.**
  `BRepOffset_MakeOffset` (skin) returns a closed shell and no solid for such
  a body, and `PushPullFaces` stored whatever it got: it drew and measured
  right, passes `BRepCheck_Analyzer`, and the next boolean refused it
  (`BOPAlgo_AlertBOPNotAllowed`, a shell against a solid) -- so the failure
  surfaced as a LATER join "producing nothing". A Fusion lid broke at its
  first 0.2 mm side offset and every step on it after. The offset now makes
  a solid of a closed shell, refuses an invalid one, and takes the push/pull
  prism instead whenever every unmoved neighbour of every moved face is a
  plane square to it or a cylinder along its normal (`PrismMatchesOffset`):
  the same solid, sturdier (pocket ceilings pulled flush with a base's bottom
  came back invalid from the offset) and unified, so the filled bottom is one
  face as in Fusion (`pushPull.test.js`). To check an op's result is usable,
  fuse it with a box far away: a volume or a closed mesh proves nothing.
  **The refusal must not count a tolerance shortfall as a break.** BRepOffset
  rebuilds every face, not only the moved ones, and on a Fusion label cog's
  spline sides left two vertices 0.84 and 0.11 um further from their edges
  than their tolerances: BRepCheck failed, and an offset that matched
  Fusion's volume to 2e-7 was refused. `WithTolerancesMended` widens the
  tolerances to the gaps (`BRepLib::UpdateTolerances`, on a copy) and checks
  again; a missing edge stays invalid, and a mend wider than 10 um is still
  refused, since the corner tab's 0.028 gap below was a real defect.
  (Measure an OCC result's validity BEFORE fusing it with anything: a
  boolean widens its arguments' tolerances in place, and a probe that fused
  first read this solid as valid.)
  **BRepOffset can also hand back a solid that passes BRepCheck and is
  wrong.** A lid's corner tab, its two legs pushed in 0.2 mm under a
  45-degree side, came back with the edge between that side and the ceiling
  beside the tab missing, the 0.028 gap covered by a vertex tolerance of
  0.0212 (1.5e-7 before): it measured MORE volume after the push, and every
  later step on the lid carried the error. Pushing in, a neighbour that leans
  over the face (an outside edge sharper than square, `BRepOffset_Analyse`)
  and two moving faces meeting square at an outside edge both keep the
  prism, which is exact there; pulling out, two meeting at an inside edge.
  A face's vertex tolerance growing by orders of magnitude is the tell, but
  no synthetic case reproduces the pass-BRepCheck version (all came back
  invalid), so nothing checks for it yet.
  **Such a solid passes BRepCheck only until its geometry is next copied.**
  A Ryobi bit adapter's cross-shaped keyway, its 12 walls offset 0.1 mm
  wider, came back with a 0.1 mm step missing at each of the 8 wall tops
  where the bore above an arm meets the bore beside it, covered by a 52 um
  vertex tolerance. Valid in memory; invalid after the recalc re-centred it
  (`BRepBuilderAPI_Transform` with copy -- the same move without copy stayed
  valid) or after a BREP round trip, so the step REFUSED was the next one,
  the bore's own offset. (An earlier commit blamed the prism path's
  unchecked unify fallback for this; wrong -- that offset never took the
  prism path.) The bore runs across the walls, not along them, which kept
  them off the prism. `PrismMatchesOffset` now takes two more cases and
  records a column for each, cut away pushing in and fused on pulling out:
  two moving faces meeting at an edge the prism leaves open (inside when
  pushed, outside when pulled) get a d x d column along it; and a neighbour
  beside a straight edge that leans AWAY from a pushed face (cosine at most
  0.9) gets a thin column beyond the edge, deep enough to take the lip a
  plain prism would leave. A column's ends must be clear of other moving
  faces and of anything behind its end planes. On the adapter this matched
  BRepOffset's volume to the last digit with every tolerance at 1e-7. The
  bore is then one face all the way round, which BRepOffset can't offset at
  all ("could not be offset together"); pushed in, a full-turn cylinder is
  cut away as a ring (`RingMatchingOffset`) and checked by volume against
  the band it should take. `pushPull.test.js` checks both against the block
  cut that much wider.
  **Offset Faces carries a chamfer along with the face it bevels, as Fusion
  does.** A chess board base's countersinks, its bottom offset 1 mm down,
  came out in Fusion 1 mm lower and no wider, the bores run on down to meet
  them; extended as cones, as BRepOffset does and as a first fix here did,
  the base was 0.068 cm3 short (found by diffing against the probe's STEP:
  the two missing pieces were 0.97-wide rings at the countersinks). A cone
  from a circular loop of the face down to a coaxial cylinder
  (`ChamferAroundCircle`) is filled back to its corner, swept and cut again
  (`OffsetColumn`). The circle can be several arcs, wherever the faces'
  seams fall: a bore turned over met its cone in two.
  A peg standing in a hole of the face, its foot chamfered, goes the same
  way with the cone on the OUTSIDE (`RoundChamfer::above`): Fusion keeps the
  chamfer whole and shortens the plain peg above it (a tape dispenser's
  hinge peg), where BRepOffset broke two faces elsewhere on the body.
  **The unifier rewrites the shape it is given.** The offset's unify was
  refused as invalid and the raw result kept -- which the failed unify had
  already broken: invalid, meshing 0.02 cm3 too big. Every unify try now
  runs on a `BRepBuilderAPI_Copy`. Merging a bore's three pieces gave an
  invalid solid for a mirrored bore and a face 2 rad past a full turn for
  another (BRepCheck passes it, the mesher draws it wrong), so the offset
  checks the turn itself and otherwise keeps cylinder and cone seams.
  `UnifyWithinATurn` re-unifies a body its first pass has rewritten, and on
  that bore returned a broken solid; it is not used there.
  **A pocket's floor on a curved wall is thickened, not offset.** An exact
  emboss (occ_wrap.cc) leaves pockets whose floor is a cylinder and whose
  round ends are RULED B-splines; BRepOffset has to extend those itself, and
  on the Pac-Man tape dispenser refused them ("could not be offset
  together"). When every neighbour of every moved face is square to it and
  runs straight on along its normals (a plane, a cylinder or extrusion along
  it, a ruled B-spline whose rulings do), `FaceSweeps` thickens each face by
  the distance (`MakeThickSolidBySimple`; it can come back inside out, so
  reverse a negative volume before classifying) and cuts or fuses them all
  in one boolean, kept only when the volume moved is the sweeps' own.
  **The prism path also follows round and sloping walls** (`runsAlong`,
  `BandUnderCylinder`, occ_offset_prism.cc), because BRepOffset refuses a
  body for as little as an undercut channel that ends part way along the
  face. A wall leaning away gets a column as wide as it runs, one sloping in
  leaves a wedge standing, a cylinder (a part of one too) is cut as a band,
  and pieces of one face that a seam divides move together
  (`AddSeamPieces`): a groove cut by a rod whose seam ran down it moved by
  half its width and passed for done. A flat slope that could be the face's
  chamfer is left to BRepOffset (`CouldBeChamfer`), since Fusion carries a
  chamfer along. Write a test for this path on a body BRepOffset REFUSES:
  the first six written all passed on the old addon too, because it offsets a
  plain body happily.
  **BRepOffset can also lose the body and call it done.** One flat face of a
  Rock Speaker's back pushed 0.2 mm came back as a closed shell of TWO faces,
  inside out, for a body of 1,437 (320 cm3 into -0.05), the same at every
  distance; a face pushed out through the far side came back as an empty
  shape with a valid id. `StoreMoved` (occ_pushpull.cc) refuses a result
  whose volume isn't of the body's own sign, so an import falls back to
  Fusion's bodies. It was first read as a sealed cavity's shell taken in
  place of the outer one; counting the shells and faces showed there is only
  the one, so there is nothing to put back together.
  **It can lose just the face, too: asked to widen or narrow a half-round
  groove, it filled the groove in** and returned a sound solid. So an offset
  whose volume isn't within 5% of area times distance is worked out a second
  way, and one more than five times out (or the wrong way) is refused if that
  can't be done; the most a right one strayed over 182 captured Fusion
  offsets was 3.6 times.
  **The second way is `OffsetByCells` (occ_offset_cells.cc), also used when
  BRepOffset refuses.** The space round the faces is cut up by the faces' own
  surfaces, those surfaces moved, and the neighbours' surfaces run on; the
  pieces reached from the faces without crossing the last two are what the
  offset takes. Forced on every captured offset it could do, it agreed with
  the usual way on 109 of 110, and on the other it was nearer Fusion. It
  refuses rather than guess: beside a cone or a slope that may be a chamfer
  and beside a fillet (Fusion carries all of them along), when a piece
  reaches a face that isn't beside the moving ones, when one face's end
  position cuts through what another sweeps (a sliver stayed behind), and
  when the moving face is itself a spline (a thread's flank took half a
  minute and never came out). Each refusal has a test in
  `offsetPieces.test.js` that fails with that check off, the last one
  excepted.
  A NEIGHBOUR may be a spline: `RunOn` carries it on along its tangents. A
  piece may reach another face by up to 1% of the moving faces' area, which
  is clipping it at a corner; Fusion's volumes agree at 0.04% and 0.3%, and
  at 17% (a harness box) Fusion took only what the face itself sweeps.
  **Never check an amount moved as the difference of two whole volumes
  alone.** On a speaker's back that difference read 0.3% short of pieces that
  were right to 1e-5, and the answer was thrown away; `LostWithin` measures
  again inside a box round the pieces. No synthetic body found so far needs
  it (the errors mostly cancel); four captured Fusion offsets do.
- **`MakeChamfer` / `MakeFillet` can say `IsDone()` and hand back a broken
  solid.** A bevel wider than the material it runs along -- 1 mm off both
  sides of a cog's 1.4 mm tooth tips, 0.6 mm off both rims of a 1.0 mm wall --
  comes back with overlapping faces and an open surface, drawn as triangles
  spanning the air. `ChamferShape` / `FilletShape` now run
  `BRepCheck_Analyzer` on every attempt (`RequireValidBevel`) and throw
  `InvalidBevel`, which skips the unify / face-rim retries: those fix slivers,
  not an oversize distance, and on an 860-edge rim each one is another full
  bevel (the refusal took 48 s with them, 12 s without). A test that only
  checked "some triangles came back" passed on the broken result
  (`hollowChamferRepro`); check the mesh is closed -- every welded edge shared
  by exactly two triangles -- as `cogBevel.test.js` does.
  **A fillet can fail walking along an edge of a periodic face wider than a
  full turn.** A union that merges two coaxial walls (a Fusion medal's rim:
  ring wall plus backing disc) left one cylindrical face spanning 0 to 7.67
  rad, and MakeFillet reported WalkingFailure on its rim edge at any radius.
  **This used to say a retry on a copy split by `ShapeDivideClosed` "fixed
  the medal". It never did.** That face isn't closed (it's open at the hook),
  so the split changed nothing that mattered; the retry "worked" because the
  rim edge failed to RE-MATCH on the copy and was silently left out, and the
  medal's rim came out sharp while the tests (which only checked
  that the step was built, and another body's volume) passed. Fixed at the
  source: the union keeps such faces apart (`UnifyWithinATurn`, above). The
  last retry now cuts faces of revolution into quarter turns
  (`ShapeDivideAngle`), which does cure the walk on such a face, and every
  retry is handed the picked edges as the copy changed them (the unify's
  history, the split's reshape record) instead of re-matching their stored
  points; `RequireAllPicked` refuses a retry that bevels less edge than the
  first try picked, so a partial bevel can't pass as the whole one again.
  The picker had its own share: it told edges apart by their END VERTICES
  (`EdgeKey`), so of two edges between the same pair of vertices -- the
  medal's hook hole, bounded by two arcs; a D's arc and chord -- the second
  was dropped as a "duplicate", and the hole's fillet had to stop at two
  corners. The key now includes the edge's middle, and when several edges
  END at a pick's two points the one whose middle fits it is taken -- only
  then: an edge the points merely lie on is taken along with every other, as
  before, because a one-point pick on a vase's rim where the bore's seam ends
  lies on both, and keeping the "better fitting" seam alone failed the bevel
  (`filletPicks.test.js`). What OCC still can't do: join two fillets where
  they meet over an INSIDE corner (the medal's hook legs and hole corners).
  It builds each alone, and in one build the rim and the hook outline do
  join, but the hole's two arcs never; the Fusion import then keeps every
  chain of edges OCC will build and names the rest in its alert
  (`partialBevel`).
  BRepCheck is not enough on its own: at 0.4 mm the cog passes it yet its top
  face meshes with a patch missing on every tooth (240 open edges, identical
  at every mesher setting tried), and the stricter `BRepAlgoAPI_Check` flags
  GOOD results too, so it can't discriminate. Each attempt therefore also
  meshes its result (`OpenEdgeCount`) and refuses one with OPEN edges -- an
  edge used by three triangles is tolerated, because a good embossed ring
  chamfer has one (a degenerate sliver) and draws fine.
  Both checks are made AGAINST THE USER'S BODY (`BevelBrokeBody`), not an
  ideal: an imported mesh can arrive failing BRepCheck with a few open edges
  already (MultiSystem2's base: 3, from a Split's degenerate triangles), and
  the absolute check refused every chamfer on it, at any size. A bevel is
  refused when it opens MORE edges than its source had, or makes a valid body
  invalid -- and never judged against the merged retry copy, since merging
  itself can open the mesh (3 to 7 there). Selection is the other trap: the
  endpoint match's "points on the curve" fallback took any edge within 0.5 mm
  of both ends of a picked segment, which on a mesh body picks up seams
  between coplanar triangles (unbevellable) and hole-wall seams; it is 1e-3
  now (`holeRimChamfer.test.js`). **That 1e-3 was the END-POINT match only.**
  The on-curve fallback (`EdgeMatchesEndpoints`, points within 0.05 of the
  edge's curve) stayed at 0.05, and a Fusion edge comes across as its START
  and MIDDLE, so no end matches and the fallback decides: on a tape
  dispenser's relief, 0.375 mm tall, the fillet took the top edge AND the
  foot edge below it. Where some edge's curve passes within 1e-3 of both
  points (`CurveGap`), only those are taken now (`filletPicks.test.js`).
  Still unsolved there: the upper half of each
  boss-hole rim, whose "flat" top faces are 1-7 um out of plane -- a loose
  merge lets the chamfer run but leaves faces the mesher can't close (79 open
  edges), so it was not kept. Nor was FLATTENING the mesh before sewing
  (snapping runs of triangles within 10 um / 0.6 deg onto a fitted plane,
  vertices shared by runs to their least-squares point): the base then sewed
  closed with merged faces, but the upper arc still failed, bevels that
  worked before (the left hole's rim; a chamfer on a sewn emboss result,
  `recalcSewInput.test.js`) stopped working, and moving vertices up to 20 um
  folded sliver triangles until a fold-back guard was added. The upper arc
  alone fails on a CLEAN all-OCC stepped block too ("doesn't fit") while the
  whole rim works there: a bevel along an arc that ends against a step wall
  is an OCC limit, not only STL noise.
  The live preview must SAY when a bevel fails -- on the shared tool error
  line (`toolError` / `ToolErrorLine`, as emboss and draft do), in one short
  sentence: it used to swallow the error and keep its last good preview, so a
  too-big distance on the cog meant 30 s of nothing and a 4 s toast. The status
  line hides while a tool error shows -- it sits in the same place and covered
  the error's second line.
- **A valid solid with the right volume can still be broken for the next
  op, and a tolerance is where it hides.** Three ways, all found because a
  later step failed on a bevel that had passed every check:
  1. `UnifySameDomain` merges two cones in one line (a cone foot and the
     chamfer that carries it on up a shaft) into a face whose rim lies 0.83 mm
     off, under a tolerance as wide.  BRepCheck and the exact volume pass; it
     draws 0.6% light and the next boolean goes wrong.  Two cones joined by
     hand did the same.  Whether it happens hangs on the last digit (0.9 is
     fine, 0.815 + 0.085 isn't).  `UnifyWithinATurn` now keeps such faces
     apart, going by the vertex tolerance (`Loosest`).
  2. A chamfer can leave two corners on one spot and an edge of no length
     between them.  A Fusion fan duct's fused with a box far away and was cut
     in two, then lost every face to a body touching that corner.
     `WithoutPointEdges` closes them up.  A far-away fuse proves little: test a
     bevel with small boxes AT its edges, a fresh copy of the body each time
     (a boolean widens its arguments' tolerances).
  3. A body already invalid somewhere let any invalid bevel through, since the
     check only asked that a valid one stay valid.  It counts invalid FACES
     now.  And don't measure such a body's volume whole: with a hole in its
     surface it depends on where it is measured from.
- **A chamfer that comes back closed but invalid is repaired, as a fillet
  is** (`RepairedBevel`).  A chamfer as wide as a rib that runs into a flush
  flange was refused for want of it; repaired, it is exact.  The repaired copy
  has no face names.
- **An edge on the line between two faces of one plane comes out of MakeFillet
  and MakeChamfer as a broken solid, at any size** (a block skimmed in two
  passes, a pocket cut along the line).  It is an invalid RESULT, not a
  failure, so the retry on the merged copy was skipped; it runs now whenever
  merging leaves fewer faces.
- **A bevel's boolean can leave a piece standing and report success.** A tab
  0.1% lower than its two rounds came back with one edge sharp.
  `BevelThroughFace` checks a point inside every piece now.  And a cut of two
  near-identical bodies can return the first one whole; `BevelApart` tries
  again inside a box round the edges.
- **Tried and dropped, for the bevels OCC refuses.** All of a fillet's radii in
  one MakeFillet: agrees where the steps in turn build, and gains two of
  fourteen, one of them 10% off Fusion.  The same picks in another order: OCC
  can get round a chain from one edge and not another, but one of the two it
  built was wrong (exact and meshed volumes 4% apart, booleans inconsistent)
  and passed every check.
- **One Fusion fillet can bevel several bodies, and their bounds can
  overlap** (`bevelSets.js#bevelParts`): a pick inside several goes to the
  body whose surface it touches.  A pick inside none goes to the first body on its
  own: it used to send all the others there with it, and a chess piece stayed
  sharp without a word.  Given to the first body instead, a keyboard
  case's left half stayed sharp and nothing said so, because the volume check
  after each step skips a body that still carries names Fusion didn't measure
  there; `check.js` now learns when those lumps have been joined in.
- **A full round (`FullRoundFaces`, occ_round.cc) is a cut and a fuse, never
  one cut -- and never offset a placed edge as it is.** One sweep of a box
  with the round bitten out leaves the round tangent to both side walls; on a
  ring OCC's cut then left the inner (concave) wall's corner standing -- 11.8
  of 21.6 mm3 removed, a VALID solid, no warning. A box down to the axis cut
  away and the half-round fused back touch only along edges, and come out
  exact. And `BRepOffsetAPI_MakeOffset` reads an edge's curve without the
  edge's location: on an extrude's top it offset the right circle a whole
  wall height away, so the rail is rebuilt with its placement baked in first.
  A top that isn't flat (the coaster holder's dips into slots) is LOFTED
  through sections built square to the strip at each station
  (`FullRoundLoft`, occ_round.cc): sweeping along it twisted the profile (an
  invalid cutter 58% too big, a cut that never finished) and the
  auxiliary-spine sweep failed ("No geometry"). The loft is RULED: a smooth
  one wiggled between close sections until it crossed itself (BRepCheck
  passed it; only `BRepAlgoAPI_Check` saw it) and failed when they were
  spread out. And measure its results with an adaptive volume
  (`shapeVolume(id, eps)`): the default integration read a ruled result
  0.5 mm3 off a fine mesh, which looked like a construction error for an hour.
- **A chamfer or fillet exactly as wide as a flat face beside its edge takes
  that face whole, and OCC refuses it** -- MakeChamfer and MakeFillet have to
  leave some of every face. Fusion does it routinely: the Glow Worm holder
  chamfers its 5 mm overhang lips by 5 mm (wall to lip edge, so they print
  without support) and rounds its 4 mm base plate by 4 mm. When both refuse,
  `BevelThroughFace` (occ_bevel_through.cc) builds the piece itself -- the triangle,
  or the square less a quarter disc, between the edge, the taken face's far
  edge and the line `d` across the other face -- and fuses it on at an inside
  corner or cuts it away at an outside one. Each edge's piece runs its whole
  length, so rounds meeting at a sharp corner come out mitred, as Fusion's
  do (`bevelThroughFace.test.js` checks the corner's volume to 1e-6).
  Straight edges between flat faces, where a fillet's taken face must end
  square to the edge, and ARCS between a flat face square to their axis and
  the cylinder round it (`ArcPiece`: the section turned through the arc, ends
  square to it -- a wire guide chamfers a 1 mm groove's mouth by 1 mm);
  anything else goes to `BevelToFaceEnd`, below. An arc takes an angle or two
  distances too. Tell an arc's inside corner from an outside
  one by a point INSIDE the piece: a ring's centre of mass is on its axis,
  outside the ring, so the first try cut away a piece it should have fused
  (it added 0). A chamfer at an angle goes the same way on straight edges,
  `d` on its distance face and the corner triangle's third side on the
  other: a TV signal generator's surround takes its 1.5 mm underside whole at
  30 degrees.
- **A way past a refused bevel costs the user its time whenever the bevel is
  just too big**, which is nearly always. The ways past a refusal each build
  the bevel again, and together they took a cog's too-big chamfer from 13 s to
  53 s before anyone was told. Past `kMostRebuilt` (100) picked edges only the
  cheap ones run, and a chamfer finds its picked edges once per body
  (`pickedOn`): on a densely embossed ring that search alone takes 5 s. Time a
  refusal as well as a success when adding another way (`cogBevel.test.js`).
- **A chamfer at least as wide as a rounded corner's radius is built from its
  pieces** (`ChamferPastCorners`, occ_corner_chamfer.cc, on `BevelOnBlock`'s
  block). MakeChamfer turns the corner with a cone that must still have width
  on the face: at the radius it refuses, and past it hands back a broken solid
  as done, so this is tried before it. Fillets were never affected. A wedge
  goes under each straight side and a sector under each arc, no further in
  than the arc's axis, so past the cone's point the sides meet in a mitre. A
  sharp corner pointing into the face gets what the two wedges, run on, have
  in common. It fills inside corners too (a pocket's floor), for chamfers only,
  and is refused there when a post or a hole in the floor is within its reach.
  MakeChamfer takes tangent edges along by itself, so one pick on a rounded rim
  is the whole rim; anything that builds a chamfer from the picks has to add
  them (`WithSmoothNeighbours`). `chamferPastCorner.test.js` holds every case
  to a worked-out volume. Not checked against Fusion: no refused Fusion chamfer
  has this shape.
- **A bevel that runs into something -- a hole nearer its edge than the
  distance, a side shorter than it -- is made on a clean block**
  (`BevelOnBlock`, occ_block_bevel.cc): the picked loop of the flat face
  extruded, bevelled there, and the difference cut from the body, limited to
  what lies under the face. Fusion trims it the same way (a project box's
  3 mm rim over a thinner wall, a joystick adapter's 1.2 mm past 1 mm sides,
  both to under 1e-4 cm3), so a chamfer wider than the face beside it is
  built now, where it used to be refused. It is tried after
  `BevelThroughFace` and before `BevelToFaceEnd`. What it took to trust it,
  each found by running it against MakeChamfer / MakeFillet at a size those
  take, or against Fusion:
  - The cut must be CHECKED. Given four pieces at once OCC left one of them
    standing, and of others it cut nothing or emptied the body, all without a
    word. One piece at a time, each has to take its own volume (less only
    where the side really is shorter), then once more with a fuzzy 1e-5.
  - The bevelled block's tolerances are tightened first (`LimitTolerance`,
    then `UpdateTolerances`, on a copy). OCC leaves a bevel's corners 1 um
    loose, and a cut then takes a corner that near for the same point: a
    chamfer stopping 0.4 um short of a side's far edge came back valid, 0.07%
    heavy, its exact and meshed volumes 0.5 mm3 apart, and the next offset
    was refused. A 0.2% check let it through; it is 0.02% now. Comparing
    those two volumes is a good test of any built solid.
  - Each loop gets its own block. Two holes' chamfers running into each other
    on one block came back valid and wrong.
  - Refused where the bevel ENDS at anything but a square, plain corner: at a
    step rising out of the face OCC's own bevel runs on past it (13% more on
    one), and at a 2 degree tip Fusion's does (2% more).
  - Nothing may stand in front of the wall anywhere down to the full depth:
    sampled to 7/8 of it, a base 0.94 of the way down was cut into.
  - Rims of two faces that meet at a corner are refused: neither block has
    that corner. That and leaning walls are most of what is still refused.
- **Where that can't be done either, nor chain by chain (below), the bevel is
  built 1e-4
  smaller and finished off** (`BevelToFaceEnd`, occ_face_end.cc): a chain of
  edges with only one narrow face beside it, say. The near-size bevel leaves
  strips of the faces it should have taken. The strips are closed by
  `BRepAlgoAPI_Defeaturing`, and the bevel is 1e-4 of its size out. A strip
  must never be left in: a later step trips over a face 0.1 um wide. Two
  limits, both measured on the Fusion designs. Closing is tried only between
  flat and round faces: among splines it ran for over ten minutes on one light
  box and 75 s on a surfboard, both refused in under 2 s before. And only
  1e-4 is tried: 1e-3 built two more, but 0.2% light, which would put their
  faces out of reach of a later step's pick (`onFace`, 1 um).
- **Picks OCC won't bevel together are bevelled chain by chain**, a chain
  being picks that touch end to end: first in turn, each on the result of the
  last (`BevelInTurn`, occ_face_end.cc, before `BevelToFaceEnd`), which makes
  two rounds of half a wall's thickness exactly; then, as the last resort,
  each on the body as it was, and what each takes cut from it (`BevelApart`,
  occ_block_bevel.cc), where the first bevel changes an edge the next needs.
  - Two ROUNDS nearer than two radii on one face are refused HERE
    (`RunTogether`); occ_bevel_strip.cc makes them, below.  **This note used to
    say a Pi case's two overlapping rounds are one lopsided one in Fusion, and
    took that for the rule.**  It is what a wall with one side shorter than the
    radius gets, no other.  Two CHAMFERS that near are right as they are: a
    union of cuts, as Fusion makes them.
  - A cut can say it is done with a corner held by a 0.11 mm vertex tolerance
    (an air filter's); anything looser than 10 um, or than twice what the
    body came with, is refused.
  - Fusion's own volume can be the loose one: a cooling duct's chamfer read 3%
    light against it, and the STEP's faces work out to ours to 1e-5.
  - Measure what a cut took by `VolumeLost`, not by two whole volumes: only
    the faces that changed count, and a spline body took 24 s to measure.
  - Mind the time a refusal takes. A stand with 170 picked splines was refused
    in 3 s, and with these ways in it hadn't finished after four minutes, in
    the solid classifier, then in the booleans. Walls whose outline shows them
    plain aren't asked about now (`PlainByOutline`), and over 100 picks
    `BevelApart` isn't tried.
  - A chain OCC refuses can still build EDGE BY EDGE (`BevelApart`'s
    `eachEdge`, fillets only): a slot whose walls come down where the body's
    own rounded end begins. Each round stops square at an inside corner, so
    the nub between two of them is made from the two rounds slid on past it
    (`NubBetween`; checked against the corner's worked-out volume). Refused
    where three picks meet, which takes a piece of ball, beside splines, and
    over 12 picks: those only cost time.
  - A captured body is not the import's body. A doorbell mount's fillet built
    from a capture and is still refused in a real import: the capture only
    worked because the quarter-turn split handed MakeFillet an INVALID copy
    that happened to suit it. Neither its loose vertex tolerances (5 um) nor
    its cylinders starting on their seam is the cause: both were taken away,
    and it was still refused. Re-import before counting a step as fixed.
- **Two rounds either side of a face too narrow for both: Fusion's shape
  depends on what lies beyond it** (`occ_bevel_strip.cc`; read off the surfaces
  of Fusion's STEP files, volumes matching to 1e-9 cm3). OCC refuses all of
  them, or gets one 0.02% wrong without a word.
  - The faces beyond lean together (the two turns add up to under 180 degrees):
    the narrow face goes, and ONE round joins the two (`FilletOverStrip`).
  - They are parallel and exactly two radii apart: two rounds that touch, each
    side made on its own and combined (`FilletBySides`).
  - Parallel and nearer: one after the other, the second ball resting on the
    edge the first left, in either order (`FilletThinWall`, occ_bevel_thin.cc). Where one side is
    shorter than the radius it is one round instead, touching the tall side and
    resting on the far edge of the short one. On a free-standing test wall
    Fusion throws away 95% of the wall; that is taken for a fault of its own,
    since three real parts have the sensible shape.
  - An outside and an inside edge, a step's riser: the outside round first, on
    the riser itself, and the inside one rests on that. The other order builds
    too, 0.7% of the round off. Refused where the two also meet at a corner.
  - An inside corner at a wall's foot is rounded before the rims, which then run
    along it (`WithFeet`). The first version left a dimple of 4e-4 r^3 beside
    the block, which passed every check but a worked-out volume.
  - Rounding an inside corner can make a rim smooth with an edge nobody picked,
    and MakeFillet runs on along it. A button's flare had four more edges
    rounded that way, a sound solid, and Fusion's next radius set then added
    material. Refused now: a chain counts as smooth on the body as it was.
  - The order must not decide the shape. Rounding one edge after another as OCC
    would take them left one of a glasses case's four corners sharp, valid and
    0.001% off, so `RoundRuns` tries both orders and refuses if they differ.
  - A trial MakeFillet that faults takes the whole op with it unless the trial
    has its own `OCC_CATCH_SIGNALS` (`RoundPlain`): the jump goes to the nearest
    handler, and the op table's is the last.
- **A hole, slot or pocket within reach of an edge stops MakeFillet, and
  Fusion's round runs on past it.** `BevelPastHollows` (occ_bevel_past.cc, the
  last way tried) closes the hollow up (`BRepAlgoAPI_Defeaturing`), bevels the
  body without it, and takes what that took from the body itself; at an inside
  corner it adds instead. The test is exact: the block rounded without its
  hollow, then the hollow cut out (`filletPastHollows.test.js`), and an
  enclosure's magnet doors come out at Fusion's volume.
  - What the round ends on has to be there. A lens case's underside is a
    0.4 mm strip beside the edge; the face beyond it was closed as a hollow and
    the round came out 7% bigger than Fusion's. `RestsOnBody` refuses that, and
    a bevel that loses over 5% of itself to the hollow is refused too (as
    a last resort; asked first, the limit is half).
  - A limit of half the body's faces, meant to keep refusals quick, threw out
    both magnet doors, whose pocket has more faces than the door around it.
    It's a limit on the count (60) now.
- **Along a rim that curves, MakeFillet doesn't refuse a hole in its way: it
  hands back a sound solid with the round short, by anything up to half.** A
  0.3 round on a disc, 0.05 from a hole, took 58% of what it should and said
  nothing; a post on the face went wrong the same way, 15% too big. `FilletAlong` leaves such rims alone (`RunsOn`), so `FilletOne`
  now asks first whether anything comes nearer the whole smooth run than the
  radius (`InTheWayOf`), and if so builds it past the hollow, or on a clean
  block (`BevelOnBlock`, the one that leaves posts standing), before MakeFillet
  is tried. In that order: the block only takes what lies under the face, so a
  pocket shallower than the round kept a lip under its floor. And the hollow is
  looked for no further out than the radius, not 1.5 of it: on a thin body that
  is the underside, which then counted as part of the hollow and couldn't be
  closed. Fusion does the same on curves, going by one part: the round beside
  a light box's four holes, on a spline rim, lies 0.0007 mm from its STEP's,
  the same as away from them. Posts on a curved rim weren't measured there;
  they follow the straight rule (`filletPastHollows.test.js`).
  **MakeChamfer does the same, on straight edges as well**: 33% too much beside
  a wall standing on the face, 27% short past a cross hole. `ChamferShape` asks
  the same two ways first. Two limits meant for the last resort had to give way
  there (`first`, in `BevelPastHollows`): with more than 5% of the bevel falling
  in the hollows, or half its edge lying over them, it declined, and what came
  next left lips under a row of pockets, 28% off for a chamfer and 4% for a
  round. Before OCC a refusal isn't the safe answer, since what follows is
  silently wrong. That Fusion's chamfers leave a post standing is assumed from
  its rounds: 66 imported designs with chamfers have none to show it (one body
  moved, by 0.001 mm3).
  **A step all the way round is not a post.** It leaves a face too narrow for
  the round, which rests on that face's far edge (`BevelThroughFace`). Built as
  if the step weren't there it took 52% too much, and the first check of it
  passed, because the expected volume was worked out by the same wrong rule.
  `TouchesBoth` leaves a rim alone unless the ball touches both faces along most
  of it, as `FilletAlong` does.
- **MakeFillet's own settings don't cure a refusal.** 66 refused fillets
  captured from Fusion imports, replayed with each surface type (rational,
  quasi-angular, polynomial), tighter and looser tolerances, finer and coarser
  steps along the edge, and C0 and C2 continuity: none built under any of
  them (plain MakeFillet and its two retries, our own ways switched off). The
  settings do take effect: a fillet between two crossing cylinders comes out a
  different surface under each, the same volume to 1e-5. Fillets between flat
  and round faces come out the same under every one.
- **A refused bevel's time goes on CHECKING, not bevelling.** In a 3 s sample
  of a chess board's refusal MakeFillet was 1%; the rest was `BRepCheck` and
  the open-edge mesh. `BevelBrokeBody` therefore keeps the source body's
  counts between tries and doesn't mesh a result it already knows is invalid
  (`occ_bevel_check.cc`; 90 captured bevels went from 175 to 160 s). That
  board's ten-edge fillet still takes 44 s to refuse, 23 before the
  edge-by-edge way existed.
- **A round WIDER than the face beside its edge rests on that face's far
  edge.** With the face `h` wide, the ball meets the other face at
  `sqrt(r^2 - (r - h)^2)` from the edge. Measured in Fusion on plain blocks to
  four decimals (`src/three/fusionImport/README.md`, "Measuring a Rule No
  Design Shows"). **This note used to say the round runs over the face and is
  cut off by the face beyond, and `FilletOverflow` built that:** 8% too much
  off a 2 mm side at r 2.5, 53% at r 4, with nothing said. The guess came from
  one part, a tape dispenser's 0.375 mm reliefs at 0.4 mm, where the two shapes
  are 0.78 um apart. `BevelThroughFace` (occ_bevel_through.cc) builds the right
  one as a piece, for straight edges and arcs, and 107 of the 148 measured
  cases now match Fusion where 97 did. `BevelOnBlock` refuses a round past a
  short side, which it used to run out of the far side as a chamfer does.
  Two rounds that would run into each other on one face are refused: Fusion
  builds something there, but it took 382 mm3 of a 400 mm3 wall.
  `FilletOverflow` (occ_overflow.cc) is left for sides no piece can be built
  on, like the dispenser's curved ends, and only where running past misses the
  far edge by under a micron (`kOffFusion`). Its two traps: the lowered
  body has to be UNIFIED (on a copy, kept only when valid) before the
  fillet -- left as the side and the wall below it, a band round a cylinder
  came back from MakeFillet with half the body gone and `IsDone()` true --
  so the picked edges are re-found by geometry, not carried by history; and
  the final unify of the result opened 70 edges on the dispenser's bottom
  half, so it too is kept only when valid.
  Imported before and after, 80 Fusion designs with fillets: a curtain rail
  came out right to nine digits (0.003% light before), and two got worse,
  neither for a wrong round. A keyboard case's wall has notches shallower than
  its round, which left it with sharp edges until `FilletAlong` (next). And an
  enclosure's
  corner piece, its side about 15 um shorter than the round, takes the right round
  now, on which a later Offset Faces is refused.
- **A round that ends where earlier ones meet is all of them made at once, the
  widest first** (`FilletWithRounds`, occ_bevel_rounds.cc). MakeFillet refuses
  such a corner at any radius: round two edges of a box, then the third as wide.
  The earlier rounds are taken off near the picks (`BRepAlgoAPI_Defeaturing`),
  every edge there rounded again, and the difference that makes done to the
  body. It goes BEFORE MakeFillet, which does build the corner where a wall
  curves, of patches up to 3.5% of the radius off; over 66 Fusion designs, the 35
  fillets both could make came out the same to 1e-13. Fusion's picks carry on
  along the crease between two such rounds and across one as wide as the pick.
  Neither edge is there once the rounds are off, so those picks are left out.
  Traps: take the difference on a copy, since the two bodies share every face no
  round touched and OCC put a fifth of one corner in neither; and measure how
  near an edge is to a solid's SHELL, because asked about the solid
  `BRepExtrema_DistShapeShape` first looks whether the edge is inside it, and
  read 0 for one 0.6 away. Refused where the ball meets an inside round smaller
  than itself: Fusion makes a patch there whose shape isn't known
  (`filletEarlierRounds.test.js`).
- **A round past a notch, a hole, a pocket or a post runs the whole line as if
  none of them were there**, in Fusion: the full quarter strip, less what is
  already missing, with a post left standing. It crosses a notch to the edge
  beyond, picked or not, for as long as the ball still touches one of the two
  faces; carries on under a notch that runs out to the wall's end; and runs
  out over an end that slopes away. `FilletAlong` (occ_bevel_along.cc) builds
  it for straight edges between square flat faces, and runs BEFORE MakeFillet,
  because MakeFillet takes some of these and is wrong without a word (2% of
  the round short beside a hole, 18% beside a pocket). Look for the notch
  before the sloping end: a notch's own side can slope, and read as the wall's
  end it stopped the round there. 117 of the 148 measured cases agree now (three
  of them refused by both), and
  the keyboard case went from 9 bodies right and 2 wrong to all 12. Plain
  notches prove nothing in a test, since `BevelPastHollows` already built
  those: use one that stops under the round (`filletAlong.test.js`).
  **It must refuse an edge that carries on smoothly** (`RunsOn`): the rounded
  corner beyond curves away inside the round, read as something in its way, and
  the first version rounded the picked side of a rim and left the rest sharp,
  where MakeFillet had been going all the way round, 0.7% off Fusion. Counting
  matches with Fusion didn't show it, since the case was a miss before and
  after; compare each case with the build before as well.
- **A fillet OCC refuses whole is made in parts** (`occ_bevel_parts.cc`): the
  picks are cut through either side of whatever stops it
  (`occ_bevel_places.cc`), each place is rounded on a piece of the body, and the
  pieces are put back (`occ_bevel_join.cc`). Rounds past holes and notches along
  curved rims are swept (`occ_bevel_swept.cc`), and ribs and posts in the way are
  left standing (`occ_bevel_posts.cc`). Measured on 3,064 made-up walls and 759
  rims against the plain body rounded: `main` had 272 walls and 74 rims wrong
  without a word, now 3 and none. One of the 3 is new (a hole and a dip in one
  round, 3.8% light, refused before) and not solved.
  - A ball thicker than a wall whose far side was rounded earlier is refused:
    there is no place for it to roll, and `main`'s crease along a smooth line was
    never measured in Fusion.
  - `LostWhatStood` (occ_bevel_check.cc) refuses a round that made a post
    vanish. A strip of wall an earlier round had left, taken by one running on
    along it, looks the same at the foot, so all of it has to be gone as far in
    as a round goes. Step along the wall, not square to the post: on a wall that
    slopes away the square step lands in the air. And ask about the wall 0.1% of
    the radius down: at 1% the round's own thin end reads as wall still there.
  - `BevelThroughFace` measures a face by its edges, so it must also check the
    face is one width (`OneWidth`): a crescent ledge has corners only at its
    tips, passed for a full ring, and was filled 58% too much.
- **The far edge a wide round rests on needn't be straight, and then the round
  hangs lower where the ledge narrows.** A cabinet key's shaft stands on six
  lobes, each leaving a crescent 1.3 mm wide under a 3 mm round; OCC refused
  them, and `BevelThroughFace` only knows ledges of one width. `FilletOnLedge`
  (occ_bevel_ledge.cc) rolls the ball along the wall (flat or a cylinder),
  lofts what is left behind it and finishes each end with the ball itself.
  Fusion's surface keeps to that ball within 5 um but for 0.06 mm at the
  crescents' tips: 26.70 mm3 against 26.60 for the six. It refuses a ledge wide
  enough to hold the ball anywhere, one with a hole or with a side that isn't
  square to it, and a wall that stops short of the round. Two traps: a plain
  `BRepAlgoAPI_Cut` of the piece by the body handed the piece back uncut for
  five of the six, which made a right union look 12% short (`BalancedBoolean`
  measures it now); and the ledge's ends need the last ball, not the last
  section, or the crescent's tips stay sharp (`filletOnLedge.test.js`).
- **A flat end narrower than the round, beside a CYLINDER, follows the same
  rule** (`WallSection`, occ_bevel_through.cc): the lips of a glasses case's
  hinge clip, 1.13 mm across and rounded by 1.7. The ball rolls on the cylinder
  and rests on the flat end's far edge (`filletOnWall.test.js`). Which way the
  cylinder runs from the edge is asked by DISTANCE to the face:
  `BRepClass_FaceClassifier` called the air across the clip's opening part of
  its wall, and two of four lips were filled in instead of rounded, a valid
  solid with nothing said.
- **MakeFillet rounds a whole smooth run from any one of its edges, and which
  one it starts from decides whether it can.** Of the four edges along one side
  of an arm opener's slot, one gave a sound round and three a refusal; the
  other side, its mirror image, built from all four. `fromAnyStart`
  (occ_bevel.cc) tries each in turn, for one run of up to 8 edges between plain
  faces. There is no test for it: about 2,500 made-up slots, some with a wall
  flush with their side as the opener has, all built from every edge.
- **One fillet of several radii (`regenerator.more`) is a step of its own
  kind, because rounding in turn is a different shape.** `filletShape`'s fourth
  argument makes each radius on the body as it was and takes them all off
  (`BevelsTogether`, occ_bevel_sets.cc). That is Fusion's shape for two rounds
  crossing at a corner whose third edge stays sharp, and NOT for a corner whose
  third edge is rounded too, so the import tries together and in turn and keeps
  the nearer to Fusion's volume (`addBevelSets`). It was first written down as
  right for a corner of three radii: the blocks that had matched were the
  crossing ones. `more` has to reach the same places as `amount2`, and is
  dropped as quietly; a tool click must not append to such a step, which would
  lose the other radii. A slow one is remembered (`RememberedOr`), keyed by the
  radii and matched edges: the Cabinet Key's takes 3.8 s and an import asks for
  it five times.
  **Two rounded copies of one body can defeat OCC's booleans.** On a chess box
  a cut of one from the other gave back the first one whole, and what they
  share came out as nothing, all three bodies being sound. That read as "one
  radius both cuts and fills" and the fillet was refused. Seen now, what each
  radius takes is worked out inside a box round the faces it made, and cut from
  the first (`TakenInBox`). The box was first put round the new CORNERS, which
  a bore's rim dips far below: most of the second round was left standing,
  valid, and passed the total's check. Each piece is held to its own volume now.
  No made-up body brings the fault on (126 tried), so it has no test; taking
  the box way on purpose gave the same volumes as the usual one on 78 of them.
- **Which way round Fusion comes to a step in a wall decides the shape there,
  but only where the step's own corner is rounded too, smaller, in the same
  fillet.** The step is shallower than the radius, and all three edges are
  picked. With the face on its left, coming from the wall set back, the proud
  wall's round runs straight on over the step and the other two edges get
  none; coming the other way, all three get one, which is all OCC ever does.
  The two mirrored ends of one opening are therefore different in Fusion.
  `FilletPastSteps` (occ_bevel_jog.cc) fills the step, rounds the filled body
  and cuts the filling out. It was first built for both ends, from one end's
  surfaces, and came out as far off as before with the error at the other end:
  look at EVERY place a new rule applies.
  **This note used to leave the corner out of the rule, and the code ran on
  past sharp steps too, half the material short.** At all 15 sharp steps of
  that kind in two other fillets of the same design every edge gets its own
  round, from either side. They were missed because both of those fillets are
  refused here for other reasons, so nothing compared them, and "no others
  were found in 80 designs" only meant none among the fillets that build. A
  capture OCC refuses still has Fusion's answer in its STEP: count those too.
  Where the wall set back leaves at a slant (112 degrees), Fusion rounds the
  short edge in some openings and leaves it sharp in others of the same shape
  to four decimals. What decides that is not known; it isn't local, and it
  isn't the order the edges are listed in (`filletPastSteps.test.js`).
- **A fillet that fails can damage the body it was given.** On that wall, a
  refused fillet left three vertices of its INPUT with a tolerance of 27 (270
  mm). Take a body's BREP before an op, not after, when capturing it for a
  replay: captured after, it read as an earlier step's defect.
- **Pieces that end square leave a nub at an inside corner.** Two of
  `BevelThroughFace`'s pieces meeting at the inside corner of an L-shaped plate
  each stopped at the corner, 1.5% light, and round a post's foot the fill came
  out 18% light; valid solids, no warning. OCC's own bevels and Fusion's run on
  until they meet, so the pieces are run on too and what they share is taken
  as well (`Between`). A test with only outside corners can't see it.
- **`ComputeFaceNormal` (occ_select.cc) reads a CURVED face's normal at its
  SURFACE's middle, not the face's.** It uses an unrestricted
  `BRepAdaptor_Surface`, so every cylinder face gives the normal at u = pi
  whatever part of the cylinder it covers. Edge picks' stored `n1`/`n2` for
  curved faces therefore say nothing about the faces; they are only
  consistent with themselves.
  Not changed: saved documents carry normals computed this way, and a fix
  must keep matching them.
- **A pick is rebuilt field by field before a bevel matches it**
  (`EnrichSubGeo`, occ_modify.cc), so a new field on an edge or face pick has
  to be copied there too, or it reaches `SelectSubGeoEdges` missing and
  nothing says so. The angle chamfer's `dir` was dropped that way: the
  import's chamfer measured its distance on whichever face came first, and
  only a test of the two legs' lengths saw it. That direction names the
  distance face -- the one whose boundary runs along it, as Fusion's does
  (`fusionImport/README.md`) -- and the face-rim retry, which bevels a rim
  equally, is skipped for an angle.
- **A bevel's face pick takes the NEAREST face, however far, unless it is
  marked `onFace`.** A click's point needn't lie on the face, so
  `SelectSubGeoEdges` measures every face and keeps the closest, with no
  normal check. For a Fusion pick that is wrong without a word: a fillet on
  an emboss the import never built rounded the wall beside it and reported
  success, and on a tape dispenser the same import filleted once and failed
  once in two runs. The import marks its bevel face picks `onFace`
  (`FaceUnderPick`, occ_select.cc: within 1 um, the pick's normal to a
  degree, else the whole selection is refused), as it already did push/pull's.
  A new caller with picks that lie ON their faces should mark them too.
- **A Fusion pick can lie across several pieces of one edge**
  (`PiecesOfOneRun`, occ_select.cc). A Fusion spline is one edge there and
  dozens of beziers here, picked by its start and middle, so no edge held both
  points. The picker then took every edge whose middle was within 0.05 of the
  straight line between them: a few pieces of a UV light box's wavy rim, some
  edges of the screw holes inside it, or, on a thin plate, the upright edges
  below the pick, bevelled without a word. Now the pieces of the smooth run
  both points lie on are taken, or for a straight pick what lies between its
  ends. Name every piece: MakeChamfer and MakeFillet mostly carry on from one,
  but the pieces we build don't, and a holder's chamfer lost two thirds that
  way in the first version (caught by comparing captures, not by a test).
  For the same reason a refused fillet's other ways are given the whole smooth
  run (`WithSmoothNeighbours`), as MakeFillet takes it: a hole near a rounded
  rim used to refuse every one of them.
  A spline's start and middle can both lie on its FIRST bezier, or the middle
  so near it that the 0.05 allowance took that one for the whole. The rest
  stayed sharp, with nothing said. The runs are looked for before the loose
  matches now, and the import picks a spline a second time from its other end
  (`withFarEnds`, bodyEdits.js), so between them every piece is named.
- **The mesher can leave a hole in a face and say nothing**, status flags
  included. Where a face is narrower than its outline's chords are accurate,
  its two sides cross as drawn. It comes and goes with the deviation asked for,
  and isn't cured by a finer one in general: one strip had gaps at 0.1, 0.07,
  0.05 and 0.03 mm and none at 0.3 or 0.2. `MeshWithoutGaps` (occ_kernel.cc)
  finds faces whose triangles don't reach all of their outline and meshes those
  first with chords 8, 32, then 128 times finer. The bevel check reads the same
  mesh, so an octopus stand's sound 0.49 mm round was refused as open for as
  long as the drawing had holes. The oversize cog bevels stay open at every
  step and stay refused.
- **A chamfer step's flag has to reach the addon on every path that builds
  it.** `fusionAngle` (Fusion's distance-and-angle rule: the angle where it
  fits, d and d tan(a) where it doesn't, `fusionImport/README.md`) is read in
  eight places: the op and the recipe rebuild in both OCC implementations,
  the recalc (`regenerators/modify.js`), the import, and the chamfer dialog's
  preview, Confirm and preview-cache key, seeded from the step being edited.
  Each missing one passes every test that doesn't go through it: left out of
  the recalc, an imported chamfer was refused on the first Recalculate and
  kept its old geometry, flagged `regenFailed`; left out of the dialog, an
  Edit of it was refused. `bridgeParity.test.js` (a later step rebuilding the
  chamfered body included) and `fusion-import.spec.js` cover them all.
  `amount2` (a two-distance chamfer's second distance) takes the same eight
  places, plus the scene sync's edit key (`useSceneSync.js`), and it fails
  QUIETLY where `fusionAngle` was refused: dropped anywhere, the step still
  builds, as an equal chamfer. Its tests therefore measure both legs.
- **A hook placed after a component's early `return null` blanks the whole
  app.** The chamfer dialog's bevel-limit `useMemo` went below its "tool
  closed" return; opening the tool added a hook, React threw, and six e2e
  specs saw an empty white window. Vitest renders no components, so only the
  e2e suite catches this.
- **`UnifySameDomain` can merge a mesh into a face BRepMesh can't triangulate --
  and `TessellateInto` skips such a face SILENTLY.** On MultiSystem2's base STL
  (closed, 0 open edges) the import sew's coplanar merge made two faces that
  meshed to nothing: a 4 mm patch of the top vanished from the body and from
  every Split piece and cut built on it, and the recalc's input sew
  (`solidFromMesh`) lost them again on each rebuild. `MakeSolidFromMesh` now
  counts the merged result's open mesh edges (`OpenEdgeCount`) and keeps the
  unmerged faces when merging opened it (`meshSew.test.js`). Measured
  cost: +0.7 s on that 14k-triangle import; none visible on a 50k/100k-triangle
  curved mesh. Degenerate triangles already baked into a mesh (a Split's output
  had zero-area ones) still leave a zero-width gap; that is the input, not the
  sew.
- **Sewing can turn a PATCH of a correctly wound mesh inside-out.** Where the
  surface pinches (four triangles on one edge -- beside MultiSystem2's right
  boss), sewing's orientation pass, and `ShapeFix_Shell`'s, carries across the
  pinch onto the wrong side; the patch is drawn from behind and looks missing,
  though the shell is closed and its volume right. When the input is
  consistently wound (every edge walked equally often each way),
  `MakeSolidFromMesh`'s `adoptWinding` turns the sewn faces that disagree with
  their source triangle -- the SMALLER of the agree/disagree groups, never a
  fixed side: turning the larger one reversed the whole solid, the display and
  volume still looked right, and every overlapping boolean came back EMPTY
  while all unit tests passed. `meshSew.test.js` cuts through the piece to
  catch both.
- **A sewn triangle shell can come out INSIDE-OUT despite `OrientClosedSolid`.**
  Its point classification silently fails on sewn tessellations; an inside-out
  tool vanishes from a union and inverts a difference. `MakeSolidFromMesh`
  measures each solid with `BRepGProp::VolumeProperties` and reverses on negative
  volume — signed volume is ground truth. Keep that guard.
- **Do NOT hand-build a shared-topology shell to skip sewing.** Building faces
  from shared `TopoDS_Edge`s (index-buffer topology) is fast and yields a valid
  6-face solid, but downstream `chamfer`/`fillet` reject it ("no suitable edges")
  — the manual faces lack the pcurves/edge-sharing that sewing produces, and
  `ShapeFix_Shape` didn't fully repair it. Sewing is load-bearing for downstream
  op compatibility; the fast path is _cutting-off sewing_, not _no sewing_.
- **This is native-only — no `occOps.js` / `occ-bridge.cjs` op-body change.**
  The cancel range + fast-sew live entirely in the addon (shared by both JS
  impls), so the lockstep rule is satisfied by rebuilding the addon
  (`cd native/occ-addon && npm run build`). The only JS surface is the SAB
  plumbing (`main.cjs` / `occ-worker.cjs` / `occClient.cancelOcc`) and the
  `setCancelBuffer` re-export in `occ-bridge.cjs`. vitest can't exercise cancel
  (no worker) — validate abort behavior in the Electron app.

## Packaging the mac app (scripts/afterPack.cjs)

The addon links OpenCASCADE by `@rpath`, so the hook copies the dylibs into
`Contents/Resources/occ-libs` and patches paths. Three rules, each from a real
break:

- **Bundle the OCC the addon was COMPILED against.** The candidate list mirrors
  CMakeLists' HINTS (8.0.2, 8.0.1, then 8.0, then `occ-<arch>`). It used to take
  `~/occ-<arch>` unconditionally, which shipped 7.9 dylibs beside an addon
  linked to 8.0.1.
- **Leave no absolute rpath in the .node, and give each copied dylib
  `@loader_path`.** An absolute rpath resolves on the build machine and nowhere
  else, so the bundle passes every local test and fails everywhere else; the
  dylibs need their own rpath because dyld resolves a dylib's `@rpath` siblings
  against THAT dylib's rpaths, not the addon's.
- **The hook throws if a required dylib is missing from the bundle**, so this
  fails the build instead of shipping an app that cannot load its kernel.

To check a build is self-contained, load the addon with the app's own binary
from an unrelated directory -- it then has only the bundled path to resolve
through:

```bash
ELECTRON_RUN_AS_NODE=1 release/mac-arm64/PurpleCAD.app/Contents/MacOS/PurpleCAD \
  -e "require('<abs path>/occ_addon.node'); console.log('ok')"
```

## Stress analysis and generative design

Lives in `src/three/fea/` and is documented in **`src/three/fea/README.md`** --
read that before touching any of it. It is a voxel FEA (stress colouring) and a
SIMP topology optimiser (generative design) over one shared load case, checked
against closed-form answers, with a dozen landmines recorded from the bugs that
produced them: node indexing, load transfer onto material that exists, grid
symmetry, ramp scaling, and why the stress material must be unlit.

Two things that reach outside that directory. Its workers CAN be terminated
mid-solve, unlike the OCC worker -- pure JS, no shared native state. And a
solved field is never stored on the item: it is mesh-sized, and items are
frozen into every downstream op's `regenerator.source`.

## Agent API (src/api)

Named commands that build, inspect and render a model, called as
`window.__api.call(name, args)` and documented in **`src/api/README.md`**. It is
the surface the MCP server (`mcp/`) exposes, so its contract is deliberately
stricter than the store's: mm in the user's Z-up frame only, a command returns
only once the model has settled, and nothing throws. New commands are covered in
`e2e/agent-api.spec.js` -- vitest cannot reach the scene or the OCC bridge.

## iPad app (ios/app)

The renderer in a WKWebView, and `occ-bridge.cjs` unchanged in JavaScriptCore
on its own thread -- documented in **`ios/app/README.md`**, with the Phase 0
measurements in `ios/spike/README.md`. Its contract with the renderer is
`window.electronAPI`: a renderer change that adds or reshapes an
`electronAPI` call has to land in `ios/app/PurpleCAD/js/electron-shim.js` too,
or it works on the desktop and silently does nothing on the iPad. The
iPad also runs `electron/kvStore.cjs` unchanged (over its own SQLite shim,
`js/db-host.js`), so a new `kvStore` query may use only the better-sqlite3
calls that shim provides -- `prepare().run/get/all`, `exec`, `pragma`,
`transaction` -- or the shim grows with it. Check a
change there with the smoke run (`--smoke`), in the simulator at least.

**A mouse is a trackpad with other hands** (`mouseNavigation.js`): a right
drag is fed to `onMouseWheel` as the scroll a trackpad would send, and only a
bare MOUSE wheel zooms (eased, through `zoomBy`). Which device sent a wheel
event is a per-gesture guess -- a notch is `wheelDeltaY` 120 with no sideways
movement -- that Settings can override (`wheelDevice`). Two traps, both
measured in Electron: Playwright's `page.mouse.wheel` reports a notched MOUSE
wheel (`wheelDeltaY` +/-120 whatever deltaY it was given), so a spec meaning a
trackpad pan must set `wheelDevice` to "trackpad"
(`orbit-anchor-session.spec.js`); and a `new WheelEvent(...)` copies deltaY's
sign into `wheelDeltaY`, the opposite of a real event, so the direction comes
from deltaY and only the size from `wheelDeltaY`.

**Touch and the Pencil are the mouse and the wheel, not a second input
path.** `touchInput.js` turns pointer events of type `touch` / `pen` into
calls to the viewport's own `onMouseDown/Move/Up` and `onMouseWheel`, by the
rules in `touchGestures.js` (pure, `touchGestures.test.js`): the Pencil is the
mouse; a finger tap is a click, a one-finger drag the Shift+wheel orbit (a pan
in a sketch), two fingers the wheel pan plus `zoomBy`, a held finger the
sketch long-press menu, a double tap on empty space Home. A finger on a
transform handle drags it. Shift comes from the on-screen toggle
(`touchShift`). So a new mouse behaviour reaches the iPad for free, and a new
gesture belongs in the rules, not in a handler. `e2e/touch-input.spec.js`
dispatches the pointer events an iPad sends; WebKit's own side (no second,
compatibility click after a tap) can only be checked on an iPad.

## Variables / formulas

- Dimension distances, extrude depths, and chamfer/fillet parameters can
  be either bare numbers or formula strings referencing variables.
- Resolution happens through `geometryParams.js#resolveValue` (which
  reads variables from the store). Bare numbers are legacy scene-unit
  values; strings are user-facing mm formulas that get divided by
  `MM_PER_UNIT` after evaluation.
- Variable changes invalidate every regenerator's `regeneratedAt` flag so
  the next regen pass rebuilds downstream CSG / chamfer items.
- **The Electron bridge can't evaluate formula depths — resolve them BEFORE
  the IPC boundary.** `occClient.js#deepResolveDepth` converts every formula
  depth to a scene-unit number so the bridge only sees numbers (its
  `resolveDepth` does `parseFloat`, so `"Height-WallThickness"` becomes NaN →
  the 1-unit fallback and the body silently collapses). It must recurse into
  EVERY place a depth hides: `item.depth`, `regenerator.source` (chamfer/…),
  AND `regenerator.extrudeDefs` (the embedded prisms of `extrudeUnion` /
  `extrudeCut`). Missing the last one built a formula-height wall used as a cut
  HOST at 1 unit — a multi-hole cut that looked like a deep gouge on a collapsed
  box (`occClient.test.js` pins the extrudeDefs recursion).
- **`withLivePolygons` has the SAME recursion requirement for the SAME reason.**
  The bridge can't re-derive an extrude's profile from its sketch, so the
  renderer pre-bakes the live polygon2D into every item first. It must recurse
  into `regenerator.extrudeDefs` (a fused body's embedded prisms), not only
  `regenerator.source` — otherwise a fused body used as a cut HOST keeps its
  polygons frozen at the resolution they were saved at, so the extrude cut
  reverts to low-res curves while the same body shown standalone (whose defs are
  re-derived per-def in `regenerateExtrudeUnion`) is finer. occOps hides this
  (it re-derives in-process); only the bridge builds from the baked polygon
  (`withLivePolygonsFusedDefs.test.js`).
- **The bake now happens CENTRALLY at the occClient boundary — but an
  INTERACTIVE CSG caller that skipped it still shipped a stale profile.**
  `occClient.callOp`'s Electron branch runs `bakeArgPolygons` (live polygon)
  alongside `resolveArgDepths` (depth) on EVERY op's args, so any caller that
  hands raw items to `performCsg`/etc. gets the live polygon baked for free —
  the regen path already called `withLivePolygons` by hand, but the
  interactive extrude runners (`runExtrudeUnion`/`runCutExtrudes`/… in
  `extrudeBoolean.js`) did not, so a boss extruded onto a sketch's HOST solid
  reached the bridge with the host's FROZEN profile and rebuilt the host at its
  old shape ("Extrude N extends for no reason" after the source sketch was
  edited post-creation). Diagnosis dead-end worth remembering: the occOps
  (vitest) path CANNOT reproduce it — it re-derives internally — so a green
  unit run means nothing here; the divergence is bridge-vs-occOps, caught only
  by reasoning about the stored-polygon path (occClient.test.js pins
  `bakeArgPolygons` on `broken-extrude.pcad`, whose Extrude 2 froze a triangle
  over a live quad). `resolveArgDepths` is Electron-branch-only: occOps
  resolves formula depths itself. `bakeArgPolygons` runs on BOTH paths now:
  occOps re-derives an extrude's SHAPE from its sketch but placed it by the
  polygon it was given (`buildBrushTransform`'s centroid), so under vitest a
  stale stored polygon put the Pi 3 base's cut 0.136 units from where the
  app builds it.

## Precision: prefer decimal.js

- **Strongly prefer `decimal.js` for any calculation where precision
  matters** — user-entered arithmetic, unit conversions (mm ↔ scene units),
  money-like/exact values, dimension rounding, accumulating sums, and
  anything whose result is shown to the user or stored. Native JS `+ - * /`
  carries binary-float noise (`0.1 + 0.2 = 0.30000000000000004`); decimal.js
  is exact in decimal.
- The formula evaluator (`utils/formulas.js`) and geometry-parameter
  resolution (`geometryParams.js` — `resolveValue`, `formatAsFormula`)
  already run on decimal.js. Keep new value-resolution / formatting code on
  the same path rather than reintroducing raw float maths.
- **Convert to a JS `number` only at the boundary** where the value is
  handed to three.js, WebGL/`Float32Array`, the OCC native addon, or the
  hot constraint-solver loops — those consume doubles and can't take
  `Decimal`, and Decimal in a per-frame/per-iteration hot path is far too
  slow. Do the exact maths in Decimal, then `.toNumber()` at the edge.
- decimal.js has no `hypot`/`sin`/`cos`; geometry/trig stays on doubles.
  The preference is about the numbers users type, see, and store — not the
  linear-algebra/geometry core.

## Coordinate system

- The SCENE is three.js Y-up; STL/STEP exports rotate `+π/2` around X to the
  Z-up convention every CAD reader assumes. Neither changes.
- **The UX shows a Z-up right-handed frame — the SAME frame as the exports:
  user X, Y, Z = internal x, −z, y.** Every UI surface that shows an axis
  letter or an axis-labeled value (transform panel, plane dialog, pattern
  spacing, the world axis indicator) maps through
  `src/utils/axisDisplay.js#DISPLAY_AXES`. A hardcoded axis letter in a
  dialog LIES about the internal component under it — new axis-labeled UI
  must route through that table (label + key + sign; the sign applies to
  signed quantities like position/rotation/spacing, never lengths/scales).
  `axisDisplay.test.js` pins the mapping to the export rotation.
- Caveat: per-component Euler edits map component-wise (user Y° = −rot.z,
  user Z° = rot.y); single-axis rotations are exact, but the COMPOSITION
  order of multi-axis Euler edits is still the internal XYZ order.
- Extrudes start at the sketch plane (base at local z=0, top at z=±depth)
  — they do NOT straddle the plane. Don't add midpoint-centering back.
- Negative depths are valid (backwards extrude). `THREE.ExtrudeGeometry`
  only takes positive `depth`, so negative-depth code paths extrude by
  `abs(depth)` then `translate(0, 0, -abs(depth))`.
- **An offset extrude CUT tracks the host face it was started from.** Its
  `startOffset` is a frozen scene-unit distance; if the body it cuts is later
  resized by a variable (a shorter `Height`), a fixed offset leaves the cut
  floating above the body and it removes nothing — "the cut isn't preserved".
  `regenerateExtrudeUnion` (the `isCut` branch) re-derives each prism's
  `startOffset` every regen from the host's LIVE far-face extent along the cut
  normal (`hostFaceExtentAlongNormal`) plus the authored `cutStartInset`
  (0 = start exactly at the face; stored at commit in `runCutExtrudes`; absent
  ⇒ 0, which is correct for old top-anchored cuts). Only prisms with a non-zero
  `startOffset` re-anchor — a cut from the sketch plane (offset 0) stays put.
  `cutTracksHostFace.test.js` drives the real shrink-Height repro.
  **The inset belongs to the offset it was measured for.** A cut made at offset
  0 stores inset 0 unmeasured; the timeline Edit (`retargetFusedExtrude`) used
  to change the offset and keep that 0, so the rebuild started the cut at the
  host's top -- MultiSystem2's boss cut ran 1.2 mm high and left a thin floor.
  Both paths now measure it with `cutStartInsetFor` (`cutOffsetEdit.test.js`).

## Display ↔ OCC-rebuild parity (the "reverts to an earlier state" bug class)

Every object exists as **two representations that must stay in lockstep**:

1. **What the renderer draws** — the mesh: analytic/`ExtrudeGeometry`/baked
   `geometryData`, placed by `mesh.position/rotation/scale` (three.js order
   `T·R·S`, with `S` per-axis in the LOCAL geometry frame).
2. **What OCC rebuilds** — `buildItemShapeLocal` (recipe/live-sketch) →
   `scaleLocal` → `transformShape`, positioned by `buildBrushTransform`.

Every operation on an existing body — boolean, split, chamfer/fillet,
shell/hole/emboss/draft, sweep, pattern, STL/STEP export, and timeline
regeneration — consumes representation #2. **The recurring bug is #2 silently
diverging from #1**, so the op applies to an earlier / different size, position,
scale, or resolution than what's on screen. The invariant to preserve:

> `worldBBox(OCC rebuild) == worldBBox(mesh geometry × mesh T·R·S)` for the
> same item, at the current live state.

Established landmines (each was a real bug — extend this list, never shrink it):

- **Per-axis scale.** `buildBrushTransform` returns the full `{x,y,z}`;
  `scaleLocal` applies uniform via `scaleShape`, non-uniform via the affine
  `scaleShapeXYZ`. Collapsing to `scale.x` silently drops a stretch. The
  affine transform hands back planes and circles as B-splines, which OCC's
  offset can't extend (push/pull's Offset refused a stretched bore) and which
  push/pull's prism and the face outline once refused as "not flat"; so a
  box, cylinder, cone or extrusion is built at its stretched size instead
  (`primitiveAtScale`, `extrudeLocal`: an oval section is an elliptic prism
  or ruled loft, `makeEllipticCone`, and an extrusion's arcs become ellipses,
  `stretchCurveRun`), and anything else still stretched (a sphere, an
  imported body, a combined one) must be read as flat or circular by
  tolerance, not by type.  Tests of that tolerance path need a body that
  still stretches: an imported STEP body (`pushPull.test.js`).
- **A chamfer, push/pull, shell, draft or hole works on a scaled body AS
  DRAWN, and its result is drawn at scale 1.** They used to build the
  UNSCALED shape and leave the scale on the item, so the result was stretched
  afterwards: a 0.2 chamfer on a body stretched 2 along X came out 0.4 by
  0.2, a uniform scale of 2 doubled it, and a 12 degree draft on a body twice
  as tall read 6. `drawnSourceSolid` (both OCC implementations) now builds
  the source with its scale in, and the picks -- still stored in the
  unscaled frame they were picked in -- are carried onto it
  (`stretchSelection` / `stretchFace` / `stretchHole`: points times the
  scale, normals divided by it); the step records `regenerator.drawnScale`
  and `scale: 1`. A pick on a drawn result's mesh (chamfer append, push/pull
  retarget) is converted through the stretch too. A step saved before has no
  `drawnScale`: a recalc that reaches it builds it drawn, writes `scale: 1`
  into its patches, and places it from scratch (`placeRebuilt`), since its
  stored position is the centre of the unscaled result. Not covered: emboss
  and texture still work on the unscaled source, and an old document with a
  Scale step recorded AFTER such an op keeps that step's absolute scale, so
  the upgraded body is scaled twice (no document in the repo has an op on a
  scaled body at all). `stretchedBodyOps.test.js`.
- **Extrude centroid offset is UNSCALED.** The renderer adds it via
  `mesh.position` (which `mesh.scale` never touches); scaling it shifts a
  scaled extrude. A square profile hides this (centroid `(0,0)`) — test an
  off-centre profile.
- **Non-uniform scale is origin-sensitive.** It must hit the SAME geometry
  about the SAME origin the renderer uses. For a `csg` whose baked
  `geometryData` IS the display truth, a non-uniform scale must sew that baked
  mesh (`booleanInputLocal`), not a re-derived recipe that can build a
  differently-sized/centred shape.
- **Use the LIVE state, never a frozen snapshot.** Live sketch polygon
  (`extrudeWithLivePolygon`), current per-axis scale/rotation/position, current
  `printPrecision`. Timeline replay must apply every `transform` instruction
  (`applyInstruction`); regeneration must rebuild upstream inputs first.
- **The fix must land in BOTH OCC implementations.** `occOps.js`/`csgUtils.js`
  (tests) AND `electron/occ-bridge.cjs` (the shipped app). A green suite with an
  un-mirrored bridge is the trap that hid every bug above — see the ⚠️ note under
  "OCC execution boundary".
- **EVERY structural timeline mutation must relink + flag what it reaches.**
  Ops carry FROZEN source snapshots, so any change to entry ORDER — insert,
  delete, REORDER, and a transform made while viewing an earlier step
  (`recordTransformHistory`, both its insert and its rewrite) — must run
  `relinkSourceChain` (re-bind each later op's
  source to the new accumulation) AND `dirtyReached(state.history, newHistory)`
  (flag the steps the change reaches, below). `reorderHistory` once did
  neither: a chamfer moved before an emboss kept the embossed body as its
  source (chamfer step still showed the emboss) and the emboss re-stamped on
  its stale input (doubled relief) — steps chained to the old order's
  GEOMETRY, not the new order's OPERATIONS. A reorder relinks only when the
  moved step crosses another step on the same body; past a step on another
  body the chain is unchanged and nothing rebuilds. When adding any new
  timeline mutation, mirror `deleteHistoryEntry`'s tail
  (`reorderRelink.test.js` is the template). A mid-timeline move missing
  from this list was lost at the tip even after Recalculate: the body's
  first op kept its pre-move source and position and put the body back.
  A relinked op, and one whose parameters were edited, carries
  `regenerator.reanchor`, and the recalc places it from scratch: its stored
  position was measured on the OLD source's frame (or the old result's
  bounds), and shifting it by how far the new source "moved" shifted it by a
  frame difference -- the Pi 3 lid's shell sat 2.3 units low after its
  fillet was deleted, until a Recalculate, which re-anchors any step whose
  input it rebuilt.
- **An edit rebuilds only the steps it reaches.** A step only builds on what
  it NAMES -- ids under keys ending `Id`/`Ids` at any depth of its
  instruction (`profile.sketchId`, `inputIds`, `sourceId`, `planeId`, a
  frozen source's own ids), the body a modify/transform/delete acts on, a
  Split's `splitFrom` -- so `reachedEntries` (`store/timelineDeps.js`)
  compares the history before and after a change: a step is reached when its
  instruction was rewritten or is new, or when an id it reads was last written
  by a reached step, or by a different step than before (a reorder, insert or
  delete).  `invalidateEdit` flags those and marks the bodies they build
  stale; a variable change passes the steps naming it (or a variable computed
  from it) as `roots`.  Only a resolution change marks everything.  Each rule
  before this one cost something: the extrude edits marked EVERY entry
  (editing the last extrude of `recalc-overload.pcad` re-ran every boolean and
  chamfer, 11.7 s for nothing), sketch edits marked NONE (a grown circle never
  reached its extrusion, `dirtyFromStep.test.js`), and "every step from the
  first change" rebuilt a chamfer on another body as readily as one on this.
  The danger is the other direction: a step that reads another body WITHOUT
  naming its id would be skipped and keep stale geometry, silently.  A new op
  must name every body it reads by an `...Id` key, and
  `dependencyRecalc.test.js` checks on real documents that every step of a
  recalc matches a forced recalc's, mesh in order and position, through both
  OCC implementations (`dependencyRecalcBridge.test.js`).
  A sketch's `hostSolidId` is deliberately not a read (the sketch keeps a copy of the
  frame; a plane's sketches are moved by `carrySketchesWithPlane`), nor are a
  sketch's projected shapes (the viewport re-projects them as a sketch edit).
  Compare INSTRUCTIONS, not entries: `withOrphanFlags` copies every entry on
  every store write, so entry identity says nothing.  A new edit path returns
  `invalidateEdit(state.history, newHistory, items)` rather than
  `markCsgDirty` / `dirtyAllEntries`.
- **A relink that SWAPS the source kind changes the op's FRAME — two traps.**
  A relinked source is a different object delivering a different local frame (an
  extrude = raw local, z 0..depth; a csg = bbox-centred by its `centerOffset`),
  and relink binds the snapshot from the PRE-recalc accumulation, so its
  transform can be stale. Consequences (each was a real bug, both directions of
  the same reorder):
  1. _Emboss anchors are authored-frame absolutes._ The face point and
     developable `aMin/aMax` don't survive a frame swap — the relief jumped by
     half the body height. `commitEmboss` records `sourceCenterOffset` (the
     authoring frame) and `regenerateItems.js#shiftEmbossFrame` translates the
     anchors by (authored − current) each regen; `backfillEmbossFrames` derives
     the record for pre-existing documents at EVERY load path (it must run at
     load, while the frozen source is still the authored one).
  2. _`resolveChainedPosition`'s brush delta is only valid for the SAME source
     moving._ After a swap, (new brush − stored base) is a frame difference,
     not a movement — it double-counted and the whole object jumped. The
     orchestrator tracks items RECOMPUTED this pass; a later same-item op then
     refreshes `regenerator.source` from the accumulated pre-entry state (the
     live previous result — the JIT model) and drops the stored position to
     re-anchor from scratch. Gizmo moves are separate `transform` entries, so
     dropping is safe. GATED for boolean/extrudeUnion sources: their
     `originalCentre` re-localisation frame isn't reproducible from the
     accumulated item (refreshing broke the union-source chamfer recentring —
     `chamferRetargetPosition.test.js` is the guard).
     `reorderPosition.test.js` drives BOTH reorder directions of the real scene
     through the full store + recalc pipeline and asserts the world bbox never
     moves — extend it when touching relink/anchor code.
- **A chamfer's selection is coordinates in its source's frame -- and a relink
  can swap that frame.** An appended chamfer stores its merged selection in
  the PRE-chamfer source's frame (offset 0 under an emboss); a relink later
  rebound one to the previous chamfer's RESULT (centred, offset z 14), so its
  rim points sat 14 units off the body. On a faceted body the normal-only
  fallback hid it; on an exact one it matched 782 lettering edges and the
  ring was pinned back to facets after 272 s. `regenerateChamfer` now shifts
  the selection by (authored - current) centring -- new chamfers record the
  authored one (`sourceCenterOffset`); older ones take whichever of the two
  candidate frames puts their points nearer the body's mesh vertices (a
  bounding box can't tell: both frames often fit inside it) -- and drops the
  leading edges a source chamfer has already bevelled. The normal fallback
  also takes NO edge when a stored segment's normals fit more than four
  (`kMaxNormalMatches`): one segment names one edge (`exactEmboss.test.js`).
- **Not every op builds on the previous step's result — check `sourceDescribesPrev`.**
  An APPENDED chamfer merges the prior chamfer's selection and re-runs on the
  PRE-chamfer source; feeding it the previous entry's result (JIT cached solid /
  sewn mesh / refreshed snapshot) hands it a body whose selected rim was already
  beveled — coordinate matching misses, and the normal fallback then selects a
  ring's INNER rim too (the diametrically-opposite inner edge has the identical
  adjacent-normal pair — an inherent ambiguity of `NormalSetMatches` on
  revolved bodies, now guarded by `SameSideAsSpec`: the sign of
  dot(normal, midpoint − bodyCentre) must match between the stored segment and
  the candidate, so a stale selection skips gracefully instead of grabbing the
  opposite rim — the reorder-a-chamfer-before-the-emboss case). The orchestrator compares the frozen source's (type,
  regenerator kind) against the previous step's result; on mismatch the op
  rebuilds from its own recipe with no input shortcut (`chamferHighRes.test.js`).
  Relatedly, `attemptFaceRim` must feed only the WIRE(s) containing the selected
  edges — a holed face has separate inner/outer boundary wires.
- **A chained op's position must RE-ANCHOR to its live source, not be kept.**
  chamfer/emboss/hole/shell/draft/pushpull store `regenerator.basePosition` = the
  SOURCE brush position they were placed against. Each recalc,
  `resolveChainedPosition` shifts the item by how far that brush point moved
  (`regenerateItems.js`). Keeping the absolute position (the old code) meant an
  insert/edit that repointed the source via `relinkSourceChain` rebuilt the
  geometry on the NEW source while the position stayed pinned to the OLD one — the
  recurring "insert a chamfer after a chamfer shifts the body" bug. Key it on the
  brush point ALONE, never `centerOffset`: a resolution change re-tessellates and
  nudges the bbox centre, and re-anchoring on that would jitter the body every
  toggle. Every commit/edit path that sets `position` must also store
  `basePosition` (else the next recalc computes a spurious delta) — gizmo MOVES
  are separate `transform` instructions, so `basePosition` re-anchoring preserves
  them for free.
- **STL/STEP export builds from the BAKED mesh, not a recipe rebuild.**
  `exportLocalSolid` (both OCC impls) sews each item's `geometryData` — the exact
  high-res mesh already on screen at the active precision — into a solid via
  `makeSolidFromMesh(pos, idx, /*skipCaps*/ true)`, and only rebuilds the recipe
  (`buildItemShapeLocal`) for items with no baked mesh (primitives / extrudes).
  Rebuilding the recipe re-runs the whole OCC chain (slow) and for an emboss/csg
  re-derives geometry that DIVERGES from the baked view. `skipCaps` bypasses the
  boolean-safety tri/face caps AND the coplanar `UnifySameDomain` pass — export
  only tessellates/writes the solid, never booleans it, and unify is slow + alters
  the triangles. Do NOT reintroduce the timeline solid cache here: it's keyed by
  ENTRY id (not item id) and is sparse (clean steps retain nothing), so an
  item-id lookup silently misses and every export falls back to the slow rebuild —
  the exact bug this replaced.

- **An extrude's profile is matched back to its sketch by a stale POINT — a
  later shape drawn there steals it.** `profileCentroid` is the point that was
  CLICKED at create time; nothing moves it when the sketch is edited, and the
  retarget preselect deliberately carried it over. Move the shape and draw a
  new one over the abandoned spot and the rebuild hands the extrude to the new
  shape (a second cog in one sketch swapped a 20-tooth gear for a 28-tooth one
  — geometry AND position). Matching now narrows to the shape the profile was
  built from (`textShapeIdx`, via `regionsForProfile`/`regionsWithShapes` in
  `closedLoops.js`) before any geometry test, falling back to geometry when
  that index no longer resolves (a deleted shape renumbers the rest), and
  `profileAnchor` refuses to containment-test an anchor that has fallen outside
  its own stored outline. **An op's FROZEN source is the case to test**: the
  extrude ITEM's outline is kept live, so every single-function check on it
  passed while the chamfer — which rebuilds from a snapshot whose outline and
  anchor are stale TOGETHER — still came out on the wrong cog.
  `extrudeStaleAnchor.test.js` drives the real document through the store and a
  full recalc for exactly that reason.
  A profile now also records WHICH SKETCH SHAPES bound it (`loopShapes`: the
  outer loop's shape indices and each hole's), and `regionsForProfile` /
  `bestProfileMatchIndex` narrow by that first.  Concentric rings defeated
  every geometric test: they share an anchor and a centroid, and once grown 4 %
  a ring's stored area is nearer its neighbour's -- Extruded 5 in
  `recalc-overload.pcad` took the inner ring twice (`profileLoopShapes.test.js`).
  A profile without `loopShapes` still goes by distance, then area, and the
  distances have to tie within a real length (1 um): compared squared, to 1e-9,
  the solver's rounding of 1e-9 between shared centres decided it, and a change
  of 5e-9 in the outlines' corners turned the project box's lid ridge into the
  ring round it.  It showed only as a later push/pull being refused.
  Older documents get `loopShapes` at load (`backfillLoopShapes`) only where the
  sketch still has exactly one region matching the stored outline.

- **A profile carries its exact curves (`curves2D`), and every copy of it
  must too.** The polygon is samples; `curves2D` records which polygon edges
  lie on which arc / bezier / ellipse (`{start, count, ...}` runs, edge k from
  vertex k to k+1), and extrude, revolve, sweep (profile AND path) and loft
  build exact OCC edges from it, so a bore is one cylindrical face rather than
  one plane per sample (`exactCurveExtrude.test.js`). The runs index the
  polygon's vertices: anything that re-derives or reverses the polygon must
  re-derive or move the runs with it (`extrudeWithLivePolygon`, `windLoop`),
  and anything that copies a profile field by field must copy `curves2D` (the
  sweep tool's copies once dropped it). A profile WITHOUT `curves2D` -- every
  document from before -- stays faceted until a FULL recalculation
  (Recalculate, or a new Resolution) upgrades it (`upgradeProfileCurves`):
  every copy takes its live polygon and curves together. Saved selections
  follow by name -- an exact face carries the `side{k}` name of every facet
  it replaced, and edges every pair of those names -- and a step that fails
  only since the upgrade has the profiles under it pinned back to facets
  (`curves2D: null`, never upgraded again) and the pass re-run
  (`upgradeProfileCurves.test.js`). Keep `null` distinct from `undefined`.
  **A curve has to end ON its corner.** The region finder joins ends up to
  1e-4 apart, OCC won't run a curve to a corner that isn't on it, and
  `BuildCurveWire` then built the wall as flat facets and said nothing: 23
  sketches in the Fusion dumps had such walls, and later fillets were refused
  along them. `settledPieces` (loopPieces.js) moves the corner onto the curves
  that meet there, and a bezier's end to the corner with the direction it
  leaves in kept. Arcs that only touch have no point on both, so there the
  corner's tolerance covers the gap instead. Tell which way round a corner the
  curves leave (`arrangementFaces`) from the pieces as they were DRAWN: from
  the moved ones, a spline leaving a line at a hair's angle crossed over it
  and the outline was lost.
  Cogs and text carry runs too: a cog's root, fillet and tip arcs, built
  fresh from its parameters -- NOT its involute flanks, which stay segments:
  as a B-spline through the samples (run type `interp`, still in the addon)
  they made OCC's rim chamfer erratic (0.1, 0.5, 0.7 mm failed while 0.2,
  0.3, 1 mm took), snapping the spline's end tangents or approximating
  instead were worse, and segments bevel exactly as the old facets did. A
  text shape caches its glyphs'
  beziers as `contourCurves` beside `contours`, so glyph loops are sampled per
  font curve and never simplified afterwards (that would drop vertices the
  runs index).
- **An imported STEP body's recipe is its exact shape.** `importStep` returns
  the shape as BREP text, baked into the body's frame (scene units, Y-up,
  centred on the MESH's bounding box, as `finalizeImportedMesh` centres the
  mesh), and the body carries `regenerator: { kind: "importedShape", brep }`.
  `buildItemShapeLocal` reads it back in both OCC implementations instead of
  sewing the mesh, and the recalc redraws it at the current Resolution with no
  re-centring. Bodies imported before this have no shape left: re-import.
  The BREP is the recipe, so it is never pruned from nested sources like
  `geometryData` is (`importedStepShape.test.js`, `docs/exact-imports-plan.md`).
- **A mesh converted to surfaces builds from its BREP, too.** Convert to
  Surfaces (`meshToSurfaces`) stores the rebuilt shape as `regenerator.brep`,
  refreshed by every recalculation, and `buildItemShapeLocal` reads it back in
  both OCC implementations; only a body whose last rebuild was refused
  (`regenFailed`) is sewn from its mesh.  A later op must never sew a
  converted body's drawing: drawn coarsely it keeps the chords the conversion
  removed (`convertSurfaces.test.js`).
- **A Split's pieces are re-cut from their source, not kept as baked
  meshes.** They used to carry no recipe, so a resolution change (or an
  upstream edit) never reached them -- MultiSystem2's extruded circles stayed
  blocky through four Splits. A plane-split piece carries `regenerator:
  { kind: "split", sourceId, plane, side }`; the recalc re-cuts a Split step's
  pieces TOGETHER (`isSplitGroup` / `regenerateSplitGroup` -- a createGroup
  has no single `geomTargetId`), and a later op builds a piece by RE-CUTTING
  its source too (`splitPieceLocal`, both OCC implementations), framed on the
  recipe's `center` (where the piece's mesh is centred; a piece may have been
  moved since). It used to sew the piece's baked mesh, as for `simplify`: a
  float32 copy whose "flat" faces aren't, so a chamfer the unsplit body took
  at once failed instantly on its piece (`splitPieceChamfer.test.js`). A
  piece whose re-cut was refused (`regenFailed`) still sews its mesh. A re-cut must divide the source AT the plane or
  it is refused: a plane lying on one of the source's faces grazes it and
  OCC's difference returns the WHOLE body. Old documents get the recipe at
  load (`backfillSplitRecipes`: the plane both pieces have a face in, facing
  each other, checked to separate them). Mesh-fallback splits get none
  (`splitResolution.test.js`).
- **A piece of a body separated into its lumps finds its lump by a key, never
  by index.** Such a piece is a Split's too, with `lumps` (every piece's key)
  and `lump` (its own) in place of `plane` and `side`: OCC lists a shape's
  solids in no order to rely on. A key is the lump's centre from the whole
  body's and the cube root of its volume, and `separateSolids` (occ_io.cc)
  hands each piece the lump nearest its key. The recalc stores the new keys
  (`regenerateSplitGroup`), so a piece is followed through many small edits;
  a test's lumps must differ by more than the edit moves them, or a swap is
  right by the rule (`separateBody.test.js`). A Split Edit reads `plane`, so
  it isn't offered for these.
- **A combined body's `originalCenter` must follow its anchor on every
  recalc.** `performCsg` makes the mesh local to its FIRST input's brush
  position, and the recalc stored that as the body's `position` -- but left
  `regenerator.originalCenter`, by which `buildItemShapeLocal` localises the
  OCC rebuild, at its value from creation. Move the first input (a sketch
  edit moving a fused extrude's first prism) and the drawn body was right
  while the rebuilt one was shifted whole by the move, so the next chamfer,
  shell or boolean worked on a body that wasn't where it was drawn.
  `regenerateItems.js` now stores the new anchor for `boolean`,
  `extrudeUnion` and `extrudeCut` (`extrudeUnion.test.js`). That fixed the
  BODY, not the copies ops froze of it before: in the Pi 3 files the
  union's `originalCenter` and its snapshots' sit 0.136 units off the
  position. **This note used to say that put the saved fillet 0.136 off the
  lid. It never did in the app**: the bridge localised combined bodies by
  `position` and ignored `originalCenter`, and the offset was measured under
  vitest (occOps). The bridge was wrong the other way -- a position includes
  any move, so a move made before a combined body's first op was put back
  by that op. Now the bridge honours `originalCenter`, and loading repairs
  the stale ones (`backfillCombinedAnchors`, internals.js): a step that BUILDS
  a combined body always has the two equal, so one with them apart was left
  behind, and every copy of that body is centred on its own position --
  where the app put it before. Never reset the anchor of any other body: one
  that differs from the position is what carries a move
  (`combinedAnchor.test.js`, through the bridge).
- **Frozen sources nest — NEVER let dense meshes ride the chain.** Each op's
  `regenerator.source` snapshot contains the prior item INCLUDING its
  `geometryData` and ITS nested source… stacking ops on one body stores
  O(k²) mesh copies (three 90k-tri displacement maps OOM'd the renderer at
  1.4 GB when the path tracer allocated on top). `pruneNestedSourceGeometry`
  (`textureDisplace.js`) keeps the level-1 baked mesh (the rebuild base) and
  strips `geometryData` from everything deeper — recipes/frames/params stay.
  Apply it when committing any op whose results are mesh-dense, and guard
  unbounded density up front (`assertTriBudget` — both the tool AND regen
  paths; the regen path missing it OOM'd vitest before the guard). Density
  guards are TWO-layer: the pre-flight estimate carries a measured slop
  factor (bisection refinement of pathological OCC wall tessellations ran
  3–10× the equilateral estimate — a 9.4M-tri mesh where 0.6M was expected),
  and `refineMesh` enforces the `HARD_MAX_TRIS` ceiling DURING refinement as
  ground truth. Estimates alone cannot see sliver cascades.
- **An op body saved without `centerOffset` has it worked out, in both OCC
  implementations.** Files from before 2026-05-25 lack the field; occOps
  derived it from where the body sits against its source
  (`chamferCenterOffset`), but the bridge shifted by nothing, so in the app
  the next op on such a body worked on a copy off by the whole offset
  (`bridgeParity.test.js`, now `resultCenterOffset` there too). The
  derivation counts a gizmo move made AFTER the op as offset, so a moved old
  body still rebuilds where it stood before the move -- measured on a
  synthetic push/pull; no document that old exists to check.
- **A profile is placed by its AREA centroid, so it must be BUILT about it
  too.** `buildBrushTransform` places every profile at `polyAreaCentroid`;
  the revolve built its profile about the vertex mean (`polyCentroid`), so
  every revolve sat off its sketch by the difference -- 5 mm on the queen,
  27 mm on the trophy -- while a triangle or rectangle (where the two
  coincide) showed nothing. The e2e flows measured the body and blamed the
  solver. `revolveArgs` now builds about the area centroid and the revolve
  records `centroid: "area"`; one saved before has its `centerOffset`
  measured about the vertex mean, so `buildItemShapeLocal` keeps that centre
  for it until a recalculation rebuilds it (and moves it onto its sketch).
  `revolvePlacement.test.js`. A pipe is built in world and only uses the
  centre to put the profile on its path, so it was not affected.

**Checklist when adding/altering any op or feature that touches existing bodies:**

1. Route through the shared `buildItemShapeLocal` + `buildBrushTransform` +
   `scaleLocal` + `transformShape` path — don't hand-roll a second transform.
2. Honour per-axis scale AND rotation AND position together (full `T·R·S`).
3. For a `csg` with baked `geometryData`, a non-uniform scale uses the baked
   mesh, not a recipe re-derivation.
4. Read the item's live state, not a value cached at create time.
5. Add a regression test in `src/three/occ/__tests__/occ.smoke.test.js` that
   would FAIL if the op ignored scale/rotation/position — assert the OCC world
   bbox equals `display-local-size × scale` (the existing "boolean … respects …
   scale" tests are the template). Prefer an off-centre / non-uniform / rotated
   case, since symmetric ones mask offset and origin errors.

**Keeping the list current:** whenever a new "applies to an earlier state" bug
surfaces, the fix is not done until (a) a regression test lands in the smoke
suite and (b) a one-line landmine is appended above. Treat that list as
append-only institutional memory — the next feature reads it before touching
the rebuild path.

## Tool dialogs: create + edit symmetry

Every tool that produces a persistent output (a `csg` item, a sketch
modification, an offset, etc.) gets BOTH a creation UI and an edit path that
re-opens the SAME UI — never a create-only flow.

- **Creation UI.** 3D Modify tools (Hole, Shell, Push/Pull, Emboss, Draft,
  Revolve, …) use a bottom-bar overlay (`overlayBar.js` — `BAR_STYLE`, `LBL`,
  `barBtn`, `pickBtn`) with pick phases and a live, debounced ghost preview
  (`useDebouncedPreview`, `useEscapeKey` from `inputs.jsx`). Simpler
  parametric creators (Box, Plane, Split, Mirror, Pattern) use a portal dialog
  mounted in `Viewport.jsx`. A phase machine in `uiSlice.js` (e.g. `holeTool`,
  `embossTool`) holds the in-progress picks/params; Cancel/Esc removes the
  in-progress output via the per-item/per-sketch undo.
- **Committed output carries its recipe.** Confirm writes a `csg` item whose
  `regenerator: { kind, …sources, …params, regeneratedAt }` can rebuild the
  geometry from its live sources; `regenerateItems.js` re-derives it when an
  upstream sketch/body changes.
- **Edit re-opens the same UI.** The Timeline step gets an **Edit** button
  (`beginHoleEdit`/`beginEmbossEdit`/…) that re-enters the tool's params phase
  seeded from the frozen recipe, plus **Retarget** where a source can be
  re-picked. Editing updates the entry IN PLACE (`updateHoleEntry`,
  `updatePushPullParams`, `retarget*Entry`) — no new timeline step.
- **A step that MAKES bodies edits the same way** (pattern, mirror, Boolean,
  plane-cut Split, Plane, generative design): `begin*Edit`
  (uiConstructToolsSlice; `beginOptimiseEdit` in stressSlice) opens the
  dialog on the step BEFORE, seeded from the recipe, and Update calls
  `updateCreatedEntry`, which keeps every body's id so later steps still name
  it. A step that consumes its inputs passes `consumes` and `consumed`: an
  input no longer used comes back from that step on, a new one is hidden. A
  Plane keeps the base and adjustments it was made from (`planeInputs`), or
  the Edit could only start from where it ended up.
  **Sketches on an edited Plane move with it** (`carrySketchesWithPlane`,
  `planeSketches.js`). This note used to say they did not, which was the
  behaviour, not a rule: a sketch clicked onto a plane keeps a COPY of the
  frame (it only records the plane as `hostSolidId`), and so does everything
  made from it -- an extrude's frame, a fused extrude's prisms in
  `extrudeDefs`, an emboss's profiles, and every frozen `source` snapshot of
  them. The Plane Edit gives each of those copies the plane's own rigid move,
  and moves later `transform` steps of the sketch and its extrudes (absolute
  poses, which would otherwise put a body back). A step built on such an
  extrude needs nothing more: its snapshot moved, and the recalc re-anchors
  its position (`planeSketches.test.js`, shells and a fused boss included).
- **Sketch-value edits mirror this too.** A dimension / offset / chamfer size
  opens the shared distance-input overlay (`SketchOverlays.jsx`); double-clicking
  the committed constraint re-opens the same input seeded from its stored value,
  and Cancel restores the prior value (offsets live-preview, so Cancel re-previews
  the original rather than undoing).

When adding a new output-producing tool, follow this: build the create overlay/
dialog, store a regenerator recipe, and wire a Timeline Edit (and Retarget where
sources are picked) that reuses the creation UI.

## Misc

- **Icons are SVG files in `cad-icons/`, drawn with `<SvgIcon name=... />`.**
  The owner edits them in Affinity Designer, so a file must work as saved
  from there: `cleanIconSvg.js` strips the editor's extras and prefixes ids,
  and pure magenta `#FF00FF` means `currentColor` (a drawing program can't
  author it). Never hand-write a new `<svg>` icon into a component; add a
  file. `cad-icons/README.md` is the workflow, and `iconFiles.test.js` fails
  on a name with no file.
- **The app window never navigates.** A web link calls
  `window.electronAPI.openExternal(url)` (main opens http(s) only in the system
  browser; anything else is refused). `main.cjs` backs this up: a new-window
  request or a navigation to another origin is cancelled, and a web address
  goes to the browser instead. In e2e, Playwright keeps waiting on a navigation
  the app cancelled and will not click anything afterwards, although Electron
  reports it isn't loading and the page works -- so a test that provokes one
  does it LAST (`smoke.spec.js` "license links ...").
- **Persistence is load-once, write-through -- and the store exists only
  after the load.** `src/store/db.js` fetches settings, the project list and
  the active project's data once (`initDb`, before `main.jsx` imports the app),
  serves reads from that cache, and writes through asynchronously; a project
  is `loadProject`ed before a switch reads it, so project switch / create /
  delete / duplicate are async. It used to be ~25 synchronous IPC calls, which
  an iPad web view can't make. The one synchronous channel left
  (`dbCallSync`) is for writes made while the window unloads. Because
  `window.__store` now appears a moment after the page loads, an e2e
  `beforeAll` must wait for the app (`.toolbar`) before ANY test touches the
  store: a failure restarts the worker, and the next test otherwise meets an
  app still loading (`smoke.spec.js` lost two tests that way).
- **A new item's id comes from `maxItemId(history) + 1`, never a local
  count.** Four hand-rolled counters scanned only single `create` steps and
  missed a Split's `createGroup` pieces: in MultiSystem2 a new sketch took a
  deleted piece's id and a merged extrude took the surviving piece's, so two
  objects shared an id (a doubled object-list entry; the extrude Edit opened
  on the piece). `itemIdAfterSplit.test.js` fails if that counting pattern
  reappears anywhere in `src`.
- **User navigation finishes a running camera tween first.** Home, a
  view-cube face and sketch entry/exit animate through `cameraAnimRef`, and
  each tween's `onComplete` sets the orbit angles to its end pose -- so an
  orbit, pan or zoom made while one ran was silently undone when it ended.
  `navigation.js#finishCameraTween` jumps the tween to its end (running its
  `onComplete`, which also saves the view or leaves a sketch) before applying
  the input. Cancelling instead would skip those side effects. On a slow
  machine the tween's end landed mid-drag in `touch-input.spec.js`, losing 4
  to 6 of 8 orbit steps; `mouse-navigation.spec.js` pins it.
- **A body's outline is its REAL edges, not a crease detector.** The default
  `EdgesGeometry` (1 degree) drew every seam between the triangles of a curved
  face, so an exact cylinder showed 45 lines down its side and looked faceted
  though its surface was exact and smoothly shaded. OCC results now carry
  `geometryData.edges` -- index pairs into `positions`, from `TessellateInto`,
  leaving out seams and edges between faces that meet smoothly -- and
  `bodyOutline` (sceneBuilder.js) draws exactly those; a plain extrude builds
  its own from its loops and curve runs (`extrudeOutline`, an upright line
  only at a real corner). The indices follow the vertex order, so any op that
  reorders or welds vertices must drop `edges` (the mesh then falls back to
  the crease detector), and `geometryPack.js` must keep carrying them (`e`).
  Primitives use a 20-degree crease threshold. `bodyOutline.test.js`.
- The `_cameraControls` slot on the store is a deliberate non-reactive
  handle for toolbar buttons that need access to viewport helpers (eg
  `dropSelectedToGround`). Don't `useStore.subscribe` to it.
- Per-frame constant-on-screen-size scaling for the axis indicator,
  transform handles, the orbit pivot's spot, and bounding-box dimension labels
  happens in
  `cameraControls/animateLoop.js` — don't scale them elsewhere or the
  per-frame pass will fight you. Each entry caches its authored scale
  on userData.baseScale on first sight.
- **Sketch constraint markers are the toolbar's icons, OFFSET from their
  anchor in screen pixels** (`sceneObjects/constraintIconSprites.js`:
  `CONSTRAINT_ICON_OFFSET_PX`, `CONSTRAINT_ICON_SIZE_PX`). Each is a sprite whose
  `center` is moved off the quad, so the anchor stays on the geometry while the
  picture sits beside it; the render loop sizes it in pixels every frame. A
  distance's marker is tied to its value label instead (`besideLabel`) and is
  re-placed every frame beside the label's TEXT, whose on-screen width changes
  with the view. The
  artwork is the same component the toolbar renders
  (`components/icons/constraintIconArt.jsx`) -- change an icon there, not in
  two places. Anything that hit-tests a constraint must go through
  `constraintIconScreenPos`, which adds the offset; projecting
  `constraintIconLocalPos` alone aims at the anchor, where the marker no longer
  is (an e2e click that did that silently selected the point underneath).
- **Components are the tree's folders.** The UI says "Component"; the data
  model is still `folders` / `folder-N` ids. A component can carry a
  `motion` (rotation about, or a slide along, a picked axis) -- saved on the
  folder, and folders are now written into the .pcad (they used to be lost on
  a file round trip). Playing a motion is DISPLAY ONLY
  (`componentMotionTool.js` moves meshes from a captured rest pose and puts
  them back); it never touches items or the timeline. So are a component's
  eye and Solo: the eye is a `hidden` flag on the folder, applied by
  `finalizeVisibility` (`hiddenByComponents`, `soloShows`), never written into
  the timeline's `hiddenIds` -- which also hold bodies a boolean consumed, so
  showing a component that way would bring those back. A component is
  SELECTED apart from objects (`selectedFolderIds`, beside `selectedIds`):
  the tools and the viewport read `selectedIds` as item ids, and a folder id
  there would reach every one of them. The Objects header's Delete reads
  both (`deleteSelection`). Collision detection
  (`componentCollision.js`, three-mesh-bvh) counts only surfaces that CROSS:
  coplanar faces and faces meeting along a shared edge are contact, and pairs
  already crossing at rest (a pin in its hole) are ignored for that run. The
  BVH is built `indirect` -- by default it reorders the rendered geometry's
  index in place, which picking reads.
- **A direction residual can be satisfied by collapsing the line.** Direction
  holds at any length, and a horizontal, vertical or coincident residual shrinks
  to nothing with its line. An angle dimension no sketch could make (both lines
  already pinned to axes) came back `ok` with one line 5e-6 units long, reading
  exactly 30 degrees. The dimension's residual now carries a hinge on each line's
  length (`MIN_ANGLED_LINE`). Check the geometry, not just `ok`, when a test
  expects a refusal.
- **A bezier's solver variables are its two ends, named `p0.x`, `p0.y`,
  `p3.x`, `p3.y`.** It used to have none. In a sketch of beziers alone the
  solver then had nothing to solve and handed a drag back unchanged, so a
  dragged curve came away from the one joined to it; with a line in the
  sketch, a drag that needed a bezier to follow failed its solve and froze.
  Each handle rides with its end, as dragging the end moves it. `varFields`
  now names nested fields, so read one with `fieldValue`, never `shape[f]`
  (that silently reads `undefined`). A bezier no constraint names gets no
  variables: an imported spline is dozens of unjoined pieces, and 300 of them
  as variables took one drag solve to 97 s. A joined chain still costs what
  the same chain of lines does (4 s a move at 100; the dense solve is the
  sketch's whole size).
- **Selection highlights are scene objects, not part of the sketch group, and
  each kind has to be moved by name.** A click draws a single highlight; a
  shift-click then starts a multi-selection and clears the selected ELEMENT, and
  it used to leave that drawn highlight behind. With no element to say where it
  belonged, nothing moved it again: applying Parallel, Angle or Midpoint left the
  first line's highlight at the old place until deselection. Rings were skipped
  too, since only `Line2` has `setPositions`. `selectionHighlights()` reports
  where each is drawn; `sketch-selection-highlight.spec.js` compares that with
  the geometry. Pending pick highlights belong to their tool and clear when the
  constraint mode changes.
- **The draw field holds the focus, so sketch shortcuts wait while it is open.**
  From the first click of a line or circle, keys go to
  `SketchDrawLengthOverlay`, and its Escape cancels the shape. An e2e test must
  not assume a suggestion list is open: there, Escape closes the list instead.
- **Text and the cog are "contour primitives": one shape, several cached closed
  outlines relative to its `x, y`, locked by a same-named constraint.** Their
  outlines bypass the pairwise-intersect loop finder (`closedLoops.js` feeds
  them in directly) and are drawn contour by contour (`sketchOverlays.js`
  `contourShape`); deleting the constraint explodes them into lines. A new
  primitive of this kind has to be added to BOTH of those, to `translateShape`
  / `rotateShape` / the extent points in `sketchGeometry.js`, to `sketchTrim`'s
  skip list, and to the double-click editor list in `sketchClickHandler.js`.
  An outline must have no zero-length segment: OCC's wire builder rejects the
  whole profile (the cog's first cut had a duplicated base-circle point).
  Text can also follow a path (`textOnPath.js`): the shape is still `text`,
  with `path: { offset, align, flip, spacing, below, mirror }` (`mirror` only
  from a Fusion import, and carried through the dialog unseen), and a `textPath`
  constraint names the picked shape by `pathIdx`. The path runs on through
  every line, arc and bezier joined end to end with it by coincidents
  (`pathChain`), so hand `makePathTextShape` the chain, not
  `shapes[pathIdx]`. Its contours are re-laid by `applyDerivedShapes`
  (`sketchDerived.js`), the one chain that also re-derives mirror and pattern
  copies -- a store path that moves sketch shapes without it leaves the text
  behind -- and, since a join can lengthen or cut the path, by
  `applyTextPathConstraints` wherever constraints are added or deleted
  (`addSketchShape(s)`, `addSketchConstraints`, `deleteSketchConstraint`).
  A text shape's `contours` are therefore NOT always straight text
  at its anchor: rebuild one through `makePathTextShape` when it has `path`,
  never `makeTextShape` (`ensureTextContours` does this).
- **A volume check can't see mirrored lettering.** Three Fusion designs extrude
  text against its sketch's normal; trying the other way and keeping it when
  Fusion's volume matched "fixed" them, with the letters back to front. The
  text's outline showed it: a text drawn on a sketch's far side is a mirror
  image in it (`letterPose.js`). Before trusting a match by volume, ask what
  else has that volume.
- **opentype.js refuses a whole font for one character map it can't read.**
  Format 6 (Helvetica, Times, Courier, Silom...) left those fonts listed in the
  Text dialog and failing to load, silently. `withReadableCmap` rewrites it as
  format 12 first; every parse of a font file goes through it
  (`ttfLoader.test.js`).
- **Sketch region finding enumerates EVERY simple cycle -- and that explodes
  on overlap.** `findClosedLoopsWithShapes` returns each cycle through the split
  arcs/lines, which includes every union of adjacent regions, and
  `groupLoopsWithHoles` is all-pairs over them. Six overlapping circles (a
  pasted set of three concentric circles nudged over its original) gave 6211
  loops / 1.28M points and 142 s of grouping on the main thread: the whole
  window stopped taking input, with nothing in the console. The DFS step budget
  did not help -- it bounds the search, not the OUTPUT. Past
  `MAX_ENUMERATED_CYCLES` (128) the finder now returns the arrangement's faces
  instead (`arrangementFaces`: half-edge tracing, linear); below it the output
  is unchanged, because saved extrudes are matched against it, unions
  included. The same goes for a search that runs out of its step budget: it
  used to keep the cycles found so far, and depth first those can be almost
  none -- four nested rectangles crossed by four lines closed two of 37
  regions, and a Fusion import's two extrudes on that sketch found no
  profile. Region finding runs on EVERY sketch change, so anything slow here
  is paid per nudge, and a recalc asks again for every prism built on a
  sketch, frozen copies included: that import spent 91% of its time (860
  searches of 100 ms in 13 steps) re-finding one sketch's regions. Results
  are now cached by CONTENT (`loopCache.js`: the shapes' JSON, so an
  in-place edit is searched again; copies handed out, so a caller can't
  change the next answer). The faces count each plain loop ONCE: tracing
  gives a letter's outline both as a face and as the outline round it, and
  both used to be returned, so a counter came out as two holes of the letter
  and Fusion's profile of it matched nothing. And past `MAX_PIECES` (10,000
  pieces after division) the finder returns no regions at all. That limit was
  2500, for a node merge that scanned every node per end point; a Fusion
  sketch of lettering at 3088 pieces then had nothing to extrude. The merge is
  a grid lookup and the hole grouping skips parents by bounding box now (all
  585 sketches of the Fusion dumps came out identical, 3x faster); the
  limit's comment has the times measured near it. Past the limit, a region that is SEVERAL faces together
  is no region at all; a profile that needs one (a Fusion loft section of
  five profiles in a 31-shape sketch) records the shapes bounding its faces
  (`withinShapes`) and `extrudeWithLivePolygon` re-finds it among those alone
  (`csgUtils.js#regionsAmong`), falling back to the whole sketch once they no
  longer bound it. Also: a line is divided where another CROSSES it
  (`lineCrossIntersect`) AND where another non-parallel line ENDS on it
  (`lineEndsOnLine`, a T-junction). Crossings alone used to be the rule, so a
  line drawn from one side of a rectangle to the other, ending on both, made
  no region: a cabinet panel's 0.2-wide strip couldn't be picked to extrude.
  Circles and ARCS are divided the same way: where a line, circle or arc
  crosses them and where one ENDS on them, and an arc ending partway along a
  line divides the line as a T. Until then arcs were never divided at all and
  a line ending exactly on a circle didn't divide it, so a Fusion medal's hook
  (a leg crossing an arc over a hole) had no region; the import's area-only
  match then extruded the hole as a disc instead. A BEZIER ending on a
  line, circle or arc divides it too (`bezierEndsOn`): a Fusion spline
  imports as beziers, and the label cog's end on circles' rims, so its lobes
  had no region. A bezier is divided too, where anything crosses it or ends
  partway along it, into exact cubics (`bezierLineContacts`,
  `bezierRoundContacts`, `bezierBezierContacts`, `bezierPieces`). It wasn't
  at first, and a Fusion spline crossing a line made a loop that ran the
  whole spline and crossed itself: its area came out as the DIFFERENCE of
  the regions either side, which no profile matched. Two beziers drawn ALONG
  each other (a spline drawn twice) divide only where one ends on the other:
  halving them took every piece's end for a crossing, each copy came out as
  288 pieces, and a Fusion bookmark went past the 2500-segment limit
  (`searchLoops`) and lost every region. Two that cross at a slight angle just
  short of where one of them ENDS on the other meet once, at that end
  (`runTogether`): taken as two meetings, a lamp shade's blades each had an
  edge 1.1 um long, which no fillet would run along. And a loop inside
  another is its HOLE only when strictly inside, or when it meets the outline
  at ONE place and shares no edge with it (a disc sitting on an arc leaves
  the rest one piece, pinched there, which is Fusion's profile): the parts
  either side of such a line touch the outline they tile, and as holes they
  left the outer loop a region of no area that OCC built into a broken prism
  -- fused with the parts, it lost the strip from the extrude. A loop's
  parent has to hold a point INSIDE the loop, not its vertex centroid, which
  for a house outline with a door notch lies in the doorway: a keyring's
  inner house was refused by the house round it and became a second hole in
  the plate (`interiorPoint`, polygonUtil.js). Splitting at T-junctions also
  makes a construction leg laid ALONG a side (the project box's screw-hole
  legs) duplicate the piece of side it covers; duplicate straight pieces
  between the same two nodes are dropped, keeping the earlier shape's, or the
  outline named the leg and the plate's extrude lost its match. And a loop
  that runs STRAIGHT past a T-junction joins the two pieces back into one
  edge (`mergeThroughT`): left split, the lid plate's outline had a vertex
  where each leg ended on a side, the extrude built each side as three faces,
  and push/pull could no longer offset the lid's faces together. A probe that
  compared regions by area and shapes called them identical; count the
  vertices. Crossing splits are NOT merged -- saved `side{k}` face names count
  those vertices (`loopFaces.test.js`). Two lines overlapping ALONG one line
  divide each other where each ends (`lineEndsOnLine`'s `along`; they used to
  be skipped as parallel, so an LCR meter's side drawn as two overlapping
  lines dangled and its strip was no region). The shared piece is one edge
  drawn twice, which the node graph drops, and the outline joins through an
  overlap's end only where nothing else divides there (`alongNodes`): a curve
  crossing at that end keeps its vertex, and overlap ends never count as
  T-junctions for the same-line merge, or a long line that won the shared
  piece would merge straight through the crossing. Sketches with such
  overlaps can change vertex counts (24 of the 585 dump sketches changed, 9
  of them in vertex counts: slivers and doubled regions gone, same-line
  merges at T-junctions). A circle drawn twice is one loop, and a line within
  1e-9 of a circle touches it once. Divided, a curve drawn twice is one edge
  too: arc and bezier pieces between the same two nodes through the same
  middle are dropped like straight ones. Only straight ones used to be, and
  a fan's two rings drawn twice doubled every cycle through them until the
  sketch passed the enumeration limit and came back as one region of ten.
  An ellipse is divided where a line crosses it or ends on it, into
  `ellipseArc` pieces whose curve run is the whole ellipse (the addon builds
  the stretch between the run's ends, the way round its middle vertex lies).
  Circles, arcs, beziers and other ellipses divide one where they cross it
  (`ellipseCurveContacts`, found by stepping round it: a bookmark's two
  ellipses overlap in a lens 0.03 mm wide; `bezierEllipseContacts`). In a loft
  or sweep (`BuildWorldCurveWire`) such a piece stays sampled segments: that
  path only knows a WHOLE ellipse.
- **The 3D ground ruler is centred on the RAW camera target — never add a
  screen-space shift to it.** The compact axis indicator shifts right by
  `camRight * halfPanelWidth` to clear the left panel, but `camRight` rotates
  with the view; applying that same shift to the spread-out ruler swept the
  whole grid of numbers around the target on every orbit ("the ruler jumps
  when rotating after a pan"). `updateRuler3D` takes `targetRef.current.x/z`
  directly.
- **A ruler row viewed edge-on garbles into overlapping text — this is
  expected geometry, not a position bug.** Each label is scaled to render at a
  CONSTANT on-screen size regardless of distance (`animateLoop.js`'s
  `gizmoScale` per label), but that only fixes apparent SIZE — it can't fix
  POSITION compression. When the camera's forward direction swings close to
  parallel with a row's own axis (continuous during any orbit), evenly-spaced
  world points compress toward the vanishing point and same-size neighbouring
  labels overlap into an illegible cluster. The fix is `ndcGapPx` +
  `rulerFadeOpacity` (`sceneSetup.js`): project the label and its next grid
  step through the camera, measure the actual on-screen pixel gap, and fade
  the label out below a legibility floor — don't try to reposition anything,
  the positions are already world-stable and correct (`rulerFade.test.js`).
- **That crowding check must not project a "next step" point that's BEHIND the
  camera.** `Vector3.project()` doesn't clip it — it divides by a negative w
  and can flip/explode the NDC coords — spiking the measured gap to garbage
  and snapping a label's opacity discontinuously (a blink/teleport) instead of
  fading smoothly. `pointBehindCamera` (`sceneSetup.js`) gates the check: skip
  it and stay fully opaque when the neighbour is behind the camera's view
  plane, since it isn't actually crowding the on-screen label.
- **The 3D ground ruler's cross-point is rebuilt fresh, every frame, from the
  CAMERA's own forward ray — never from `targetRef.current` (the orbit pivot).**
  `navigation.js`'s `setOrbitAnchor` (fired on the FIRST tick of a new
  Shift+scroll session) reassigns that pivot INSTANTLY, in one frame, to
  wherever the screen-centre ray hits — the model's surface once "Home" has
  framed it, i.e. on essentially every rotate right after resetting the view
  (measured directly against `test-files/bad-cut-extrude.pcad`: target
  `(0.42,-1.20,2.56)` → `(2.62,1.00,4.76)`, camera distance 30.1 → 26.3, in one
  frame). Three rounds of gliding the tracked centre past that reassignment
  (position-only threshold, then position+viewHeight, then a smoothstep ease)
  each closed one gap but not the next — the deeper problem was chasing a
  bookkeeping variable that can be arbitrarily reassigned at all. The fix:
  `groundRayCrossing` (`sceneSetup.js`) takes the camera's position + its
  ACTUAL forward ray through the centre of the _visible_ 3D area (canvas minus
  the left panel) and intersects it with the ground, called fresh every frame
  with no persisted "target" reference. The camera's true orientation has no
  discontinuity — it only ever changes by exactly how much input actually
  rotated it — so this needs no smoothing at all. Orbiting around a
  ground-level pivot keeps the crossing point pinned almost exactly to that
  pivot throughout, matching the old behaviour for the common case, but
  leaves nothing for the anchor-recentre to unsettle. Verified against the
  live repro: the fine tier (105 labels) no longer flips at all through the
  same rotate that used to flood it in one frame.
- **The ruler's ground-ray crossing read the camera's transform ONE FRAME
  STALE — every wheel tick while rotating flickered the numbers on the
  off-axis coordinate.** `renderer.render()` (end of `animate()`) is what
  normally refreshes `camera.matrixWorld` via the scene graph (the camera is
  `scene.add`ed), but the ruler block reads it EARLIER in that same frame
  (`unproject`/`project` for the ground-ray and label-fade projections).
  Without an explicit `cam.updateMatrixWorld()` first, the FIRST rendered
  frame after any position/orientation change (each wheel tick while
  rotating) computed the crossing from the PREVIOUS frame's transform, then
  self-corrected the very next frame once `render()` caught up — confirmed
  by instrumented logging showing the SAME `camPos` producing two different
  `(x,z)` values, the first one only ever appearing for exactly one frame.
  Visually this read as "the ruler numbers jiggle on the opposite axis to
  the one they label": each label's OWN-axis coordinate is quantized to a
  grid step (invisible for a one-frame swap unless it's near a step
  boundary), but the ROW's off-axis coordinate (`cz`/`cx` shared by the whole
  row) is continuous and flickered directly. Fix: `cam.updateMatrixWorld()`
  at the top of `animateLoop.js`'s per-frame UI-overlay block, before
  anything reads the camera's world transform. Not covered by an automated
  test — it's a render-loop frame-ordering issue, not a pure-function bug,
  and a screenshot-diff test risks GPU-timing flakiness; verified only via
  instrumented reproduction (see this bullet and don't regress the ordering).
- **`panelAwareLookAt`'s compensating yaw used the WRONG rotation axis —
  the pivot swung left/right as the view was rotated up/down (pitch
  changed).** It used `camera.rotateOnWorldAxis(worldY, angle)`, which is
  only equivalent to a pure horizontal-NDC shift when the camera is looking
  level (pitch 0) — as pitch moves away from level, rotating around the
  WORLD Y axis instead of the camera's OWN current up vector picks up a
  roll-like component, so the resulting NDC-x shift of the pivot varies with
  pitch instead of staying constant. Fix: `camera.rotateOnAxis(localY,
angle)` — `rotateOnAxis` treats its axis as LOCAL (object-space), i.e. the
  camera's own up post-`lookAt`, which keeps the yaw a pure horizontal shift
  at any pitch. `panelAwareLookAt.test.js` pins this directly (a pure-camera
  unit test, no e2e needed): project the pivot at a spread of pitch angles
  and assert NDC-x stays constant — confirmed this test actually fails
  against the old `rotateOnWorldAxis` code (a real ~0.09 NDC swing at pitch
  ±1.4 rad), not a tautology.
- **The orbit-anchor ring itself had the same "wrong centre" bug — and fixing
  only the raycast (not the camera's actual orientation) left it half-fixed
  AND introduced a new jerk.** `getOrbitAnchor` raycasts through
  `(panel/canvasW, 0)` instead of raw NDC `(0,0)`, matching `handleHome`'s
  visible-area centring. But `camera.lookAt(target)` ALWAYS puts `target` at
  raw NDC `(0,0)` no matter which world point `target` is — a structural
  property of a symmetric lookAt, proved by measurement (shifting which point
  is picked only shifts the rest of the scene the wrong way once the camera
  re-centres on it). So sampling the anchor off-centre and then `lookAt`-ing
  onto it is a REAL camera reorientation, not a no-op: on `bad-cut-extrude.pcad`
  after a plain pan, the first Shift+scroll tick recomputed `targetRotationY`
  from 0.785 to a base of 0.668 (a real ~6.7° swing) purely from this
  mismatch — "holding shift while panning jerks back to a previous spot".
  Fix: `panelAwareLookAt` (`sceneSetup.js`) calls `camera.lookAt(target)` then
  applies an ADDITIONAL yaw (`rotateOnWorldAxis`, sized from the camera's
  horizontal FOV) so `target` renders at NDC `(+frac, 0)` — the visible area's
  true centre — instead. This must be the ONLY panel-compensation mechanism,
  applied at EVERY 3D-view (non-sketch) lookAt call site: initial camera
  creation (`sceneSetup.js#createCamera`), every `navigation.js` pan/zoom/orbit
  branch, the Home/orientation-change tween (`animateLoop.js`), and the
  projection-mode-switch camera recreation (`useViewportCamera.js`) — missing
  even one reintroduces the mismatch at that boundary. Two things that already
  assumed the visible-area centre (`getOrbitAnchor`'s raycast and the ruler's
  `groundRayCrossing`) were already correct and stayed unchanged; `handleHome`
  dropped its own asymmetric `frame` parameter (would double-compensate now
  that the tween's lookAt does it) and the axis indicator dropped its
  `camRight`-based manual shift for the same reason. Verified empirically: the
  pivot's projected NDC-x stayed ~0.1456 (`= panel/canvasW`, exactly the
  expected visible-centre value) across Home, a pan, and every subsequent
  rotate tick — where before the fix it would read ~0 (raw canvas centre).
- **Orthographic views get the panel compensation as a VIEW OFFSET, not a
  turn.** `panelAwareLookAt` used to return early for an orthographic camera,
  so its pivot sat at the raw canvas centre, 125 px left of where perspective
  put it, and every projection switch slid the model sideways. A yaw would tilt
  a parallel view off true (Front no longer face-on), so orthographic uses
  `camera.setViewOffset` (`applyPanelViewOffset`), refitted on resize and
  cleared each frame in sketch mode, which frames by plain `lookAt` at the raw
  centre. The same switch keeps the pivot's on-screen SIZE
  (`orthoHeightMatching` / `perspectiveDistanceMatching`) -- except on entering
  a sketch, which opens on its fixed 20-unit frame; matching there broke five
  sketch specs that rely on it.
- **Re-anchoring the orbit pivot on every NEW Shift+scroll session — even
  when nothing panned in between — drifts the pivot on a mere PAUSE.**
  `getOrbitAnchor`'s panel-shifted crosshair ray is not the rotation axis
  itself; as the camera orbits a fixed `target`, that ray sweeps a cone
  around it rather than tracing the same 3D point. Re-sampling it (which used
  to happen unconditionally whenever `shiftScrollSessionTimer` had lapsed —
  the ring-hide timeout, ALSO reused as "should I re-anchor") lands on a
  nearby but different point than the existing `target` even with the camera
  completely stationary, at a magnitude that scales with distance-to-surface
  — "hold shift, rotate, pause half a second, rotate again: view jumps".
  **First attempt (event-classification flag, insufficient) then GROUND-TRUTH
  fix (`navigation.js`):** a boolean set by "did a pan branch run this event"
  fixed every synthetic repro but real trackpad hardware can still deliver a
  wheel event MISCLASSIFIED as a pan during what the user experiences as one
  continuous rotate gesture (a momentum-scroll tail after an earlier real pan,
  or a modifier-key race on the first event of a new gesture) — the flag
  can't tell a genuine pan from a misclassified blip, so it can still
  re-anchor onto a bogus point. The robust fix compares AGAINST GROUND TRUTH
  instead of trusting event classification: every session start still
  raycasts a fresh anchor, but only APPLIES it (`setOrbitAnchor`) when it
  differs from the EXISTING `target` by more than `ANCHOR_STABLE_FRACTION`
  (5%) of the current view distance — scaling with distance matches "varies
  with zoom" directly. Below that, it's resampling noise (a pause, OR a stray
  sub-threshold blip that nudged `target` by a hair) and is left alone,
  keeping only the ring redrawn. A real, deliberate pan moves the visible
  centre by far more than 5% of view distance, so it still re-anchors
  correctly. `orbit-anchor-session.spec.js` pins both directions (pause alone
  must not move `getViewTarget()`; a pan before rotating still must) — a
  third case (a tiny non-shift "blip" injected mid-pause) was hand-verified
  to no longer amplify into a full re-anchor jump, though hardware-specific
  momentum/modifier-race timing couldn't be reproduced in Playwright's
  synthetic wheel events, so treat real-device testing as the final word here.
- **A ruler-centring fix needs to be verified with SCREENSHOTS at realistic
  frame intervals, not just a numeric log of state.** An earlier glide
  attempt's numeric trace looked "gradual enough" (tier flipping over several
  ticks), but screenshotting the same rotate at 20ms intervals showed almost
  the entire label set changing within the first couple of frames — an
  ease-out cubic front-loads ~24% of its motion into the first 9% of its
  duration, which is mathematically continuous but visually indistinguishable
  from a snap. Keep this in mind for ANY future "is this transition smooth"
  claim on this ruler.
