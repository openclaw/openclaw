---
summary: "Create shareable Gateway diagnostics bundles for bug reports"
title: "Diagnostics export"
read_when:
  - Preparing a bug report or support request
  - Debugging Gateway crashes, restarts, memory pressure, or oversized payloads
  - Reviewing what diagnostics data is recorded or redacted
---

OpenClaw can build a local diagnostics `.zip` for bug reports: sanitized Gateway
status, health, logs, config shape, and recent payload-free stability events.

Treat diagnostics bundles like secrets until reviewed. Payloads and credentials
are redacted by design, but the bundle still summarizes local Gateway logs and
host-level runtime state.

## Quick start

```bash
openclaw gateway diagnostics export
```

Prints the written zip path. Choose an output path:

```bash
openclaw gateway diagnostics export --output openclaw-diagnostics.zip
```

For automation:

```bash
openclaw gateway diagnostics export --json
```

## Chat command

Owners can run `/diagnostics [note]` in any conversation to request a local
Gateway export as one copy-pasteable support report:

1. Send `/diagnostics`, optionally with a short note (`/diagnostics bad tool choice`).
2. OpenClaw sends a preamble and asks for one explicit exec approval, which runs
   `openclaw gateway diagnostics export --json`. Do not approve diagnostics via
   an allow-all rule.
3. After approval, OpenClaw replies with the local bundle path, manifest
   summary, privacy notes, and relevant session ids.

In group chats, an owner can still run `/diagnostics`, but OpenClaw sends the
export result, approval prompts, and Codex session/thread breakdown to the
owner privately. The group sees only a short status notice: approval pending,
private delivery confirmed, delivery pending, or delivery suppressed. Pending
delivery does not trigger another private send. If no private owner route exists,
the command asks the owner to run it from a DM.

When the active session uses the native OpenAI Codex harness, the same exec
approval also covers an OpenAI feedback upload for the Codex threads OpenClaw
knows about. That upload is separate from the local Gateway zip and only
happens for Codex harness sessions. The approval prompt states that approving
also sends Codex feedback, without listing Codex session or thread ids. After
approval, the reply lists channels, OpenClaw session ids, Codex thread ids, and
local resume commands for the threads that were sent to OpenAI. Denying or
ignoring the approval skips the export, the Codex feedback upload, and the
Codex id list.

