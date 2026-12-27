# Control UI older-history depth benchmark

`bench-control-ui-history-depth.ts` measures how the cost of loading one older
history page grows with the history already loaded. It starts an isolated real
Gateway the way `ui/src/e2e/chat-loading-performance.real-gateway.e2e.test.ts`
does (`createOpenClawTestInstance`, `sessions.create`, `appendTranscriptMessages`),
serves an already-built Control UI bundle through that Gateway, enters the
session through the `openclaw dashboard --json` handoff, and pages backward with
real wheel input until the history is exhausted.

The Gateway runs from this checkout's `dist/` (run `pnpm build` first). The UI
bundle is any built `dist/control-ui` directory; the runner never builds or changes
it. It copies each bundle into the isolated state and serves it through
`gateway.controlUi.root`, which opts out of the bundled build-identity check, so
base and head bundles can share one Gateway. Configured roots are served
uncompressed and revalidated; every sample uses a fresh browser over loopback, so
delivery stays out of the paging measurement. The page also loads the real-Gateway
E2E pane adapter (`createControlUiPaneRuntimeTestAdapterScript`) to read the
pane's loaded messages and loading state.

```sh
node --import ./scripts/tsx.mjs scripts/bench-control-ui-history-depth.ts \
  --bundle-dir /absolute/base/dist/control-ui \
  --compare-bundle-dir /absolute/head/dist/control-ui \
  --pairs 3 --output .artifacts/history-depth/compare
```

| Flag                                   | Default                                      | Effect                                                                               |
| -------------------------------------- | -------------------------------------------- | ------------------------------------------------------------------------------------ |
| `--bundle-dir`, `--compare-bundle-dir` | `dist/control-ui`, none                      | Base and optional head bundle. With both, samples alternate order each pair.         |
| `--pairs`                              | 1                                            | Samples per bundle. Each sample uses a fresh browser and handoff.                    |
| `--control`                            | off                                          | Repeat the base bundle between base and head to estimate run-to-run variation.       |
| `--gesture`                            | off                                          | Sample visible lines during `wheel`, `read`, `fling` or `reverse` (see below).       |
| `--reply-delay-ms`                     | 0                                            | Delay delivery of cursor replies to the UI without delaying requests.                |
| `--retained-heap`                      | off                                          | Force garbage collection after each page and sample the retained JS heap separately. |
| `--messages`                           | 30000                                        | Seeded transcript rows in the measured session.                                      |
| `--pages`                              | 0 (all)                                      | Stop after this many older pages.                                                    |
| `--early-pages`                        | 5                                            | Width of the early and late windows in the summary.                                  |
| `--skills`                             | 0                                            | Workspace `SKILL.md` files written before Gateway start.                             |
| `--other-sessions`                     | 0                                            | Extra 200-message sessions that receive background `chat.inject` writes.             |
| `--inject-interval-ms`                 | 1000                                         | Fixed interval of those writes (admin-scoped setup client).                          |
| `--cpu-throttle`                       | 1                                            | `Emulation.setCPUThrottlingRate` for the paging phase.                               |
| `--profile-pages`                      | none                                         | Comma-separated pages that also record a source-mapped CPU profile.                  |
| `--settle-ms`                          | 250                                          | Quiet time before each page.                                                         |
| `--gateway-start-timeout-ms`           | 180000                                       | Gateway readiness budget; a loaded host can exceed the test helper's default.        |
| `--gateway-stop-timeout-ms`            | 60000                                        | Gateway teardown budget.                                                             |
| `--output`                             | `.artifacts/control-ui-history-depth/<time>` | `results.json`, `summary.md`, and per-sample screenshots, profiles and browser logs. |

The transcript cycles through user questions with markdown and links, assistant
tool calls, tool results of 20 to 220 lines, and replies with headings, tables,
links and fenced code. Every sample opens the session at its tail, positions the
pointer over the thread, and repeats one page:

1. Wait until the pane is not loading, has no pending history intent, and no
   `chat.history` read is in flight, then wait `--settle-ms`.
