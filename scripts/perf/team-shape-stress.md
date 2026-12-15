# Team-shaped Gateway stress

Run one fixed workload against two **already-built** revisions from this tooling
checkout. All state, logs, profiles, and results go under a new output directory.
The controller creates its own loopback listeners on free ports >=40000. It never
connects to an existing Gateway, discovers credentials, or drives a real browser.
Each arm runs its built `doctor --fix --non-interactive` against its isolated
fixture before Gateway readiness, warmup, and measurement. Service repair is
disabled through the external-supervisor policy. Use a tooling checkout whose
fixture schema both builds can read or migrate forward; newer fixture schemas
cannot be downgraded. Doctor failures or subsequent schema admission failures
are setup failures; the harness never downstamps databases or bypasses admission.
The first synthetic `sessions.create` retries only the Gateway's retryable
`UNAVAILABLE` / `startup-sidecars` response, honoring `retryAfterMs` within a
120-second total request-and-wait budget. Every retry is logged. This happens
before warmup and measurement; transport errors, other refusals, and measured RPC
failures are not retried.

The Gateway's instrumentation loader uses native Node type stripping and resolves
source-only `.js` imports to TypeScript without applying tsconfig aliases.
Already-built JavaScript stays byte-for-byte native: a transforming loader can
append inline source maps and inflate retained Script source bytes and import cost.
Runtime package imports resolve through each build's own package exports. Keep each
checkout's source, workspace package artifacts, and `dist` build consistent;
rebasing source invalidates previously built artifacts.

```sh
proof_root=$(mktemp -d)
node --import ./scripts/tsx.mjs scripts/perf/team-shape-stress.ts \
  --base /path/to/base --candidate /path/to/candidate \
  --output "$proof_root/team-stress-comparison" \
  --operator-token-auth --skip-foreground-fanout-check \
  --minutes 10 --pairs 2
```

On an isolated Linux box, add `--exec-io-storm` to exercise agent-exec IO isolation.
The mock model starts one persistent background writer per foreground runner through
the real Code Mode exec tool. Each writer repeatedly writes buffered random data and
calls `fdatasync`, retaining at most 128 MiB under the fresh arm's state directory.
Writers record cgroup membership, `io.max`, `io.stat`, and bytes written every ten
seconds in `agent-exec-io-<runner>.jsonl`; the harness requires progress during the
measurement. Teardown requests graceful termination; writers then remove their data.
An expiry bounds orphaned runs if teardown fails. Do not use this against Team or
other production state.

This mode also imports identical instrumentation into both Gateway revisions.
`agent-exec-io-commits.json` records counts, failures, p50/p95/p99/max duration of
main-thread `DatabaseSync.exec` explicit `COMMIT` attempts during the canonical
measurement window, plus Gateway/agent-exec cgroup IO snapshots. It excludes worker
transactions, implicit commits, and commits embedded in multi-statement SQL. No SQL
or message content is retained. A separate `autocommitMutations` histogram measures
successful native `exec`/`run`/`get`/`all` single-statement
`INSERT`/`UPDATE`/`DELETE`/`REPLACE` calls outside explicit transactions. SQL comments
are ignored; `WITH`/CTEs and statement batches are excluded.
Those durations include statement execution and automatic commit; they are not
isolated COMMIT timings and may include temporary-table mutations. Streaming
iteration is excluded and counted. Coverage counters and prototype-wrapper checks
distinguish absent main-thread writes from missing instrumentation. `result.json` includes these results and writer
artifact paths. Use the existing telemetry's event-loop tails and `hostLoadAverage`
for stalls and host context; zero commit samples cannot establish commit latency.
Writer byte receipts have ten-second granularity, whereas commit timing follows the
measurement start/stop messages. Allocation passes retain their usual traced scope.

`workerCommits` pools actual native explicit COMMIT samples from the Gateway's Node
workers, separately from the main-thread metrics. Shared histograms retain samples
after workers retire and compute percentiles from pooled samples. A shared gate
excludes setup and teardown; COMMIT calls entering within the window retain their
full duration even if they finish after its end. Stop waits up to 45 seconds for
these calls and rejects an incomplete capture. Coverage records instrumented worker
counts plus thread and dynamically loaded backend basenames (including the session
writer). Identities mark workers observed entering a measured COMMIT. Construction
and preload counts are cumulative, including retired workers. CommonJS eval workers
(which skip Node import preloads) are counted as excluded; subprocess-backed database
owners are also outside this metric.

