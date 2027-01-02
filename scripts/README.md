---
summary: "Repository script entry points and compatibility notes"
read_when:
  - Looking for an existing script before adding a new one
  - Running repository checks, tests, docs, Docker, release, or GitHub helper scripts
  - Updating package scripts or CI workflow script references
title: "Scripts Directory"
---

# Scripts Directory

The `scripts/` directory contains repository tooling used by local development,
CI, docs publishing, releases, Docker proof, and maintainer operations. Prefer
the package-script entry points in `package.json` when one exists, then read the
underlying script before running it directly.

## Compatibility

Many scripts are stable paths referenced by `package.json`, GitHub Actions,
docs, and maintainer runbooks. Do not move, rename, or regroup scripts only to
improve taxonomy. A directory migration needs an explicit maintainer-approved
compatibility plan for package scripts, workflows, docs snippets, and any raw
script paths users may have copied.

This index is a discovery aid for the current flat layout. It does not define a
new directory taxonomy.

## Common Entry Points

| Area            | Prefer                                                                         | Notes                                                                                                               |
| --------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| Build           | `pnpm build`                                                                   | Runs `scripts/build-all.mts`; use specific build scripts only when debugging a build stage.                         |
| Changed checks  | `pnpm changed:lanes --json`, `pnpm check:changed`                              | Lane classification lives in `scripts/changed-lanes.mjs`; changed-file checks live in `scripts/check-changed.mjs`.  |
| Docs            | `pnpm docs:list`, `pnpm docs:check-mdx`, `pnpm docs:check-links`               | Backed by `scripts/docs-list.js`, `scripts/check-docs-mdx.mjs`, and `scripts/docs-link-audit.mjs`.                  |
| Formatting docs | `pnpm format:docs:check`                                                       | Uses `scripts/format-docs.mts`; use write mode only when intentionally formatting docs.                             |
| Lint            | `pnpm lint`, `pnpm lint:core`, `pnpm lint:all`                                 | Wrapper scripts keep oxlint behavior aligned with repo config.                                                      |
| Targeted tests  | `pnpm test <path-or-filter>` or `node scripts/run-vitest.mjs <path-or-filter>` | Avoid bare `vitest`; it can start watch mode.                                                                       |
| Changed tests   | `pnpm test:changed`                                                            | Uses the repo's changed-test resolver instead of a broad Vitest run.                                                |
| Docker proof    | `pnpm test:docker:all`, `pnpm test:docker:rerun`, `pnpm test:docker:timings`   | Use the planner/rerun helpers before launching broad Docker work.                                                   |
| Live proof      | `pnpm test:live`                                                               | Live checks require the matching environment and credentials.                                                       |
| Release checks  | `pnpm release:check`, `pnpm release:beta`, `pnpm release:candidate`            | Release scripts are maintainer workflows; read release docs before use.                                             |
| GitHub reads    | `scripts/gh-read`                                                              | Uses a GitHub App read token when configured, leaving normal `gh` login for writes.                                 |
| Commits         | `git add <files...>` then `git commit -m "<message>"`                          | Stage only the intended files for each commit.                                                                      |
| Remote proof    | `node scripts/crabbox-wrapper.mjs ...`                                         | Use when the current host lacks the required isolation, OS, device, or capacity; sync each run and reuse the lease. |

## Seal an install smoke candidate

From a trusted harness checkout, `node scripts/install-smoke-candidate-payload.mts seal`
requires Go 1.20 or newer on `PATH` to build its standard-library archive reader offline.
To seal on a host with only Node, supply a reader built for that host's OS and
architecture from the same trusted harness revision. On a matching build host, run:

```sh
CGO_ENABLED=0 GO111MODULE=off GOTOOLCHAIN=local GOPROXY=off \
  go build -trimpath -o install-smoke-archive-reader scripts/docker/install-sh-smoke/archive-reader.go
```

Transfer that executable through your trusted tooling channel. Set `ARCHIVE_READER`
to its absolute path. Supply the source archive, the directory containing
`candidate.tgz`, an empty output directory, and the producer's identity:

```sh
node scripts/install-smoke-candidate-payload.mts seal \
  --archive-reader "$ARCHIVE_READER" --archive "$SOURCE_ARCHIVE" \
  --package-dir "$PACKAGE_DIR" --output-dir "$OUTPUT_DIR" \
  --repository "$TARGET_REPOSITORY" --target-sha "$TARGET_SHA" \
  --harness-repository "$HARNESS_REPOSITORY" --harness-sha "$HARNESS_SHA" \
  --run-id "$RUN_ID" --run-attempt "$RUN_ATTEMPT"
```

The workflow's `candidate-packager` image already contains the matching reader at
`/usr/local/bin/install-smoke-archive-reader`. The `verify` command needs only Node.

## Compare packaged SDK runtime exports

Run `node scripts/report-plugin-sdk-runtime-exports.mts stable.tgz candidate.tgz`
with two packed OpenClaw releases. The report lists missing JavaScript names
and subpaths for SDK entries that had a `default` target and no `types`
condition in the first package. It reads export statements without loading
the modules. Missing targets and unresolved wildcard exports stop the scan.

Use these differences to investigate internal consumers. A listed name
does not establish a public contract. The typed SDK check stays separate.

## Test runtime in logs

The Vitest wrappers report the selected test runtime and its version on stderr
at launch. A Node launcher can still select pinned Bun for the tests. Read the
runtime header rather than relying on the launcher command or log filename.

## Control UI worker-count pilot

Run `node scripts/bench-ci-ui-workers.mts` on Linux with Node 24.24.0, four
available CPUs, and at least 8 GiB of memory capacity. The `ui-worker-pilot` mode
of OpenClaw Performance runs this command on ordinary hosted CI. Its
`target_ref` must match the workflow commit.

The pilot runs four complete browser test files with 4, 2, then 4 workers,
holding native thread pools constant. It retains named case identities,
overlapping test-execution intervals, source identity, resource limits, CPU time, and
peak process RSS under `.artifacts/ui-worker-pilot`. An existing output directory
refuses another run. Failures retain an unqualified result.

Hosted artifacts include measurement results and public failure summaries.
Raw logs, test reports, and private browser captures stay on the runner.

This is a diagnostic: fixed ordering, cache warmth, and the limited workload do
not qualify a concurrency change or savings for the full CI job. Follow the
performance gates and validate the complete affected inventory before changing
production CI.

## Runtime script generation and proof builds

`pnpm runtime:scripts:gen` bundles embedded programs and their materializer.
Whitespace minification removes esbuild's source-path comments, so generated
bytes stay identical when dependencies move between pnpm virtual stores.
`pnpm runtime:scripts:check` still requires an exact byte match; source-run build
stamps still hash the complete generated files.

Use `pnpm build qaRuntime` for reusable runtime test artifacts. Controllers that
also verify `dist/build-info.json` against a source commit should use
`pnpm build sourcePerformance`, which adds that identity metadata without a UI
or declaration build. Keep generated files unchanged after either build so
equivalent-input admission can certify the same source bytes.

## Inspect one PR cache anchor's ledger references

From a trusted tooling checkout, run:

```bash
node scripts/pr-lib/cache-lifetime.mjs inspect-anchor "$anchor_path" "$device" "$inode"
```

Supply a normalized absolute path and the decimal device and inode from the
anchor's directory identity. The command also accepts an absent leaf with the
previously observed device and inode, provided its parent still exists. It
checks both the literal path and the supplied device/inode pair against anchor
references in holds, pending lifetimes, operation lifetimes, and dependency
transitions. Shared cache paths are outside the scope of this inspection.

Success prints one versioned JSON receipt with the anchor's observed presence,
the cache and ledger identities, and one boolean per table under `references`.
By default, the command attempts the native metadata mutex once. A missing
parent, changed directory identity, missing or incompatible ledger, or any
journal sidecar causes a nonzero exit without a receipt. The inspection
creates no ledger and changes no rows.

Append `--wait-present-ms 2000` for a before-removal check or `--wait-ms 2000`
for an after-removal check. Both options wait for the same mutex with a budget
of 1 to 10,000 ms. The before-removal check requires the exact directory to
remain present. The after-removal check requires it to remain absent. The
command leaves stale locks in place and exits without a receipt if its final
attempt finds the mutex still busy.

The receipt describes one point in time. Cleanup requires separate holder
checks and an owner-approved removal path. After waiting for a before-removal
receipt, revalidate those checks and the reviewed scope, target identity, and
removal proof before unlinking.

## Interrupted Control UI builds

Source UI builds and Settings preparation share checkout artifact ownership.
On POSIX, a canceled managed child retires its invocation claim only after the
existing process owner verifies child-tree and output completion. The UI builder
stops admitting steps on cancellation and does not publish canceled output.
The Gateway gives that builder 15 seconds to join before escalating termination.
Unverified cleanup retains the artifact lock and staging directory; abrupt owner
death still requires inspection, not PID-based lock reclamation. Windows retains
the existing child-owned claim when interrupted completion cannot be certified.

## Control UI translation memory

The locale refresh workflow owns the generated `*.tm.jsonl` files for the Control
UI and plugin catalogs. Keep them in a separate generated change. Source changes
use `pnpm ui:i18n:verify`. After a refresh, `pnpm ui:i18n:check` verifies the
generated bytes and checks for missing translations.

Each file starts with a header for the source path and language pair. It repeats
only if those fields change. Each data line is a JSON array containing the
primary key, original English, translation, update time, and any alias keys.
Sorting by primary key keeps neighboring lines stable across languages. A
refresh that returns the same translation for the same English keeps its
previous timestamp. Sync derives hashes from the stored English so an edit to
the English catalog cannot make a stale translation current.

The reader also accepts the previous object rows. After landing the reader,
run an incremental Control UI locale refresh and check `pnpm ui:i18n:check` on
the generated change before releasing. To roll back, restore the previous
generated files before reverting the reader. Older readers cannot load the
compact arrays. Check inactive plugin catalogs for old rows before removing
the previous format.

Keep the JSONL uncompressed so Git can reuse unchanged lines between revisions.
Changing the files leaves older Git objects intact.

To measure how well older UI snapshots compress together, run this from a full
checkout in Bash. It streams a pack to a byte counter and leaves Git storage
unchanged. Allow several minutes for the history walk and delta search.

```bash
(
  set -o pipefail
  export GIT_NO_LAZY_FETCH=1
  git rev-list --objects HEAD -- ui/src/i18n/.i18n |
    awk '$2 ~ /\.tm\.jsonl$/ { print }' |
    git pack-objects --stdout --no-reuse-delta --delta-base-offset --threads=1 --window-memory=160m |
    wc -c
)
```

This counts one pack of reachable translation memories. Other refs, duplicate
packs, indexes, and unreachable objects also affect disk usage. Check the
shared object store with `git count-objects -vH` before planning maintenance.

