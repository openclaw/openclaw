---
summary: "Create shareable Gateway diagnostics bundles for bug reports"
title: "Diagnostics export"
read_when:
  - Preparing a bug report or support request
  - Debugging Gateway crashes, restarts, memory pressure, or oversized payloads
  - Reviewing what diagnostics data is recorded or redacted
---

Create a `.zip` for a bug report. It contains Gateway status, health, logs, and the shape of your config, with secrets and message text removed.

Review the file before you share it. It still describes your Gateway and the machine it runs on.

## Quick start

```bash
openclaw gateway diagnostics export
```

The command prints the path of the zip. Add `--output openclaw-diagnostics.zip` to choose the path, or `--json` for scripts.

## Chat command

Owners can send `/diagnostics [note]` in any conversation, for example `/diagnostics bad tool choice`. OpenClaw asks for one approval, then replies with the path of the zip and the session IDs. Approve each request by itself; do not use an allow-all rule.

In a group, the result goes to the owner's DM. If OpenClaw cannot reach the owner there, run the command from a DM.

If the session uses the native Codex harness, the same approval also uploads the related Codex threads to OpenAI as feedback. The prompt says so. If you deny it, nothing is exported or uploaded. See [Codex harness](/plugins/codex-harness/commands#inspect-codex-threads-locally).

## What the export contains

| File                                | Contents                                                      |
| ----------------------------------- | ------------------------------------------------------------- |
| `summary.md`                        | Overview for a person to read                                 |
| `diagnostics.json`                  | Config shape, log summary, status, health, and stability data |
| `manifest.json`                     | List of files                                                 |
| `stability/latest.json`             | The latest saved [stability history](#stability-recorder)     |
| `runtime/capabilities.json`         | What the runtime of the CLI supports                          |
| `runtime/gateway-capabilities.json` | What the runtime of the Gateway supports                      |

The export also works when the Gateway is down. It then leaves out live status and health.

## Privacy model

**Kept**: names of plugins, providers, and channels, modes, status codes, durations, sizes, memory readings, log messages after redaction, and settings that are not secret.

**Removed**: chat text, prompts, tool output, webhook and request bodies, credentials, cookies, account IDs, message IDs, session IDs, hostnames, and local usernames. If a log message looks like chat text, only its size is kept.

## Useful options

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

Diagnostics are on by default. To turn them off:

```json5
{
  diagnostics: {
    enabled: false,
  },
}
```

Bug reports then contain less detail. Normal logs do not change.

## Stability recorder

The Gateway keeps a short history of memory, CPU, queue, and payload-size events. It contains no message content.

```bash
openclaw gateway stability
openclaw gateway stability --type payload.large
openclaw gateway stability --json
```

After a crash, a shutdown timeout, or a failed restart, read the saved history or export it:

```bash
openclaw gateway stability --bundle latest
openclaw gateway stability --bundle latest --export
```

Saved files are in `~/.openclaw/logs/stability/`.

<a id="liveness-and-stalls" />
<a id="slow-operation-records" />
<a id="websocket-disconnect-logs" />

### Slow or stalled Gateway

- `diagnostic.liveness.warning` means that the Gateway was slow to respond. See [CPU pressure and event-loop delay](/gateway/health#cpu-pressure-and-event-loop-delay).
- `main-thread stall` log lines name the operation that blocked the Gateway. An idle wake counts as late only if both the wall clock and the monotonic clock show a delay, so setting the clock back alone won’t trigger a warning. See [Main-thread stall logs](/gateway/health#main-thread-stall-logs).
- `slow ...` log lines name one slow operation and how long its phases took. Phases overlap, so do not add them up. See [Diagnostic log messages](/gateway/logging#diagnostic-log-messages).
- A stalled-session warning only reports the problem. It does not stop the run.
- When a client disconnects, the log line has its `durationMs` and, when known, a `cause`. `heartbeat-timeout` means that the client stopped answering pings.

## Memory pressure

The Gateway warns at 80% of a memory limit and reports critical pressure at 90%. Under critical pressure it stops idle workers. It never stops active work.

| Signal                     | Limit                                                             |
| -------------------------- | ----------------------------------------------------------------- |
| `heap_threshold`           | JavaScript heap of the main thread                                |
| `worker_heap_threshold`    | JavaScript heap of one worker                                     |
| `rss_threshold`            | Physical RAM, or the memory limit of the container if it is lower |
| `process_memory_threshold` | Memory limit of the container (Node on Linux)                     |

Read the latest memory sample, including each worker:

```bash
openclaw gateway stability --type diagnostic.memory.sample --limit 1 --json
```

`workerMemoryCoverage` is `complete`, `partial`, or `unavailable`. `workerMemoryMissing` lists the workers without a recent value.

To find out what uses the memory, take a [sampling heap profile](#sampling-heap-profile) first. It is much lighter than a [full heap snapshot](#full-heap-snapshot).

<a id="linux-worker-thread-names" />
<a id="garbage-collection-metrics" />
<a id="outbound-websocket-event-traffic" />
<a id="rpc-response-size-and-heap-changes" />

## Threads and metrics

On Linux with Node, worker threads have names such as `sqlite-store`, `git-operation`, and `state-read`. List them with `top -H -p <pid>`.

For metrics on garbage collection, RPC response size, heap changes, and WebSocket traffic, use [Prometheus](/gateway/prometheus) (see the [metric list](/gateway/prometheus-metrics)) or [OpenTelemetry](/gateway/opentelemetry).

If the log shows `Code Mode worker GC storm`, a Code Mode script is using memory very fast. OpenClaw saves up to 20 short profiles in `<state>/diagnostics/code-mode-gc-*`, and the log line lists them in `profileFiles`. Support exports do not include them.

## Runtime capabilities

See what the JavaScript runtime of the Gateway supports, such as profiling, debugging, and heap snapshots. This needs `operator.read`:

```bash
openclaw gateway call diagnostics.capabilities --params '{}' --json
```

`unknown` means that OpenClaw has not tested the feature. `unsupported` means that the runtime does not have it. Doctor shows the same report for its own process.

To debug a standalone build, use its [matched JIT support build](/install/standalone#matched-jit-support-build).

## CPU profile

Record what the main thread of the Gateway spends CPU time on. This needs `operator.admin`.

<Warning>
On Node, starting a profile can freeze the Gateway for seconds when the heap is large.
</Warning>

```bash
openclaw gateway call diagnostics.cpuProfile --params '{}' --timeout 30000 --json
```

To record several windows in a row:

```bash
openclaw gateway call diagnostics.cpuProfile --params '{"windows":12,"windowMs":5000}' --timeout 90000 --json
```

| Param      | Type    | Default | Range    |
| ---------- | ------- | ------- | -------- |
| `windows`  | integer | `1`     | 1–30     |
| `windowMs` | integer | `5000`  | 100–5000 |

Set `--timeout` higher than the total time. Only one capture can run at a time. It stops if you disconnect.

A small profile comes back in `profile`. A batch or a large profile is saved to `<state>/diagnostics/cpu-<timestamp>.cpuprofile`, and the response gives its `path`. Open it in Chrome DevTools. The largest file is 64 MiB, and you need that much free space. Delete the files yourself when you are done.

External paths are removed, but review the profile before you share it.

The capture is refused while a debugger, profiler, tracer, or coverage tool is active, or when `BUN_INSPECT` or `BUN_INSPECT_CONNECT_TO` is set on Bun.

## Full heap snapshot

Save everything in the memory of the main thread. This needs `operator.admin`.

<Warning>
Snapshots are **not redacted**. They can contain credentials, prompts, and private messages. Keep them on the host and delete them after use. Nothing removes them for you.

A snapshot of a 3 GB heap can freeze the Gateway for tens of seconds and can need about twice the memory of the heap. Take it when the Gateway is quiet. You cannot stop it once it starts.
</Warning>

```bash
openclaw gateway call diagnostics.heapSnapshot --params '{"reason":"retention baseline"}' --timeout 180000 --json
```

The file is `<state>/diagnostics/heap-<timestamp>.heapsnapshot`. The response has `path`, `sizeBytes`, `heapUsedBefore`, `heapUsedAfter`, and `elapsedMs`. On Windows, restrict access to `<state>/diagnostics` first.

| Param      | Description                                   |
| ---------- | --------------------------------------------- |
| `reason`   | Your note, up to 256 characters               |
| `threadId` | Capture one worker instead of the main thread |

The request is refused for a heap above 6 GiB, within 60 seconds of the last snapshot, or during another capture or debugging session. If your client times out, look for the file on the host before you retry.

### Worker heap snapshot

Pass the `threadId` of a worker from the latest [memory sample](#memory-pressure):

```bash
openclaw gateway call diagnostics.heapSnapshot --params '{"threadId":7,"reason":"catalog worker growth"}' --timeout 180000 --json
```

The worker pauses during the snapshot, and the Gateway can pause too. The capture has 60 seconds to finish. The same limits apply as for a full snapshot. On Node, unset `NODE_DEBUG_NATIVE` before you start the Gateway if the request is refused because of it.

| `UNAVAILABLE` reason | Meaning                                         |
| -------------------- | ----------------------------------------------- |
| `worker-not-found`   | No running worker has that ID.                  |
| `worker-retiring`    | The worker is stopping.                         |
| `unsupported`        | This kind of worker cannot be captured.         |
| `capture-failed`     | The worker stopped during the capture.          |
| `cleanup-failed`     | A partial file may remain. Check the directory. |

### Comparing snapshots

From a source checkout, compare two snapshots to see what grew:

```bash
node scripts/heap-snapshot-diff.mjs before.heapsnapshot after.heapsnapshot --independent-ids
```

You can also load both files in Chrome DevTools.

## Sampling heap profile

Find out which code allocates memory, without a full snapshot. This needs `operator.admin`.

```bash
openclaw gateway call diagnostics.heapProfile --params '{}' --timeout 30000 --json
```

| Param                              | Type             | Default | Notes                                                                                |
| ---------------------------------- | ---------------- | ------- | ------------------------------------------------------------------------------------ |
| `durationMs`                       | positive integer | `5000`  | Capped at 2 hours (7,200,000 ms), or 30 seconds when either collection flag is on.   |
| `samplingIntervalBytes`            | positive integer | `32768` | Values below 4 KiB are clamped to 4 KiB. Smaller intervals cost more CPU and memory. |
| `includeCollected`                 | boolean          | `false` | Shorthand that enables both flags below; explicit per-GC flags override it.          |
| `includeObjectsCollectedByMajorGC` | boolean          | `false` | Keep samples of objects collected by major GC during the window.                     |
| `includeObjectsCollectedByMinorGC` | boolean          | `false` | Keep samples of objects collected by minor GC during the window.                     |

Set `--timeout` higher than the duration. To look for a leak, leave the collection flags off and sample for longer:

```bash
openclaw gateway call diagnostics.heapProfile --json --timeout 7230000 --params '{"durationMs":7200000,"samplingIntervalBytes":262144}'
```

The result then shows memory that was allocated during the window and is still in use. To see short-lived allocations, set `includeCollected`.

- `profile` is the full result, up to 1 MiB. A larger result has `truncated: true` and a `summary`. The full file is saved under `<stateDir>/diagnostics/` as a `.heapprofile` that Chrome DevTools can open.
- Compare `heapUsedBefore` with `heapUsedAfter`, and `rssBefore` with `rssAfter`, to see how much memory changed.
- In `summary`, start with the entries that have the largest `selfBytes`.
- The profile covers only the main thread. It does not include native memory or workers.
- Dependency code appears as `[dep:<pkg>]`, and unknown code as `[redacted]`. Review the names before you share it.

## Related

- [Health checks](/gateway/health)
- [Gateway CLI](/cli/gateway#gateway-diagnostics-export)
- [Gateway protocol](/gateway/protocol/rpc-methods#rpc-method-families)
- [Logging](/gateway/logging)
- [OpenTelemetry export](/gateway/opentelemetry) - separate flow for streaming diagnostics to a collector
- [Codex runtime behavior](/plugins/codex-harness/runtime-behavior) - runtime boundaries, permissions, and diagnostics for the Codex harness
- [Diagnostics flags](/diagnostics/flags) - the named flags that turn on extra logging for one subsystem without raising `logging.level` globally