Defaults are 10,800 deterministic sessions, 65 permanent operator WebSocket
clients (plus brief reconnect probes), four concurrent mock-provider turns per
round, and 40 enabled bundled plugins, including `acpx`, `codex`,
`diagnostics-prometheus`, and model providers. The provider streams text and executes real
local tool calls and native subagent turns; no external model service is used.
Provider catalog entries keep their normal lazy activation; this is not 40 eager
integrations. The harness verifies every selected plugin is enabled without a
runtime error and requires ACP, Codex, Prometheus, and the mock's OpenAI provider
to be active. `plugin-inventory.json` records the actual activation states,
including automatically enabled core plugins. External provider and Codex/ACP
backends are not invoked. Bundled modules avoid the preparation-worker overhead
that dozens of synthetic external plugins would introduce.

The seeded mix is 4,300 finished unarchived subagents, 4,400 archived dashboards,
400 active dashboards, 200 explicit sessions, and 1,500 other sessions including
small channel/cron cohorts. Four agents are configured by default (`--agents 8` selects eight); retained rows initially
belong to `main`. Transcripts contain 128 MiB of deterministic, incompressible
message content with a skewed size distribution. This reproduces session shape,
not a byte-for-byte copy of a production database. Retained runs are settled collectors
spread over the first 64 parent sessions, matching the timestamp-churn targets. Their
completions span the last 30 minutes. The existing collector retention setting is 24 hours
in this synthetic fixture so timing/allocation AB/BA passes keep the same cohort.
Their bounded child summaries exercise exact-row event preparation and recipient visibility;
plain subagents do not enter that path. Four projects, disabled cron
entries, user profiles, participants, approvals, and delivered run records use
the existing offline fixture writers.

The campaign captures one clock anchor and reuses it across all fixtures. Pass
`--now <epoch-ms>` from `campaign.json` to replay that anchor with the same seed.
Active dashboard timestamps stay within the normal seven-day archive threshold;
the fixture raises the existing session-count capacity to twice the seeded count.
Normal maintenance remains enabled in both passes.

Before stress rounds, completed mock turns and closed provider streams establish
readiness; unrelated background sidebar publications need not become quiet.
After each workload, tracked foreground and committed-injection events settle
before continuous receipts check delivery across all clients. Unrelated background
metadata and cron events do not reset that workload's one-second quiet window.
Primary turns require both message and session-change
events. The harness checks native subagent parent and child events against each
client's subscription, including child events published before the spawn response. Committed injections
must arrive exactly once on every client. The existing bounded drain also waits
for these receipts: an acknowledged write can still have publication queued.
Timed counts of unrelated background
events are diagnostic: a broadcast can cross the timing boundary between socket
callbacks. Connection and sequence-gap checks remain active throughout.

Clients subscribe to sidebar and transcript events while polling list/search,
history, startup, diff, and reconnect paths. An independent writer commits
`chat.inject` timestamp updates and a scraper reads the isolated Gateway's
Prometheus endpoint. The same mock turns and RPC schedule run in each pass.
`--poll-ms 25000`, `--list-weight 16`, `--round-ms 60000`, `--churn-ms 6000`,
`--runs 4`, and `--clients 65` tune offered load; compare **achieved** RPC/turn
rates too. The list weight is its share of a deterministic cycle with one slot
each for history, startup, diff, and reconnect: 16 means 16/20 list polls.
Four turns run concurrently once per minute by default. Faster turn cadence also
increases the workload's history verification traffic, so calibrate the method
mix as well as total RPC rate. `--list-weight 2 --round-ms 15000 --churn-ms 2000`
selects a heavier turn/history workload with the same client and fixture counts.

## Old-generation attribution workload

`--oldgen-workload --agents 465 --runs 20 --worktree-tool-churn` adds an opt-in
retention workload to the same campaign. It creates native databases with eight
sessions for each non-main agent, closes them through the normal owner, and adds
512 synthetic skills across three configured roots plus one workspace skill per
agent. Main keeps the ordinary 10,800-session fixture. Public bundled skill text
supplies synthetic bodies; no production state is read. `oldgen-fixture.json`
records additional session/database counts and bytes separately from the ordinary
fixture summary. The first project has 62,000 files of 18,432 bytes (1.06 GiB).
`--transcript-mib` still controls logical transcript bytes before compression;
measure the actual database size rather than calling this a 35 GiB database.