2. Start CDP `Performance` metrics (thread ticks), arm the in-page probe, and send
   one real wheel event that reaches the top (smooth scrolling is disabled).
   A wheel that starts no load within 5 s (no consumed history intent, loading
   state or new first message) is retried twice; the wheel that starts the load
   starts the interval, however long the load then takes.
3. Stop after the first loaded message changes, the pane is quiet for two
   frames, and the staged successor read started by this commit has returned.

Each page records wheel-to-first-message-change and wheel-to-idle (pane quiet)
wall time. Over the whole interval of step 3 it records ScriptDuration,
TaskDuration, LayoutDuration and RecalcStyleDuration deltas, layout and style
counts, long tasks, and every `chat.history` read sent with its latency, response
bytes and message count; it also records JS heap and rendered rows. After paging, the runner checks that loaded messages have
unique ids and strictly ascending transcript sequence numbers; `complete` reports
whether every seeded row loaded.

The summary prints medians for the early and late windows, their late/early
ratio, a per-page table, and host load. Profiled pages are excluded from the
medians because the profiler inflates them; inspect their `page-N.cpu.txt` tables
instead. Wall times are automation-observed (rAF-sampled) intervals, not INP.
On a shared host, judge script/task CPU and counts before wall time, and use the
base bundle as both `--bundle-dir` and `--compare-bundle-dir` for an A/A control.

Results are written before Gateway teardown. A teardown that exceeds its budget
is recorded in `gateway.cleanup` and does not discard the measurement.

## Branch demand workload

`--scenario branch-demand --variant baseline|candidate` runs four independent
fresh-browser observations against the full Gateway and UI built from the
current checkout. Each of four synthetic conversations has an alternate branch;
setup verifies that through the real branches API before opening a browser.
The scenario never installs the paging probe, so it does not retain a previous
pane or message through a global probe, animation callback, or observer.

Run at least ten serial baseline/candidate pairs with an identical-baseline
control for each pair. Rotate the three roles' positions between triplets
(baseline/control/candidate, control/candidate/baseline, candidate/baseline/control),
using the same committed workload, Node/browser versions, machine, seed size and
build flags. Controls use `--variant baseline` and separate output directories;
keep their role in the run manifest instead of relabelling them as candidates.
Build both variant checkouts with the same runtime profile before measurement:

```sh
OPENCLAW_LOCAL_CHECK_MODE=throttled GOMAXPROCS=2 pnpm build runtime
```

This profile builds the Gateway, plugins, UI and build metadata while skipping
declarations and the worker deployment bundle. Full-build validation is separate;
never compare a full-build baseline with a runtime-build candidate. Invoke the
workload from each variant's matching runtime-build checkout; do not point one
Gateway at the other variant's UI. Record the workload commit, checkout commit and
build ID for each run. This scenario accepts only one bundle and one pair per
invocation. Use separate output directories for every pair/variant.

```sh
node --import ./scripts/tsx.mjs scripts/bench-control-ui-history-depth.ts \
  --scenario branch-demand --variant candidate --messages 30000 \
  --output .artifacts/branch-demand/pair-1-candidate
```

Each observation records these phases, identified by conversation and RPC ID:

1. Cold-browser open at the tail through the real dashboard handoff (server branch cache is warmed by fixture verification).
2. Switch A to B through the sidebar, then return B to A. Only the return is
   labelled warm; two panes remain below the retained-pane capacity of three.
3. Persist a final message with `chat.inject` before any Versions interest and
   wait for its exact persistence notification, subsequent successful history
   read, and committed message ID/sequence on the unchanged pane, client and
   connection epoch. This work remains inside the measured injection phase;
   there is no additional quiet-time padding. It measures fully observed
   persisted injection, not provider generation or the early visible text.
4. Open the session menu, then activate its Versions submenu with real input.
   Reopen Versions after its first result; this phase proves ready-result reuse.
   Concurrent request deduplication has separate owner regression coverage.
5. Persist another final message while Versions is observed and wait for the
   same persistence/commit fence and the refreshed list. Missing correlation,
   anonymous notifications and connection or pane replacement fail the sample.