That makes the Codex debugging loop short: notice bad behavior in a channel,
run `/diagnostics`, approve once, share the report, then run the printed
`codex resume <thread-id>` command locally if you want to inspect the thread
yourself. See [Codex harness](/plugins/codex-harness/commands#inspect-codex-threads-locally).

## What the export contains

- `summary.md`: human-readable overview for support.
- `diagnostics.json`: machine-readable summary of config, logs, status, health,
  and stability data.
- `manifest.json`: export metadata and file list.
- Sanitized config shape and non-secret config details.
- Sanitized log summaries and recent redacted log lines.
- Best-effort Gateway status and health snapshots.
- `stability/latest.json`: newest persisted stability bundle, when available.

The export is still useful when the Gateway is unhealthy: if status/health
requests fail, local logs, config shape, and the latest stability bundle are
still collected when available.

## Privacy model

Kept: subsystem names, plugin ids, provider ids, channel ids, configured
modes, status codes, durations, byte counts, queue state, memory readings,
sanitized log metadata, redacted operational messages, config shape, and
non-secret feature settings.

Omitted or redacted: chat text, prompts, instructions, webhook bodies, tool
outputs, credentials, API keys, tokens, cookies, secret values, raw
request/response bodies, account ids, message ids, raw session ids,
hostnames, and local usernames.

When a log message looks like user, chat, prompt, or tool payload text, the
export keeps only that a message was omitted plus its byte count.

## WebSocket disconnect logs

Connected webchat and authenticated-user disconnects include `durationMs`
(connection lifetime in milliseconds) in default info-level file logs. The
`cause` field contains the Gateway's recorded close cause, when known; otherwise
it is omitted. `heartbeat-timeout` records the Gateway's missed-pong decision.
It does not prove that a ping reached the remote peer or that the peer caused
the transport failure.

Heartbeat-timeout records also capture these facts before termination:

- `pingWriteState`: `pending` when no write callback has been observed,
  `completed` after local write completion, or `failed` after a write error.
  Pending does not prove the ping was unsent; completed does not prove peer receipt.
- `lastPongAgeMs`: monotonic elapsed milliseconds since the last observed pong,
  omitted when no pong has been observed.
- `bufferedBytes`: aggregate local WebSocket buffering at the timeout decision,
  not the delivery status of an individual ping.

## Command-lane diagnostics

`[diagnostic] lane wait pending` is emitted once per queue entry while a queued
task is still waiting past its warning threshold (normally 2 seconds), before
admission. `waitedMs`, `queueDepth`, and `active` (`active/max`) describe the
lane when the warning fires, `queueAhead` describes enqueue-time contention,
`blockedBy` (`lane`, `group-budget`, or `sibling-reservation`) names the
blocking capacity limit when present, and capacity-group fields (`group`,
`groupActive`, `groupBudget`) are included when the lane belongs to a capacity
group. The pending timer is cancelled if the task is admitted or cancelled before the
threshold, and does not add a timeout or change queue ordering. Both
`lane wait pending` and `lane wait exceeded` are skipped for Incognito
sessions.

`[diagnostic] lane wait exceeded` is emitted when a queued task starts after
waiting at least its warning threshold (normally 2 seconds). `waitedMs` measures
that wait; `queueAhead` and `activeAhead` describe enqueue-time contention,
while `activeNow` and `queueBehind` describe the lane when the task starts.

These wait warnings and `lane task error` include the enqueue-time `taskKind`,
`sessionKey`, `runId`, and `requesterSessionKey` when the caller supplies them.
These are structured log fields and appear on the same console line, allowing
subagent queue contention to be attributed without a separate registry lookup.
Embedded runs supply `spawn`, `turn`, or `cron` as the task kind; their session
key identifies the waiting or failed session, and their requester key is the
spawning parent when present. Queued manual cron runs supply their accepted run ID.
Unknown fields are omitted. Identity is diagnostic provenance, not authority,
and does not change admission, ordering, or warning thresholds.

## Stability recorder

The Gateway records a bounded, payload-free stability stream by default when
diagnostics are enabled. It captures operational facts, not content.

Child-process spawn samples use bounded command families and operation labels.
Known owners distinguish agent exec launches (`agent.exec`), shell environment
snapshots (`shell.snapshot`), and service relay helpers (`service.relay`).
Additional owners distinguish CLI backends (`agent.cli`), isolated file reads
(`agent.file-read`), service-manager commands (`service.manager`), native worktree
writes (`worktree.filesystem`), retired checkout deletion (`worktree.cleanup`),
and temporary pack cleanup (`worktree.maintenance`).
Relays launched for agent exec retain `agent.exec` as their owner.
Native PTY exec launches use the same counter after successful admission.
Windows PTYs publish their PID asynchronously, so attribution waits for the first
output or exit without delaying the terminal.
Unscoped launches use fixed classifications such as `unscoped.shell-command`,
`unscoped.runtime`, or `unscoped.gh`; arguments, script text,
and paths never become labels. Linux OOM-protection exec wrappers report the
logical target command, since the spawn broker can omit the wrapper shell.
Counts represent successful admitted launches, not a census of grandchildren.
Shared command launches also report a bounded `transport` label: `broker`,
`native.no-broker`, `native.ipc`, `native.independent`, `native.descriptor`,
`native.inherit`, or `native.stdio`. These distinguish missing broker context
from the option class requiring in-process spawning; native-process API stdio
fallbacks use `native.stdio`. `thread` is `main` or `worker`. The Prometheus
`openclaw_child_process_spawn_total` counter retains these labels alongside the
operation and command family above, without recording arguments or paths.
This diagnostic does not change spawn routing.

Gateway RPC diagnostics retain exact core and registered plugin method names,
including `node.invoke.result` and `workboard.cards.list`; unregistered request
names fold into `other` (dedicated worker ingress uses `unknown`). The method
label set is bounded by the registered catalog plus these fallback labels, not
by caller-supplied names. The Prometheus exporter retains its shared 2,048-sample
cap across counters, gauges, and histograms; a fully observed method uses up to
five samples. Watch `openclaw_prometheus_series_dropped_total` for incomplete
coverage. See [Prometheus metrics](/gateway/prometheus) for timing semantics.

Requester completion warnings include the underlying error name and message.
`requester settle wake failed`, `failed to persist requester settle wake rejection`,
and `failed to publish requester settle dispatch` report failures at the lifecycle
owner on each failed attempt. These replace the former sustained requester-wake
commit warning; retained settlement receipts retry through the existing sweep
without redelivering a completed result.

The existing diagnostic heartbeat debug log includes `nextWakeAtMs`, the earliest
pending wake time in the Gateway scheduler as a Unix timestamp in milliseconds
(or `none` when no wake is pending). Overdue diagnostic heartbeats run once after sleep;
the scheduler does not replay missed ticks.

Best-effort maintenance shares a ten-second phase. Its first pass may run up to
ten seconds early; later passes stay on nominal slots instead of drifting with
callback duration. Healthy idle event-loop sampling joins this phase, while active
or degraded sampling keeps its one-second cadence. Expiry, retry, lease, and
transport-liveness deadlines retain their own timing.

Healthy native directory watches use a five-minute recovery sweep for missed
events. Missing directories, ancestor watches, and failed watches retry within
30 seconds. Auth, database-identity, and session-source observers retain their
30-second recovery bound; delivered native events still invalidate immediately.

The same heartbeat also samples liveness when the event loop or CPU looks
saturated, emitting `diagnostic.liveness.warning` events with event-loop delay,
event-loop utilization, CPU-core ratio, active/waiting/queued session counts,
the current startup/runtime phase (when known), recent phase spans, and
bounded work labels. These become Gateway `warn`-level log lines when
work is waiting or queued, when active work overlaps sustained event-loop
delay, or when the Gateway reports at least 60 seconds of persistent degradation;
otherwise they log at `debug`. Persistent Gateway degradation can warn even when
no tracked work is active. Other idle liveness samples remain diagnostic events
without escalating to a warning.

The Gateway also emits an always-on `main-thread stall` warning after a synchronous
callback blocks for at least 250 milliseconds. Each line names the longest-running
known task segment from RPC handlers, scheduled jobs, diagnostic phases, timeline spans, or
worker message handling, with elapsed and task milliseconds. Time awaiting I/O
does not count as task execution. Prepared session-row reads carry the enclosing
operation across waits and append `session-rows:select`, `session-rows:prepare`, or
`session-rows:consume`. Roster fact batches preserve their caller's task label. For example,
`gateway:rpc:sessions.list:session-rows:select` identifies list selection, and
scheduled work retains its `scheduler:<lane>:<task>` prefix. Session event fan-out
uses `gateway:session-event:publish`. Local workspace bootstrap evidence reads
use `workspace:bootstrap:read-evidence`. Labels contain only
code-owned operation names, never session keys or request content. Host exec
preparation uses `exec:spawn-prepare`; detached terminal-upload expiration uses
`terminal-upload:cleanup`. Labels cover the synchronous portion of explicit task
scopes. Other asynchronous continuations
and unknown callbacks use best-effort unattributed
delay warnings from the event-loop sampler; the Gateway does not install
process-wide async hooks to time every promise continuation. During healthy idle
windows, the native histogram is disabled: an unscoped stall that finishes before
the next sampling deadline can go unreported. Explicit task scopes and overdue
idle wakes remain observable. Process suspension
can also produce an unattributed delay. Reporting is bounded to eight pending
named stalls per sampling window, with an omitted count if that limit is exceeded.
With the Prometheus plugin enabled, `openclaw_gateway_main_thread_stall_seconds`
records these callback durations by `task`; its `_count` counts observed stalls.
`openclaw_gateway_main_thread_stalls_dropped_total` counts observations omitted
by the pending limit. Unattributed event-loop window delays remain a separate
metric because a delayed window can contain several short callbacks rather than
one blocking task. RPC labels remain available even with diagnostics disabled.
These warnings
require neither an inspector connection nor a sampling profiler.

Startup phases emit `diagnostic.phase.completed` events with wall-clock and
whole-process CPU timing, including worker and native threads. Phase CPU can
include concurrent work outside that phase; it is not exclusive attribution.
The `cpuCoreRatio` in phase and liveness events is measured in core equivalents
and can exceed `1`. See
[CPU pressure and event-loop delay](/gateway/health#cpu-pressure-and-event-loop-delay).

`sessions.patch` and `sessions.patchMany` calls lasting at least one second add
an info-level `slow session patch` record even when diagnostics are disabled.
The message includes total elapsed milliseconds, the method, target count (at most
100), up to eight sorted mutation field names (plus an omitted-field count), and fixed phase
durations, for example `slow session patch 1176ms method=sessions.patch targets=1 fields=unread catalog=1100ms response=20ms`.
Replacement snapshots use the metadata reader for bounded exact-key selections
and the maintenance reader for larger or label-owner selections, independently of
the transcript-history reader. Snapshot time includes worker preparation and reads.
Phases distinguish lifecycle admission, snapshot reads, catalog preparation,
projection, commit, runtime acknowledgements, effects, and response work. Keeping
timings in the message makes them visible in transports that omit structured
fields. Records inherit the request's diagnostic trace when available and contain
no patch values or session keys. Repeated stage visits add to each phase's total.
Parallel and nested stages can overlap, so their totals are neither an exclusive
breakdown of request time nor CPU measurements.

Session collaboration reads emit queued `diagnostic.phase.completed` events to
interested diagnostic listeners. `session.members.list` and
`session.members.listEvidence` separate `profiles`, `evidence`, and `projection`
waits; `session.discussion.info` and `session.discussion.open` report `provider`
time, including remote provider requests. Phase names use the method as their
prefix and contain no session keys or response data. Membership evidence uses
the existing projection worker lane so full transcript reads do not block it.
The membership `projection` phase prepares creator selection metadata without
waiting for unrelated session display rows or worker-placement details. The
`evidence` phase reads membership and current management metadata in one snapshot.

With diagnostics and warning logs enabled, `sessions.create` calls lasting at
least one second emit `slow session create`. Its `elapsedMs` and
`phaseDurationsMs` separate request preparation, admission, target discovery,
worktree preparation, row snapshot and projection, transcript initialization,
writer admission, commit, publication, initial-turn dispatch, and response work.
These are elapsed times, including waits, with fixed phase names and no session
keys or request values. Worktree preparation measures only work required before
the response; provisioning already deferred to an initial turn stays with that
turn's lifecycle.

Slow chat startup diagnostics break `detail.attempt.system-prompt`
into sandbox policy,
tool catalog text, session entry, runtime facts, reference paths, provider
contributions, memory and watched-session context, project memory, TTS preferences,
rendering, and reporting. These `detail.attempt.system-prompt.*` phases measure
elapsed preparation time, including awaited work, without recording prompt content.
The parent and nested phase totals overlap; do not add them together as CPU time.

`detail.attempt.bundle-tools.*` separates core normalization, MCP configuration,
runtime acquisition and materialization, LSP startup, policy filtering, bundled
normalization, final projection, and cleanup after failure. These fixed phases
appear in the existing `slow chat send` record without trace logging or timeline
configuration. Workspace bootstrap reads and skill preparation belong to the
separate `attempt.bootstrap` and `attempt.skills` stages; plugin tool factories
run in `attempt.tool-base`.

Dependency builder retirement appears under
`detail.attempt.setup.sandbox.workspace_selection.prepare.reconcile.dependency.retire`.
Its fixed sub-stages separate registry lookup, builder processing, lock acquisition,
retirement claim, engine target validation, identity inspection, `kill`, `wait`,
and terminal-state `verify`. Physical `remove` belongs to housekeeping.
`verify.attempts` counts verification calls in that report window; it is a count,
not milliseconds. Each call performs one inspect, with no OpenClaw polling or
backoff. Engine-internal polling and cleanup waits remain inside their command's
elapsed time. These fields use the existing slow-send line without enabling
timeline logging; parent and child durations overlap.

To investigate a run that fails before its error appears in chat, filter the
diagnostics timeline by the run ID in span attributes.

- `reply.failure_settlement.*` separates rollback of a patched model from any
  visible-reply delivery check.
- `reply.execution_close.*` separates deferred runtime cleanup from the wait for
  retained terminal writes.
- `gateway.session_lifecycle.*` separates the session-entry read, waiting behind
  earlier lifecycle writes, unread-activity backfill, lifecycle commit, and
  failure-notice commit.

These spans contain no messages, tool payloads, or error text. Reads can overlap
the wait behind earlier writes; don't add the durations together.

Managed worktree preparation emits one info-level `managed worktree preparation`
record on return or failure. `kind=managed` covers checkout creation;
`kind=sandbox` covers a managed guest projection through backend readiness,
including workspace/skill layout and container provisioning. `durationMs` measures
the whole operation. `phaseDurationsMs` separates repository and source preparation,
allocation and checkout-lease waits and release, slot reservation, base resolution, checkout
registration, disk admission, ignored-file provisioning, source-custody release, and registry publication.
Base resolution distinguishes the shared remote refresh, object hydration, local
fast-forward, and each caller's wait for that preparation. Template preparation
and application, index refresh, setup execution, snapshot capture, synchronization
in each direction, workspace layout, and container startup have their own phases.
Phases include nested work and asynchronous waits, so do not add them to the
total. `unattributedMs` measures elapsed time outside all recorded phases without
double-counting overlaps. Unentered phases are
absent. `template` is `warm`, `cold`, `unavailable`, or `reused` for an existing
projection; records contain no repository paths, session keys, or setup output.
With diagnostics enabled, the same observation feeds the
[worktree preparation histogram](/gateway/prometheus#worktree-preparation).

Two related info-level records help attribute slow worktree cleanup:
`slow managed worktree removal` separates allocation admission, callback work,
and final settlement, with preparation, snapshot, checkout removal, and body
finalization timings inside the callback; `slow Git ref mutation` separates directory resolution,
queue waiting, and queued work. Both require diagnostics and info-level logging,
emit only after an operation lasting at least one second settles, and have
separate fixed budgets of 60 records per minute per runtime isolate with
`omittedObservations` counts. They retain fixed scalar fields and existing traces,
without adding private paths or new identities. Their elapsed intervals can nest
inside `worktreeCleanup` and include asynchronous waits; they are not CPU or
individual child-command timings. See [Slow worktree cleanup](/logging#slow-worktree-cleanup)
for fields and missing-record limits.

SQLite session-write warnings also separate `queueWaitMs`, `writerExecutionMs`,
and `completionDelayMs`. These measure time until the writer starts, work and
awaits inside the writer lane, and time until its caller resumes after execution.
Writer execution is not SQLite transaction-lock hold time; native transaction
lock-wait and hold warnings remain separate. Writes rejected before entering the
writer omit these three fields. This breakdown is in
file logs, not the aggregate Gateway RPC Prometheus histograms.

These warnings include the writer's `pid`, Node `threadId`, and `isMainThread`.
Reclamation callbacks also record their `reclamationKind` and, when a Worker was
created, its captured `workerThreadId`. Within the same process lifetime, match
the warning's `pid` and `workerThreadId` to an agent-database-open warning's
`pid` and `threadId` to identify the awaited Worker. This establishes association,
not CPU attribution or a breakdown of the Worker's lifetime. A missing Worker
ID does not establish that work ran on the main thread.

From a source checkout, summarize an existing JSONL file without contacting the
Gateway or opening its databases:

```bash
node scripts/diagnostic-writer-occupancy.mts gateway.log --json \
  --from 2026-10-13T14:10:00Z --until 2026-10-13T15:50:00Z
```

The report splits observed reservation and queue-wait intervals into UTC minutes,
ranks operation categories, and lists the longest observed reservations. Native
transaction phases appear separately. `hostAdmissionWaitMs` measures waits for
transaction authority, while `databaseAdmissionWaitMs` measures database metadata
exchanges with the host. `sqlMs` is the remaining execution time, including
JavaScript processing. Do not add transaction time to enclosing reservation time.

This is a warning census, not complete writer utilization. Fast operations are
absent, `direct` reservations do not identify their underlying command, and logs
do not record physical queue depth. The maximum overlap of observed waits is
scoped to a process/thread but can span different databases; it does not identify
which holder blocked a particular waiter. Reentrant and session-lifecycle queue
records are excluded from reservation totals. Interval reconstruction uses log
emission time as a completion proxy and clips to the requested window, so include
records emitted just after the window too. Supply each event once from one host,
including rotated files through stdin when needed. Output retains fixed operation
categories and numeric timing only, without paths, session identities, or content.

Stalled embedded-run diagnostics mark `terminalProgressStale=true`
when the last bridge progress looked terminal (for example a raw response
item or response-completion event) but the Gateway still considers the
embedded run active.

A stalled-session warning is an observation, not permission to stop a run.
Recovery events follow the captured session controller's decision; diagnostic
thresholds cannot shorten its provider, tool, retry, backend, or cleanup allowances.

Inspect the live recorder:

```bash
openclaw gateway stability
openclaw gateway stability --type payload.large
openclaw gateway stability --json
```

Inspect the newest persisted bundle after a fatal exit, shutdown timeout, or
restart startup failure:

```bash
openclaw gateway stability --bundle latest
```

Create a diagnostics zip from the newest persisted bundle:

```bash
openclaw gateway stability --bundle latest --export
```

Persisted bundles live under `~/.openclaw/logs/stability/` when events exist.

## Runtime capabilities

Doctor displays a **Runtime capabilities (Doctor process)** note and exposes the
corresponding structured lint finding. To inspect the serving Gateway's
process instead of the Doctor process, an operator with `operator.read` can use:

```bash
openclaw gateway call diagnostics.capabilities --params '{}' --json
```

The report identifies Node/Bun, JIT/AOT flavor, platform and architecture, and
standalone build ID, source commit, compiler, and embedded plugin selection when
available. It separates executable-memory policy, code generation from strings,
interpreter availability, debugger breakpoints, CPU profiling, heap allocation
sampling, native snapshots, and target-selected native packages/backends.

`unknown` means the capability has not been established. Diagnostics does not
execute generated native code, evaluate strings, load optional addons, attach a
debugger, or start profiling as a probe. Those probes can change AOT reachability,
disturb an existing profiler, or terminate a hardened process. AOT's default Linux
MDWE policy and macOS signing requirements are reported as declared policy, not
as verification of the current kernel, signature, or sandbox. External child
programs have their own policy; workers that re-execute the same AOT image use its
restrictions again.

CPU, heap sampling, and snapshot entries retain the outcome of their latest
explicit capture in that process. A missing inspector method reports
`unsupported` for that operation; transient admission failures such as `busy` or
`conflict` remain distinct. Bun's local CPU profiler can work even when debugger
breakpoints or heap sampling do not. Native snapshots use the native snapshot
API without requiring the allocation-sampling inspector domain.

Support exports include an egress-redacted `runtime/capabilities.json` for the
exporting process and `runtime/gateway-capabilities.json` for the serving Gateway.
An unreachable Gateway records a failed snapshot while preserving local diagnostics.
No source maps, environment values, heap contents, or profiles
are included. Use the matched JIT support artifact described in
[Standalone builds](/install/standalone#matched-jit-support-build) when an AOT issue
requires breakpoints. AOT inspector environment flags can fail before OpenClaw
starts, so do not add them to the AOT launch configuration.

## CPU profile

An operator with `operator.admin` can request a CPU profile of the Gateway's
main JavaScript isolate:

```bash
openclaw gateway call diagnostics.cpuProfile --params '{}' --timeout 30000 --json
```

To collect consecutive windows with one profiler start and stop, request a batch:

```bash
openclaw gateway call diagnostics.cpuProfile --params '{"windows":12,"windowMs":5000}' --timeout 90000 --json
```

The optional integer `windows` is 1–30 (default 1); `windowMs` is 100–5000
(default 5000), so the maximum requested duration is 150 seconds. Empty params
keep the existing five-second capture and inline response for small profiles. A batch returns only after
all windows finish; set the RPC timeout above the total duration plus startup and
cleanup overhead. The same busy refusal, disconnect cancellation, and shutdown
cleanup apply to the whole batch. No profiler stays warm between requests.

A batch writes the full, redacted V8 profile to
`<state>/diagnostics/cpu-<timestamp>.cpuprofile` and returns `path`, `sizeBytes`,
`summary` (`nodeCount` and `sampleCount`), and `windowBoundariesMicros`, an array of
`windows + 1` timestamps in the profile's monotonic microsecond clock. The first
boundary is `profile.startTime`; interior boundaries are spaced by `windowMs`;
the final boundary is `profile.endTime`, including any startup, stop, or timer
overrun. Windows are start-inclusive/end-exclusive, except the last includes its
end. Reconstruct each sample timestamp by accumulating `timeDeltas` from
`profile.startTime`, then assign it to its window. Preserve signed deltas:
timestamps can move backward across a boundary. The node graph and its hit
counts describe the entire capture; count selected samples for per-window work.
The file preserves the timeline intact, without duplicated graphs or rebased samples.

Artifacts are limited to 64 MiB; the RPC response remains within 1 MiB. Batch
admission checks the requested duration, writable destination, and 64 MiB of
available disk space before starting the profiler. Invalid duration or a failed
file preflight therefore costs no profiler-start pause. Disk space can change
during capture, and the future call graph cannot be sized before sampling:
an artifact exceeding 64 MiB still returns `profile-too-large` after capture.
Encoding and writes yield in chunks instead of serializing the whole file at once.
Node 24 batches use the inspector's 10 ms
interval because its native profiling API ignores interval options. This
amortizes the initial heap scan over the batch; it does not remove that first
main-thread pause. Node 26 retains its shared native profiler.

The RPC supports Node and OpenClaw's Bun runtime. With empty params it requests
five seconds of sampling at a 10 ms interval. It opens no debugger port and sends
no process signal. A disconnected caller or Gateway
shutdown cancels the capture and runs profiler cleanup. Overlapping requests fail
instead of queuing. Profiles are not included in diagnostics exports.

Small inline results contain `profile` in V8 CPU-profile format, `requestedDurationMs`,
`actualDurationMs`, `startBlockedMs`, `samplingIntervalMicros`, `redactedNodeCount`, and
`sampleLossCount: null` because the native profilers do not expose an explicit lost-sample count.
Node samples V8; Bun samples JavaScriptCore and returns the same profile format.
Single profiles exceeding 1 MiB, 16,384 nodes, or 65,536 samples use the same file
response as batches, including two window boundaries, instead of losing the full
timeline to a summary or refusal. File responses retain the capture measurements
listed above. Files have owner-only permissions and share heap snapshots' manual
retention: successful files remain until deleted after analysis. Failed captures
remove partial files when possible; `cleanupFailed` reports cleanup failures.
Code locations inside the OpenClaw package use `openclaw:` paths;
Node builtin locations use `node:` paths. External paths, eval labels, and other
unrecognized names are redacted. Bounded code-symbol names at recognized locations
are retained; their syntax does not prove that a computed name is public. Review
the profile before sharing it. Full profiles retain graph edges, native signed script IDs, and sample order. V8 can
emit samples out of timestamp order, so signed time deltas are preserved for profile
viewers to reconstruct timestamps and order samples.

`actualDurationMs` uses a monotonic clock from requesting profiler startup until
profiler stop completes. It includes `startBlockedMs` and asynchronous startup and
stop overhead. Native `profile.startTime` and `profile.endTime` remain unchanged
and can describe a shorter sampling interval.

Sampling can outlast the requested interval when the event loop is blocked. The
response limit does not bound the runtime's internal allocation during that delay. Profile
samples describe this isolate, not all process threads, and are not exact
per-function CPU accounting.

On Node, CPU captures share the native profiler with the Gateway's stall flight
recorder. While that recorder is active on Node 26, starting an operator capture
reuses its code map without scanning the heap again. If no native profile is
already active, starting a CPU profile synchronously scans V8's heap to build
the code map. On a large Gateway this can block the main event loop for seconds
(about 3.5 seconds has been observed with a 3 GB heap). Bun uses its inspector
profiler. Keeping an inspector domain enabled or sending a request from a Worker
does not avoid V8's main-isolate scan.
`startBlockedMs` measures the synchronous start call with a monotonic clock,
excluding promise waits, setup, sampling time, and stop/cleanup. Use it to
attribute capture-induced stalls when analyzing an individual capture; it cannot
be subtracted from aggregate event-loop maxima or percentiles. The measurement
reports the cost; it does not prevent or interrupt the native stall.

For a full `profile` result, a source checkout can attribute native self samples
to their nearest JavaScript parent with:

```bash
node scripts/diagnostic-cpu-native-parents.mts cpu-1.json cpu-2.json
```

This analyzer requires a full profile. For a truncated result, inspect its
`summary` rows directly: each `stack` starts at the sampled function and continues
through its nearest callers, with `sampleCount` recording how often it was sampled.

The script accepts saved RPC results or raw V8 profiles and prints the top 20
parents for each capture. Add `--json` for all parent rows. Percentages use elapsed
profile time, including idle and garbage collection, rather than active CPU time.
Signed sample deltas remain intact. For RPC results, it separately reports a first
native sample under the diagnostic profiler's inspector start call and shows
workload percentages with that sample and its duration excluded. This prevents a
large profiler-start sample from being mistaken for steady application work;
it does not remove the actual stall or alter the saved profile. Raw profiles lack
the `startBlockedMs` metadata and retain every sample in workload percentages.

The RPC refuses a known active inspector listener, profiling flags, coverage
collection, or any active Node tracing, including non-CPU categories. Stop tracing
before requesting a profile, and do not enable it during capture: V8 can send raw
profile chunks to an existing trace writer before this RPC sanitizes the result.
On Bun the RPC also refuses nonempty `BUN_INSPECT` or `BUN_INSPECT_CONNECT_TO` settings,
which can activate debugging without appearing in `inspector.url()`.
The RPC cannot discover arbitrary third-party in-process inspector sessions;
do not run it alongside another debugger, profiler, tracer, or coverage owner. An unavailable
response names the reason and whether cleanup failed. If cleanup remains uncertain,
further captures are refused; the RPC never restarts the Gateway automatically.

## Full heap snapshot

An operator with `operator.admin` can explicitly capture the Gateway's main JavaScript
isolate, including objects allocated before the request:

```bash
openclaw gateway call diagnostics.heapSnapshot --params '{"reason":"retention baseline"}' --timeout 180000 --json
```

The RPC supports Node and OpenClaw's Bun runtime and writes V8-compatible snapshot JSON.
It accepts only an optional `reason` (at most 256 characters),
recorded in the warning before capture. No configuration switch is needed. It
writes `<state>/diagnostics/heap-<timestamp>.heapsnapshot` with owner-only file
modes on POSIX and returns `path`, `sizeBytes`, `heapUsedBefore`, `heapUsedAfter`
(bytes), and `elapsedMs` (native capture wall time). Snapshot contents never travel
over the WebSocket or enter the diagnostics export. Without `threadId`, worker
isolates are excluded; see [Worker heap snapshot](#worker-heap-snapshot).

On Windows, file modes do not establish owner-only access controls. Before taking
a snapshot, restrict `<state>/diagnostics` and its inherited file permissions to
the Gateway account.

**Take snapshots in a quiet window.** A 3 GB heap snapshot can block the main
thread for tens of seconds. V8 may need roughly twice the heap's memory while
capturing; sufficient memory and disk headroom remain the operator's responsibility.
The RPC refuses heaps above 6 GiB, overlapping CPU/heap captures, and another snapshot within
60 seconds of a native attempt finishing. It also shares the profiling RPCs' refusal
of known debuggers, profiling flags, coverage, and active Node tracing. These admission guards do not impose a
hard duration, output-size, or memory limit: synchronous `writeHeapSnapshot()`
cannot be interrupted by a timeout, disconnection, or shutdown once started.
A client timeout does not mean capture stopped; inspect the host directory before
retrying. On Node, the diagnostic owner disables the heap profiler and disconnects
its inspector session after capture. This releases V8's object-ID map and
object-move tracking, so later garbage collections do not keep paying snapshot
tracking costs. Bun uses the native snapshot API without opening a heap-sampling
inspector session.
Failed captures remove partial files when possible; `cleanupFailed`
reports whether profiler cleanup or file removal failed.

### Worker heap snapshot

To attribute worker heap growth, pass the `threadId` of one direct worker. Read
the IDs from `workerHeaps[].threadId` or `workerMemoryMissing[].threadId` in the
latest memory sample
(`openclaw gateway stability --type diagnostic.memory.sample --limit 1 --json`):

```bash
openclaw gateway call diagnostics.heapSnapshot --params '{"threadId":7,"reason":"catalog worker growth"}' --timeout 180000 --json
```

**Take worker snapshots in a quiet window too.** The worker's isolate pauses while
it builds its snapshot. On Node, the worker also serializes the snapshot through
the inspector relay, keeping the native snapshot inside its owning isolate. The
Gateway main thread writes the received chunks and can stall during transfer.
The relay has no backpressure to the worker. On a slow diagnostics volume, queued
chunks can approach the serialized snapshot size in addition to V8's capture
memory. Reserve that extra host-memory headroom; the heap guard is not a bound on
total Gateway memory. Bun materializes the complete serialized snapshot as a
string in the Gateway and emits it as one byte-buffer chunk. Reserve memory for
both representations even when the diagnostics volume is fast.

The file goes to the same `<state>/diagnostics/heap-<timestamp>.heapsnapshot`
path with the same permissions, `operator.admin` scope, 6 GiB heap guard (checked against the
worker's heap), overlap refusal, and 60-second cooldown, which main and worker
snapshots share. The result adds `threadId` and the worker's `script` label, and
`heapUsedBefore` and `heapUsedAfter` describe the worker's heap. Cancellation or a
closed connection stops accepting snapshot output and removes the partial file.
It cannot interrupt native snapshot generation: the worker stays paused until
that work finishes, and cleanup may still need to wait for it. A worker that exits
mid-capture produces `capture-failed`. The worker statistics reads and capture
share a 60-second deadline. Expiry stops accepting output and releases the capture
slot after cleanup; Node inspector cleanup can wait another 60 seconds for the
worker. Neither deadline interrupts native generation already running. These are
event-loop deadlines, not hard wall-clock limits while the Gateway is blocked.

On Node, a snapshot leaves V8 object-move tracking on in the captured isolate. After
each worker capture the RPC turns it off in that worker, also when the capture
fails or is cancelled. If it cannot (for example when the worker does not answer
within 60 seconds), the RPC removes the file and reports `cleanup-failed` with
`cleanupFailed: true`. Cleanup explicitly detaches every worker inspector session
opened by the relay, including sessions for workers not selected for capture.
Do not use an in-process profiler or snapshot inspector in any worker visible to
Node's relay during capture, including nested workers. The relay attaches to those
workers, and detaching its sessions can clear their heap-object IDs even when
they were not selected for capture. These third-party sessions are not discoverable by the admission guards.
The RPC also refuses Node captures when `NODE_DEBUG_NATIVE` enables inspector
message logging, which could send unredacted heap chunks to service logs. It
checks the value when OpenClaw's runtime helper first loads and again at capture.
Disable native inspector logging before launching the Gateway. Clearing the
variable in a `--require` or `--import` preload does not turn off Node's latched
logging and can hide it from this check; do not use such preloads for snapshot
capture.

Only live direct workers in the Gateway's worker registry can be captured. The
RPC refuses other IDs with an `UNAVAILABLE` reason:

- `worker-not-found`: no live direct worker has that ID. This covers unknown and
  exited workers and workers that another worker started (nested workers).
- `worker-retiring`: the worker's owner has started retiring it.
- `unsupported`: the ID belongs to a supervised native resource worker, which
  has no snapshot API.

Worker snapshots work on Node and OpenClaw's Bun runtime.

Snapshots are **unredacted** and can contain credentials, prompts, and private
messages. Keep them on the host, review any transfer separately, and delete them
manually after analysis. Successful snapshots are retained until removed; there
is no automatic snapshot collection or retention job.

RPC snapshots reset object IDs after each capture. Compare standalone RPC
snapshots with independent object-ID spaces:

```bash
node scripts/heap-snapshot-diff.mjs before.heapsnapshot after.heapsnapshot --independent-ids
```

This mode compares retained bytes by constructor/class and reports the largest
retained objects and their paths separately for each snapshot. Object IDs belong
to one snapshot: equal IDs do not establish that an object survived between
captures. With `--json`, `before` and `after` each contain their own `dominators`
and `retainers`; `classes` contains the cross-snapshot totals.

For two captures from the same continuously attached debugger on an isolated
analysis process, omit `--independent-ids`. This preserves object-ID matching and
reports individual dominator changes. A dominator is an object through which all
strong root paths pass. This comparison requires the same isolate's object-ID
map to remain active between captures.

The tool streams input and needs memory proportional to the object graphs; run
large comparisons on an analysis host with enough memory. Weak and shortcut edges
are excluded. Class totals count nested instances of the same class once; totals
across different classes can overlap. Use Chrome DevTools for interactive
retaining paths and V8-specific weak/ephemeron semantics; the script is a
strong-edge graph summary. Treat output as sensitive: it contains unredacted
heap names.

Use `--top 40 --max-depth 60` to adjust the number of reported objects and path
depth. `--node <id>` selects a particular object in the later snapshot in either
mode. A shortest root path shows reachability; the separate dominator chain
identifies exclusive retention in that graph.

From a built source checkout, an isolated synthetic workload can collect a pair
of standalone RPC snapshots without connecting to an existing Gateway:

```bash
node --import ./scripts/tsx.mjs scripts/gateway-heap-rig.mjs \
  --root ../heap-rig/baseline --minutes 180 --snapshot-minutes 60,180 \
  --rpc-interval-ms 440 --turn-interval-ms 5000
```

Run this on a dedicated host with enough memory for snapshots. It starts the
dist Gateway and local mock model servers on loopback ports 41673–41675,
seeds 2,000 sessions with 32 KiB histories across two agents, and drives ten
reconnecting Control UI WebSocket clients. The workload polls session, history,
model, and cron APIs and sends mock `chat.send` turns with 8 KiB replies, Code
Mode calls, subagents, uploaded artifact previews, and manually triggered cron
jobs. Terminal receipts, persisted replies, artifact previews, and cron history
must match the synthetic fixtures. A synthetic catalog plugin exercises Gateway
projection and publication ownership; it does not emulate a native provider's
caches or remote-node transport.

Eight text sessions retain conversation history. Tool sessions rotate through
32 slots, and the archive cohort retains at most 64 churn sessions. Lifecycle
mutations use the observed session IDs. The evidence records these populations
and turn counts so intentional history growth can be distinguished from leaked
state. Snapshots wait for admitted turns and RPCs to settle and keep the same
clients connected for both captures.

The root must be new. Each synthetic workspace has its own empty Git repository,
keeping Git baseline discovery away from the rig's live SQLite files. State,
logs, ten-second samples, ten-minute heap minima, and snapshots stay under the
root. The rig records successful RPC counts and stops its children on completion,
interruption, or a failed workload check. Evidence remains for analysis.

Use the same script and settings with another Node binary for a runtime control;
choose another root and three-port block for each run. Raw samples include
allocation churn; compare the snapshot `heapUsedAfter` anchors for post-GC growth.
Use `--independent-ids` when analyzing the rig's RPC snapshot pair.

## Sampling heap profile

An operator with `operator.admin` can sample allocations in the Gateway's main
JavaScript isolate without taking a whole-heap snapshot:

```bash
openclaw gateway call diagnostics.heapProfile --params '{}' --timeout 30000 --json
openclaw gateway call diagnostics.heapProfile --params '{"durationMs":10000,"samplingIntervalBytes":32768}' --timeout 45000 --json
openclaw gateway call diagnostics.heapProfile --params '{"includeCollected":true}' --timeout 30000 --json
```

The RPC supports Node and OpenClaw's Bun runtime. It defaults to five seconds and an average sampling interval of
32 KiB. `durationMs` and `samplingIntervalBytes` must be positive integers. With
both collection flags false, durations are capped at 2 hours (7,200,000 ms).
Enabling either collection flag keeps the duration cap at 30 seconds;
intervals below 4 KiB are clamped to 4 KiB. Smaller intervals
collect more samples at greater CPU and memory cost. Choose a CLI timeout longer
than the requested capture. The critical-memory warning points to this RPC;
pressure never starts a capture automatically.

The response reports `requestedDurationMs`, `effectiveDurationMs` (the clamped
sampling window), and `actualDurationMs`. `durationLimitReason` is
`"collected-samples"` when the 30-second cap shortened the request,
`"maximum-duration"` when the 2-hour cap shortened it, and `null` otherwise.
The collected-sample cap limits profiler memory growth; sampled allocation bytes
do not end a capture early. Actual duration includes native start and stop work
and can exceed the effective window when the event loop is busy. Setup, cleanup,
and sanitization can add further RPC latency.

`includeCollected: true` enables both collected-object flags. Explicit per-GC
flags override the shorthand. The optional booleans `includeObjectsCollectedByMajorGC` and
`includeObjectsCollectedByMinorGC` both default to `false`. Enable both to retain
samples of objects collected during the window and attribute transient allocation
churn. Retaining collected samples can increase profiler memory use.

For retention attribution, keep both collection flags false (the default) and
use a longer window with a coarser sampling interval:

```bash
openclaw gateway call diagnostics.heapProfile --json --timeout 7230000 --params '{"durationMs":7200000,"samplingIntervalBytes":262144}'
```

Read each node's `selfSize` in `profile.head` as estimated bytes **allocated
during the window and still alive at stop**. These are allocation sites, not
retaining paths or objects allocated before capture. The 7,230,000 ms CLI timeout
allows 30 seconds beyond the requested window for setup and cleanup; event-loop
stalls can require more time. Disconnection, authority revocation, or Gateway
shutdown cancels sampling and discards the partial profile after cleanup.

The result includes actual elapsed `durationMs` (an alias of `actualDurationMs`), `samplingIntervalBytes`,
`includeObjectsCollectedByMajorGC`, `includeObjectsCollectedByMinorGC`,
`heapUsedBefore`, `heapUsedAfter`, `rssBefore`, `rssAfter` (all memory values in
bytes), `redactedNodeCount`, `unattributedSampleCount`, `unattributedSampleBytes`,
and `truncated`. When present, `profile` contains the sanitized V8-format sampling tree
and samples. Each node's `selfSize` is the estimated allocation bytes at that call
site; sum its descendants for inclusive
bytes. Samples link to nodes by `nodeId`.

`heapSpacesBefore` and `heapSpacesAfter` contain the main isolate's `node:v8` heap-space
statistics at the same boundaries as the memory readings: `space_name`,
`space_used_size`, `space_size`, `space_available_size`, and `physical_space_size`
(sizes in bytes). Compare entries by name to locate growth in old, large-object,
code, or other spaces on Node. Bun reports its JavaScriptCore heap in `old_space`;
the other V8-named spaces are zero rather than separate JavaScriptCore regions.
On Node, the [Prometheus exporter](/gateway/prometheus)
also exposes `openclaw_heap_space_bytes{space="<space_name>",stat="used|size|available|physical"}`
from the existing 30-second diagnostic memory heartbeat, with the same idle
sample suppression, never per scrape. Names come from V8's finite space set,
including spaces added by future V8 versions; each space contributes four gauges
under the exporter's existing series cap.

Heap and CPU profiles preserve safe function names for OpenClaw code under the
installation root, with URLs such as `openclaw:src/...`, `openclaw:dist/...`, and
`openclaw:packages/<name>/src/...` or `openclaw:packages/<name>/dist/...` for
workspace packages. Paths outside the installation root are not OpenClaw code.
Profiles label dependency frames as `[dep:<pkg>]` with URL
`node_modules/<pkg>`, including scoped packages and pnpm layouts. First-party
`@openclaw/*` packages retain safe function symbols, including private method
names such as `#prepare`; third-party symbols stay hidden. Versions, filenames,
and absolute paths stay hidden for all dependencies. URLs with query or fragment
markers remain redacted. Frames with script ID `0`,
an empty URL, and a negative line number use `[native]`, except for known V8
engine labels such as `(root)`, `(V8 API)`, `(GC)`, and `(PARSER)`. Preserving those
VM states distinguishes no-stack engine work without exposing private symbols.
The `[native]` bucket identifies missing JavaScript source
attribution, not a specific native allocator or external Buffer bytes. Other
unrecognized frames remain `[redacted]`; `redactedNodeCount` excludes dependency
and native labels (CPU nodes with hidden deoptimization reasons still count).

V8 can sample allocations made while constructing its own profile, after a call
site has been translated into the returned tree. Samples without a matching tree
node are omitted and reported in `unattributedSampleCount` and
`unattributedSampleBytes`; native tree sizes remain unchanged. `truncated` is true
when such references are omitted or a size-capped summary replaces the tree.

The complete result is capped at 1 MiB. When the tree and samples exceed that cap,
`truncated` is true and `summary` replaces `profile`. The same sanitized tree and
samples are also saved as a Chrome DevTools-loadable `.heapprofile` under
`<stateDir>/diagnostics/`; the response includes its `path` and `sizeBytes`.
The file preserves all attributed samples and native node sizes, even when their
rows do not fit in the inline summary. The existing omission of samples without a
matching node still applies. Files are capped at 64 MiB, created with owner-only
permissions, and retained until manually removed, like CPU profiles and heap
snapshots. Insufficient disk space, write failure, cancellation, or an over-cap
profile fails the capture; partial files are removed and cleanup failures are
reported. Copy the file from the Gateway host to load it in DevTools' Memory panel.

Summary entries combine
identical call stacks and retain up to 32 frames in leaf-first order. Repeated
recursive runs that fit those slots are collapsed, with `×N` on the last frame of
the repeated run. Longer stacks retain the allocating leaf, the nearest omitted
OpenClaw caller, and its outermost OpenClaw owner; `[...]` marks skipped frames.
Entries contain `selfBytes`, inclusive `totalBytes`, and `count` (the number of sampled allocations
at those sites, not an exact object count). Entries are ordered by `totalBytes`,
then `selfBytes`; lower-ranked entries are omitted to fit the cap. Inclusive totals
overlap across callers, so do not add them together. Start with large `selfBytes`
and inspect the stack to identify the allocating code.

Sampling is cheaper than a whole-heap snapshot but is still approximate. The
default sampling mode excludes objects collected before capture ends; enable both
collection flags to include those samples. Neither mode is an exact inventory of
every allocation or includes objects allocated before capture.
Native allocations, external buffers, other isolates, and other process threads
are not attributed, so sampled bytes need not explain the full RSS change.

Heap and CPU captures share one inspector owner: overlapping calls fail instead
of queuing. Both use the same redaction, runtime-conflict checks, cancellation,
and cleanup rules described above. No listener is opened and no file is written.
Event-loop stalls can extend capture duration, and the response cap does not bound
the runtime's internal sampling memory. Review retained code-symbol names before sharing.

## Useful options

```bash
openclaw gateway diagnostics export \
  --output openclaw-diagnostics.zip \
  --log-lines 5000 \
  --log-bytes 1000000
```

| Flag                    | Default                                                                       | Description                                        |
| ----------------------- | ----------------------------------------------------------------------------- | -------------------------------------------------- |
| `--output <path>`       | `$OPENCLAW_STATE_DIR/logs/support/openclaw-diagnostics-<timestamp>-<pid>.zip` | Write to a specific zip path (or directory).       |
| `--log-lines <count>`   | `5000`                                                                        | Maximum sanitized log lines to include.            |
| `--log-bytes <bytes>`   | `1000000`                                                                     | Maximum log bytes to inspect.                      |
| `--url <url>`           | -                                                                             | Gateway WebSocket URL for status/health snapshots. |
| `--token <token>`       | -                                                                             | Gateway token for status/health snapshots.         |
| `--password <password>` | -                                                                             | Gateway password for status/health snapshots.      |
| `--timeout <ms>`        | `3000`                                                                        | Status/health snapshot timeout.                    |
| `--no-stability-bundle` | off                                                                           | Skip persisted stability bundle lookup.            |
| `--json`                | off                                                                           | Print machine-readable export metadata.            |

## Disable diagnostics

Diagnostics are enabled by default. To disable the stability recorder and
diagnostic event collection:

```json5
{
  diagnostics: {
    enabled: false,
  },
}
```

Disabling diagnostics reduces bug-report detail; it does not affect normal
Gateway logging.

Memory pressure warnings start at 80% of a measured limit; critical pressure starts
at 90%. The main thread's V8 `heap_size_limit` is the primary signal
(`heap_threshold`). Each fresh worker sample is compared with that worker's own V8
limit (`worker_heap_threshold`), including process-wide heap flag overrides. RSS
includes every worker and native allocation, so `rss_threshold` uses the smaller of
physical RAM and the process/cgroup memory constraint, independently of V8 heap
limits. On Node/Linux with a positive process constraint below physical RAM,
`process_memory_threshold` also checks the remaining constrained allowance. Its
`usedBytes` is the constraint minus that remaining allowance, not process RSS: cgroup
charges can exhaust headroom before RSS reaches the same 80%/90% thresholds. In a
cgroup v2 hierarchy, the allowance respects visible ancestor limits and the remaining
headroom in each ancestor's own working set, `memory.current` minus `inactive_file`.
Sibling charges therefore reduce shared headroom; reclaimable file cache does not,
while active file cache still does. The lowest limit and least headroom can come
from different ancestors. Without a verified cgroup v2 view it is the constraint minus
`process.availableMemory()`. This signal follows heap and RSS priority within each
severity. Unknown limits are omitted; Bun's compatibility heap metadata is not
treated as a V8 limit. RSS growth alone does not indicate pressure.

Warning and critical journal lines and diagnostic events retain the measured
`usedBytes`, `limitBytes`, and `thresholdBytes`; worker pressure also identifies
`workerThreadId`. The detector performs no file-system scan, forced main-thread GC,
or pre-OOM snapshot. `openclaw_memory_bytes` remains unchanged.

Persistent database workers collect garbage after a completed operation when their
used heap has grown by 32 MiB since the last idle collection. This uses the runtime's
local inspector collection support; runtimes that report the method as unavailable
skip idle collection. On Node, SQLite,
history, transcript, and reclamation workers request a 512 MiB V8 old-generation
limit; an explicit process-wide `--max-old-space-size` overrides Node's worker
resource limit. These limits do not cover native allocations or transferred buffers.
Memory diagnostics report each sampled direct worker by script and thread ID,
including its heap, measured heap limit, and external memory. Task workers also publish ArrayBuffer
bytes from inside their isolate; ArrayBuffers are already included in external
memory, so do not add those values together. Other direct workers use native heap
statistics and leave ArrayBuffer bytes unavailable. Nested workers are outside
the parent registry's coverage. To see what fills one direct worker's heap, take a
[worker heap snapshot](#worker-heap-snapshot) with its `threadId`.

Worker script labels come from the runtime entrypoint manifest. Source and sealed
entrypoints use their canonical built names; unknown dependency workers and eval
sources remain `other`. Knowledge registry and storage workers participate in the
same census, labeled `registry-worker.js` and `storage-worker.js`.

The prepared-model catalog worker also reports `workerHeaps[].retainedData`: bounded, size-only
censuses with fixed structure labels, entry counts, approximate bytes, and
aggregate generation, provider, and account counts where applicable. They never
include catalog contents, object keys, provider or account identities, or secrets.
The census uses the existing worker-memory sampling channel; it does not take a
heap snapshot. Unchanged immutable metadata and remote catalog publications reuse their
size estimates; replacing, adding, or removing a publication refreshes its census on
the next worker sample. Mutable data is measured on each sample.
Byte counts estimate owner-held data, not V8 retained size; shared
objects are counted once within each structure, and structures can overlap.
`stringBytes` estimates string payload bytes, while `objects` counts traversed
objects. Coverage includes the named structures, not module runtime or closure roots.
`truncated: true` means the estimator reached its work bound or skipped opaque
values (proxies, accessors, or custom instances), so that estimate is partial.
Only plain records and arrays are traversed; plugin iterators and accessors never run. Native-only fallback samples omit the census until the worker responds.
`catalog-static` counts retained provider records without reading plugin-owned model arrays.
`catalog-source` covers shared cached provider payloads, which may already be
normalized. `catalog-request` rows count pending cache loads and active worker
tasks separately. Pending loads have zero-byte estimates because their state is
opaque; active task inputs are measured.
Read the latest sampled census through the existing diagnostics CLI:

```bash
openclaw gateway stability --type diagnostic.memory.sample --limit 1 --json
```

`workerHeapSampledCount` and `workerArrayBuffersSampledCount` show coverage against
`workerCount`. `workerMemoryCoverage` is `complete`, `partial`, or `unavailable`
for direct workers. Before the first sample or after a sample expires, missing
bytes are omitted instead of reported as zero; `workerMemoryMissing` identifies
pending, stale, or unavailable workers. Samples expire after 60 seconds. Sampling
never waits for a busy worker and keeps at most one request outstanding per
transport. If a worker cannot handle port messages, native V8 interrupts still
refresh its heap and external counters; ArrayBuffer coverage remains unavailable
until the worker responds. Memory pressure warnings include these counters and the external-memory
limit caveat; Node does not provide a worker limit for external/native allocations.

`postgresBridgeCount` separately counts live PostgreSQL bridge isolates, including
bridges inside registered worker parents. The count updates when a bridge exits,
without waiting for a heap sample, and drops the parent's bridges when that parent
exits. It includes direct bridges already present in `workerCount`; do not add the
two counts together. Worker heap totals and coverage still describe the registered
workers, so this count does not imply heap coverage for nested bridges.

Linux samples add anonymous-page counters asynchronously. Worker sample ages
include that delay; coverage and heap counters describe acquisition. These fields
are not an atomic process snapshot.

Critical memory pressure retires idle workers through their existing cleanup owners,
including when diagnostic event collection is disabled. On constrained Node/Linux
hosts, process memory usage at 80% of the limit also triggers retirement without
changing diagnostic severity. Other warnings do not retire workers.
Retirement requests are asynchronous, skip active work, and keep native
close/checkpoint operations off the main thread. Active operations keep their
custody and the usual 30-minute database retention window resumes after use.
No stored data, database schema, or update procedure changes.

Transcript history and search lanes retain one warm reader for up to five idle
minutes. Other transcript lanes retire after 90 idle seconds to span minute-spaced
bursts, keeping their independent request ordering and growing again on demand. Whole-lane idle cleanup
uses the existing rotation path, so its retirement reason is `rotation`.

When a task pool recreates an idle-retired Worker within five minutes, it keeps
one replacement warm for five minutes of inactivity. Other slots retain their
normal idle timeout. Git content and workspace-computation pools instead keep their
most recently used idle worker warm after their first task. Git metadata, summary,
worktree preparation, and maintenance pools keep their existing expiry because they
retain repository observations. All surplus Git workers keep their existing timeout.
Node Code Mode keeps one compatible completed worker warm for each host,
runtime entry, and heap limit within its eight-worker warm-cache budget; surplus
workers expire after 30 seconds. Neither owner starts workers before use.
Critical memory pressure can evict these warm floors, and normal health,
rotation, drain, and shutdown cleanup still retires them.
Code Mode relies on V8's normal garbage collection rather than inspector
collection at idle task boundaries. Other warm task workers still collect released payloads in place; critical
pressure, cancellation, rotation, and shutdown retain their existing cleanup
paths. No configuration setting is needed.

## Linux worker thread names

On Linux with Node.js, OpenClaw's worker hosts name known worker threads by role.
Use `top -H -p <pid>` or read `/proc/<pid>/task/<tid>/comm` to identify threads
such as `sqlite-store`, `sess-transcript`, `git-operation`, and `state-read`.
The generated names contain up to 15 ASCII bytes and come from registered
worker entry points. Explicit worker names are preserved. Runtime helper
threads and workers started by dependencies keep the names their owners give them.

## Garbage collection metrics

The [GC histogram](/gateway/prometheus#garbage-collection-duration) separates minor
scavenges, major mark/sweep/compact collections, incremental work, and weak-reference
processing. Counts and elapsed durations are grouped by main thread or bounded
worker script kind, without per-GC log lines. Instrumented workers use their
existing memory telemetry port and observe GC only while an exporter is interested.
One native `GCProfiler` per isolate supplies batches on a one-second timer on both
main and worker threads, shared with the Code Mode thrash guard. Orderly retirement
flushes pending worker collections without waiting for the timer. On the main thread,
matched major GC samples with Node's external-memory callback flag use
`reason="all_external_memory"`. Other samples use `reason="other"`. Workers avoid
per-collection `PerformanceObserver` delivery, which can keep an idle worker collecting.
Worker GC batches ride the next heap sample (normally every 30 seconds), with a
flush after 256 pending samples or on orderly worker shutdown. Individual collection counts and durations
are preserved; worker histogram updates can lag by one sampling interval.
Workers without that port are not covered; a missing series does not mean zero GC.

Node Code Mode also warns when an isolate exceeds 600 major collections per minute
across an observation window of at least 10 seconds, at most once per worker per
minute. `Code Mode worker GC storm` records the reusable metric `workerSlot`, native
`workerThreadId`, pool `workerId`, current Code Mode `runId`, a 16-character SHA-256
`sessionKeyHash`, lifetime `cellCount`, `activeCellCount`, and distinct pending
`bridgeMethods`. Parked cells retain attribution; completed cells clear it. Idle
warnings have no current run. Slots above the 64-worker metric bound are omitted.
The record includes the window count and duration plus isolate-local `heapUsed`,
`heapTotal`, `external`, `arrayBuffers`, and `heapSizeLimitBytes`. ArrayBuffers are
included in external memory. These warnings use the existing memory port and do
not require an exporter; they contain no guest source, arguments, or results.
Attribution describes the cell active when the sampler delivers the batch, not
proof that the cell caused every collection in the window. The sampler cannot
report while synchronous guest execution blocks its event loop.

The first storm starts a five-second allocation and CPU capture in the affected
worker, at most once per worker per hour (failed attempts also consume the hour).
Heap sampling uses a 256 KiB interval and includes objects collected by both major
and minor GC, so short-lived allocation churn remains visible. CPU sampling uses
a 10 ms interval over the same window. CPU and allocation profiling start only
after a storm; periodic GC sampling remains active. Active tracing, debugging,
or profiling can make capture unavailable.

The Gateway writes sanitized results to `<state>/diagnostics/code-mode-gc-*`
as `.heapprofile.json` and `.cpuprofile.json`. The completion warning lists
`profileFiles`; failures report `captureStatus: "unavailable"` and a fixed
`captureReason`. Files contain sampled stacks, counters, and timing, not guest
source, arguments, results, or heap objects. Unknown/guest frame names and URLs
are redacted using the profiling RPC policy. Each result is bounded to 1 MiB;
the Gateway retains at most 20 storm profile files globally, with owner-only
permissions. Other diagnostic artifacts are untouched. These files are not
automatically included in support exports. The existing profiling RPCs still
target the main isolate. Capture duration can exceed five seconds if synchronous
guest work blocks the worker's event loop; retiring the worker can interrupt capture.

## Outbound WebSocket event traffic

The [Prometheus exporter](/gateway/prometheus) records
`openclaw_gateway_ws_events_total{event}` and
`openclaw_gateway_ws_event_bytes_total{event}` for outbound event frames accepted
by the WebSocket sender. Each receiving socket contributes one frame and its full
encoded JSON size, so fan-out is visible. Bytes are UTF-8 payload bytes before
WebSocket framing or compression; acceptance does not prove delivery to the client.
`openclaw_gateway_ws_event_wire_bytes_total{event}` records payload bytes handed
to the socket after the codec: deflated bytes when compressed, raw bytes otherwise.
It excludes WebSocket, TLS, and TCP headers. Compression completion can report
these bytes after the corresponding raw-frame observation. Direct local delivery
contributes its raw payload size.
`openclaw_gateway_ws_event_frame_bytes{event,le}` counts accepted raw frames in
cumulative byte-size buckets: `256`, `512`, `1024`, `2048`, `4096`, `8192`,
`16384`, `65536`, and `+Inf`. Each frame contributes to every matching upper
bound, so the buckets support p50/p90 estimates with `histogram_quantile`.
The event label contains only known protocol names, with `other` for unknown
names. Payload content and session, user, and connection identifiers are excluded.
The sender batches observations by event name within one event-loop turn,
preserving the per-socket frame and byte totals without exporting every send
as a separate diagnostic event. Counters are reused across turns; diagnostic
snapshots and cumulative bucket objects are created only at flush. Disabled
diagnostics or no interested internal listener skips all per-frame accounting.
`openclaw_gateway_ws_operator_connections` reports the current authenticated
operator socket count without labels, updating on connect/disconnect and every
30 seconds to refresh late-starting exporters or recover dropped snapshots.
OpenTelemetry exports the corresponding
`openclaw.gateway.ws.events`, `openclaw.gateway.ws.event_bytes`,
`openclaw.gateway.ws.event_wire_bytes`, `openclaw.gateway.ws.event_frame_bytes`, and
`openclaw.gateway.ws.operator_connections` metrics.

`openclaw_gateway_ws_presence_frames_total{mode}` and
`openclaw_gateway_ws_presence_bytes_total{mode}` split presence traffic into
`delta`, `reset` (full snapshots for capable clients), and `legacy` (full frames
without delta negotiation). OpenTelemetry exports
`openclaw.gateway.ws.presence_frames` and `openclaw.gateway.ws.presence_bytes`
with the `openclaw.gateway.ws.mode` attribute. Counts and bytes use the same
per-socket send acceptance and batching as the aggregate counters.

`openclaw_gateway_ws_session_event_frames_total{event,reason,delivery}` and
`openclaw_gateway_ws_session_event_bytes_total{event,reason,delivery}` add session
traffic attribution. OpenTelemetry exports
`openclaw.gateway.ws.session_event_frames` and
`openclaw.gateway.ws.session_event_bytes` with `openclaw.gateway.ws.event`,
`openclaw.gateway.ws.reason`, and `openclaw.gateway.ws.delivery` attributes.

The session counters use `event`, `reason`, and `delivery`. `event` is only
`sessions.changed` or `session.message`. For `sessions.changed`, `reason` is the
producer's reason (or lifecycle phase when no reason is present):
`abort`, `activity-summary`, `agent.input.settled`, `agent.run.started`,
`archive`, `board`, `branch-switch`, `chat.dispatch-error`, `chat.title`,
`cleanup`, `compact`, `create`, `cron-continuation`, `delete`, `dispatch`,
`fork`, `github-publication`, `goal`, `groups`, `involvement`, `move`, `new`,
`owner`, `participants`, `patch`, `placement`, `plugin-patch`, `progress-card-reset`,
`project`, `reclaim`, `recovery`, `reset`, `rewind`, `run-capacity`, `send`,
`sharing`, `steer`, `subagent-status`, `swarm-note`, `title`, `unarchive`,
`update`, `updated`, `worker-disk-space`, and `worker-runtime-install`.
Lifecycle phases are `start`, `model`, `end`, `error`, and `message`.
For `session.message`, `reason` is the message role: `user`, `assistant`, `system`,
`developer`, `tool`, or `toolResult`; an absent role uses `message`.
Unknown reasons, phases, and roles use `other`.
`delivery="subscribed"` means the recipient holds an exact
`sessions.messages.subscribe` subscription for that session, including its
producer-resolved alias; all other recipients use `delivery="roster"`.
This describes subscription membership, not whether a tab is visible or a peer
acknowledged receipt. Keyless roster invalidations use `roster`.
The counters reuse the existing encoded byte length without serializing again,
and batch by label set within the same event-loop turn. No message content,
IDs, or session keys enter the labels. Existing event counter labels stay unchanged.

## RPC response size and heap changes

The [Prometheus exporter](/gateway/prometheus) records
`openclaw_gateway_rpc_response_bytes` for each encoded JSON response frame accepted
by the WebSocket sender (UTF-8 bytes, excluding transport framing/compression),
with power-of-two buckets from 1 KiB to 64 MiB. Slow-response journal lines include
`bytes=` for the same frame; it always means encoded response bytes, never heap
allocation or an exclusive-window sample.

For `sessions.list`, response journal lines and `slow session list` records also
include `source`, `rowMode` (`compact` or `full`), `limit`, `offset`, and
`filterKind`. The caller source is a bounded Control UI tag or `unspecified`;
filter kinds contain parameter names, never search text, identities, or paths.
The optimized WebSocket journal also records fast `sessions.list` responses of
at least 200 KiB. `openclaw_sessions_list_requests_total` counts requests by
`client_kind`, `source`, `caller_source`, `row_mode`, and `filter`;
`openclaw_sessions_list_response_bytes_total` attributes successful response
bytes to the same dimensions plus `rows_outcome` (`unchanged`, `delta`,
`full-no-base`, `full-with-base`, or `not-sidebar`). Sidebar replies and other
row modes that opt into conditional replies use `full-no-base` when the request
omits `ifRowsRevision` or sends an empty initial token; `full-with-base` covers
stale or evicted bases and the rare case where every row changed. Attribution
uses the request and existing response fields without changing the protocol payload.
`not-sidebar` covers non-sidebar calls that omit the conditional parameter.

`openclaw_sessions_list_baseline_retirements_total{cause}` counts one event per
view-cache clear or eviction that retires conditional rows or history, not rows or
views removed. Selection-only views and non-sidebar views without conditional
reads do not count; an empty conditional row list is still a baseline. Its bounded
causes are `projection-revision`, `config`, `identity`, `selection-reset`,
`view-evicted`, and `history-evicted`. Views are evicted in least-recently-used
order at 512 cache slots or 32 MiB estimated retention per projection; each view
retains at most 32 prior row generations. Under byte pressure, older generations
are retired before whole views, preserving each view's newest comparison baseline
where the budget permits. Retention gauges report the coalesced state after these
retirements, so samples can remain below the cap while evictions occur.
For invalidations observed together on a read, config wins over identity, then
projection revision; selection resets count where they clear the cache.

`openclaw_sessions_list_base_misses_total{reason}` separates successful
`full-with-base` conditional replies into `unknown-base` (no eligible base in history)
and `all-rows-changed` (base found, delta not smaller, including an empty list).
Unknown bases can follow a restart, eviction, or a non-delta revision token;
correlate them with retirement counters and `openclaw_gateway_build_info` rather
than treating every miss as a restart. The reason is carried out-of-band through
shared responses, without adding wire fields or inspecting rows again. Both
counters use the existing bounded asynchronous diagnostics path. OpenTelemetry
names are `openclaw.sessions.list.baseline_retirements` and
`openclaw.sessions.list.base_misses`, with the same labels.

`openclaw_session_projection_rows_retained_entries` counts the actual resident
entries in the Gateway's session-row projection maps. This inventory supports
session selection, sharing, and display; it is separate from connection event
baselines and diagnostic session activity states. `openclaw_session_projection_owners`
counts live projection owners. Both gauges have no labels or session identities.

`openclaw_session_projection_rows_retained_bytes` estimates plain data reachable
from those rows, deduplicating shared objects within each projection. It also
includes encoded rows and sidebar facts that resident presentations keep outside
the current list views. Entry counts follow existing memory samples (normally
every 30 seconds during diagnostic activity). Byte and truncation estimates
refresh on the first sample and at most once every five minutes afterward.
The plain-data walk has a fixed budget of 100,000 visits and a depth of 64 per
projection. Between refreshes the gauges retain the last estimate. The estimator
never serializes contents, invokes getters, reads SQLite, or walks data on writes
or Prometheus scrapes. `openclaw_session_projection_rows_estimate_truncated`
counts owners whose estimate hit that budget or unsupported data; a nonzero value
means the byte estimate covers only part of the graph. Even an untruncated estimate
excludes closure captures and native storage and is not V8 retained-size attribution.
Use exact entry counts to distinguish inventory growth from increasing bytes per
row; use heap snapshots to attribute references hidden inside closures.

Owners unregister on disposal and subtract their last sample, returning these
gauges to zero when the last projection closes. OpenTelemetry uses the same names
with the `openclaw.` prefix in place of `openclaw_`. The diagnostic event is
`sessions.projection.retention`, carrying only aggregate numeric fields.

`openclaw_session_event_rows_retained_entries` and
`openclaw_session_event_rows_retained_bytes` report aggregate count and estimated
memory for the field-hash vectors retained by session-event connections. Both
gauges have no labels and return to zero when the last retained connection state
is cleared. OpenTelemetry names are `openclaw.session_event_rows_retained_entries`
and `openclaw.session_event_rows_retained_bytes`. Charges cover vectors and their
identities; they do not retain or charge copies of the presented session rows.

`openclaw_session_event_rows_reset_total{cause}` counts retained wire baselines
retired, including each baseline in a connection-wide reset. Its bounded causes
are `close`, `delivery-lost`, `generation`, `evicted`, and `projection`. Empty
resets do not increment it. Ordinary session-fact changes and list reads invalidate
ancestor certification without retiring wire baselines, so they do not increment
this counter. The OpenTelemetry name is `openclaw.session_event_rows_reset`, with
the same `cause` label. Like the retention gauges, it uses the existing bounded
asynchronous diagnostics path and records no session or connection identifiers.

`openclaw_chat_history_requests_total` and
`openclaw_chat_history_response_bytes_total` attribute successful `chat.history`
responses by `client_kind`, `source`, `shape`, `limit_bucket`, and `outcome`.
Shapes distinguish receipt recovery, pending-input paging, older pages, cursor
reads, message-anchored windows, and tail reads; outcomes are `delta`, `reset`, or
`page`. Both byte counters
reuse the encoded frame size above without serializing again or inspecting rows.
Only bounded labels are recorded, never parameter values, identifiers, or text.
See [Prometheus metrics](/gateway/prometheus) for bucket and precedence rules.

`openclaw_gateway_rpc_handler_heap_delta_bytes` samples main-thread
`process.memoryUsage().heapUsed` immediately around handler execution. A sample
is emitted only if that handler was the sole active RPC handler for its entire
lifetime, including awaits. Any overlap discards the whole sample, even if the
other handler finishes first. Normal, dedicated worker-connection, and in-process
RPC handlers share this boundary. Admission, queueing, rejected requests, and
worker-thread heaps are excluded.

`openclaw_gateway_rpc_handler_heap_delta_exclusive_total{method}` counts sampled
handlers. Compare its increase with `openclaw_gateway_rpc_handler_seconds_count`
for the same method to see coverage. Overlapping handlers contribute no heap
sample, not a zero; sustained concurrency can leave a method with no samples.
The sampled subset favors short handlers and quiet periods.

These are signed heap changes, not per-handler allocation totals. Background
work, response encoding, and GC still affect exclusive windows. GC notifications
are asynchronous, so samples are not GC-filtered and can be negative. Use bucket
counts or quantiles; the signed `_sum` can decrease, so `rate()` on that sum is not
valid. Do not sum across methods to estimate allocation throughput. Both
histograms use registered method labels and the existing exporter cap, without
new configuration; disabled or uninterested diagnostics skip heap sampling.

## Related

- [Health checks](/gateway/health)
- [Gateway CLI](/cli/gateway#gateway-diagnostics-export)
- [Gateway protocol](/gateway/protocol/rpc-methods#rpc-method-families)
- [Logging](/logging)
- [OpenTelemetry export](/gateway/opentelemetry) - separate flow for streaming diagnostics to a collector
- [Codex harness runtime](/plugins/codex-harness-runtime) - runtime boundaries, permissions, and diagnostics for the Codex harness
- [Diagnostics flags](/diagnostics/flags) - the named flags that turn on extra logging for one subsystem without raising `logging.level` globally