Each foreground turn performs real `skills.search` and `catalog.search` calls in
Code Mode and verifies their results before its existing file/exec work. Every
fifth measured round patches the logging level through `config.get`/`config.patch`
to exercise hot reload. Configured agents outside the main foreground cohort
exercise startup/admission and sidebar inventory; this profile does not run a
model turn on every configured agent.

Only retention passes request full GC at the existing memory checkpoints. Timing
passes remain free of explicit GC. The diagnostic preload reads admission counts
through the measured build's existing exported owner operations; it does not
replace source or import another source graph. `oldgen-admission-counts.jsonl`
records process age and configured/readable/writable/pending counts, so equal-age
heap comparisons can distinguish different admitted populations. The fixture is
clean-closed; a sealed-first startup experiment additionally needs a separately
recorded, real interrupted synthetic writer before launch. Doctor runs before each
Gateway and may change clean-close state. No filesystem or schema state is forged.

For a clean-close control, the broadcast driver accepts
`--post-doctor-fixture-script scripts/perf/team-shape-fixture-verify.mjs` with
`--team-stress`. After native Doctor finishes, it runs the script in a separate
process with the fixture environment and measured build root as its first argument.
The helper performs full integrity and foreign-key checks through that build's
owners, then closes each agent database normally. Its log and proof record remain
in the fixture; the driver records the script hash. Preparation must succeed before
the Gateway process starts, keeping offline verification outside Gateway process
age and measurement. This does not change schema or manufacture clean-close receipts.

Use a path with secure temp ancestors. A writable non-sticky volume ancestor can
be rejected by the normal runtime temp owner; keep fixture state under a private
local directory rather than changing shared volume permissions. This macOS proof
uses the host filesystem and does not establish btrfs behavior.

## Measurement protocol

The default campaign runs timing AB, timing BA, allocation AB, allocation BA.
Each side gets a fresh fixture and one-minute warmup before its ten-minute
measurement. Allow about 90 minutes plus fixture/startup time. Runs are serial
and counterbalanced; macOS does not offer Linux-style CPU affinity. Keep build,
workload, host, and instrumentation fixed between sides. The script records
entry hashes and build metadata, never rebuilds, and never copies live state.

Timing passes do not sample allocations or force GC during the measured window.
Allocation passes separately enable V8 heap sampling and read the profile once
per minute. Those reads may force GC: their GC/latency figures are diagnostic,
not acceptance gates. `--mode timing` or `--mode allocation` selects one mode.
Without `--base`, each selected mode runs the candidate once.

Use `--aa-pairs 2 --pairs 3` to insert baseline/baseline controls after the first
two comparison pairs. Both control arms load the baseline artifact; their
`control: true` records and comparison rows stay separate from candidate results.
Controls reuse the same fixture seed, clock, workload, and instrumentation mode.

For retention attribution, run a separate `--mode retention` campaign with the
same workload and controls. Its V8 sampler uses
`includeObjectsCollectedByMinorGC=false` and
`includeObjectsCollectedByMajorGC=true`. It reads the profile only after the
measured window, then requests GC and streams a main-isolate heap snapshot.
Profile materialization, explicit GC, and snapshot work are outside the recorded
timing window; sampler-enabled GC/latency still remain diagnostic, never timing
acceptance evidence. The default `both` mode remains timing plus inclusive allocation.

These samples are **survivor/major-collected bytes, not exact promoted bytes**:
live young objects are included and the sampling protocol has no per-object
generation field. Entries allocated during warmup may be absent from the sampled
allocation sites while remaining reachable in the endpoint heap snapshot. Use
the snapshot's retainer paths and dominator sizes alongside sampled sites and
natural old-generation-after-GC telemetry; a missing restoration-site sample
does not prove the absence of retention. See the [retained-heap runbook](heap-retention-runbook.md)
for bounded aggregate analysis. Keep raw snapshots local; even synthetic runs
can contain runtime environment strings.

For a setup check only:

```sh
proof_root=$(mktemp -d)
node --import ./scripts/tsx.mjs scripts/perf/team-shape-stress.ts \
  --candidate "$PWD" --output "$proof_root/team-stress-smoke" \
  --operator-token-auth --skip-foreground-fanout-check \
  --smoke-seconds 30 --warmup-ms 0 --sessions 108 --transcript-mib 1 --mode timing
```