The candidate must send zero `sessions.branches.list` requests during cold open,
switching, warm return, the unobserved final, or opening the surrounding menu;
exactly one for first Versions demand, zero for ready reopen, and one after the
observed final. Every counted request must finish successfully. Baseline runs
record their eager calls without enforcing candidate-only expectations. Failed
assertions or browser samples exit nonzero after writing their available results.

Each sample also retains filtered event and connection metadata, without message
bodies or authentication data. These are WebSocket arrival records, not proof of
application-level commitment. The trace caps events at 256, connections at 64 and
string fields at 256 characters; overflow marks it incomplete and fails the run.

Aggregate the four independent observations from each of at least ten pairs:
at least forty observations per phase and variant. Compare the matched baseline
and control runs separately. Report branch RPC count, total decoded response
bytes, and cold and warm latency separately (p50, p95 and observed min–max).
Report browser heap, CPU, script and layout observations with their phase and
host load. The Solid timing band permits at most five percent median regression
and no worse p95, or ten more pairs confirming that band. If A/A noise exceeds
the effect, disclose that limit instead of claiming a timing improvement.
Any worsened user-facing metric still needs explicit owner assessment and
acceptance in the PR; a regression over twenty percent is a hard stop. Keep all
eight phase results, including first Versions demand, rather than hiding a
slower cold or warm cohort in an aggregate average.
This workload proves the Chromium request boundary. It does not establish
Firefox RSS, bounded explicit enumeration, or retained-memory cleanup; those
remain separate campaign proof.

Aggregate the exact baseline/candidate report files after the twenty primary
matching-stack invocations; keep the ten control reports separate:

```sh
node --import ./scripts/tsx.mjs scripts/bench-control-ui-history-depth.ts \
  --branch-results path/to/base-1/results.json,path/to/head-1/results.json,... \
  --output .artifacts/branch-demand/summary
```

Supply actual comma-separated report paths, not the illustrative ellipsis. The
producer records a unique run ID and browser observation IDs. Aggregation rejects
copied runs, repeated observation IDs, and repeated sessions within one run.
The aggregator's generic admission floor remains twenty observations; this workload's
timing policy requires forty. It emits p50/p95 and RPC/byte totals for each
variant/phase, and exits nonzero for a latency regression over twenty percent.
Use retained observations for the min–max and matched A/A comparisons. Preserve
per-run reports so machine/build and triplet order can be checked independently.
The final observed message must become the refreshed
active leaf with matching headline, not merely appear in the transcript.

Run separate profiled baseline/candidate invocations with
`--profile-branch-phase warm-return` (or `versions-open` / `observed-final`). They
retain the existing engine CPU/script/layout metrics and source-mapped CPU
profile tables. Profiled reports are rejected by timing aggregation. Keep the
profile run on the same qualified host/runtime, outside the ten timing pairs;
use it to identify the hot owner rather than infer CPU cost from RPC counts.

## Comparing page sizes

Use `--pairs 10 --control --gesture wheel --pages 1` for a single gesture. For a
continued read, remove `--pages 1` and use `--gesture read`, which scrolls another
360 pixels after each settled insertion. `fling` and `reverse` send a second upward or
downward wheel event immediately after the first one. Use `--reply-delay-ms 100`
for delayed replies. RPC timing ends when the route forwards the reply, not when the upstream socket receives it. Run `--retained-heap` and CPU profiles separately from timings.

The optional line probe tracks visible text rectangles by entry and rectangle
index. It reports the first frame of a newly inserted line that remains within
one pixel through a second frame and the end of observation. A missing match is
`null`, not zero. The anchor is the first visible line at the top before insertion
and its position after insertion, before the extra movement in `read` mode.
Frame samples include the probe's layout reads; they are not a paint trace.

Compare the same depth, not the same page number. For each target (128, 256,
512, 1,000 and all earlier messages), include every page through the first one
whose `after - initialMessages` reaches the target. Count all `chatHistory`
responses including speculative reads. Elapsed time is the last `wheelAtMs`
plus `settledMs` minus the first `wheelAtMs`, including automation and settle
intervals. Check identity, order, initial count, progress and write failures
before summarizing pairs.
