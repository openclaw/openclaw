---
summary: "File logs, console output, CLI tailing, the Control UI Logs tab, WebSocket logs, and redaction"
read_when:
  - You need to find, read, or tail OpenClaw logs
  - You want to configure log levels, formats, or redaction
  - You are debugging CLI, Gateway, or model transport output
title: "Logging"
---

<a id="logging" />

OpenClaw has two log surfaces:

- **File logs**: JSON lines written by the Gateway.
- **Console output**: what you see in the terminal running the Gateway or CLI.

The Control UI **Logs** tab and `openclaw logs` tail the Gateway file log.

## Where logs live

The Gateway writes one rolling log file per day under the selected state
directory's `logs/` directory. The date uses the Gateway host's local timezone.

| Profile       | Default path                                                   |
| ------------- | -------------------------------------------------------------- |
| Default       | `~/.openclaw/logs/openclaw-YYYY-MM-DD.log`                     |
| Named profile | `~/.openclaw-<profile>/logs/openclaw-<profile>-YYYY-MM-DD.log` |

- The `--dev` shorthand writes `openclaw-dev-YYYY-MM-DD.log`.
- `OPENCLAW_STATE_DIR` relocates both state and default logs.
- The profile segment in the filename is lowercase letters, numbers, and dashes.
  Case, underscores, and literal dashes use a reversible dash escape, so distinct
  profiles never share a file. Very long values get a bounded hash suffix.
- When `logs/` is unsafe or unwritable (wrong owner, world-writable, a symlink),
  and always on Windows, OpenClaw uses `tmp/openclaw-<uid>` under the same state
  directory (`tmp/openclaw` without a numeric user ID). It never writes to another
  Gateway's logs.
- Dated log files are pruned after 24 hours.
- A file rotates when the next write would exceed `logging.maxFileBytes`
  (default 100 MB). OpenClaw keeps up to five numbered archives (`.1` through
  `.5`, such as `openclaw-YYYY-MM-DD.1.log`) and continues in a fresh active file.
- An explicit `logging.file` overrides all of these defaults. Distinct Gateways
  must use distinct `logging.file` paths.

After upgrading from the host-wide `/tmp/openclaw/` default, run `openclaw logs`
to discover the active path, and point external file collectors at the selected
state directory. Existing old files are not moved or imported. The macOS `scripts/clawlog.sh`
utility reads unified logs, not these JSONL files.

If a group- or world-writable ancestor without the sticky bit blocks both log
directories, the dropped-record warning names that ancestor. Remove group and
other write access (`chmod go-w`) for a private directory, or set the sticky bit
(`chmod +t`) for a shared temp directory. Writing resumes without a restart once
the path is repaired; records dropped during the failure are not replayed.

## Reading logs

### CLI: live tail (recommended)

```bash
openclaw logs --follow
openclaw --dev logs --follow
openclaw --profile work logs --follow
```

The root profile selector resolves the same profile-specific file the Gateway
uses, including for fallback file reads.

| Flag                | Default  | Behavior                                                                   |
| ------------------- | -------- | -------------------------------------------------------------------------- |
| `--follow`          | off      | Keep tailing; reconnects with backoff on disconnect                        |
| `--limit <n>`       | `200`    | Max lines per fetch                                                        |
| `--max-bytes <n>`   | `250000` | Max bytes to read per fetch                                                |
| `--interval <ms>`   | `1000`   | Poll interval while following                                              |
| `--json`            | off      | Line-delimited JSON (one event per line)                                   |
| `--plain`           | off      | Force plain text in TTY sessions                                           |
| `--no-color`        | —        | Disable ANSI colors                                                        |
| `--utc`             | off      | Render timestamps in UTC (local time is default)                           |
| `--local-time`      | off      | Accepted spelling for the local-time default; no other effect              |
| `--url` / `--token` | —        | Standard Gateway RPC flags                                                 |
| `--timeout <ms>`    | `30000`  | Gateway RPC timeout                                                        |
| `--expect-final`    | off      | Agent-backed RPC final-response wait flag (accepted via the shared client) |

TTY sessions get pretty, colorized, structured lines; non-TTY sessions get plain
text. With an explicit `--url`, the CLI does not apply config or environment
credentials: pass `--token`, or the call fails with
`gateway url override requires explicit credentials`.