Short runs are explicitly labeled smoke, never performance evidence. Ordinary
runs reject durations below ten minutes. Existing output directories are refused.
For non-smoke runs, use an output directory outside the harness checkout or under
an ignored directory such as `.local/`; unignored in-tree output is rejected before setup.
The output ancestry must also be private: Doctor refuses group/other-writable ancestors
without a sticky bit. An ignored directory is not automatically private; the temporary
parent in these examples avoids relying on checkout permissions. Keep the S0 output path
for the later `--sre-baseline` argument.
On failure inspect the named controller/Gateway log; do not interpret partial
output as a performance verdict. Interrupting the controller forwards termination
to its owned workload; the workload tears down its Gateway and mock provider.

## Results

`campaign.json` records the protocol, build identities, fixture/result paths, and
completed runs; `comparison.json` and the terminal table show matched base versus
candidate absolute and relative differences. Raw per-run artifacts remain in
each state's `broadcast-measure-*` directory:

- `stress-minutes.jsonl`: main-thread CPU, process RSS, main heap/heap spaces,
  GC duration/count/percentiles/max by kind, event-loop p95/p99/max/count,
  timer stalls above 100 ms, and sampled JS allocation rate in diagnostic mode.
- `stress-rpc-minutes.jsonl`: per-method completion counts, errors, p50/p95/p99,
  and maxima. The raw round RPC latencies and pooled summaries are in `result.json`.
- `memory-samples.jsonl`: main and tracked worker heaps, missing worker samples,
  and separately labeled post-window forced-GC samples.
- `stress-prometheus-*.prom`: real scrapes of the isolated Gateway.
- `stress-telemetry.json` and `stress-allocation.heapprofile`: whole-run telemetry
  and sampled allocation evidence (profile only in allocation mode).
- `stress-retention.heapprofile`, `stress-retention.json`, and
  `stress-retained.heapsnapshot`: retention-only sampled survivor evidence,
  endpoint heap-space checkpoints, and the retained main-isolate graph.

Telemetry summaries also include initial heap-space sizes, so `old_space` and
`large_object_space` growth can use the actual measurement boundary rather than
the first minute sample. Native post-major-GC old generation is recorded from
Prometheus scrapes; the explicit post-window collection is reported separately.

CPU is main OS-thread CPU divided by wall time; 100% means one core. RSS is
process-wide; heap is main-isolate only. Sampled allocations exclude external and
native allocations and are estimates, not heap growth. Event-loop histograms use
20 ms resolution. Stall counts measure timer excess delay, not attributed task
durations. Every percentile includes its sample count: p99 below 1,000 samples,
p95 below 200, and major-GC tails below 50 collections are context. No automatic
performance rejection is inferred from tiny or noisy baselines.

Worker heap comparisons require a complete heap census. Missing workers make
that comparison metric unavailable; partial totals and reasons remain in raw evidence.
Missing array-buffer details alone do not invalidate a complete heap census.

For a separate worker-retention diagnostic pass, add `--worker-heap-snapshot`.
This forwards the workload's existing retained-worker instrumentation and captures
the largest SQLite-store, model-catalog, Git-operation, shared-state read, and
session-archive worker after the measured window.
The worker profiler and explicit collections make this diagnostic evidence;
use an ordinary timing pass for latency and GC acceptance.

Add `--knowledge-worker-heap --worker-heap-snapshot` to include the Knowledge
storage worker. This selects Knowledge as the memory plugin, provisions one
synthetic private store with 256 linked person pages of about 14 KiB each, and
edits 25 pages before each round's status RPC. The post-window snapshot includes
the storage worker; `knowledge-latencies.json` records status round trips.
These documents are a controlled retention workload, not a production corpus.
The existing 40-plugin catalog remains enabled, with Knowledge added to it.
RSS remains process-wide; a worker's heap snapshot does not establish its share
of native RSS. Use `knowledge-worker-heap-measure.mjs --scan-pages 256` for a
larger operation-latency sample and worker CPU/allocation counters.

Add `--worktree-tool-churn` to create managed worktrees for foreground sessions
and exercise provisioning workers before measuring the same concurrent turn workload.

For production-shape calibration, use an authorized read-only Prometheus query.
Compare achieved
RPC rates, operator connections, main-thread GC seconds/minute, retained heap,
and `sessions.list` handler latency at the same rate. Production handler latency
and the harness's client round-trip latency are different boundaries; use the
captured development Prometheus histograms for a like-for-like comparison.
Production's exported event-loop maximum histogram is not an event-loop sample
p99. Do not relabel it as one. This script deliberately has no production-load
target option. Live deployment stress requires a separate, explicitly authorized
campaign.