Repeat the measurement without `--no-reuse-delta`. If the pack grows, Git is
reusing expensive deltas. In a full clone, the repository owner can recompute
them with `-f` during a [full repack](https://git-scm.com/docs/git-repack).
This preserves commit IDs. A local repack affects only that object store.

Before repacking shared storage, pause writers in every linked worktree,
verify a recovery copy, and allow space for the new packs alongside the old
ones. The `-d` option removes redundant packs and loose copies. Pair it with
`--cruft` and omit `--cruft-expiration` to keep unreachable objects during
the repack. Later garbage collection can still expire them.

Compare all object IDs, refs, reflogs, and worktree indexes before and after.
Run `git fsck --full` and, if present, verify the multi-pack index with
`git multi-pack-index verify`.

The locale finalizers use `filter: blob:none` to fetch history without the old
file contents. For path comparisons, use `git diff --name-only --no-renames`.
Rename detection can fetch old contents and hide the original path when a
generator input moves.

## Roll back native app locale files

1. Confirm `pnpm native:i18n:check` passes on a synced `main`. In a source PR,
   change `outputVersion: 3` to `outputVersion: 2` in the per-locale call from
   `main()` in `scripts/native-app-i18n.ts`. Keep both readers and the restore check in place.
2. Let **Native App Locale Refresh** run incrementally on its pinned source revision.
   For both flat and grouped inputs, the writer requires every ID to carry forward unchanged.
   A retired ID, a missing translation or a requested retranslation stops that locale
   and blocks publication. Resolve the difference under v3 before retrying the rollback.
3. Compare the checksum below on the workflow's source revision and its generated
   revision. Verify `pnpm native:i18n:check` passes and
   `jq --slurp --exit-status 'all(.[]; .version == 2)' apps/.i18n/native/*.json`
   prints `true`. Restore v2-only tooling after the generated revision has landed.

The checksum covers every locale, ID and translated string in either format.

```bash
set -o pipefail
digest=$(jq -cs '[.[] | .locale as $locale | .translations | to_entries[] |
  .value as $text | (.key | split(" ")[]) | [$locale, ., $text]] | sort' \
  apps/.i18n/native/*.json | shasum -a 256) && printf '%s\n' "$digest"
```

## Exact memory search benchmark

Use `scripts/bench-memory-search.mjs` against a disposable PostgreSQL database
with pgvector, pg_trgm, and unaccent installed. Set `PGMEMSEARCH_CONNECTION`,
`PGMEMSEARCH_OUT` (a new directory), and `PGMEMSEARCH_CHUNKS` to 20000 or 50000;
run it through `node --import ./scripts/tsx.mjs`. The deterministic corpus needs
no embedding provider. `--help` lists all inputs.

The benchmark interleaves 100 baseline/candidate pairs after five warmups for
vector, keyword, and hybrid retrieval. It captures every search statement,
EXPLAIN ANALYZE/BUFFERS, exact result hashes, p50/p95, and five paired blocks.
The candidate orders by the selected distance; the baseline repeats the bound
cosine expression. `PGMEMSEARCH_SOURCE_MODE` identifies which SQL shape the
checkout produces, so that arm executes unchanged. Eligibility, ranking, and
limits stay fixed. Compare the block deltas and spread at both corpus sizes;
unchanged hashes and statement counts are required before accepting a speedup.

Run `scripts/bench-memory-search-sqlite.mjs` with a separate fresh output
directory and the same chunk count for the production sqlite-vec KNN control.
Both benchmarks create synthetic state; stop and remove only their disposable
database state after collecting results.

## Control UI Talk

`scripts/bench-control-ui-talk.ts` compares frozen production UI bundles with a
synthetic microphone and provider. The default transport is `webrtc`; use
`--transport gateway-relay` to exercise native PCM capture and playback:

```sh
node --import ./scripts/tsx.mjs scripts/bench-control-ui-talk.ts \
  --transport gateway-relay \
  --bundle-dir <baseline> --compare-bundle-dir <candidate> \
  --states listening,speaking,responding,idle,hidden \
  --viewport both --cpu-throttle 1,4 --pairs 10 --aa --duration-ms 5000 \
  --output .artifacts/control-ui-talk-pcm
```

PCM mode requires an explicit supported state list: the default includes the
WebRTC-only `transcribing` state. PCM `responding` means native output playback
while the UI remains listening, rather than the WebRTC thinking animation.
PCM mode rejects `--startup-latency`, `--startup-warm-cache`,
`--compare-suspend-native-audio`, and transcript states. `--aa` adds same-baseline
control pairs; alternate pair order reduces first/second browser bias.

Ordinary comparisons use main-thread CPU counters with native clocks and
service-worker precache/network quiet before each measurement. `--trace`,
`--counters`, `--frames`, and `--process-wakeups` collect separate diagnostics;
`--frames` adds its own animation loop and cannot measure idle or hidden states.
PCM observations retain native input-callback/append timing, output scheduling
and completion, and UI status/level endpoints. After Stop, the probe requires
closed contexts, ended tracks, and stable callback/append/playback counts.
Before PCM responding starts, the probe waits for silent input to reach level
zero. Cancellation retires matching synthetic output and records its reason;
an applied cancellation during measurement fails the observation. Failure
artifacts include document visibility, native window bounds, audio context
states, and the captured PCM activity.

Use identical harness sources and flags for both sides. The synthetic PCM
provider and native observers add measurement overhead. Callback-to-append and
event-to-schedule timings are browser-local; they do not measure hardware,
acoustic, real-provider, or network latency. Cadence bounds prove sustained
delivery, not a latency acceptance threshold. Reports retain source and bundle
hashes, failed samples, and per-cell results.

## Control UI warm interactions

### Real-Gateway Usage opens

`bench-usage-open.ts` measures a trusted click from Sessions → Usage with
Research selected, then a same-document revisit. It uses the production Control
UI served by each checkout's built Gateway, not a mocked RPC or static UI. The
default fixture contains 6,000 session families, 858 retained SQLite windows,
four agent stores, 180 days of history, archived rows, and skewed turn counts.
An independent bill ledger supplies the selected agent's default 30-day totals,
daily series, and top-row oracle. One run uses one fixture at its original
physical paths because the persisted rollup keys include those paths. The
driver restores a fresh copy before each isolated Gateway process and samples
the revisions serially, reversing their order between pairs.

```sh
# The driver does not build. First build each clean source checkout with
# pnpm build sourcePerformance and pnpm ui:build.
TZ=UTC node --import ./scripts/tsx.mjs scripts/bench-usage-open.ts \
  --seed --fixture .openclaw/tmp/usage-team-projected
TZ=UTC node --import ./scripts/tsx.mjs scripts/bench-usage-open.ts \
  --base <baseline-checkout> --head <candidate-checkout> \
  --fixture .openclaw/tmp/usage-team-projected --out .openclaw/tmp/usage-open-proof \
  --pairs 5 --preset --screenshots
```

Seed with `--unprojected` for the distinct missing-rollup backfill case, and
report any `--deadline-ms` timeouts as censored rather than final. The fixture
date must match the UTC day of the run. No production state, credentials, or
model calls are needed. The harness retains per-sample RPCs, partial and final
render frames, numeric worker dispatch counts, CPU, host load, and failures.
The frame clock starts in the browser on the trusted click; request onset is
observed by Playwright on the same local machine. Cold is first route entry on
a fresh process and browser context after Sessions is usable, not an OS cache
flush or cold browser launch. Warm is a route revisit on the same connection;
`--preset` adds a separately verified 7d → 30d action after the warm revisit.

For a **separate**, cold-only foreground responsiveness diagnostic, use the
original 6,000-family missing-rollup fixture and fresh copies for each role:

```sh
TZ=UTC node --import ./scripts/tsx.mjs scripts/bench-usage-open.ts \
  --base <baseline-checkout> --head <candidate-checkout> \
  --fixture .openclaw/tmp/usage-team-empty-rollup \
  --out .openclaw/tmp/usage-foreground-diagnostic \
  --pairs 5 --deadline-ms 180000 --foreground-history
```

This opt-in opens a separate read-only Gateway peer and schedules up to eight
ordinary `chat.history` reads (one in flight, 500 ms apart) for the same
Research transcript after the first selected-scope `summarizing` reply. No
history request runs during setup or after the complete reply. The probe
checks the fixture session identity and all 64 returned user/assistant messages
against the seed text and records decoded payload bytes. `foreground-history.json`
retains each deadline, start/end, skipped slot or error;
`foreground-history-summary.json` gives p50, nearest-rank p95, max, and overlap
coverage. Only compare the same cadence slots that completed successfully wholly
inside both roles’ observed partial-to-complete wire windows. Wire overlap
shows that the report was still backfilling, not that each request overlapped
a specific SQLite read. Treat errors or busy slots as evidence gaps, not as
fast successes. The usual `result.json` retains Gateway CPU for the enclosing
route interval; the diagnostic adds no profiler or ELU sampler. Do not mix
these deliberately loaded timings into default acceptance runs.

### Real-Gateway Usage model filters

`bench-usage-gateway.ts` measures the production Usage page against isolated
Gateways with durable synthetic session transcripts. Build both clean source
checkouts with `pnpm build sourcePerformance` first, and supply a frozen
production UI build with `--ui`. By default all three roles use that build.
For a renderer change, add `--head-ui <frozen-candidate-ui-build>`: the candidate
uses that build while both baseline controls keep `--ui`. Each role's complete
UI tree hash is recorded in `helper-sources.json` and checked again after cleanup.
Gateway and UI build identities are separate; do not attribute a new renderer to
a backend-only build. The driver verifies each source commit against build-info
and both local build stamps, then hashes the complete runtime output and generated
workspace package outputs before and after the experiment. A frozen source build
needs both `dist/` and the package `dist/` roots listed by
`scripts/lib/tsdown-output-roots.mts`. It does not build, install, contact a provider, or use an
operator's Gateway state.

The source helper only seeds durable synthetic state and exits after draining
its writers. Ordinary warm runs (including smoke and complete-sequence runs)
then prepare each compiled Gateway through full-range Usage requests, retrying
only after successful Usage publications until the response is complete and its
counts match the fixture. Run with `TZ=UTC` so preparation uses the same
specific-UTC request shape as the browser's Local mode. `warm-preparations.json` records this setup separately
from measured observations. Its deadline is the Gateway's existing managed
lifetime; the measured response deadline remains 60 seconds. Cold modes leave
this preparation disabled, preserving their initial-load measurements.
The measured Gateway runs that checkout's normal `dist/entry.js`, with production
worker entrypoints. Seeding and startup are separate from browser default
readiness, full-range loading, and warm filters. Numeric dispatch counters
observe native worker messages, including the first synchronous task, without
retaining or rewriting their payloads.
Synthetic state uses the system temp directory so secure temporary-state discovery
keeps its normal protection; `--out` owns the retained proof artifacts separately.
The driver fixes one UTC end date for every fixture, including runs crossing midnight.
All roles use the invoking driver's seed, RTT, and dispatch-observer helpers,
whose hashes are recorded separately from the per-checkout runtime. The seed
helper must remain compatible with both checkouts' database schemas. No
aggregation runs in the shared seed process. Each Gateway uses its own runtime
profiling and graceful-stop preloads.

Start with the three-session smoke, which includes mixed-model usage and saved
context, before increasing volume:

```sh
TZ=UTC NODE_DISABLE_COMPILE_CACHE=1 node --import ./scripts/tsx.mjs scripts/bench-usage-gateway.ts \
  --base <baseline-checkout> --head <candidate-checkout> --ui <frozen-ui-build> \
  --out <new-output-directory> --sessions 3 --smoke
```

The smoke checks both model filters with one baseline/candidate/baseline triplet
at Chromium 4× and at localhost and 100 ms added RTT. The candidate must dispatch
one prepared-cohort task per model query, without preparing or resending raw
rows. Totals and visible session counts must match independent fixture values.
This is specifically a qualification workload for the prepared-cohort path;
an older candidate without that path is expected to fail the work-count assertion.

For qualification, use `--sessions 12000 --pairs 20` without `--smoke`. It seeds
180 days and 96 models, retaining the same population throughout. Each distinct
model query receives 20 interleaved triplets in each 1×/4× and localhost/100 ms
cell. Keep the two queries separate when computing medians, p95 and min–max;
baseline/baseline results are the same-host control. Record host load and judge
noisy wall times with CPU and work counts. A clean median regression is at most
5% with no worse p95; any 20% regression requires investigation.

Use `--warm-cpu 1` or `--warm-cpu 4` to select one CPU rate for an ordinary warm
run. Both models and RTT settings remain measured; for example, `--pairs 10
--warm-cpu 1` records 120 filter observations plus 12 setup observations. The
selector is also available with `--diagnostic` and `--structure` to attribute the
same CPU rate; it is rejected with smoke or cold modes. Attribution still defaults
to native CPU when the selector is omitted.

Use `--engine webkit` for the same real-Gateway model queries, independent fixture
assertions, alternating baseline/candidate/baseline triplets, and both RTT profiles
in headless WebKit. WebKit runs at **native CPU only**; `--warm-cpu 4` is rejected
because Playwright WebKit has no equivalent throttling control. It cannot certify
a WebKit 4× target. Untraced browser CPU/heap/process counters are null, not zero;
Gateway CPU and worker counts remain available. `--diagnostic --engine webkit`
uses the existing in-process Inspector transport for separate Timeline and
ScriptProfiler attribution. These durations are elapsed wall time, not CPU, and
the trace includes automation and metric-probe boundaries. CPUProfiler's smoothed
utilization is not action CPU. CDP-only `--structure` and `--warm-sequence` remain
Chromium-only.

Add `--profile-last-pair` to an ordinary warm run to append one traced pair
covering both models after all requested untraced pairs. It reuses the same
prepared Gateways, browsers, CPU rate and RTT, and produces the same attribution
files as `--diagnostic`, plus mutation counts and before/after local node
identities without copying DOM content or forcing GC. The mutation observer runs
only during the appended diagnostics. Appended rows have `diagnostic: true`;
exclude them from timing summaries. This option cannot be combined with smoke, cold, diagnostic,
structure or warm-sequence modes.

Add `--screenshots` to capture each role's first model pair after action timing,
resource probes, and any trace shutdown. These synthetic full-page PNGs identify
the role, engine, CPU rate, RTT, and model in their names. Inspect them before
publishing. Screenshot work is outside the recorded action interval.
After the full localhost sequence, it also captures the overview, cost-window, and session
panels, then the session panel at a 390 px viewport. These lower-panel captures
do not change the viewport or scroll position during any timed action.

Outputs include actual RPC latency/bytes, Gateway process and main-thread CPU,
Chromium thread-tick task/script/layout/style CPU for non-navigation actions,
whole-renderer process CPU,
sampled renderer RSS and JS heap endpoints, worker dispatch counts and packed
bytes, resource snapshots, and cleanup failures. Each role owns a separate
headless browser so process metrics exclude the other roles; record host memory
as well as load with this three-browser setup. Process probes retain their own
start/end timestamps and bracket the action outside its wall/main-thread timing;
whole-process CPU includes that boundary overhead. Missing metrics or renderer
PID changes fail collection. Default navigation records document CPU as unavailable:
those counters reset across navigation, so only the whole-renderer and Gateway
CPU intervals cover cold readiness. Heap and RSS endpoints are neither retained-memory
nor peak/GPU measurements; no browser GC runs inside these timed cells. Child
output streams
redact each generated fixture token before writing setup or shutdown logs.
Chromium throttling does
not throttle the Node Gateway. The TCP relay adds 50 ms in each direction without
interpreting HTTP or WebSocket messages; scheduling delay and backpressure may
add more, and TCP handshakes are undelayed. Localhost bypasses the relay.
Automation-to-visible-assertion wall time is not INP. Population activation is
recorded separately from warm filters; per-cell memory snapshots do not establish
bounded multi-snapshot retention. Runs without `--head-ui` cannot demonstrate a
renderer change because all roles share the same UI. Keep failed output for diagnosis.

For a fresh compiled cold comparison, add `--cold`. One invocation starts one
fresh baseline/candidate/baseline triple, using separately seeded durable state,
and measures only default readiness followed by the first 180-day population
request at native Chromium CPU and localhost. It produces six observations and
skips model filters. Run a screening triple first; repeated qualification needs
separate invocations with new output directories, not `--pairs`. Twenty such
triples provide 20 observations per role and phase. Keep A and C separate when
reporting the cold baseline controls. Neither this native/localhost comparison
nor reused later cells establish cold 4× or 100 ms RTT performance.

For the backend's first full-range read, add `--cold-backend`. It starts fresh
baseline/candidate/baseline Gateways one at a time and makes each one's first `sessions.usage`
RPC request all 180 days through the canonical Usage request helper. No browser
or default 30-day request warms this path. The three observations retain actual
request parameters, every response payload including partials, Gateway process/main-thread and
worker CPU snapshots, aggregation dispatches, and post-request resources. First-response
and complete-ready wall/CPU metrics are separate. If Usage is still being summarized,
successful `chat.metadata.changed` publications trigger coalesced re-reads, matching
the page's session refresh path; no timed session polling occurs. All reads and
publication waits share the same 60-second deadline from the first request. Startup
backfill stays enabled, and each Gateway fully drains before the next role starts.
Startup readiness diagnostics are saved even when the readiness check fails. A
deadline abort remains a failed, censored observation without complete-ready metrics;
the runner drains that Gateway and continues the remaining roles and pairs. Any
failed observation makes the invocation exit nonzero; other errors stop the run. The
client must run with `TZ=UTC`; it asserts the resolved timezone and offset before
starting Gateways. The canonical helper then emits the browser fixture's exact
date parameters (`mode: "specific"`, `timeZone: "UTC"`, `utcOffset: "UTC+0"`),
with family grouping and the usual overview/cost-descending defaults.
Each client has a fresh in-memory device identity and no saved credential writes.
The resource capture forces main-isolate GC after timing; worker heaps are cached
samples with their original coverage and age, not forced-GC retained memory.
This single triple screens cold backend behavior. It does not qualify browser
readiness or establish repeated cold performance.

For repeated fresh-process backend reads, use `--cold-backend --cold-pairs 20`.
Each role seeds once and snapshots its synthetic state after its seed writers
exit, before any compiled Gateway opens it. Each Gateway process tree stops before
the next role starts, and snapshots are restored at the same absolute path; each role
keeps its port and token. File bytes and symlink targets are checked after each
restore. Every sample starts a fresh compiled process with the pristine report
state, and output files retain the pair number. This does not flush the operating
system's file cache or measure cold-storage I/O. Omitting `--cold-pairs` keeps the
single-triple behavior; `--pairs` still controls only warm filter repetitions.

Add `--cold-backend-utc-switch` to measure the first switch from Local on a UTC
client to explicit UTC, after the full cold report becomes ready and an untimed
re-read confirms it can be reused. It asserts that the reports agree except for `updatedAt` and records switch latency, CPU
and worker dispatches, including snapshot reads, separately from cold readiness.

For attribution, add `--diagnostic`. It runs only 1× at localhost and 100 ms RTT,
prepares the normal page, runs an untraced model00/model01 pair, then traces
model00 from model01. The six traced actions retain full synthetic Usage response
payloads, raw trace events, a 1 ms sampling profile, mapped main-thread hotspots,
and events from every renderer thread in the wider process-probe interval.
Marks distinguish action, response observed by the page, visible readiness,
the two animation frames, and process-probe bounds. Paint, raster, compositor
and GC events remain in the raw artifacts; overlapping trace slice durations
must not be summed as CPU. These traced actions are diagnostic evidence, never
samples for the untraced timing acceptance table. The narrow modes are mutually
exclusive with `--smoke` and each other.

For warm renderer attribution, `--structure` runs at 1×/localhost by default.
Use `--structure --structure-rtt 100` for the same diagnostic with 100 ms added
RTT; the selector is valid only with `--structure` and accepts `0` or `100`. Each role
warms model00/model01, traces a natural return to model00, resets to model01,
then traces a separate model00 return after browser GC. Only that second return
has forced-GC heap and DOM counters before and after; GC stays outside timing.
The six traces retain passive mutation-record counts and local chart/row node
identities, plus all WebSocket frame IDs, methods/events, byte counts, and times.
They retain no frame payloads or DOM text/attribute values. Added/removed counts
refer to mutation-record roots, not every descendant. The observer and profiler
add work, so these runs diagnose extra rendering or garbage collection; they
never replace the earlier untraced timing results or establish a performance win.
After population timing, this mode also checks the document's build identity and
fetches the same-origin JavaScript and CSS assets observed by the browser. It
compares their bytes with the selected frozen UI tree and writes one
`served-ui-<role>-<cpu>x-<rtt>ms.json` receipt per role. This verifies the served
build; it is not timing evidence, and ordinary warm runs do not make these requests.

The headless Chromium/WebKit companion reuses the current interaction catalog and
adds cold boot, persisted-state warm reload, 2,000-message open and 645-delta
streaming. It alternates engines and bundles within each pair:

```sh
NODE_DISABLE_COMPILE_CACHE=1 node --import ./scripts/tsx.mjs scripts/bench-control-ui-engines.ts \
  --bundle-dir dist/control-ui --pairs 10 --viewport both
```

Use `--fresh-browser` to start a new browser process for every observation when
the host cannot reliably reuse a process after closing a context. Apply it to
every comparison arm. The manifest records this mode; do not pool it with
reused-process runs because browser caches and compilation state differ. Warm
boot still reloads within the observation's own context.

`bench-control-ui-rpc-payloads.ts` seeds each compiled Gateway with the storage
owners from that Gateway's source checkout. The source root defaults to the
parent of `dist/` for the selected `--entry`; use `--fixture-source-root` and
`--compare-fixture-source-root` for other layouts. Each source HEAD must match
its runtime's `build-info.json` commit before fixture writes begin. Each worker's
`report.json` records `fixtureSource` with the root, commit, and schema versions.
Its `--fresh-browser` mode also starts a separate browser process per sample on
every comparison arm and records `freshBrowser`. Each sample still owns a fresh
context, with warm reloads and route visits inside that context. Process caches
therefore differ from the default reused-browser mode; compare and report the
two modes separately.

Continuous gestures are opt-in with `--steps gestures`: pointer sweeps and wheel
scrolling over Sidebar, Chat, Advanced Settings and Sessions; transcript selection
across the virtual window and within a message; sidebar/split dividers; window
resizing; and mobile portrait/landscape viewport changes. The window-resize
scenario retains the Review panel; `gesture-window-resize-details-{realistic,large}`
also explicitly opens the session Details inspector and checks that it stays open.
Fixtures use 100/2,000 messages and 100/1,000 sessions (Sessions still renders its
100-row page, and
Advanced Settings has 303 fields in both variants). Pointer and wheel input target
60 Hz; viewport commands serialize to preserve driver correctness. Each result
records actual delivery cadence, rAF interval median/p95 and counts above 16.7/33 ms,
and ResizeObserver deliveries/entries per frame. These are application callback
intervals, not presented frames or CPU time. Mobile viewport changes do not prove
native device orientation events. Desktop-only gestures are explicitly skipped
on mobile. Use Chromium alone with `--cpu-throttle 4` for the throttled matrix.

Use `--compare-bundle-dir` plus an identical `--control-bundle-dir` for rotated
base/head/A/A gesture measurements. Native attribution is separate: `--trace`
records style/layout passes (WebKit exposes native layout stacks), while
Chromium `--native-audit` also captures forced-layout stacks. These counts include
the gesture's bounds/assertion and settle work; dividing by native input count is
an amortized cost, not causal per-event attribution. Missing engine fields remain
null. `--gesture-geometry` additionally captures bounded geometry-read stacks;
read attempts are not proof of forced layout, and this diagnostic instrumentation
must not be used for timing acceptance.

Idle scenarios default to a 30-second Node-side measurement window. Use
`--idle-duration-ms` for a bounded diagnostic or rotated comparison; the manifest
records the chosen duration. `--idle-warmup-ms` independently controls settlement
before measurement. Normalize costs using the measured interval when comparing
window lengths.

Giant completed runs are opt-in: `--steps completed-direct-run-2000-open,completed-direct-run-2000-scroll,completed-single-run-2000-expand,completed-single-run-2000-scroll`.
Replace `2000` with `400` for the scaling control. These reuse the cold-load
long-session fixture and desktop 61-frame scroll trajectory in both engines. Open checks
the complete cached message count and ready tail; dashboard expansion checks the
first output; scrolling checks both endpoint entries, zero blank frames and a
two-pixel endpoint tolerance. Evidence includes fragment/DOM counts and geometry.
Use `--compare-bundle-dir` and `--control-bundle-dir` for candidate and A/A triplets;
keep `--trace` attribution separate from untraced timing. These synthetic sweeps
do not measure native reader scroll latency.

Configuration censuses use the same scenarios and rotate configurations within
each pair. `--configurations all` selects every built-in theme in light and dark,
`zh-CN`, `ar`, `de`, device scale 2 and 3, reduced motion, and forced colors.
Select individual axes with `default,theme:crt:dark,locale:ar,scale:2,reduced-motion,forced-colors`;
add `control` for a separately named default A/A sample. Theme and locale are
installed before boot in both saved settings and the synthetic Gateway preferences.
Browser locale/media and device scale are recorded alongside the resolved app
configuration; unsupported forced-color emulation is skipped, never counted as proof.
Each observation records resource request timing/bytes, loaded font faces, computed
colors/font/direction, and CLS (null where the engine lacks Layout Instability).
Boot reports both transcript readiness and configuration readiness so a late
translation wave cannot disappear behind an early English render. Use
`--steps cold-boot,warm-boot --network-profiles rtt-100ms` to inspect request waves.
One-pair screens only identify candidates: confirm deviations over 20% with ten
rotated pairs plus `control`, and fixes with twenty pairs within the same configuration.

Chromium accessibility is an explicit axis, excluded from `all` so the default
cross-engine census stays supported. Use `accessibility` for forced renderer
accessibility and `accessibility-off` for a disabled-accessibility baseline;
`accessibility-control` and `accessibility-off-control` provide matching A/A
samples. `default` and `control` leave the browser's accessibility behavior unchanged.
For an on/off screen with an off/off control:

```sh
NODE_DISABLE_COMPILE_CACHE=1 node --import ./scripts/tsx.mjs scripts/bench-control-ui-engines.ts \
  --bundle-dir dist/control-ui --engines chromium --pairs 10 --viewport both \
  --configurations accessibility-off,accessibility-off-control,accessibility
```

Each accessibility mode uses an isolated browser process. On mode enables CDP's
Accessibility domain before navigation, reads the full tree before warm actions
and after the timed interval, and records `nodesUpdated`/`loadComplete` events.
Tree serialization stays outside timing; off mode never queries the tree.
Explicit modes are skipped for WebKit, Firefox, and idle scenarios. AX tree
evidence proves exposed roles, names, and live-region state; it cannot prove what
a real screen reader announces or when it speaks.

Use `--live-region-audit --steps streaming-645-deltas` in a separate diagnostic
run to record text/addition deliveries, raw and inherited ARIA metadata, and
bounded text samples. This observer adds work and does not model a screen
reader's announcement queue. Pair `--native-audit` with the explicit on/off
configurations to retain Chromium accessibility trace events. The
`transcript-fast-scroll` and `large-transcript-fast-scroll` scenarios exercise
the same scrolling workload with 400 and 2,000 messages respectively.

Full observations, including skipped cells and memory samples, append to
`observations.jsonl` as each cell completes; complete newline-terminated records
are available for live progress or after interruption. Per-cell JSON files remain
available, and `observations.json` retains its array schema and is published once
with an atomic rename during final cleanup, including the recorded prefix when a
run fails. The command still propagates failures; a final array does not certify
a successful run. These artifacts do not use `fsync`.

Every run counts `ResizeObserver loop` errors per observation and summary cell,
including untraced streaming runs. The report shows error totals and affected
observations; any browser error fails the observation and command even when its
completed timing interval remains in the summary. Use `--observer-origins` for a
separate diagnostic run that records recent observer creation stacks and targets.

Native clipboard measurements use `--steps chat-actions-native-paste-text,chat-actions-native-paste-image`.
They paste a 256 KiB draft or a synthetic 2048×2048 PNG through the browser's
clipboard and keyboard shortcut, and require trusted paste events. Evidence
separates keydown-to-paste dispatch, paste-to-ready-frame, and their combined
latency; a ready animation frame is not a paint timestamp. Clipboard preparation
and image encoding happen before measurement. Use Chromium at `--cpu-throttle 1`
and `4`; WebKit supports only native CPU speed.
Generic CPU counters cover the whole scenario, including work before the paste
keypress. Use a separate trace to attribute CPU within the native input interval.

`--pages` selects the route-catalog census: first visit after boot, each page's
primary interaction, and route leave. The manifest records redirects,
unavailable states and pages excluded for an active campaign; none silently
count as passing coverage. Include `--source-root <checkout>` for the compiled
Workboard fixture; comparisons also need `--compare-source-root <checkout>`
matching their bundle's Workboard source. Run Chromium at `--cpu-throttle 1` and again at
`--cpu-throttle 4`, then WebKit at 1x, using `--viewport both`. Narrow a follow-up
with `--steps page-<route>-visit,page-<route>-action,page-<route>-leave`.
Use `--pages --page-phases visit` to validate every route's loaded state before
the `--page-phases action,leave` sweep; the default includes all three phases.
Measure first-use costs separately with
`--steps page-agent-selector-first-open,page-search-advanced-open,page-terminal-composer-input`.
These explicit steps are excluded from normal `--pages` runs. Keep first-open
results separate from route visits and warm interactions; the Terminal step
creates its session before timing ten typed characters and submission.
Terminal has direct-document cases at
`--steps page-terminal-cold-visit,page-terminal-cold-attach-visit`.
They navigate directly to Terminal without loading an origin route or settling
preloads first. The first measures its initial Sessions picker; the second
attaches a synthetic shell and waits for its replay banner in a visible canvas.
Readiness is sampled in the new document over two frames, from navigation start.
The banner proves glyph drawing and canvas visibility, not compositor paint or
real PTY latency. The `page-terminal-first-create-visit` and
`page-terminal-first-attach-visit` cases instead start from a settled origin;
the create case includes selecting the automatically created shell from the picker.
`page-terminal-first-output-revisit` measures restored output on a warm return.
The Memory Import action now reviews a ten-file collection before deselecting
it, so its results are not directly comparable with older deselect-only timings.
Virtualized inventories use their logical row count for readiness, including
Cron's first 50 loaded jobs, rather than requiring every row to be mounted.
The page table includes longest observed main-thread task, standard CLS, all
layout shifts including those after input, and DOM counts. Unsupported browser
metrics are null. DOM counts are collected after the measured interval so the
census does not add list-size-dependent work to timings. Use a separate `--trace` pass for WebKit script/style/layout
attribution; its durations are elapsed time, never action CPU. One-pair sweeps
rank candidates; performance claims require the paired runs and controls below.
Default page phases start after New Session reports route-ready. Route-ready time ends
after the loaded page is visible for two animation frames;
wall time additionally includes driver round trips and assertions. Page targets
are a longest task of 50 ms at 1x or 200 ms at 4x, zero CLS, and WebKit ready time
at most 1.3x Chromium. Redirects, native-only actions, and resource execution
outside the selected flow are recorded explicitly in the coverage manifest.

Store benchmark artifacts on the SSD with `--output`. The harness intentionally
leaves `TMPDIR` unchanged so OpenClaw's secure-temp guard keeps using the
OS-provided private temporary directory.

The opt-in [`chat-actions` census](bench-control-ui-chat-actions.md) covers command
and mention menus, message actions, attachments, transcript search, and side panels.

Use `--steps chat-typing,session-switch` for focused comparisons and `--trace`
for separate Playwright/Inspector attribution runs. `--compare-bundle-dir` and
`--control-bundle-dir` add candidate and A/A control builds. Repeat the control
option for interleaved base/head/base/head observations. For Workboard, repeat
`--control-source-root` in the same order as the control bundles. Reports retain the
metric time domain: WebKit Inspector durations are wall time, while Chromium
CDP uses thread CPU. Untraced WebKit runs leave those counters null. `--cpu-only`
collects WebKit's sampled process utilization without Timeline or ScriptProfiler;
its estimate requires at least one second of interior sample coverage. The explicit
`provider-model-picker-cycles`, `session-switch-cycles`, `sidebar-toggle-cycles`,
and `cron-held-typing-cycles` steps repeat eight fixed actions for longer CPU
intervals, retaining their selection, focus, and held-request contracts. Use
separate untraced runs for timing. The headline ratio ranks `actionTiming.applicationMs`:
first trusted pointer/keyboard/input/wheel event to the last observed DOM mutation
batch or native input value edit before the scenario returns. `driverMs` measures
the initial delivery prefix; `settleMs` measures the remaining assertion/settle tail.
These browser-clock phases sum to `browserSpanMs`, not Node `wallMs`. The report
keeps wall and driver ratios visible. Missing input/commit boundaries are unranked,
including navigation/reload and memory scenes.

`--steps sidebar-open,sidebar-close --viewport mobile` measures each activation
separately with the same 1,000-session fixture. The compound `sidebar-toggle`
includes the exit animation and driver round trips before the second input;
compare it only with the same motion contract. The single-action cases still
wait for the real spring, while their input-to-commit clock excludes CSS-only
motion after the last DOM mutation.

This is an elapsed DOM-commit proxy, not CPU or input-to-paint latency. The driver
prefix can include application focus work, and compound actions retain driver gaps
between successive inputs inside `applicationMs`. Raw first/last-input, focus and
commit timestamps plus input/mutation counts let traces distinguish those cases.
Native input value edits may commit without MutationObserver records. Mutations after
scenario return, paint-only work and CSS transitions are not commit boundaries.
`scenarioMs` still includes delivery and assertions; `settleWaitMs` is only the
final two-frame wait, and their sum remains `wallMs`. The probe adds a scenario-end
RPC; do not compare instrumented wall times with historical uninstrumented runs as
an application speedup. Consecutive-frame timestamp intervals report cadence, not
the full wait. Traced document-retaining actions write `*.user-timing.json` with
the same native input/run boundaries and last-commit mark. Navigation/reload retain
their existing boot probes because navigation discards document-local marks.
Mock routing
disables HTTP caching; warm reload measures persisted state in the same context.
Boot observations include browser-local transcript/composer readiness, navigation
and optional paint milestones, completed-by-ready JavaScript/CSS/font requests,
and connect/history RPC timings. Resource totals exclude requests still in flight
at readiness; unavailable byte or paint values are omitted. Font loading status
is sampled when evidence is collected, not at the earlier readiness milestone.
The synthetic RPC timings include browser scheduling and fixture delivery; they
do not measure a real Gateway's network latency.
Mobile transcript-top uses a native scrollport jump because Playwright's mobile
WebKit driver has no wheel input; it is not a wheel-latency measurement. Tracing
omits DOM snapshots so snapshot traversal does not dominate attribution.

Mobile `data-logs-scroll` admits touch input with a native tap before jumping the
log scrollport to each edge. It checks reader anchoring across a live tail and
return to the newest line, not swipe physics or wheel latency. Desktop uses the
existing wheel input; both paths retain the same scroll and tail assertions.

Streaming coverage is selectable with `--steps streaming-645-deltas`,
`streaming-645-deltas-slow`, `streaming-large-transcript`, `streaming-two-panes`,
and `streaming-tool-code`. `streaming-two-panes` is desktop-only: narrow layouts
present only the active pane, so mobile observations record a viewport skip.
The slow case delivers the same 645 snapshots at
15 Hz instead of 30 Hz; this throttles delivery, not CPU (WebKit has no matching
Chromium CPU-throttling API). Every pane must retain native typing, render the
complete reply, and follow its growing tail; the tool/code case keeps its tool
output expanded. `large-transcript-fast-scroll` traverses 2,000 messages over
120 animation frames and reports frame gaps, estimated dropped frames, mounted
rows, and viewport-center blank samples. These are DOM geometry samples, not a
paint filmstrip. `large-transcript-return-bottom` measures the native Scroll to
latest action separately. WebKit lacks long-animation-frame entries; unsupported
counters are reported explicitly rather than interpreted as zero work.

Style/layout census can select the existing `settings-open`, `settings-sections`,
and `data-*` actions together with `theme-switch-cycles` and
`sidebar-live-style-cycles`. The latter exercise real preference and session
lifecycle publications. `workboard-style-cycles` loads the native plugin and its
1,000-card fixture, preserving its virtual window; use `--source-root`, `--compare-source-root`, and
`--control-source-root` to bind its plugin assets to the corresponding bundle's
source checkout. The manifest records each plugin tree and asset hash.

Use `--steps memory --viewport desktop --pairs 1` for the opt-in cross-engine
retention census, or select individual `memory-route-usage`,
`memory-long-session`, `memory-workboard-updates`, and
`memory-mcp-relay-updates` steps. Route scenes make 20 same-document visits;
the long-session scene switches among ten 2,000-message sessions and streams
three replies; plugin scenes retire five mounts after 50 verified updates each.
`memory-workboard-idle-control` and `memory-workboard-mounts-control` prime the
same 50-update warmup, then capture four rounds without updates (idle or repeated
mount/retirement). Compare these with the update workload to distinguish
Inspector/allocator footprint from surviving application data.
Each checkpoint drains intentional retirement timers, clears synthetic request
history, samples process-tree RSS, requests two GCs, then samples RSS again.
Each observation gets its own browser process. Chromium and WebKit also save
heap snapshots. Firefox supports the memory workloads through bounded Playwright
GC requests; heap sizes, snapshots and detached-node counts remain unavailable.
The `memory-route-new-session` scene checks retired hosts against unowned and
deliberately retained WeakRef controls. `cache-natural-scalar` requires Chromium
and is recorded as unsupported on other engines.
Use `--engines firefox --steps memory-route-new-session,memory-long-session`
to collect Firefox liveness and RSS without heap snapshots.

`--steps memory-working-day` runs ten rounds of session switches, streaming,
route/settings visits, pickers, dialogs and reconnects in one document. Use
`--memory-soak-rounds 2` for a short census; the option accepts 1–10 and defaults
to 10. Every complete round switches 20 sessions, streams five turns, reconnects
once, and records a parked checkpoint. The fixture remains 200 sessions at every
length. The manifest and scenario evidence record the selected workload; compare
only runs with the same round count.

Memory captures are excluded from the latency table. GC requests do not guarantee
that every unreachable object is collected. Compare warm and later
checkpoints within each engine before attributing growth: Inspector/JIT warmup,
retained Chat panes and bounded caches are not leaks. WebKit snapshot self sizes
omit some backing stores, and its DOM counts cover JavaScript wrappers;
Chromium supplies native DOM counters and snapshot detachedness. RSS can retain
allocator capacity after GC and excludes platform services reparented outside
the owned browser process tree. Native Workboard/MCP fixtures build from the
current checkout; bundle comparisons alone do not compare plugin revisions.
The collector clears WebKit Inspector's retained snapshot history after every
capture, so WebKit heap object IDs are checkpoint-local. Raw snapshots remain
available for class/edge inspection; use Chromium for stable cross-snapshot IDs.

### Synthetic Gateway interactions

Build with `pnpm ui:build`, then collect the production renderer's desktop and
mobile interactions against the synthetic Gateway:

```sh
node --import ./scripts/tsx.mjs scripts/bench-control-ui-interactions.ts --trace
```

The report links each asserted step to its screenshot, explicit-mark trace,
source-mapped CPU profile, and interval RPC counts. It covers 1,000 sessions,
two 400-message transcripts, 1,000 models, and 500 Cron jobs. Sessions retains
its supported pagination; text search uses the command palette, not the sidebar.
Navigation setup is outside the measured interval. Native clocks and animations
remain enabled; profiling overhead is included and no live provider is called.
Cron search pastes one complete query so both builds perform the same Gateway
request; model and session searches use sequential key input. The separate
`cron-search-typing` scenario exposes burst-input request coalescing; compare its
request counts before interpreting latency differences as equal work.

Compare saved production builds serially with at least ten interleaved pairs:

```sh
node --import ./scripts/tsx.mjs scripts/bench-control-ui-interactions.ts \
  --bundle-dir <baseline> --compare-bundle-dir <candidate> --pairs 10 \
  --steps model-picker-open-search
```

Use `--viewport desktop` or `mobile` to narrow a diagnosis. Comparisons omit
profiling and report median, p95, and min–max; every cell over 20% worse is marked
for review. These are report-only measurements, not timing gates. Wall time is
automation-to-assertion time, not INP. Keep failed attempts alongside successful
captures and compare only runs with the same fixture, viewport, and collection mode.

`bench-control-ui-reconnect.ts` measures recovery from synthetic transport loss,
sleep, restart, and update. Its `manifest.json` records each input bundle's directory,
build metadata, and `indexSha256`: the SHA-256 of the original `index.html` bytes,
before any synthetic update rewrite. Match these hashes to the intended saved
bundles when comparing results.
`--service-workers allow|block` defaults to `allow` and records the selected policy
in both the manifest and results. Use `block` to diagnose service-worker overlap;
compare timings only between runs with the same policy.

Heavy-content steps use `heavy-<fixture>-<action>` IDs. Fixtures are `code`
(5,000 TypeScript lines), `auto-code` (5,000 language-free lines), `diff`
(5,000 changed lines across ten files), `oversized-code` (the existing Markdown
parse-limit fallback), `table` (300 rows × 12 columns), `tool-diff` (5,000 native
input patch rows, existing 400-line preview cap), `tool-diff-error` (the same
patch rejected with a complete error message and Raw selected initially),
`terminal` (5,000 short output lines), `terminal-dense` (5,000 distinct lines,
220,000 characters), `json` (5,000 values, above the JSON formatter cap),
`json-format` (1,900 values, within that cap), `json-nested-dense` (800 nested
records with multiline stdout, 214,083 characters), `images` (40 repeated tiny
inline PNGs), and
`large-images` (40 distinct 1,024 × 1,024 native PNG attachments, about 4 MB
encoded). The large-image arrival waits for all 40 images to load with their
intrinsic dimensions; this does not force offscreen bitmap decoding. Native cards publish
with the final message, while inline Markdown images also stream.
Actions include `arrival`, `stream` (20 frame-separated
updates), `expand`, `collapse`, `scroll`, `copy`, `output-open`, and JSON
`raw-toggle` where those controls exist. These scenarios use an empty transcript
to isolate content cost. Copy uses an instrumented clipboard boundary and checks
the exact copied string; it does not measure operating-system clipboard latency.
Dense tool expansion checks the existing exact 8,000-character preview; full
output checks the real `chat.message.get` loader's 2,000,000-character read cap,
complete display, and original response bytes. `output-scroll` traverses every
viewport band of the complete dense sidebar output and verifies its bottom.
`heavy-input-{card,sidebar}-{closed,first-open,reopen}` covers a 5,000-line,
150,000-character Tool Input and records hidden DOM ownership while preserving
its full source. `heavy-input-nested-{small,large}` compares 25 and 5,000 nested
rows with the same exact 400-character argument preview.

```sh
NODE_DISABLE_COMPILE_CACHE=1 node --import ./scripts/tsx.mjs scripts/bench-control-ui-interactions.ts \
  --bundle-dir <baseline> --compare-bundle-dir <candidate> --pairs 10 \
  --viewport desktop --thread-cpu-time --first-pair-screenshots \
  --steps heavy-tool-diff-expand,heavy-tool-diff-error-expand,heavy-json-format-output-open,heavy-json-format-raw-toggle
```

Record a baseline/baseline control on a loaded host. Compare renderer CPU,
long-task maximum, DOM/highlight counts, and heap-byte deltas alongside wall
latency; heap deltas are transient allocation measurements, not retained-heap
proof. The heavy-content targets are no arrival task above 100 ms and no scroll
task above 50 ms. Review every median/p95 cell; a clean median regression is at
most 5% with no worse p95 (or another ten pairs confirming the band). Any 20%
regression blocks; a missed target does not invalidate a measured improvement.
Run `--trace` separately for attribution, never mix traced and untraced timings.
For deferred highlighting, `raw-arrival`/`raw-stream` stop when every source
character is readable; ordinary `arrival`/`stream` also wait for the seven-line
syntax preview. `full-arrival`/`full-stream` expand immediately and wait for all
5,000 TypeScript keywords or 5,030 diff spans. `expand` and `scroll` also wait for
complete syntax before ending or starting their respective interval. The
`unsupported-code` SQL-comment fixture checks the plaintext path, and
`heavy-code-sequential` finishes three distinct blocks in succession. A
benchmark-only Worker wrapper records highlighter starts, replies, errors,
termination and live count; no-op completion uses these events rather than an
assumed delay.

`heavy-window-{code,diff,table,terminal-dense,json-nested-dense,images,large-images}`
loads 2,000 messages and evicts/remounts the heavy row three times. Code is
expanded again on each return (its disclosure state is DOM-local); tool-card
expansion retains its session-owned state. `crossing1Ms` through `crossing3Ms`
measure browser-local scroll-to-content settlement without intervening driver
round trips. These programmatic crossings isolate rendering, not native input
or compositor latency. Evidence includes highlighter requests, loaded images,
page-wide explicit `decode()` calls, settled mounted rows, retained messages and
settled heights. `observedHeightChanges` counts virtualizer size updates after
each target row is found, excluding its initial insertion/measurement. Image
load/decode-call counts do not identify physical browser decoder work.
The large-image case uses the same forty embedded 1-megapixel images as the
arrival workload, keeping source and admission behavior comparable.

Add `-counts` to a window scenario for diagnostic source-map instrumentation of
Markdown rendering, Markdown-it parsing, tool formatting and diff analysis.
Check each `*Instrumented` flag before interpreting a zero. Formatter entries
are not cache misses, and Markdown-it counts cover `render`, not direct `parse`.
`targetMarkdownRenders` and `targetParserRenders` count only input beginning with
the fixture's exact `Heavy window target ` prefix; the page-wide totals also
include unrelated prewarming. `warmup*` totals cover navigation and preparation
before the measured crossings, providing a positive instrumentation control.
The diff fixture is a Markdown fence; tool cases reopen the 8,000-character
in-row preview, not the full-output sidebar. These intercepted builds are for
work counts only. `heavy-megabyte-{markdown,line}-arrival` and
`heavy-window-megabyte-{markdown,line}` exercise the existing one-MiB source /
140,000-character fallback contract on first arrival and return.

```sh
node --import ./scripts/tsx.mjs scripts/bench-control-ui-engines.ts \
  --bundle-dir <base> --compare-bundle-dir <head> --control-bundle-dir <base> \
  --steps heavy-window-code,heavy-window-diff --pairs 20 \
  --engines chromium,webkit,firefox --viewport desktop --output .artifacts/heavy-window
```

`heavy-table-copy` verifies independent expected TSV; code/diff and tool copy
steps verify every original text character. Native scrolling uses overlapping
viewport bands and verifies the actual bottom. Large-image evidence reports
binary PNG bytes separately from encoded data-URL characters.
`heavy-managed-image-copy` drives Copy image with distinct thumbnail/original
assets, then verifies the original PNG bytes and dimensions in a native
`ClipboardItem` intercepted at the page-local clipboard boundary. Its separate
`copyReadyMs` is one exploratory action-to-blob interval; the OS clipboard is
untouched. `heavy-code-retirement-gc` is a separate
diagnostic: replace and clear one canonical message ten times, require zero live
workers after each clear, and explicitly collect garbage before each heap
snapshot. Its first two rounds warm both alternating sources; report the later
heap points and renderer RSS endpoints, not its forced-GC CPU or latency. Each
replacement arrives through a committed-message event and the real history
refresh path, with the synthetic Gateway supplying the next canonical snapshot.

Use `--counterbalance` to alternate AB and BA order across pairs.
`--asset-latency-ms 100` adds the same 100 ms response delay to both bundles'
HTTP asset requests, including dedicated-worker module imports. It simulates
asset RTT without bandwidth shaping or Gateway/provider latency. Compare this
with a separate zero-delay run. `--renderer-process-metrics` records CDP CPU for
the owned renderer processes (including dedicated-worker threads) and `ps` RSS
before/after the interval. Those RSS endpoints include renderer allocations and
decoded image memory, but do not prove retained-heap bounds or GPU memory.
Process churn invalidates that sample's process metric instead of treating a
missing process as free work. Main-thread script/task CPU and JS heap snapshots
remain separate metrics; a worker shift is not a total-CPU reduction by itself.

If the owned Chromium process crashes in the macOS display/compositor path,
use `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` to select the installed matching
Playwright headless shell for both arms. The manifest records the executable;
compare only against the same browser configuration.

### Media cache and layout

`bench-control-ui-media.ts` serves synthetic media and bootstrap data through the
local benchmark HTTP server, with browser caching enabled. Thumbnail URLs receive
bounded WebP renditions from the production thumbnail encoder; full-image URLs
retain the original PNG. Media responses remain held until the load/CLS interval
starts. `--profiles remote` applies one server-side 100 ms/shared 10 Mbps media
schedule in both engines; static assets are unthrottled and outside that interval.

Browser request events include cache hits. `cacheProbe.serverRequests` records
actual HTTP admissions separately from `fetchAttempts.cacheOnly`, whose
`only-if-cached` reads must never reach the server. These are request counts, not
completed-download byte measurements. Earlier routed-media reports disabled HTTP
caching and returned full-image bytes for thumbnails; compare the corrected
workload only against runs using the same HTTP fixture and rendition metadata.
Raw browser errors remain in `errors`, `consoleErrors`, and `failedRequests`.
`unexpectedErrors` determines failure: WebKit cache-only misses are expected only
when same-origin media GET rejections match the native fetch failures and console
errors exactly, including duplicate counts. Page errors and HTTP failures always
fail the sample; expected misses remain visible in `expectedCacheMisses`.

## Control UI route dependency probes

`bench-control-ui-route-leaks.ts` compares cold direct navigation using separate
coverage and interleaved timing contexts. `--viewport desktop|mobile` selects
1440×1000 or 390×844 (with mobile/touch emulation); `--cpu-throttle <rate>` applies
Chromium CPU throttling. Defaults remain desktop and 1×. Native Settings and
Browser/Reader probes retain their own viewport overrides, recorded separately
as `contextViewport`. The report records requested viewport, CPU rate and exact
bundle identities for comparison.

The Terminal, Dashboard, Dashboards, Custodian, Meetings, Memory Import, Debug,
Logs, Skill Workshop, Skills and plugin routes use populated synthetic fixtures
and wait for their usable content. For example, Terminal waits for its live
terminal or desktop session inventory, and Dashboard waits for its report text.
The `apps` route retains the same catalog fixture as `apps-catalog`.

The optional `apps-catalog`,
`apps-open-immediate`, and `apps-open-idle` routes seed a synthetic catalog and
open its first App through the real launch, view, and sandbox path. Immediate
opens have no intentional wait; idle opens wait at least two seconds without
manual preloading. Each starts in a fresh context without visiting Chat first.

Use `--routes apps-catalog,apps-open-immediate,apps-open-idle,memory` to include
the shared-code control. The report retains cold and first-open measurements
separately, plus combined elapsed time, JS/CSS transfer phases, and native counter
and close checks after the action cutoff. Combined elapsed does not waive a
first-open regression. Phase timestamps require an aligned document/CDP clock;
coverage timings are diagnostic. Main-target CPU and V8 omit inner-App and worker
execution. The 100 ms HTTP profile does not delay the synthetic WebSocket.

Browser/Reader probes are opt-in: `browser-focus-existing`,
`browser-session-mobile-first-open`, `browser-session-mobile-dark-first-open`,
and `reader-activity-first-open`. These use native navigation/panel controls and
retain separate cold and first-open phases, raw clock evidence, no-write checks,
and post-close settlement. They cannot be combined with `--interactions`.
Completed contexts append once to `samples.jsonl`; `summary.json` is written
after browser/server cleanup, including when a later context fails.

## Control UI request waterfalls

The production-bundle cold-load harness can record usable-screen readiness,
Gateway request/reply times, exact duplicate method/parameter sets, overlapping
identical requests, resource timing, and renderer CPU counters. It reuses the
team-scale synthetic Gateway; these are renderer/mock measurements, not real
Gateway server timings.

```sh
NODE_DISABLE_COMPILE_CACHE=1 node --import ./scripts/tsx.mjs scripts/bench-control-ui-cold-load.ts \
  --bundle-dir <built-control-ui> --first-load --runs 1 --face chat --untraced \
  --critical-path --session-switch --thread-cpu-time --latency-ms 0 --frame-gap-ms 0 \
  --output <proof-dir>
```

Use `--boot-route new` without `--session-switch` for New Session. The default
first-navigation order is Sessions, Settings (Appearance), Cron, Agents. Repeat
`--critical-path-route <name>` to select an order or isolate a single destination.
The harness reloads and settles the boot document before each destination, so
earlier pages cannot warm a later page's domain owner. With `--first-load`, it
first unloads to `about:blank`, clears all measured-origin storage and the browser
HTTP cache over its existing CDP session, and clears session storage on an empty
same-origin preparation document. That document seeds only the existing mock's
build identity; no application code runs there. These resets also run before
each sample. Cold here means fresh application owners, persistent application
storage, and HTTP cache; the Chromium process, V8 code caches, and OS caches remain
warm. Navigation starts after authoritative boot RPCs settle. The harness uses
existing navigation links and the Settings keyboard shortcut; opening the Pages
catalog is preparation outside the measured navigation interval. Each record has
its own document time origin.

For ten serial interleaved cold pairs in one process, add
`--compare-bundle-dir <candidate-control-ui> --runs 20`. Two or three bundle slots
are supported and every cycle must be complete. Use a second independent copy of
the baseline bundle as the comparison for an A/A control. The synthetic server,
fixture, and init scripts are shared; each measured document's owners and storage
are reset. `--gateway-url` remains restricted to one first-load sample without
bundle comparison, so real server-cache lifecycle remains externally controlled.
`--warm-reload` cannot be combined with `--first-load`; the existing persisted
warm-snapshot comparison path remains separate.

For a compact completed-and-active rich transcript, use
`bench-control-ui-rich-boot.ts --bundle-dir <base> --compare-bundle-dir <head> --pairs 10`.
Its default measures a cold document. Add `--warm-reload` to load the same document
to composer and transcript readiness first, then measure its reload in the same
browser context. Warm-up requests and CPU are excluded. This mode cannot be
combined with `--service-worker`.
Use `--viewport mobile` for a 390×844 touch viewport; the default desktop viewport
is 1440×1100. The summary records the viewport alongside each comparison.

Compare the emitted files of two adjacent builds with
`node scripts/compare-control-ui-update-cache.ts --base-dir <build-A>
--head-dir <build-B> --output <report.json>`. The report separates identical
files, renamed files with only generated-reference changes, payload changes,
and public-asset URL changes. Its reference graph includes emitted JavaScript,
CSS, and preload-table references, with strongly connected components and the
direct and transitive referrers of payload-changing files. This distinguishes a
shared filename cascade from several independent source changes; source-map
comments do not add graph edges. Gzip and Brotli columns use emitted sidecars only
where the Gateway serves them. Full-cache and offline-inventory totals describe
potential downloads after those inventories have been cached; browser timing
runs below record what a particular visit actually requests.

To compare browser-cache survival across a real update, pass
`--previous-bundle-dir <build-A> --boot-state cold,warm,updated
--engines chromium,webkit,firefox`. Each updated arm visits build A, reaches the
same application readiness, selects the arm's build B on the same server, and
navigates the same tab to B with the same browser context, HTTP cache, worker
registration, CacheStorage, and origin storage. Each arm otherwise gets a fresh
context. States and base/control/head order rotate between pairs; control is an
identical-base A/A sample. Use `--previous-compare-bundle-dir <patched-build-A>`
when the head arm must prime a different predecessor (for example, to compare
stock A→B with patched A→B). It defaults to `--previous-bundle-dir`; a first
deployment from an old cache layout is a separate migration case.
Add `--service-worker` to use the production worker.
The explicit cold state starts without a registration; it is different from the
legacy `--service-worker` cold profile that first installs and stops a worker.

Explicit states or engines use `--network-latency-ms 100` as a server response
delay for every HTTP request, including service-worker fetches. This is an RTT
approximation without throughput throttling or mock-WebSocket delay, not the
legacy Chromium CDP 10 Mbps profile. All engines record browser-clock composer
and transcript readiness, resource timings, server requests (status, encoding,
encoded response body bytes), and host load;
only Chromium records CDP CPU, response headers, and early hints. Explicit modes
serve the Gateway's successful `/healthz` contract alongside the synthetic bootstrap. `fontsReadyMs`
records browser-clock font settlement after content readiness, and `usableMs`
is the maximum of composer, completed text, active text, and font readiness.
These are application observations, not paint timestamps. Server-request and
CPU snapshots are taken just after the driver observes readiness; their cutoff
is not synchronized exactly to the in-page timestamp. Unsupported CLS and CPU
metrics are absent, not zero.

Explicit warm and updated states use `--observe-after-ready-ms 3000` as a settled
idle period after priming A, both with and without a worker. With workers enabled,
the same setting also bounds the post-readiness observation of B. The summary records
worker/controller states, cache names and URLs, update messages, and requests
continuing after readiness. A bounded prime does not guarantee the entire
optional offline inventory is cached; inspect the cache snapshot or choose a
longer observation period. The worker's real foreground pauses, integrity reuse,
and install/deferred download scheduling remain active. The harness does not
force an update or skip its lifecycle, and extra update navigations are counted.
If update recovery interrupts the driver navigation, the interruption remains in
the result and the arm still requires the intended route, exact B build, and
application readiness. Recovery query-string navigations and document HEAD
checks remain in the request counts. Updated arms also record a browser epoch
before switching builds: `navigationPrefixMs` spans that marker to the final
document's time origin, and `transitionElapsedMs` adds its `usableMs`. These
include driver/swap and recovery overhead, unlike the per-document application
timings. Recovery arms omit CDP CPU deltas because navigation can reset them.
`--boot-route new` explicitly measures the New Session enabled composer instead
of the default rich Chat transcript, with `routeReadyMs` and font-inclusive
`usableMs`; report those workloads separately. Cache snapshots include the
expected build/cache name, complete offline-shell marker, and cached/expected
boot-asset counts, so incomplete priming remains visible. Synthetic Gateway
replies still measure delivery/rendering rather than backend or provider latency.

For the 100 ms RTT / 10 Mbps profile, replace `--latency-ms 0` with
`--latency-ms 100 --network-latency-ms 100 --download-kbps 10000` and add
`--cold-http-cache`. HTTP/CDP throttling does not affect the synthetic WebSocket,
so critical-path mode also applies the explicit RPC reply floor and serializes
received frame bytes at the selected download rate. HTTP and WebSocket traffic
use separate simulated pipes. The floor includes no real server work, and
serialized Gateway events may add their own fixture delay.

`run-1.critical-path.json` records document-clock start/readiness/capture times,
RPCs (including requests already in flight at interaction start), duplicate
groups, resource timings, and task/script/layout/style CPU milliseconds.
It also records compilation, DevTools command, other-task, and total thread CPU
counters when Chromium exposes them. Add `--cpu-profile` to save each selected
destination's `run-1.<route>.cpuprofile` and `run-1.<route>.trace.json` for attribution.
Profile base and candidate in separate invocations; bundle comparison accepts
only unprofiled runs.
Readiness is the first animation frame with visible transcript and enabled
composer (Chat), enabled composer (New Session), populated usable inventory
(Sessions/Cron/Agents), or visible Appearance controls and Settings search.
The record continues through 750 ms of RPC idle to retain secondary work; that
drain contributes to CPU totals but never to the readiness time. Use
`--thread-cpu-time` to exclude renderer descheduling from those totals on a loaded
host. These are
renderer-frame readiness measurements, not INP or proof that pixels reached a
physical display. Each destination also saves a synthetic screenshot.

Run ten serial interleaved base/head pairs per profile with identical fixture
options and report median, p95, min/max, RPC counts, and duplicate groups. Record
an A/A control on a loaded host; if that control exceeds the timing acceptance
band, use twenty interleaved pairs' CPU counters and structural request counts
for attribution. Keep traced/profiling captures separate from untraced timing
runs, and inspect request/chunk initiation against owner code before claiming
a causal waterfall: adjacent timestamps alone do not establish a dependency.

## Control UI development benchmark

Measure CLI-to-listening readiness without a browser or source edits:

```sh
node --import ./scripts/tsx.mjs scripts/bench-control-ui-dev-loop.mts \
  --root <checkout> --mode warm --samples 5 --startup-only \
  --label candidate --out-dir <proof-dir>
```

For before/after comparisons, alternate checkouts with `--samples 1`, run serially,
and report the samples, median, p95, range, and recorded host load. `--mode cold`
passes Vite's `--force` to rebuild optimizer inputs; it does not clear OS caches.
`--mode warm` omits `--force` and assumes an existing valid optimizer cache.
Startup-only mode stops at Vite's listening banner and cannot prime an empty cache:
load the UI first, then check the retained server logs for re-optimization.
Readiness is separate from a loaded application's boot time.

Omit `--startup-only` to render the real chat loading component, change its first
skeleton width from 82% to 42%, and measure the visible update after the Vite
WebSocket connects. The benchmark rejects full-page reloads, saves synthetic
screenshots and logs, and restores its own source edit and temporary fixtures,
including on SIGINT/SIGTERM. Use a task-owned checkout without concurrent edits.

If file edits produce no Vite update, try the existing watcher opt-in:

```sh
CHOKIDAR_USEPOLLING=1 pnpm ui:dev
```

The same environment setting applies to the benchmark. Polling uses more CPU;
leave it opt-in for hosts where native directory events are unavailable. On macOS,
the Vite config resolves this setting before Chokidar selects its native backend.

## Formatting and lint selection

`lib/dev-tool.mts` selects the pinned Bun fork for local formatting and linting,
with oxfmt and oxlint fallbacks. CI gates on oxfmt and oxlint and checks Bun
parity in the same jobs. See the
[local development tools reference](https://github.com/openclaw/openclaw/blob/main/contributing/reference/test/local.md#openclaw-bun-fork)
for overrides, staging, and benchmark details. On a clean AWS `c7a.8xlarge`,
three interleaved runs measured `pnpm format` at 0.62 s with Bun versus 1.41 s
with oxfmt, and `pnpm format:check` at 0.62 s versus 1.38 s. The loaded Mac
sanity run measured 15.65 s versus 14.74 s for writes and 14.31 s versus 16.40 s
for checks; the write gain is not universal. An earlier native comparison on
the same AWS host measured S3 (`1.4.4-canary.1+ef37c31de`) at 23.3 s versus
oxlint 1.87.0 at 143.3 s summed across core, scripts, extensions, and UI:
6.15× faster at default threads, with no missing or extra diagnostics.
These native timings exclude wrapper preparation.
One loaded M3 Ultra Mac pair with S3 and oxlint 1.88.0 reported identical 243
diagnostics: whole `pnpm lint --format=json` times were 635.0 s for Bun and
912.7 s for oxlint, while summed native lint times were 1,037.8 s and 819.6 s.
The runs held the shared build lock, but background load reached 86 and the
first oxlint run generated declarations reused by Bun. This confirms parity,
not a Mac lint-speed gain; the oxlint override remains useful.
Bun receives the repository's existing configuration; no separate configuration
is maintained.

| Caller                                                                                                                                | Selection and reason                                                                                                                                                                                                                           |
| ------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `format`, `format:check`, `format:fix`, `format:diff`, `format:all`                                                                   | `run-format.mts` uses the selector. In CI, checks compare oxfmt and Bun on identical arguments and require oxfmt success.                                                                                                                      |
| `check.mts`, `check-changed.mts`, `ci-check-plan.mts`, `ci.yml`                                                                       | Consume `format:check`, including CI parity, without another job or runner.                                                                                                                                                                    |
| `pre-commit/format-staged.sh`, `.pre-commit-config.yaml`                                                                              | `run-node-tool.sh` uses the selector when dependencies exist; index-only formatting and partial staging remain owned by the hook.                                                                                                              |
| Dependency-less `pre-commit/run-node-tool.sh` recovery                                                                                | Retains its verified tooling-owner oxfmt fallback so code-only checkouts can satisfy the CI gate without installing dependencies.                                                                                                              |
| `run-lint.mts` and `run-oxlint-shards.mts`                                                                                            | `run-oxlint.mts` selects the executable after existing scope/resource preparation; all local shards honor `OPENCLAW_LINT_TOOL`. CI compares full diagnostic multisets on identical prepared configs and targets, then requires oxlint success. |
| `format-docs.mts`                                                                                                                     | Retains oxfmt for the dedicated docs CI gate and temporary-copy checks.                                                                                                                                                                        |
| `lib/format-generated-module.mts`, `generate-prompt-snapshots.ts`, `lib/codex-app-server-protocol-source.ts`                          | Retain oxfmt so generated modules, snapshots, and protocol bytes match CI regeneration.                                                                                                                                                        |
| `generate-control-ui-validators.mts`, `plugin-sdk-shipped-surface.mts`, `database-worker-inventory.mjs`, `qa/render-maturity-docs.ts` | Retain the oxfmt API for reproducible generated-artifact gates, including explicit per-artifact options.                                                                                                                                       |
| `crabbox-hydrate.yml`                                                                                                                 | Only verifies the oxfmt dependency is installed for CI; does not invoke formatting.                                                                                                                                                            |

There is no lint-staged formatter configuration; staged-file formatting belongs
to the hooks above. References in configuration, test fixtures, and scope
classifiers do not invoke a formatter.

## Find deprecated SDK imports

Run `pnpm check:deprecated-api-usage --report-sdk-imports` to inventory imports
under `src`, `packages` and `extensions` with the guard's usual test exclusions.
Each row shows the registry status, the public import policy and separate value
and type-only counts. The lines below the table point to the callers.

A restricted path can also appear in the registry. Count each literal reference
once. Mixed imports count as values. The report includes re-exports, dynamic
imports and CommonJS calls. It does not resolve computed names or infer runtime
use. Only the selected guard rules affect the exit status.

## Script Families

`pnpm check:source-comments --base origin/main` checks changed first-party JS and TS
under `src`, `extensions`, `packages`, `ui/src`, `scripts` and `test`. Use `--staged`
to check the index against `HEAD`. Agents run this before handoff; `pnpm lint`,
`pnpm check:changed` and CI compare parsed comments with the base per file, so moving
existing code does not force unrelated cleanup. New `@ts-ignore` and `@ts-nocheck`
suppressions fail; fix the type error or use `@ts-expect-error` for a negative type
test. Lint disables must name explicit rule(s); blanket or ruleless disables fail.
`// SAFETY:` is accepted only when bound directly to a production non-const,
non-unknown `as`/`<T>` assertion (the same consumer `check:assertion-safety` uses);
detached, stacked, test-file, `as const` and `as unknown` `SAFETY:` comments fail.
Replace narration, PR-history notes and regex restatements with clear code or a
focused test. Keep legal notices, type tags and consumer-verified tool directives.
Use `@module-tag` on Vitest test files.
Put `// mock-isolation: reason` immediately above the first-party mock factory
that needs isolation. A blank line breaks the association. The guard keeps
JSDoc summaries attached to exported functions, classes, interfaces and type aliases
and their public signature members. It still checks implementation comments,
detached blocks, private members and untyped tag descriptions. If a required
annotation is flagged, verify its consumer and add a narrow regression case rather
than deleting it. The check never rewrites files.

The database-worker ratchet always analyzes current sources, including personal
credential writers. Its historical inventory reuses the build-artifact cache
under `.artifacts`: the key includes the base Git tree, analyzer/config source,
native compiler/API bytes, Node version, platform and checkout path. One base
generation is retained per cache root; changed inputs or damaged outputs rebuild
it. The complete semantic program is preserved on cache misses.

`pnpm check:database-dialect-ratchet` also runs `check-sql-portability.mts`.
It rejects multi-argument `fn("max" | "min", [...])` (including `fn.agg`),
equivalent raw SQL, and negative literal LIMITs in production `src`, `extensions`,
and `packages` code and SQL source files. Use the existing database-engine expression helpers. This
is a syntax check: it does not infer the values of variable argument lists or
prove general control-flow reachability.
The existing `--staged` mode checks the index, including this portability guard.

A physically SQLite-only owner or an explicitly `!postgres`-guarded expression
can put `/* pg-sqlite-only: <specific owner or guard reason> */` immediately before
that expression. The marker applies only to that expression, never a file or
function. Do not use it to suppress PostgreSQL-reachable SQL. Scalar extrema
helpers require non-NULL, SQL-typed operands: SQLite propagates any NULL, whereas
PostgreSQL greatest/least ignore NULL operands. Normalize nullable inputs at the
caller according to its contract.

- `check-*.mts` / `check-*.ts` / retained `check-*.mjs`: guardrails for architecture, docs, package
  contents, boundaries, workflows, and generated artifacts.
- `run-*.mjs` / `run-*.mts`: stable wrappers and typed implementations for Node, Vitest,
  oxlint, tsgo, and environment setup.
- `test-*.mts` / retained `test-*.mjs` / `test-*.sh` / `test-*.ts`: test planners, Docker lanes, live
  checks, and focused validation helpers.
- `docs-*` and `check-docs-*`: docs listing, link auditing, MDX checks,
  spellcheck, sync, and translation.
- `release-*`, `openclaw-npm-*`, and `plugin-*-release-*`: release preparation,
  package verification, and publishing helpers.
- `docker-*`, `test-docker-*`, and `test-live-*-docker.sh`: Docker E2E planning,
  rerun, timing, and live/package lane helpers.
- `gh-read*`, `label-*`, `sync-labels.ts`, and PR helpers: GitHub read,
  labeling, and maintainer workflow support.
- `generate-*`, `write-*`, `copy-*`, and `sync-*`: generated docs, metadata,
  package surfaces, and build artifact support.
- `lib/`: shared helpers imported by script entry points.

## Maintenance Rules

Fixed validators are emitted from their canonical schemas. Gateway, Control UI,
Codex, and fixed first-party generators share the standalone TypeBox emitter in
`lib/typebox-standalone.mts`; it binds explicit static captures and rejects
unsupported ones. Lobster uses the Ajv standalone emitter to preserve its
dependency-owned error contract.

| Schemas                                                     | Regenerate                                                         |
| ----------------------------------------------------------- | ------------------------------------------------------------------ |
| Gateway protocol                                            | `pnpm gateway:validators:gen`                                      |
| Control UI protocol                                         | `pnpm ui:validators:gen`                                           |
| Codex app-server protocol                                   | `pnpm codex-app-server:validators:gen`                             |
| Model registry, theme, TypeSafe, and computer-use contracts | `pnpm static:validators:gen`                                       |
| Lobster fixed payload/envelope contracts                    | `pnpm lobster:validators:gen --package-dir <pnpm-patch-directory>` |

Gateway and Control UI validators are ignored build artifacts. Source install and
build prepare them automatically; run `pnpm protocol:validators:prepare` to
refresh them explicitly. Run `pnpm validators:check` to verify the generated
protocol validators and the other validator outputs. CI runs this check alongside
the normal build.
The Lobster generator writes only inside an explicit `pnpm patch` edit directory;
after regeneration, run `pnpm patch-commit <directory>` to refresh the dependency
patch. Its check command reads the installed patched schemas without modifying them.

- Read `scripts/AGENTS.md` before changing scripts.
- Keep package scripts, generators, generated-artifact checks, docs references,
  and workflow references aligned when touching a script path.
- Prefer existing wrappers instead of introducing a raw tool invocation.
- Add or update focused tests under `test/scripts/` when changing script
  behavior.

See also [Scripts](https://docs.openclaw.ai/help/scripts) for public-facing script guidance.

### Dynamic validator benchmark

`node --import ./scripts/tsx.mjs scripts/bench-dynamic-validators.mts <jit|aot> [iterations] [warmup] [mcp|plugin|llm|llm-coerce]` measures the actual validation owners. Compare five interleaved fresh baseline/candidate processes per fixture; import/setup and warm CPU/wall costs are reported separately.

### Message-tool request proof

Run the maintained synthetic workload from inside a disposable built installation:

```bash
INSTALL=/absolute/path/to/disposable-install
cp scripts/perf/message-tool-availability.mjs "$INSTALL/message-tool-availability.mjs"
node "$INSTALL/message-tool-availability.mjs" --build "$INSTALL" \
  --state .openclaw/tmp/message-proof/state --out .openclaw/tmp/message-proof/base \
  --route none
```

The worker self-spawns from its entry path, which also selects the bundled-plugin
package root. Launching the source-checkout entry with a different `--build` can
therefore mix that checkout's plugins into the compared installation.

The routes are `none`, `internal`, `external-webchat`, and `configured`.
Add `--unbound-sender` to the configured route to verify that a disabled bound
channel does not hide a working sender on a different channel.
Stage baseline and candidate artifacts at the same disposable installation path;
installation paths appear in prompts. Use the same state path for each edition,
preserving the completed state elsewhere before the next run. Existing state and
output paths are refused, never deleted. The script runs only an isolated agent,
a loopback provider, and an optional synthetic direct-channel adapter.

Each turn captures the received HTTP body bytes, then observes the actual Code
Mode catalog. The six-stage flows cover normal/source-only/normal, internal wake,
and process-reentry recovery, not a live Gateway restart. The configured route
requires a synthetic adapter receipt. Provider usage fields are protocol fixtures,
not token or billing measurements. No timing claim is made. The existing
`scripts/perf/**` Knip entry covers this command and its same-file worker.

## Package inventory timing

Run `node --import tsx scripts/perf/npm-pack-inventory-measure.mts payload`
or replace `payload` with `files` for the file-heavy fixture. Each run creates
and removes its own synthetic package; reported duration excludes fixture setup.
Compare five interleaved baseline/candidate runs with the same Node and npm.
For process CPU/wall measurements, prepare once with
`payload <fixture-directory> --prepare`, then measure with
`payload <fixture-directory>` so setup and cleanup are outside the timed command.

Package validation uses the selected npm's file-list libraries on POSIX with
npm 11/12. Windows, packages with overrides, and unavailable libraries retain
`npm pack --dry-run`. Inventory avoids archive compression and payload reads;
the callers still copy or extract package contents before checking filenames.

## Package import validation timing

Run `node scripts/perf/package-dist-imports-measure.mjs <extracted-package-root>`
to measure import collection and closure validation on a fixed package. Add
`--module <baseline-module>` to select a preserved collector beside its matching
`javascript-statements.mjs`. Use `--count` separately to count manifest parses
and array checks; instrumentation is excluded from timing runs. Compare the
reported graph hash across paired runs. Syntax parsing remains enabled for
every statement, including those whose trees contain no possible import edges.