In JSON mode, the CLI emits `type`-tagged objects:

| `type`   | Content                                                           |
| -------- | ----------------------------------------------------------------- |
| `meta`   | Stream metadata (file, source, sourceKind, service, cursor, size) |
| `log`    | Parsed log entry                                                  |
| `notice` | Truncation or rotation hints                                      |
| `raw`    | Unparsed log line                                                 |
| `error`  | Gateway connection failures (written to stderr)                   |

If the implicit local loopback Gateway asks for pairing, closes during connect,
or times out before `logs.tail` answers, `openclaw logs` reads the configured
file log instead. Explicit `--url` targets do not fall back. With `--follow`, on
Linux the CLI uses the active user-systemd Gateway journal when available, and
otherwise retries the live Gateway with backoff. If the Gateway is unreachable,
the CLI suggests `openclaw doctor`.

Each tail response is capped at 5,000 lines and 1 MB.

### Control UI

The Control UI **Logs** tab tails the same file through `logs.tail`. See
[Control UI](/web/control-ui) to open it.

- The tab retains the latest 2,000 lines. Filter and Export cover all retained
  lines; browser Find and text selection cover only the rendered window.
- Filter ignores case and matches composed and decomposed Unicode forms.
  Displayed and exported lines keep their original text.
- Scroll to the bottom, or focus the log stream and press End, to reach the
  newest line. Turn on Auto-follow to keep following new lines.
- If the active file disappears, the tab clears and follows the recreated file.
  Read errors, such as a log path that points to a directory, stay visible while
  the tab keeps the last good records as stale data.

### Channel-only logs

```bash
openclaw channels logs --channel whatsapp
```

`--channel` defaults to `all`; `--lines <n>` (default 200) and `--json` are also
available.

## Configuration

All logging configuration lives under `logging` in `~/.openclaw/openclaw.json`:

```json
{
  "logging": {
    "level": "info",
    "file": "/path/to/openclaw.log",
    "consoleLevel": "info",
    "consoleStyle": "pretty",
    "redactPatterns": ["sk-.*"]
  }
}
```