Pass `--operator-model-policy` to exercise role-scoped model presentation. All
clients authenticate as an identified synthetic operator through the loopback
trusted proxy and share a role allowing `openai/*` except `openai/blocked-*`.
The setup requires the public `models.list` response to expose the restricted
selection policy and the mock default, and saves it in `operator-model-policy.json`.
This avoids the shared-secret owner's role bypass. Use the same option for both
arms and controls; it also enables the existing trusted-proxy compression path.
Each `stress-minutes.jsonl` sample includes the host's 1/5/15-minute load averages.
With this option, allocation passes also write `operator-model-policy-counts.json`:
main-isolate preparation, restore, and reference-preparation calls during the
measured window, with the instrumented function names. The private loader adds
counters to the built policy module only in these diagnostic passes. Check the
installed names before interpreting zero counts; `prepareRefs` runs twice per
policy construction for the explicit allow/deny fixture. Timing passes remain
uninstrumented. Attribute sampled bytes to the policy stacks in
`stress-allocation.heapprofile`; sampled bytes are estimates, not exact allocation.

## Usability targets and fault modes

`--sre-targets` adds one probe connection that calls `health` and a Stop
(`chat.abort` with a run id that matches no run, so no real turn is stopped)
every 5 s, and reads open root requests from `status` once a minute and once
more after the run, following a 60 s quiet wait. After each run it prints, and
saves under `usabilityTargets` and `usabilityMeasurements` in `campaign.json`,
one verdict per target from `scripts/perf/team-shape-usability-targets.ts`, the
judge shared by every fault script.

Latency targets are relative to S0, a no-fault run of the same harness, build
and host with `--sre-targets`. Pass its `campaign.json` as `--sre-baseline` to
every faulted run. A faulted run fails a latency target when its p99 exceeds
max(2 x S0 p99, S0 p99 + 25 ms). The 25 ms floor is the Gateway's
`LOAD_DEGRADATION_DELAY_COEVIDENCE_MS`; the factor 2 is provisional until an
A/A control (`--aa-pairs`) measures run-to-run noise. A no-fault S0 run without
`--sre-baseline` reports BASELINE for relative latency. The harness rejects older
S0 reports that lack compatible evidence. Record a fresh S0 instead.

| id  | target                                                                                                                              | source of the line                                                                    |
| --- | ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| T1  | `chat.send` p99 within the S0 rule                                                                                                  | S0. The Gateway's 1,000 ms slow-call log line is printed as a reference, not a target |
| T2a | main-thread CPU < 95 % over the measured window                                                                                     | Provisional harness CPU target, not event-loop utilization                            |
| T2b | event loop delay p99 within the S0 rule                                                                                             | S0                                                                                    |
| T3  | `health` and Stop p99 within the S0 rule                                                                                            | S0                                                                                    |
| T4  | every restart exits 0 before the Gateway's own `status.shutdownBudget.timeoutMs`                                                    | restart scenarios only                                                                |
| T5  | after a 60 s quiet wait, open roots <= the first in-load sample + 5, and their slope during the run <= 0.5 per minute (provisional) | to be checked against S0                                                              |

T2 covers the whole measured window, not each minute. Probes run in every run
with this option, faulted or not, so they are part of the steady state. Run S0 on
a quiet host: a slow S0 loosens every relative limit. SRE timing runs require a
clean Git checkout of the harness, complete build metadata and a verified host
identity before setup; the full harness source tree is bound to the baseline. Ordinary non-smoke
comparison campaigns record that tree identity too. Each selected Gateway build
is checked against its recorded identity before the arm and after measurement;
a rebuild invalidates the arm instead of silently reusing old hashes.
Delivery identities and counts are sealed at workload cutoff; committed receipt
lookups for omitted deliveries run only after measurement stops. Completed probes are saved at cutoff before
later diagnostic or preload-control failures can discard them. An unacknowledged
preload stop invalidates comparison evidence without hiding those observations.

Both the workload timestamps and telemetry must cover the requested duration for
each untraced timing arm. Invalid timing evidence withholds paired comparisons;
measured service failures stay visible. For workspace builds, the identity covers `dist`,
`dist-runtime`, installed `node_modules`, `packages`, `src`, `extensions`, and non-hidden
root package files, including executable bits. Additional workspace package directories come from the frozen
`pnpm-lock.yaml` dependency importers, using pnpm's resolved membership rather than
re-expanding workspace globs. Shared aliases for the UI, examples, and tooling are
covered too. Package manifests must be regular files inside the checkout; links outside
all selected inputs or the checkout remain refused. This covers SDK/dependency links and the
source-side `node_modules/openclaw` reference to the root package without following cycles.
Links must resolve within those fingerprinted inputs; Windows workspace junctions may use
absolute targets. Escapes, missing targets, and special files are refused. The transient `.cache`, `.unrun`, `.vite`, and `.vite-temp`
directories under `node_modules` are excluded, and runtime links into them are refused.
A standalone distribution digest still requires self-contained links.

