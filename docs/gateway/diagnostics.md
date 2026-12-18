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
are redacted, but the bundle still summarizes local Gateway logs and host-level
runtime state.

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
2. OpenClaw asks for one explicit exec approval, which runs
   `openclaw gateway diagnostics export --json`. Do not approve diagnostics via
   an allow-all rule.
3. After approval, OpenClaw replies with the local bundle path, manifest
   summary, privacy notes, and relevant session ids.

In group chats, OpenClaw sends the export result, approval prompts, and Codex
session/thread breakdown to the owner privately. The group sees only a short
status notice. If no private owner route exists, the command asks the owner to
run it from a DM.

When the active session uses the native OpenAI Codex harness, the same approval
also covers an OpenAI feedback upload for the Codex threads OpenClaw knows about.
The approval prompt says so. After approval, the reply lists channels, OpenClaw
session ids, Codex thread ids, and local `codex resume <thread-id>` commands for
the threads sent to OpenAI. Denying or ignoring the approval skips the export and
the upload. See [Codex harness](/plugins/codex-harness/commands#inspect-codex-threads-locally).

## What the export contains

- `summary.md`: human-readable overview for support.
- `diagnostics.json`: machine-readable summary of config, logs, status, health,
  and stability data.
- `manifest.json`: export metadata and file list.
- Sanitized config shape and non-secret config details.
- Sanitized log summaries and recent redacted log lines.
- Best-effort Gateway status and health snapshots.
- `stability/latest.json`: newest persisted stability bundle, when available.
- `runtime/capabilities.json` and `runtime/gateway-capabilities.json`: see
  [Runtime capabilities](#runtime-capabilities).

If status or health requests fail, the export still collects local logs, config
shape, and the latest stability bundle.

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

This reduces bug-report detail; it does not affect normal Gateway logging.

## Stability recorder

When diagnostics are enabled, the Gateway records a bounded, payload-free
stability stream of operational facts, not content.

Inspect the live recorder:

```bash
openclaw gateway stability
openclaw gateway stability --type payload.large
openclaw gateway stability --json
```

Inspect the newest persisted bundle after a fatal exit, shutdown timeout, or
restart startup failure, or export it as a diagnostics zip:

```bash
openclaw gateway stability --bundle latest
openclaw gateway stability --bundle latest --export
```

Persisted bundles live under `~/.openclaw/logs/stability/` when events exist.

Child-process spawn samples use bounded owner labels (`agent.exec`,
`agent.cli`, `agent.file-read`, `shell.snapshot`, `service.relay`,
`service.manager`, `worktree.filesystem`, `worktree.cleanup`,
`worktree.maintenance`) or fixed `unscoped.*` classifications, plus a
`transport` label (`broker`, `native.no-broker`, `native.ipc`,
`native.independent`, `native.descriptor`, `native.inherit`, or `native.stdio`)
and `thread` (`main` or `worker`). Arguments, script text, and paths never become
labels. The Prometheus `openclaw_child_process_spawn_total` counter carries the
same labels.

Gateway RPC diagnostics keep exact core and registered plugin method names;
unregistered names fold into `other` (dedicated worker ingress uses `unknown`).
See [Prometheus metrics](/gateway/prometheus) for timing semantics and the
`openclaw_prometheus_series_dropped_total` series cap.

The diagnostic heartbeat debug log includes `nextWakeAtMs`, the earliest pending
scheduler wake as a Unix timestamp in milliseconds (or `none`).

### Liveness and stalls

- `diagnostic.liveness.warning` events record event-loop delay, event-loop
  utilization, CPU-core ratio, active/waiting/queued session counts, the current
  startup/runtime phase, and bounded work labels. They log at `warn` when work is
  waiting or queued, when active work overlaps sustained event-loop delay, or
  after at least 60 seconds of persistent degradation; otherwise at `debug`.
- `main-thread stall` warnings are always on and fire when a synchronous callback
  blocks for at least 250 milliseconds. Each line names the longest-running known
  task segment with elapsed and task milliseconds, for example
  `gateway:rpc:sessions.list:session-rows:select` or
  `scheduler:<lane>:<task>`. Session-row reads append `session-rows:select`,
  `session-rows:prepare`, or `session-rows:consume`; other labels include
  `gateway:session-event:publish`, `workspace:bootstrap:read-evidence`,
  `exec:spawn-prepare`, and `terminal-upload:cleanup`. Labels contain only
  code-owned operation names. Other delays appear as unattributed event-loop
  delay warnings. An idle wake counts as overdue only when both the wall clock
  and the monotonic clock show it is late, so setting the system clock back
  does not trigger a stall warning. With the Prometheus
  plugin, `openclaw_gateway_main_thread_stall_seconds` records stall durations by
  `task` and `openclaw_gateway_main_thread_stalls_dropped_total` counts stalls over
  the limit of eight per sampling window.
- `diagnostic.phase.completed` events report startup phases with wall-clock and
  whole-process CPU timing. `cpuCoreRatio` is in core equivalents and can exceed
  `1`. See
  [CPU pressure and event-loop delay](/gateway/health#cpu-pressure-and-event-loop-delay).
- Stalled embedded-run diagnostics mark `terminalProgressStale=true` when the
  last progress looked terminal but the Gateway still considers the run active. A
  stalled-session warning is an observation; it does not stop a run.

### Slow-operation records

These records contain fixed phase names and timings, never session keys, patch
values, prompt content, or paths. Phase durations include nested work and waits,
so they overlap; do not add them up as CPU time.

| Record                                     | When                                                                     | Breakdown                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------------------ | ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `slow session patch`                       | `sessions.patch`/`sessions.patchMany` at least one second, info level    | Method, target count (at most 100), up to eight mutation field names, and phase durations, for example `slow session patch 1176ms method=sessions.patch targets=1 fields=unread catalog=1100ms response=20ms`. Logged even with diagnostics disabled.                                                                                                                                                                                        |
| `slow session create`                      | `sessions.create` at least one second, with diagnostics and warning logs | `elapsedMs` and `phaseDurationsMs` from request preparation through worktree preparation, commit, and response.                                                                                                                                                                                                                                                                                                                              |
| `slow chat send`                           | Slow chat startup                                                        | `detail.attempt.system-prompt.*` (prompt sections), `detail.attempt.bundle-tools.*` (tool and MCP preparation), and `detail.attempt.setup.sandbox.workspace_selection.prepare.reconcile.dependency.retire` (dependency builder retirement; `verify.attempts` is a count, not ms). Workspace bootstrap reads and skill preparation are the `attempt.bootstrap` and `attempt.skills` stages; plugin tool factories run in `attempt.tool-base`. |
| `managed worktree preparation`             | Every managed or sandbox worktree preparation, info level                | `kind` (`managed` or `sandbox`), `durationMs`, `phaseDurationsMs`, `unattributedMs`, and `template` (`warm`, `cold`, `unavailable`, or `reused`). Feeds the [worktree preparation histogram](/gateway/prometheus#worktree-preparation).                                                                                                                                                                                                      |
| `slow managed worktree removal`            | Removal at least one second, diagnostics and info logging                | See [Diagnostic log messages](/gateway/logging#diagnostic-log-messages).                                                                                                                                                                                                                                                                                                                                                                     |
| `slow Git ref mutation`                    | Ref mutation at least one second, diagnostics and info logging           | Directory resolution, queue wait, and queued work. See [Diagnostic log messages](/gateway/logging#diagnostic-log-messages).                                                                                                                                                                                                                                                                                                                  |
| SQLite session-write warnings              | Slow session writes                                                      | `queueWaitMs`, `writerExecutionMs`, `completionDelayMs`, plus `pid`, `threadId`, `isMainThread`, and `workerThreadId` when a Worker was used.                                                                                                                                                                                                                                                                                                |
| `[diagnostic] lane wait exceeded`          | Queued task waited at least its threshold (normally 2 seconds)           | `waitedMs`, `queueAhead`, `activeAhead`, `activeNow`, `queueBehind`, and when supplied `taskKind` (`spawn`, `turn`, or `cron`), `sessionKey`, `runId`, `requesterSessionKey`. `lane task error` carries the same identity fields.                                                                                                                                                                                                            |
| `requester settle wake failed` and related | Requester completion delivery failures                                   | Underlying error name and message. Related: `failed to persist requester settle wake rejection`, `failed to publish requester settle dispatch`.                                                                                                                                                                                                                                                                                              |

Session collaboration reads (`session.members.list`,
`session.members.listEvidence`, `session.discussion.info`,
`session.discussion.open`) emit `diagnostic.phase.completed` events with
method-prefixed phase names.

To investigate a run that fails before its error appears in chat, filter the
diagnostics timeline by run ID. `reply.failure_settlement.*`,
`reply.execution_close.*`, and `gateway.session_lifecycle.*` spans separate model
rollback, runtime cleanup, and session lifecycle writes. They contain no messages,
tool payloads, or error text.

From a source checkout, summarize SQLite writer warnings in an existing JSONL log
without contacting the Gateway:

```bash
node scripts/diagnostic-writer-occupancy.mts gateway.log --json \
  --from 2026-10-13T14:10:00Z --until 2026-10-13T15:50:00Z
```

The report splits observed reservation and queue-wait intervals into UTC minutes,
ranks operation categories, and lists the longest reservations, with
`hostAdmissionWaitMs`, `databaseAdmissionWaitMs`, and `sqlMs` reported
separately. It is a census of warnings, not complete writer utilization: fast
operations are absent. Include records emitted just after the window, and supply
each event once from one host (rotated files can go through stdin).

### WebSocket disconnect logs

Connected webchat and authenticated-user disconnects include `durationMs`
(connection lifetime) in info-level file logs, and `cause` when the Gateway
recorded a close cause. `heartbeat-timeout` records the Gateway's missed-pong
decision; it does not prove the ping reached the peer. These records also carry:

- `pingWriteState`: `pending` (no write callback yet), `completed` (local write
  done), or `failed` (write error).
- `lastPongAgeMs`: milliseconds since the last pong, omitted when none was seen.
- `bufferedBytes`: total local WebSocket buffering at the timeout decision.

## Memory pressure

Memory pressure warnings start at 80% of a measured limit; critical pressure
starts at 90%. Signals, in priority order within each severity:

| Signal                     | Limit                                                                                                                                                                                                                                     |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `heap_threshold`           | Main thread V8 `heap_size_limit`.                                                                                                                                                                                                         |
| `worker_heap_threshold`    | Each worker's own V8 limit.                                                                                                                                                                                                               |
| `rss_threshold`            | The smaller of physical RAM and the process/cgroup memory constraint.                                                                                                                                                                     |
| `process_memory_threshold` | Node/Linux with a process constraint below physical RAM. `usedBytes` is the constraint minus the remaining allowance (cgroup v2 ancestor limits and `memory.current` minus `inactive_file`), otherwise minus `process.availableMemory()`. |

Unknown limits are omitted; Bun's compatibility heap metadata is not treated as a
V8 limit. RSS growth alone does not indicate pressure. Warning and critical lines
and events keep `usedBytes`, `limitBytes`, and `thresholdBytes`; worker pressure
adds `workerThreadId`. The detector does no file-system scan, forced GC, or
pre-OOM snapshot. The critical-memory warning points to the
[sampling heap profile](#sampling-heap-profile) RPC; pressure never starts a
capture.

Critical memory pressure retires idle workers, even when diagnostic event
collection is disabled. On constrained Node/Linux hosts, process memory at 80% of
the limit also triggers retirement. Active work is never interrupted. On Node,
SQLite, history, transcript, and reclamation workers request a 512 MiB V8
old-generation limit; an explicit process-wide `--max-old-space-size` overrides it.

Read the latest memory sample:

```bash
openclaw gateway stability --type diagnostic.memory.sample --limit 1 --json
```

The sample reports each direct worker by script label and thread ID with its
heap, heap limit, and external memory (ArrayBuffers are included in external
memory; do not add them). Coverage fields:

- `workerHeapSampledCount` and `workerArrayBuffersSampledCount` against `workerCount`.
- `workerMemoryCoverage`: `complete`, `partial`, or `unavailable`.
- `workerMemoryMissing`: pending, stale, or unavailable workers. Samples expire
  after 60 seconds; missing bytes are omitted, not reported as zero.
- `postgresBridgeCount`: live PostgreSQL bridge isolates, including direct
  bridges already in `workerCount`; do not add the two.

Nested workers are not covered. Worker script labels come from the runtime
entrypoint manifest; unknown dependency workers and eval sources are `other`.
Knowledge registry and storage workers are labeled `registry-worker.js` and
`storage-worker.js`.

The prepared-model catalog worker also reports `workerHeaps[].retainedData`:
size-only censuses (`catalog-static`, `catalog-source`, `catalog-request`) with
entry counts, approximate bytes, `stringBytes`, and `objects`. They never include
catalog contents, keys, provider or account identities, or secrets. Byte counts
estimate owner-held data, not V8 retained size. `truncated: true` means the
estimate is partial.

To see what fills one worker's heap, take a
[worker heap snapshot](#worker-heap-snapshot).

## Linux worker thread names

On Linux with Node.js, OpenClaw names known worker threads by role. Use
`top -H -p <pid>` or read `/proc/<pid>/task/<tid>/comm` to identify threads such
as `sqlite-store`, `sess-transcript`, `git-operation`, and `state-read` (up to 15
ASCII bytes). Workers started by dependencies keep their own names.

## Garbage collection metrics

The [GC histogram](/gateway/prometheus#garbage-collection-duration) separates minor
scavenges, major mark/sweep/compact collections, incremental work, and
weak-reference processing, grouped by main thread or bounded worker script kind.
Main-thread major GC samples triggered by external memory use
`reason="all_external_memory"`; others use `reason="other"`. Worker GC batches
ride the next heap sample (normally every 30 seconds), so worker updates can lag
by one interval. Workers without a memory telemetry port are not covered; a
missing series does not mean zero GC.

Node Code Mode warns with `Code Mode worker GC storm` when an isolate exceeds 600
major collections per minute over at least 10 seconds, at most once per worker
per minute. The record includes `workerSlot`, `workerThreadId`, `workerId`, the
current `runId`, a 16-character SHA-256 `sessionKeyHash`, `cellCount`,
`activeCellCount`, pending `bridgeMethods`, and isolate-local `heapUsed`,
`heapTotal`, `external`, `arrayBuffers`, and `heapSizeLimitBytes`. Attribution
names the cell active when the batch arrives, not proof it caused every
collection.

The first storm starts a five-second allocation and CPU capture in that worker,
at most once per worker per hour. The Gateway writes sanitized
`.heapprofile.json` and `.cpuprofile.json` files to
`<state>/diagnostics/code-mode-gc-*` (each bounded to 1 MiB, at most 20 kept,
owner-only permissions). The completion warning lists `profileFiles`; failures
report `captureStatus: "unavailable"` and a fixed `captureReason`. These files are
not included in support exports.

## Outbound WebSocket event traffic

The [Prometheus exporter](/gateway/prometheus) owns the definitions for these
metrics. Labels contain only known protocol names, never payload content or
session, user, or connection identifiers.

- `openclaw_gateway_ws_events_total{event}`, `openclaw_gateway_ws_event_bytes_total{event}`,
  `openclaw_gateway_ws_event_wire_bytes_total{event}`, and
  `openclaw_gateway_ws_event_frame_bytes{event,le}`: accepted outbound event
  frames, pre-codec bytes, post-codec bytes, and frame-size buckets.
- `openclaw_gateway_ws_operator_connections`: current authenticated operator sockets.
- `openclaw_gateway_ws_presence_frames_total{mode}` and
  `openclaw_gateway_ws_presence_bytes_total{mode}`: presence traffic by `delta`,
  `reset`, or `legacy`.
- `openclaw_gateway_ws_session_event_frames_total{event,reason,delivery}` and
  `openclaw_gateway_ws_session_event_bytes_total{event,reason,delivery}`:
  `sessions.changed` and `session.message` traffic. `delivery="subscribed"` means
  the recipient holds an exact `sessions.messages.subscribe` subscription;
  otherwise `roster`.

OpenTelemetry exports the same metrics as `openclaw.gateway.ws.*`.

## RPC response size and heap changes

See [Prometheus metrics](/gateway/prometheus) for buckets and label rules.

- `openclaw_gateway_rpc_response_bytes`: encoded JSON response frame size. Slow-response journal lines include `bytes=` for the same frame.
- `sessions.list` journal lines and `slow session list` records add `source`, `rowMode` (`compact` or `full`), `limit`, `offset`, and `filterKind`. Fast responses of at least 200 KiB are also journaled.
- `openclaw_sessions_list_requests_total`, `openclaw_sessions_list_response_bytes_total`, `openclaw_sessions_list_baseline_retirements_total{cause}`, and `openclaw_sessions_list_base_misses_total{reason}`: `sessions.list` request, conditional-reply, and baseline-cache attribution.
- `openclaw_chat_history_requests_total` and `openclaw_chat_history_response_bytes_total`: successful `chat.history` responses by `client_kind`, `source`, `shape`, `limit_bucket`, and `outcome` (`delta`, `reset`, or `page`).
- `openclaw_gateway_rpc_handler_heap_delta_bytes` and `openclaw_gateway_rpc_handler_heap_delta_exclusive_total{method}`: signed main-thread heap change around handlers that ran with no other RPC handler active. Overlapping handlers produce no sample. Samples can be negative, so use bucket counts or quantiles, not `rate()` on `_sum`, and do not sum across methods.

Session projection and session-event retention gauges have no labels and return
to zero when the last owner closes:

- `openclaw_session_projection_rows_retained_entries` and
  `openclaw_session_projection_owners`: resident session-row projection entries
  and live projection owners.
- `openclaw_session_projection_rows_retained_bytes`: estimated plain data
  reachable from those rows, refreshed at most every five minutes.
  `openclaw_session_projection_rows_estimate_truncated` counts owners whose
  estimate hit its budget; a nonzero value means the byte estimate is partial.
  Use heap snapshots to attribute references hidden in closures.
- `openclaw_session_event_rows_retained_entries` and
  `openclaw_session_event_rows_retained_bytes`: field-hash vectors retained by
  session-event connections.
- `openclaw_session_event_rows_reset_total{cause}`: retired wire baselines, with
  `cause` `close`, `delivery-lost`, `generation`, `evicted`, or `projection`.

OpenTelemetry replaces the `openclaw_` prefix with `openclaw.`, for example
`openclaw.session_event_rows_retained_entries`,
`openclaw.session_event_rows_retained_bytes`, and
`openclaw.session_event_rows_reset` (same `cause` label). The diagnostic
event `sessions.projection.retention` carries only aggregate numeric fields.

## Runtime capabilities

Doctor shows a **Runtime capabilities (Doctor process)** note. To inspect the
serving Gateway's process instead, an operator with `operator.read` can run:

```bash
openclaw gateway call diagnostics.capabilities --params '{}' --json
```

The report identifies Node/Bun, JIT/AOT flavor, platform and architecture, and
standalone build ID, source commit, compiler, and embedded plugin selection when
available. It reports executable-memory policy, code generation from strings,
interpreter availability, debugger breakpoints, CPU profiling, heap allocation
sampling, native snapshots, and target-selected native packages.

`unknown` means the capability has not been established; diagnostics never runs
risky probes to find out. CPU, heap sampling, and snapshot entries keep the
outcome of their latest capture: `unsupported` when the inspector method is
missing, or `busy`/`conflict` for transient refusals.

Support exports include an egress-redacted `runtime/capabilities.json` for the
exporting process and `runtime/gateway-capabilities.json` for the serving
Gateway, with no source maps, environment values, heap contents, or profiles.
When an AOT issue needs breakpoints, use the matched JIT support artifact in
[Standalone builds](/install/standalone#matched-jit-support-build). Do not add AOT
inspector environment flags to the AOT launch configuration.

## CPU profile

An operator with `operator.admin` can request a CPU profile of the Gateway's
main JavaScript isolate on Node or OpenClaw's Bun runtime:

```bash
openclaw gateway call diagnostics.cpuProfile --params '{}' --timeout 30000 --json
```

To collect consecutive windows in one capture, request a batch:

```bash
openclaw gateway call diagnostics.cpuProfile --params '{"windows":12,"windowMs":5000}' --timeout 90000 --json
```

| Param      | Type    | Default | Range    |
| ---------- | ------- | ------- | -------- |
| `windows`  | integer | `1`     | 1–30     |
| `windowMs` | integer | `5000`  | 100–5000 |

The maximum requested duration is 150 seconds; sampling uses a 10 ms interval.
Set the RPC timeout above the total duration plus overhead. Overlapping requests
fail instead of queuing. A disconnected caller or Gateway shutdown cancels the
capture. Profiles are not included in diagnostics exports.

Small single profiles return inline: `profile` (V8 CPU-profile format),
`requestedDurationMs`, `actualDurationMs`, `startBlockedMs`,
`samplingIntervalMicros`, `redactedNodeCount`, and `sampleLossCount: null`.

Batches, and single profiles over 1 MiB, 16,384 nodes, or 65,536 samples, are
written to `<state>/diagnostics/cpu-<timestamp>.cpuprofile` with owner-only
permissions. The response returns `path`, `sizeBytes`, `summary` (`nodeCount` and
`sampleCount`), and `windowBoundariesMicros` (`windows + 1` timestamps on the
profile's clock, from `profile.startTime` to `profile.endTime`). To assign samples
to windows, accumulate signed `timeDeltas` from `profile.startTime`. Artifacts are
limited to 64 MiB (`profile-too-large` otherwise), and the RPC checks for 64 MiB
of free disk space before starting. Files stay until you delete them; failed
captures remove partial files and report `cleanupFailed`.

Code locations inside OpenClaw use `openclaw:` paths and Node builtins use `node:`
paths. External paths and eval labels are redacted. Review the profile before
sharing it.

Starting a CPU profile on Node can block the main event loop for seconds on a
large heap (about 3.5 seconds has been observed with a 3 GB heap).
`startBlockedMs` measures that start cost for each capture. Samples describe this
isolate, not all process threads.

For a full `profile` result, a source checkout can attribute native self samples
to their nearest JavaScript parent:

```bash
node scripts/diagnostic-cpu-native-parents.mts cpu-1.json cpu-2.json
```

It prints the top 20 parents per capture (`--json` for all rows), excluding the
profiler-start sample from workload percentages for RPC results. For a truncated
result, read its `summary` rows directly.

The RPC refuses when it detects an active inspector listener, profiling flags,
coverage collection, or any active Node tracing; on Bun it also refuses nonempty
`BUN_INSPECT` or `BUN_INSPECT_CONNECT_TO`. Do not run it alongside another
debugger, profiler, tracer, or coverage tool. If cleanup remains uncertain,
further captures are refused; the RPC never restarts the Gateway.

## Full heap snapshot

An operator with `operator.admin` can capture the Gateway's main JavaScript
isolate, including objects allocated before the request:

```bash
openclaw gateway call diagnostics.heapSnapshot --params '{"reason":"retention baseline"}' --timeout 180000 --json
```

The RPC works on Node and OpenClaw's Bun runtime. It accepts an optional
`reason` (at most 256 characters) and `threadId` (see
[Worker heap snapshot](#worker-heap-snapshot)). It writes
`<state>/diagnostics/heap-<timestamp>.heapsnapshot` with owner-only file modes on
POSIX and returns `path`, `sizeBytes`, `heapUsedBefore`, `heapUsedAfter` (bytes),
and `elapsedMs`. Snapshot contents never travel over the WebSocket or enter the
diagnostics export. On Windows, restrict `<state>/diagnostics` to the Gateway
account before taking a snapshot.

**Take snapshots in a quiet window.** A 3 GB heap snapshot can block the main
thread for tens of seconds, and V8 may need roughly twice the heap's memory while
capturing. The RPC refuses heaps above 6 GiB, overlapping CPU/heap captures,
another snapshot within 60 seconds of the previous one, and the same debugger,
profiling, coverage, and tracing conflicts as the CPU profile. Once started,
capture cannot be interrupted by a timeout, disconnection, or shutdown; after a
client timeout, check the host directory before retrying. Failed captures remove
partial files when possible and report `cleanupFailed`.

### Worker heap snapshot

To attribute worker heap growth, pass the `threadId` of one direct worker from
`workerHeaps[].threadId` or `workerMemoryMissing[].threadId` in the latest memory
sample:

```bash
openclaw gateway call diagnostics.heapSnapshot --params '{"threadId":7,"reason":"catalog worker growth"}' --timeout 180000 --json
```

Worker snapshots use the same path, permissions, `operator.admin` scope, 6 GiB
guard (against the worker's heap), overlap refusal, and shared 60-second
cooldown. The result adds `threadId` and the worker's `script` label. The worker
pauses while it builds the snapshot, and the Gateway main thread can stall while
writing it. Reserve extra host memory: queued chunks (Node) or the full
serialized string (Bun) can approach the snapshot size. The capture has a
60-second deadline; a worker that exits mid-capture produces `capture-failed`, and
uncertain cleanup reports `cleanup-failed` with `cleanupFailed: true`.

Do not run another in-process profiler or snapshot inspector in any worker during
capture. On Node, the RPC refuses when `NODE_DEBUG_NATIVE` enables inspector
message logging; disable it before launching the Gateway, not in a `--require` or
`--import` preload.

Other IDs are refused with an `UNAVAILABLE` reason:

- `worker-not-found`: no live direct worker has that ID, including exited and
  nested workers.
- `worker-retiring`: the worker's owner has started retiring it.
- `unsupported`: the ID belongs to a supervised native resource worker, which
  has no snapshot API.

Snapshots are **unredacted** and can contain credentials, prompts, and private
messages. Keep them on the host, review any transfer separately, and delete them
manually after analysis; nothing removes them automatically.

### Comparing snapshots

RPC snapshots reset object IDs after each capture. Compare them with independent
object-ID spaces:

```bash
node scripts/heap-snapshot-diff.mjs before.heapsnapshot after.heapsnapshot --independent-ids
```

This compares retained bytes by constructor/class and reports the largest
retained objects and their paths for each snapshot. With `--json`, `before` and
`after` each contain `dominators` and `retainers`; `classes` holds cross-snapshot
totals. For two captures from the same continuously attached debugger, omit
`--independent-ids` to match object IDs and report dominator changes. Use
`--top 40 --max-depth 60` to adjust reported objects and path depth, and
`--node <id>` to select an object in the later snapshot. Run large comparisons on
a host with enough memory, and treat output as sensitive. Use Chrome DevTools for
interactive retaining paths.

From a built source checkout, an isolated synthetic workload can collect a pair
of RPC snapshots without connecting to an existing Gateway:

```bash
node --import ./scripts/tsx.mjs scripts/gateway-heap-rig.mjs \
  --root ../heap-rig/baseline --minutes 180 --snapshot-minutes 60,180 \
  --rpc-interval-ms 440 --turn-interval-ms 5000
```

Run it on a dedicated host with enough memory. It starts the dist Gateway and
mock model servers on loopback ports 41673–41675, seeds 2,000 sessions, and drives
ten reconnecting Control UI clients with chat, Code Mode, subagent, artifact, and
cron traffic. `--root` must be a new directory; state, logs, samples, and
snapshots stay there. For a runtime control, rerun with another Node binary,
another root, and another three-port block, and compare snapshot `heapUsedAfter`
values.

## Sampling heap profile

An operator with `operator.admin` can sample allocations in the Gateway's main
JavaScript isolate (Node or Bun) without a whole-heap snapshot:

```bash
openclaw gateway call diagnostics.heapProfile --params '{}' --timeout 30000 --json
openclaw gateway call diagnostics.heapProfile --params '{"durationMs":10000,"samplingIntervalBytes":32768}' --timeout 45000 --json
openclaw gateway call diagnostics.heapProfile --params '{"includeCollected":true}' --timeout 30000 --json
```

| Param                              | Type             | Default | Notes                                                                                |
| ---------------------------------- | ---------------- | ------- | ------------------------------------------------------------------------------------ |
| `durationMs`                       | positive integer | `5000`  | Capped at 2 hours (7,200,000 ms), or 30 seconds when either collection flag is on.   |
| `samplingIntervalBytes`            | positive integer | `32768` | Values below 4 KiB are clamped to 4 KiB. Smaller intervals cost more CPU and memory. |
| `includeCollected`                 | boolean          | `false` | Shorthand that enables both flags below; explicit per-GC flags override it.          |
| `includeObjectsCollectedByMajorGC` | boolean          | `false` | Keep samples of objects collected by major GC during the window.                     |
| `includeObjectsCollectedByMinorGC` | boolean          | `false` | Keep samples of objects collected by minor GC during the window.                     |

Choose a CLI timeout longer than the capture. For retention attribution, keep
both collection flags off and use a longer window with a coarser interval:

```bash
openclaw gateway call diagnostics.heapProfile --json --timeout 7230000 --params '{"durationMs":7200000,"samplingIntervalBytes":262144}'
```

With collection flags off, each node's `selfSize` in `profile.head` estimates
bytes **allocated during the window and still alive at stop**. These are
allocation sites, not retaining paths or objects allocated before capture. Enable
both collection flags to attribute transient allocation churn. Disconnection,
authority revocation, or Gateway shutdown cancels sampling and discards the
partial profile.

The result includes `requestedDurationMs`, `effectiveDurationMs`,
`actualDurationMs` (also `durationMs`), `durationLimitReason`
(`"collected-samples"`, `"maximum-duration"`, or `null`), `samplingIntervalBytes`,
both collection flags, `heapUsedBefore`, `heapUsedAfter`, `rssBefore`, `rssAfter`
(bytes), `heapSpacesBefore` and `heapSpacesAfter` (`space_name`,
`space_used_size`, `space_size`, `space_available_size`, `physical_space_size`),
`redactedNodeCount`, `unattributedSampleCount`, `unattributedSampleBytes`, and
`truncated`. `profile` contains the sanitized V8-format sampling tree and samples;
sum a node's descendants for inclusive bytes. Bun reports its heap in `old_space`.
On Node, the [Prometheus exporter](/gateway/prometheus) also exposes
`openclaw_heap_space_bytes{space="<space_name>",stat="used|size|available|physical"}`
from the 30-second memory heartbeat.

The inline result is capped at 1 MiB. When the tree exceeds it, `truncated` is
true and `summary` replaces `profile`. The full sanitized profile is also saved
as a Chrome DevTools-loadable `.heapprofile` under `<stateDir>/diagnostics/`
(`path` and `sizeBytes` in the response; up to 64 MiB, owner-only, kept until
removed). Summary entries combine identical stacks (up to 32 leaf-first frames;
`×N` marks collapsed recursion, `[...]` skipped frames) with `selfBytes`,
`totalBytes`, and `count`, ordered by `totalBytes`. Inclusive totals overlap
across callers; start with large `selfBytes`.

Heap and CPU profiles keep safe function names for OpenClaw code with URLs such
as `openclaw:src/...`, `openclaw:dist/...`, and `openclaw:packages/<name>/...`.
Dependency frames are labeled `[dep:<pkg>]` with URL `node_modules/<pkg>`; only
first-party `@openclaw/*` packages keep function symbols. Engine frames keep V8
labels such as `(root)`, `(V8 API)`, `(GC)`, and `(PARSER)`; other frames without
source are `[native]`, and unrecognized frames are `[redacted]`. Review retained
names before sharing.

Sampling is approximate. Native allocations, external buffers, other isolates,
and other threads are not attributed, so sampled bytes need not explain the full
RSS change. Heap and CPU captures share one inspector owner: overlapping calls
fail instead of queuing.

## Related

- [Health checks](/gateway/health)
- [Gateway CLI](/cli/gateway#gateway-diagnostics-export)
- [Gateway protocol](/gateway/protocol/rpc-methods#rpc-method-families)
- [Logging](/gateway/logging)
- [OpenTelemetry export](/gateway/opentelemetry) - separate flow for streaming diagnostics to a collector
- [Codex runtime behavior](/plugins/codex-harness/runtime-behavior) - runtime boundaries, permissions, and diagnostics for the Codex harness
- [Diagnostics flags](/diagnostics/flags) - the named flags that turn on extra logging for one subsystem without raising `logging.level` globally