| Key                      | Type               | Default                           | Description                                                                  |
| ------------------------ | ------------------ | --------------------------------- | ---------------------------------------------------------------------------- |
| `logging.level`          | level              | `info`                            | File log (JSONL) level                                                       |
| `logging.file`           | string             | dated file under the state dir    | Fixed log file path                                                          |
| `logging.maxFileBytes`   | positive integer   | 100 MB                            | Rotate the active file before it exceeds this size                           |
| `logging.consoleLevel`   | level              | `info`                            | Console verbosity                                                            |
| `logging.consoleStyle`   | `pretty` \| `json` | `pretty` on a TTY, else `compact` | Console format; see [Console output](#console-output)                        |
| `logging.redactPatterns` | string array       | built-in list                     | Regexes that replace the default redaction list; see [Redaction](#redaction) |
| `logging.audit.*`        | object             | —                                 | Audit collection; see [Audit](/gateway/audit)                                |

Levels: `silent`, `fatal`, `error`, `warn`, `info`, `debug`, `trace`.

- `OPENCLAW_LOG_LEVEL` (for example `OPENCLAW_LOG_LEVEL=debug`) overrides both
  `logging.level` and `logging.consoleLevel` for one run.
- The global `--log-level <level>` option (for example
  `openclaw --log-level debug gateway run`) overrides the environment variable
  for that command.
- `--verbose` affects only console output and WebSocket log verbosity. It does
  not raise the file log level. To capture verbose-only detail in file logs, set
  `logging.level` to `debug` or `trace`.
- With config hot reload enabled, changes to `logging.level`, `logging.file`, and
  `logging.maxFileBytes` apply to the next record, including from long-lived
  channel loggers. Explicit logger-level overrides, such as Baileys verbosity,
  stay in effect.
- `TSLOG_SOURCE_MAPS=on` enables synchronous source-map lookups for call-site
  metadata. It is off by default.

Update and config previews, CLI argument errors, and Gateway startup refusals
print to the terminal without writing file logs.

## Log formats

### File logs (JSONL)

Each line is one JSON object. The CLI and Control UI parse these entries to
render time, level, subsystem, and message. Records also include these
top-level fields when available:

| Field                                             | Meaning                                          |
| ------------------------------------------------- | ------------------------------------------------ |
| `hostname`                                        | Gateway host name                                |
| `message`                                         | Flattened message text for full-text search      |
| `agent_id`                                        | Active agent ID                                  |
| `session_id`                                      | Active session ID or key                         |
| `channel`                                         | Active channel                                   |
| `traceId`, `spanId`, `parentSpanId`, `traceFlags` | Diagnostic trace context, for joining OTEL spans |

The original structured log arguments (numbered tslog keys) are preserved
alongside these fields.

Gateway HTTP requests and WebSocket frames open a request trace. Logs, agent
runs, and model calls inside that request inherit its `traceId`, so local logs,
diagnostic snapshots, OTEL spans, and trusted provider `traceparent` headers can
be joined without logging request or model content.

Subsystem records keep call-site metadata (`_meta.path`) only for `error` and
`fatal`, and for other non-`info` levels while diagnostics are enabled and a log
consumer such as [OTLP export](/gateway/opentelemetry/privacy-and-trace-context)
is subscribed.

Talk, realtime voice, and managed-room activity writes bounded lifecycle records
(event type, mode, transport, provider, size, and timing). Transcript text,
audio payloads, turn IDs, call IDs, and provider item IDs are never logged.
These records also flow to OTEL log export when enabled; set
`diagnostics.otel.logsExporter` to `otlp`, `stdout`, or `both`.

When a realtime provider fails a Gateway relay Talk session, the Gateway logs
one warning with the provider ID, the phase (`connect` or `stream`), the failure
category, and the provider's own error `type` and `code` when it supplies them.
For OpenAI, a `type` or `code` that OpenClaw does not know is logged as
`unrecognized`. The provider's message text is never logged; the client still
receives the bounded `realtime_unavailable` error.

### Console output

The console formatter is TTY-aware:

- **Subsystem prefixes** on every line (for example `[gateway]`, `[canvas]`,
  `[tailscale]`). A leading `gateway/`, `channels/`, or `providers/` segment is
  dropped, then at most the last two segments remain (`channels/turn/execution`
  shows as `turn/execution`). Known channel subsystems (`telegram`, `whatsapp`,
  `slack`, and others) collapse to the channel name.
- **Colors**: stable per-subsystem colors plus level coloring, when output is a
  TTY or the environment looks like a rich terminal (`TERM`, `COLORTERM`,
  `TERM_PROGRAM`). `NO_COLOR` and `FORCE_COLOR` are respected.
- **Structured fields** on `warn`, `error`, and `fatal` lines are appended as one
  compact `key=value ...` tail (nested values as JSON, capped at 2 KiB), so
  plain-text sinks such as journald keep the diagnostics. Fields are redacted
  before flattening. `info` and lower lines stay message-only; the file log
  always has the full record.
- **`logRaw()`** prints QR and UX output without prefix or formatting.
- **WhatsApp message bodies** log at `debug` (use `--verbose` to see them).

`logging.consoleStyle` accepts:

- `pretty`: human-friendly, colored, with timestamps.
- `json`: one JSON object per line, for log processors.

When unset, output off a TTY uses an automatic `compact` style (tighter output).
`compact` is not a settable value; `openclaw doctor --fix` maps a stored
`consoleStyle: "compact"` to `"pretty"`.

The CLI captures `console.log`, `info`, `warn`, `error`, `debug`, and `trace`,
writes them to file logs, and still prints to stdout and stderr.
`console.trace()` keeps its redacted stack in every console style; file capture
records it once at `trace` level.

### Startup lines

At startup, the Gateway logs the resolved default agent model and new-session
mode defaults:

```text
agent model: openai/gpt-6-astra (thinking=medium, fast=on)
```

`thinking` comes from the default agent, model params, or the global agent
default (`medium` when unset). `fast` comes from the default agent or the model's
`fastMode` params.

`startup phase:` lines report elapsed time per startup phase, plus `rssMb` and
`heapUsedMb` when each phase finishes. Plugin loads taking at least 250 ms log a
detail line. Set `OPENCLAW_GATEWAY_STARTUP_TRACE=1` for the complete breakdown,
including faster plugin loads and per-plugin import and registration timings.
Startup notices for `OPENCLAW_RAW_STREAM` and `OPENCLAW_RAW_STREAM_PATH` name
the configured flags without printing their values.

## Gateway WebSocket logs

`openclaw gateway` logs WebSocket RPC traffic in two modes:

- **Normal mode**: failed RPC results (`ok=false`), slow calls (at least 1,000
  ms), and parse errors. Faster successful responses log at `debug`; set
  `logging.level: "debug"` to keep them in file logs, or
  `logging.consoleLevel: "debug"` to print them.
- **Verbose mode (`--verbose`)**: all request and response traffic.

| Flag               | Behavior                                                    |
| ------------------ | ----------------------------------------------------------- |
| `--ws-log auto`    | Default. Optimized normal mode; compact output when verbose |
| `--ws-log compact` | Paired request/response output when verbose                 |
| `--ws-log full`    | Full per-frame output when verbose                          |
| `--compact`        | Alias for `--ws-log compact`                                |

```bash
# optimized (connections, errors, and slow responses)
openclaw gateway

# show all WS traffic (paired)
openclaw gateway --verbose --ws-log compact

# show all WS traffic (full meta)
openclaw gateway --verbose --ws-log full
```

Normal logging emits one `client connected` record per admitted operator or node
connection, with connection ID, client ID and display name, mode, role, auth
method, version, platform, build, remote address, and authenticated user.
Client metadata is caller-declared. Compare these records with the `connect` RPC
counter when investigating connection churn; the counter also includes failed
handshakes. External pollers should reuse one authenticated connection;
Gateway-hosted plugins should use `api.runtime.gateway.request` or
`api.runtime.nodes` (see [Gateway and node runtime](/plugins/sdk-runtime/gateway-and-nodes)).

## Model transport diagnostics

<a id="targeted-model-transport-diagnostics" />

Model transport failures log `Model request failed` at warning level with the
provider, model, error name, status, code, type, cause, and request and response
IDs. Provider error messages and response bodies are not logged. Use status,
`code`, and `type` to tell an unknown model (for example `404 model_not_found`)
from a bad key (`401 invalid_api_key`). Embedded attempts also log
`Assistant attempt failed` before choosing recovery.

When the request was aborted, `abortReason` uses a fixed label: `idle_timeout`,
`no_progress`, `first_event_timeout`, `request_deadline`, `session_watchdog`,
`restart`, `superseded`, or `caller_abort`.

To debug provider calls, use targeted environment flags instead of raising all
logs to `debug`:

```bash
OPENCLAW_DEBUG_MODEL_TRANSPORT=1 openclaw gateway
OPENCLAW_DEBUG_MODEL_PAYLOAD=tools OPENCLAW_DEBUG_SSE=events openclaw gateway
```

| Flag                                         | Effect                                                                                                                    |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `OPENCLAW_DEBUG_MODEL_TRANSPORT=1`           | Log request start, fetch response, SDK headers, first event, stream completion, and transport errors at `info`            |
| `OPENCLAW_DEBUG_MODEL_PAYLOAD=summary`       | Add a bounded request payload summary                                                                                     |
| `OPENCLAW_DEBUG_MODEL_PAYLOAD=tools`         | Add all model-facing tool names to the summary                                                                            |
| `OPENCLAW_DEBUG_MODEL_PAYLOAD=full-redacted` | Add a redacted, capped JSON payload snapshot. Secrets are redacted, but prompts and message text may remain               |
| `OPENCLAW_DEBUG_SSE=events`                  | Log first-event and stream-completion timing                                                                              |
| `OPENCLAW_DEBUG_SSE=peek`                    | Also log the first five redacted SSE payloads, capped per event, where supported. Responses transports stay metadata-only |
| `OPENCLAW_DEBUG_CODE_MODE=1`                 | Log code-mode model-surface diagnostics; also promotes general model-transport diagnostics to `info`                      |

These flags log through normal logging, so `openclaw logs --follow` and the
Control UI show them. Without them, `[model-fetch]` start and success metadata
logs at `debug`; non-2xx responses log at `info` and transport failures as
warnings. HTTP `400` records include a bounded, redacted `providerError` when
available, to separate request validation failures from upstream credit
failures.

To capture the free-form cause of a reply that failed after partial output,
enable `diagnostics.enabled` and set the effective file `logging.level` to
`debug` or `trace`. `logging.consoleLevel` or `--verbose` alone do not enable it.
Debug causes can contain provider or user content: treat debug logs and
telemetry as sensitive, and return to `info` after diagnosis.

## Diagnosing slow replies

To inspect a reply that spends a long time preparing:

```bash
openclaw logs --follow --plain | rg 'timings|agent turn milestone|liveness warning'
```

Preparation milestones warn at 10 seconds elapsed or 5 seconds in one stage.
`slow chat send` reports sends whose acknowledgement or startup takes at least
one second. A simultaneous `liveness warning` with high event-loop delay can
explain delays across several sessions. [Profiler flags](/diagnostics/flags#profiler-flags)
lower these thresholds for shorter delays. See
[CPU pressure and event-loop delay](/gateway/health#cpu-pressure-and-event-loop-delay)
for `main-thread stall` reports.

Local llama.cpp and native Ollama requests show "Waiting for the local model to
respond" after one second without a response event. Cancelling during that wait
adds "Cancellation requested; the local model may still be finishing." Completed
calls report `providerProcessingMs` and `providerWaitEstimateMs`, which
`openclaw gateway stability` shows as `processing` and `wait~`.

## Diagnostic log messages

These records contain IDs, counts, fixed labels, and timings, never message
text, prompts, or tool content. Many timing records require diagnostics (on by
default) and emit only above a threshold, usually one second, so a missing record
does not prove there was no delay. Field definitions live in the
[logging diagnostic record reference](https://github.com/openclaw/openclaw/blob/main/contributing/gateway/logging.md).

| Message                                                                                                                                     | Meaning                                                                                                                         |
| ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `lane task error`                                                                                                                           | A run stopped; includes `staleReason`, `pendingTools`, or `operatorAuthorityReason` when relevant                               |
| `reply watchdog:`                                                                                                                           | The reply watchdog requested a stop, cleanup expired, or a stop hung                                                            |
| `steering rejected; applying follow-up policy`                                                                                              | Steering fell back to the channel's follow-up policy                                                                            |
| `chat steering rejected; falling back to follow-up dispatch`                                                                                | Retained reply-delivery state prevented steering                                                                                |
| `chat pending input aborted`                                                                                                                | An accepted input was cancelled or interrupted before use                                                                       |
| `Chat input is being admitted`                                                                                                              | A `chat.send` was refused while earlier input was still being admitted                                                          |
| `Model request failed`, `Assistant attempt failed`, `provider-error`                                                                        | Provider call failures (see [Model transport diagnostics](#model-transport-diagnostics))                                        |
| `[anthropic] replayed thinking dropped: N block(s)`                                                                                         | Anthropic dropped invalidated thinking from replay                                                                              |
| `[anthropic] server-side context edit: cleared N tool results`                                                                              | Anthropic cleared tool results server-side (see [Session pruning](/concepts/session-pruning#direct-anthropic-api-key-requests)) |
| `slow chat send`                                                                                                                            | Send acknowledgement or startup took at least one second                                                                        |
| `main-thread stall`, `main-thread stall profile`, `main-thread stall in progress`                                                           | The Gateway event loop was blocked                                                                                              |
| `model catalog worker failed`                                                                                                               | A model-catalog worker ran out of memory, exited, or timed out                                                                  |
| `slow OpenClaw agent database open`                                                                                                         | Opening an agent database took at least one second                                                                              |
| `slow SQLite reclamation Worker operation`, `SQLite reclamation Worker failed`                                                              | Slow or failed SQLite reclamation or cold-storage work                                                                          |
| `state lease expired`                                                                                                                       | A state lease expired before renewal                                                                                            |
| `slow SQLite transaction hold`, `slow SQLite transaction step`, `SQLite transaction lock wait failed`                                       | Slow or contended SQLite transactions                                                                                           |
| `slow SQLite session write`, `SQLite session write failed`, `slow agent database reservation`                                               | Slow or failed session database writes                                                                                          |
| `session lifecycle queue waiting`, `slow session lifecycle operation`                                                                       | Session lifecycle queue waits and slow mutations                                                                                |
| `slow session catalog provider list`, `slow Codex catalog list phases`, `slow Codex catalog page producer`, `slow Codex catalog cache wait` | Slow session catalog providers                                                                                                  |
| `slow session list`, `slow session messages subscribe`, `slow workboard cards list`                                                         | Slow session and Workboard RPCs                                                                                                 |
| `cron: slow list page`, `cron: slow list request`                                                                                           | Slow cron listing                                                                                                               |
| `slow Git content read`, `slow managed worktree removal`, `slow Git ref mutation`                                                           | Slow Git and worktree operations                                                                                                |
| `plugins/cleanup`                                                                                                                           | A plugin cleanup hook failed during session reset or deletion                                                                   |

## Redaction

File logs store raw records under the Gateway account with owner-only (`0600`)
permissions. Redaction runs when logs leave that file: `logs.tail` (CLI and
Control UI), console output, diagnostic and support bundles, and remote or OTLP
export. Direct file reads are raw: protect log files like the state databases
and review them before sharing.

- Egress log and diagnostic redaction is always enabled.
- `logging.redactPatterns` replaces the default regex list. Use raw regex
  strings (auto `gi`) or `/pattern/flags` for custom flags.
- Built-in protections for form bodies, structured authorization headers, and
  bare AWS secret access keys always apply. Text and JSON console output also
  keep masking for credential headers, URL credentials, token flags, and Telegram
  bot tokens.
- Defaults cover common key assignments, CLI flags, JSON fields, bearer headers,
  PEM blocks, popular vendor token prefixes, and payment credential field names
  (card number, CVC/CVV, shared payment token, payment credential).
- Matches keep the first 6 and last 4 characters (values of 18 characters or
  more). Shorter values become `***`.
- JSON console output and log tails stay valid JSON. Structured credential fields
  are fully masked; matched numbers, booleans, and null become `"***"`.
- Malformed or rejected patterns are skipped with one warning per process;
  valid patterns and the default protections still apply. Fix the entry in
  `logging.redactPatterns`.

Tool arguments, tool results, and session transcripts are not secret-masked.
This includes model context, tool events in the Control UI, session history and
search, source-code output, and reads of `.env` files. Active transcripts live in
the [per-agent SQLite database](/reference/database-schemas#database-layout) and
can contain credentials; protect the state directory and review transcripts
before sharing them. Already-masked historical content cannot be reconstructed.
Config snapshots, audit output, and credential-bearing URLs
and command-line options keep their masking.

Gateway agent replies, including nested-agent replies, are not echoed to service
logs; interactive `openclaw agent` commands still print replies to stdout.

## Diagnostics and OpenTelemetry

Diagnostics are structured events for model runs and message flow (webhooks,
queueing, session state). They feed metrics, traces, and exporters rather than
replacing logs. Events are emitted in-process by default; set
`diagnostics.enabled: false` to turn them off.

- **[OpenTelemetry export](/gateway/opentelemetry)**: send metrics, traces, and
  logs over OTLP/HTTP to any compatible collector or backend.
- **[Diagnostics flags](/diagnostics/flags)**: targeted debug-log flags that
  write extra logs to `logging.file` without raising `logging.level`. Flags are
  case-insensitive and support wildcards (`telegram.*`, `*`). Configure them under
  `diagnostics.flags` or with `OPENCLAW_DIAGNOSTICS=...`.
- **[Prometheus metrics](/gateway/prometheus)** count egress outcomes, catalog
  preparations, and model calls independently of log levels.

## Troubleshooting

- **Gateway not reachable?** Run `openclaw doctor` first.
- **Logs empty?** Check that the Gateway is running and writing to the path in
  `logging.file`, or run `openclaw logs` to find the active path.
- **Need more detail?** Set `logging.level` to `debug` or `trace` and retry.

## Related

- [`openclaw logs`](/cli/logs): tail Gateway logs over RPC from the CLI
- [OpenTelemetry export](/gateway/opentelemetry): OTLP/HTTP export, metric and span catalog, privacy model
- [Diagnostics flags](/diagnostics/flags): targeted debug-log flags
- [Diagnostics export](/gateway/diagnostics): support bundles
- [Configuration reference](/gateway/config-observability#diagnostics): full `diagnostics.*` field reference
- [macOS logging](/platforms/mac/logging): unified logging for the macOS app