A completed S0 is checked again before its measurements are labeled reusable.
An ineligible anchor is recorded in `baselineIssues`, separately from replay
validity: measured service failures and other target verdicts remain visible.

To record a no-fault S0 for one build:

```sh
proof_root=$(mktemp -d)
node --import ./scripts/tsx.mjs scripts/perf/team-shape-stress.ts \
  --candidate /path/to/built-main --output "$proof_root/sre-s0" \
  --operator-token-auth --skip-foreground-fanout-check \
  --mode timing --sre-targets
```

A refused-call storm adds N connections that lack the scope the named methods
need. Each connection sends each method, waits for the answer, sleeps the
interval and repeats until the window ends, like a client that retries a
permanent refusal on a fixed timer. The preset `workboard-forbidden` is 27
connections calling `workboard.boards.list` and `workboard.cards.list` with a
2,000 ms interval and only `operator.sessions.read`.
SRE probe baselines and fault runs both enable the bundled Workboard plugin, so
its registered methods and read-scope requirements are present in both arms.
`--refused-call-storm-multiplier N` multiplies the connection count. Explicit
`--refused-call-storm-connections`, `-methods`, `-interval-ms` and `-scopes`
can select only the already-audited read-only methods; unknown methods or grants are refused.
The sidecar binds counts and observation windows to every requested connection and method.
Missing participants, mismatched scope grants, and impossible count/timestamp combinations invalidate the replay.
The reported request rate includes connection setup. Latencies use a bounded histogram;
call counts and per-method coverage continue for the complete measurement window.
Early cancellation or coverage gaps invalidate comparisons. Storm calls keep their own counts in `sre-faults.json` and
are not workload failures. If any storm call gets a different answer than a
FORBIDDEN for missing `operator.read`, the run reports INVALID FAULT instead of judging the
targets.

`--operator-token-auth` runs the Gateway with token auth and sends the token in
every harness connect, so harness operators are authenticated. Since #215545
every direct Gateway requester must retain an operator recovery snapshot for an
automation, and an `auth: none` operator has none ("unauthenticated"): `cron.add`
is refused with "The original authenticated authority could not be retained for
this automation." and the run ends before measurement. Use the option the same
way on every arm. `--no-stress-cron` remains as a last resort: it skips the
synthetic cron job and so removes part of the workload.

`--skip-foreground-fanout-check` allows a missing foreground receipt only when
the harness verifies that a non-exact roster subscriber could omit that optional
message body (`roster-message-bodies-optional`). Body entitlement is separate:
roster clients may receive a required event without its body, but error and other
non-skippable events must still arrive. Exact subscribers and clients that request
full bodies must receive the body. Any body actually delivered must be well-formed,
and delivered bodies for the same message revision must agree. Public nested-tool frames
omit private receipt details; missing roster frames require a matching committed call
identity and successful receipt. A missing, contradictory, or failed receipt grants no
exemption. All other receipt checks stay on, including exactly-once delivery of committed `chat.inject`
messages to every client. Use the same setting on every arm.

Fault mode heap-limit: `--gateway-preload scripts/perf/sre-heap-ballast-preload.mjs`
fills the Gateway's main heap with retained ballast to 80 % of its limit (the
product's own memory warning ratio) in a bounded preparation step after startup
and warmup, keeping 256 MiB for the young generation. Containment is verified before
allocation; heaps too small to attain that pressure reject preparation.
Telemetry and the measured window start only after preparation is acknowledged.
This avoids exhausting the heap during startup or counting ballast setup as workload.
It prints `SRE_HEAP_BALLAST {...}` with the reached values.

Fault mode root-pileup: `--gateway-preload scripts/perf/sre-root-leak-preload.mjs`
opens one Gateway root work admission every 3 s from the start of the measured
window and never releases it, so open roots grow by about 20 per minute (T5) and
a later restart must drain or time out on them (T4). It is synthetic: it names no
real holder. The admission function is resolved before Gateway startup; only the
timer starts at measurement. Counts and cutoff-bound timestamps go to `sre-preload.json`.

Heap-limit requires `--memory-limit-mib N` on a Linux cgroup-v2 host with a
working systemd user manager. Choose a budget that leaves at least twice that
amount available outside the measurement scope. Use the same budget for the
no-fault baseline. The budget covers the entire measurement child, including
its synthetic servers, Gateway and descendants, not just the V8 heap. An enclosing
job’s scope identity is removed before each launch; only a fresh measurement
scope can authorize the heap preload.

Native integration proof keeps the normal hermetic test environment. On a
disposable Linux runner, explicitly pass its user-manager endpoint to this fixture:

```sh
OPENCLAW_TEST_SYSTEMD_RUNTIME_DIR="$XDG_RUNTIME_DIR" node scripts/run-vitest.mjs \
  test/scripts/managed-memory.integration.test.ts --maxWorkers=1
```

Only native fixture children and their scope checks use that endpoint; isolated
test HOME and credential stripping remain unchanged. A missing backend skips the
native cases, so required proof must separately verify that none were skipped.

The existing managed launcher creates a fresh transient scope with `MemoryMax`,
zero swap and group OOM termination. It verifies the kernel limit before starting
the measurement and always joins the scope on exit or cancellation. Gateway IPC
stays inside that scope; it does not need a new relay through systemd.

The heap preload requires the launcher's scope identity, confirms it against
the systemd manager and its actual kernel membership, and checks ancestor
headroom before retention. It does not infer exclusive ownership from a
PID-namespace-local process list. A supplied environment value alone is not
proof, and direct preload invocation outside the managed campaign fails closed.
This is resource containment for trusted benchmark launchers, not a sandbox
against hostile same-user processes.

The built-in preloads write source-hash and window-bound effect evidence. The report
checks heap pressure at both measurement boundaries or uninterrupted successful
root admissions through cutoff before permitting a comparison. Sustained root cadence must meet the three-second schedule, allowing at most two missed ticks over the entire window for boundary jitter. Root release/reset observers must confirm that admitted roots remain held through cutoff; retained lease objects alone are not proof. Unknown custom preloads remain usable without SRE certification; SRE
verdicts require a supported effect record. Smoke, allocation and retention runs retain observations but issue no
timing verdict. Only untraced timing arms with workload timestamps covering the
matched campaign duration can supply no-fault latency anchors.

For each refused-call client and method, recorded reply time is separate from
between-request waiting. Cumulative timer drift may exceed the requested waiting
by at most two intervals or five percent, whichever is larger. Slow Gateway replies
do not consume this jitter allowance; sustained sender under-rate invalidates the replay.

## Restart chaos with model traffic

This opt-in scenario extends the same controller with real Gateway processes,
throwaway Git workspaces, input receipts, metadata churn, and three restart legs
(managed intent plus SIGTERM, raw SIGTERM, and deliberately injected SIGKILL).
It is never run automatically by CI. The source controller binds the selected\ncandidate\'s built native process owner for the campaign and releases that binding\non exit; it does not run a source-loader hook inside the native ownership process.

History reads use the existing client helper: a server-marked retryable refusal\nwith a retry delay gets one fresh read, honoring the campaign abort signal. A\nsecond refusal or a non-retryable error still fails the campaign; the Gateway log\nretains the original refused read. No action or input is replayed by this helper.\n\nEvery workload session is created through `sessions.create`; the controller waits
for the returned key before sending turns or starting metadata churn, matching the
Control UI. Read-marker and label patches still run concurrently with `chat.send`
admission on those published sessions. Racing patches against an absent key tests
implicit creation instead and can fail before any restart is injected.

Start with the mock setup check:

```sh
node --import ./scripts/tsx.mjs scripts/perf/team-shape-stress.ts \
  --restart-chaos --dry --concurrency 8 --minutes 10 \
  --output /absolute/new-report-directory
```

Add `--audit-health` to retain bounded, read-only audit observations beside
the existing restart evidence. This explicitly enables execution identity,
message auditing, and the Prometheus exporter **only in the disposable fixture**.
Before and after restart legs, `report.json.auditSnapshots` records a health-RPC
duration, a public activity page (limit 200, preserve its pagination metadata),
up to eight recent acknowledged-run inspections, and audit/diagnostic-export
metric lines. These are samples, not an exhaustive ledger inventory or a p99
latency study. Empty audit metric lines are expected when comparing an older
build without audit-health instrumentation; they do not prove healthy auditing.
Sampling errors remain in the report and make the campaign fail.

Use the same tooling, flags, and synthetic workload on both built revisions.
Compare the samples with retained `isolated-state/` database rows and existing
input/effect receipts. A process restart resets health totals; do not subtract
counters across different processes. The existing controller's invariant verdicts
are unchanged. The separate `--sre-targets` timing campaign remains the owner of
steady-state responsiveness targets.

For an approved live campaign replace `--dry` with
`--live-model openai/<approved-model> --key-file /secure/staged-key`.
There is deliberately no live-model default. The private regular key file must
have no group/other permissions. Only the Gateway launcher reads it into its
environment; the controller never reads, copies, or writes its contents. A local
Responses proxy accepts only `POST /v1/responses`, forwards to that fixed OpenAI
endpoint, and records request metadata only. It forwards authorization in memory.
It injects a bounded, OpenAI-shaped TPM 429 window for the synthetic
primary model; the configured fallback uses the approved live model. Both routes
forward to that model. Three real upstream 429s within one minute stop the campaign.
The proxy does not persist headers or request/response bodies.

The injected response advertises the remaining window in both `Retry-After` and
its error text. After observing the first injected 429, the controller creates a
fresh newcomer session through `sessions.create`. Invariant 9 records its first
streamed request: it must use fallback or have a recorded rate-limit wait before
using primary after reset. Preparation or queueing delays alone prove nothing.
Title/utility calls are excluded. A newcomer created after reset, or one with no
observed request or wait evidence, leaves shared knowledge unknown. Both mock and
live modes use a 30-second window so preparation can finish before reset.

Concurrency is bounded to 8–24 sessions and the campaign deadline to 1–18 minutes.
Each wave asks for coding tools, subagents, a background process, steering, and
queued follow-ups. A completed idle session is the negative control. The recovery
cohort receives no follow-up after restart; separate sessions exercise sends during
drain and immediately after return. Dry mode uses synthetic provider responses
and real local exec tools; it checks harness plumbing, not real-model compliance
with the complete scenario mix. Check recorded tool events before claiming that
any requested behavior was actually exercised.

After the final injection, the controller polls every input's public history until
accepted inputs settle (apart from deliberate crash loss) and their sessions are
inactive, or ten minutes pass.
The overall campaign deadline remains a hard bound and may shorten this wait;
`settlement` records the effective deadline and observed finish. Still-unresolved
accepted inputs become `timed-out`, never implicitly successful or silently active
at cutoff. Safety aborts retain the reason and available evidence.

Completion sentinels count only when `DONE_<input>` is alone on the final line of
a final assistant message. Quoted markers, commentary, and promises do not count.
Subagent prompts ask for independent, self-contained checks without specifying
tool arguments or requesting checkouts; successful child launches still require
recorded evidence.

Graceful restarts resume running root sessions through ordinary inputs. Deliberate
SIGKILL writes no resume markers: unanswered inputs sent before that crash in its
active sessions are recorded as accepted crash loss. New post-restart inputs must
still settle. The dry provider inspects its exact effect marker before appending
again, following the resume instruction without adding runtime effect replay.

Use `--candidate /path/to/reviewed-checkout` to replay this tooling against another
revision. Prepare that checkout's build first; `dist/entry.js` is required, matching
the existing controller's built-candidate contract. Use isolated state, a unique
CLI profile, and a free configured port when preparing a development build on a
host with an operator Gateway. Keep runtime publication guards intact. The report
records the candidate's exact Git SHA. Keep source and built artifacts consistent,
and do not edit a candidate during a campaign. No existing Gateway URL, remote
host, or live state directory can be supplied.

Runtime state and workspaces use the test helper's private temporary directory.
After verified process shutdown, the controller copies that synthetic evidence
into the output directory and removes its temporary state. This keeps an external
report volume's metadata latency out of the workload. The fixture exposes the
listed coding and session tools directly, with Code Mode and tool search disabled,
so mock and live campaigns use the same tool surface.

`report.json` retains accepted/uncertain sends, events, restart exit outcomes,
input receipts, projected transcripts, provider metadata, effect markers, and
individual invariant verdicts. `summary.md` summarizes all nine invariants;
`gateway.log`, `isolated-state/`, and `workspaces/` retain synthetic failure evidence.
Reports remain local: inspect and sanitize before sharing. Failed setup is a
harness failure, never a product verdict. Missing evidence is reported as unknown;
consumed input alone never proves a delivered answer. Effect checks cover the
explicit append markers, not arbitrary tool effects. Events missed while the
socket is disconnected limit exact recovery/delivery attribution; durable answer
markers and receipts still identify stuck inputs and duplicate answers.
Idle-session transcript activity during reconnect also fails the recovery check;
silence across that disconnected interval remains unknown.
