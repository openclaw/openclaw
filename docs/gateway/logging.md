---
summary: "File logs, console output, CLI tailing, the Control UI Logs tab, WebSocket logs, and redaction"
read_when:
  - You need to find, read, or tail OpenClaw logs
  - You want to configure log levels, formats, or redaction
  - You are debugging CLI, Gateway, or model transport output
title: "Logging"
---

<a id="logging" />

The Gateway writes a log file and prints to the terminal. Read the file with `openclaw logs` or on the **Logs** tab of the Control UI.

## Where logs live

To see the path of the active log file, run `openclaw logs --limit 1 --plain`.

The Gateway starts a new file each day.

| Platform and profile       | Default path                                                   |
| -------------------------- | -------------------------------------------------------------- |
| Windows, default           | `~/.openclaw/tmp/openclaw/openclaw-YYYY-MM-DD.log`             |
| macOS/Linux, default       | `~/.openclaw/logs/openclaw-YYYY-MM-DD.log`                     |
| macOS/Linux, named profile | `~/.openclaw-<profile>/logs/openclaw-<profile>-YYYY-MM-DD.log` |

- `OPENCLAW_STATE_DIR` moves the logs together with the state.
- Log files are deleted after 24 hours.
- A file that reaches `logging.maxFileBytes` (default 100 MiB) is renamed, for example to `openclaw-YYYY-MM-DD.1.log`. OpenClaw keeps five of these.
- `logging.file` overrides the path. Give each Gateway its own.
- If `logs/` is not safe or writable, logs go to `tmp/openclaw-<uid>` in the state directory. If neither works, a warning names the directory to fix. Remove write access for others with `chmod go-w`, or set the sticky bit on a shared temp directory with `chmod +t`. Logging then continues without a restart.

If a log collector still reads `/tmp/openclaw/`, point it to the new path.

## Reading logs

### CLI: live tail (recommended)

```bash
openclaw logs --follow
openclaw --dev logs --follow
openclaw --profile work logs --follow
```

| Flag                | Default  | Behavior                                           |
| ------------------- | -------- | -------------------------------------------------- |
| `--follow`          | off      | Keep reading new lines; reconnects by itself       |
| `--limit <n>`       | `200`    | Max lines per fetch                                |
| `--max-bytes <n>`   | `250000` | Max bytes to read per fetch                        |
| `--interval <ms>`   | `1000`   | Poll interval while following                      |
| `--json`            | off      | Line-delimited JSON (one event per line)           |
| `--plain`           | off      | Force plain text in TTY sessions                   |
| `--no-color`        | —        | Disable ANSI colors                                |
| `--utc`             | off      | Render timestamps in UTC (local time is default)   |
| `--local-time`      | on       | Render timestamps in local time                    |
| `--url` / `--token` | —        | Gateway to read from. `--url` also needs `--token` |
| `--timeout <ms>`    | `30000`  | Gateway RPC timeout                                |

With `--json`, each line is an object with a `type`:

| `type`   | Content                                                           |
| -------- | ----------------------------------------------------------------- |
| `meta`   | Stream metadata (file, source, sourceKind, service, cursor, size) |
| `log`    | Parsed log entry                                                  |
| `notice` | Truncation or rotation hints                                      |
| `raw`    | Unparsed log line                                                 |
| `error`  | Gateway connection failures (written to stderr)                   |

If the local Gateway does not answer, the command reads the log file directly. On Linux, `--follow` can read the journal of the systemd service instead. With `--url` there is no such fallback.

`gateway url override requires explicit credentials` means that you used `--url` without credentials. Add `--token`.

One response has at most 5,000 lines and 1 MB.

### Control UI

The **Logs** tab shows the latest 2,000 lines of the same file. Filter and Export cover all of them, but the browser's own Find covers only the lines on screen. Turn on **Auto-follow** to keep up with new lines. See [Control UI](/web/control-ui).

### Channel-only logs

```bash
openclaw channels logs --channel whatsapp
```

`--channel` defaults to `all`. You can also use `--lines <n>` (default 200) and `--json`.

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
| `logging.maxFileBytes`   | positive integer   | 100 MiB                           | Rotate the active file before it exceeds this size                           |
| `logging.consoleLevel`   | level              | `info`                            | Console verbosity                                                            |
| `logging.consoleStyle`   | `pretty` \| `json` | `pretty` on a TTY, else `compact` | Console format; see [Console output](#console-output)                        |
| `logging.redactPatterns` | string array       | built-in list                     | Regexes that replace the default redaction list; see [Redaction](#redaction) |
| `logging.audit.*`        | object             | —                                 | Audit collection; see [Audit](/gateway/audit)                                |

Levels: `silent`, `fatal`, `error`, `warn`, `info`, `debug`, `trace`.

- For one run, use `openclaw --log-level debug gateway run` or `OPENCLAW_LOG_LEVEL=debug`. The flag wins. Both change the file and the console.
- `--verbose` changes only the console. To get more detail in the file, set `logging.level` to `debug` or `trace`.
- Changes to `logging.level`, `logging.file`, and `logging.maxFileBytes` apply without a restart.
- `TSLOG_SOURCE_MAPS=on` adds source file positions. It is off by default.

## Log formats

### File logs (JSONL)

Each line is one JSON object. It can have these fields:

| Field                                             | Meaning                                           |
| ------------------------------------------------- | ------------------------------------------------- |
| `hostname`                                        | Gateway host name                                 |
| `message`                                         | The message text                                  |
| `agent_id`                                        | Active agent ID                                   |
| `session_id`                                      | Active session ID or key                          |
| `channel`                                         | Active channel                                    |
| `traceId`, `spanId`, `parentSpanId`, `traceFlags` | Trace IDs, to match logs with OpenTelemetry spans |

Logs for Talk and realtime voice contain only events, sizes, and timing, never transcripts or audio.

When a Gateway relay Talk session fails, the Gateway logs one warning with the
provider ID, the phase (`connect` or `stream`), and the failure category:

- `realtime provider failed`: the provider reported the error or refused the
  connection. The line adds its error `type` and `code` when it sent them. For
  OpenAI, a value that OpenClaw does not know is logged as `unrecognized`, and a
  connection refused over HTTP as `code=http_<status>`, for example `http_403`.
- `realtime session failed`: the source is not known. The connection can have
  failed, or OpenClaw itself, for example when it could not steer its agent run.
  A provider plugin that does not mark its provider's errors also gets this line.

The error's message text is never logged; the client still receives the bounded
`realtime_unavailable` error.

### Console output

| `logging.consoleStyle` | Output                                         |
| ---------------------- | ---------------------------------------------- |
| `pretty`               | Colored text with timestamps                   |
| `json`                 | One JSON object per line, for log processors   |
| unset                  | `pretty` in a terminal, shorter text elsewhere |

- Each line starts with its subsystem, such as `[gateway]` or `[telegram]`.
- `warn`, `error`, and `fatal` lines end with extra details as `key=value`. The file always has the full record.
- `NO_COLOR` and `FORCE_COLOR` control the colors.
- WhatsApp message text is logged only at `debug`.

### Startup lines

At startup, the Gateway logs the default model and its settings:

```text
agent model: openai/gpt-6-astra (thinking=medium, fast=on)
```

`startup phase:` lines show how long each part of the startup took. Set `OPENCLAW_GATEWAY_STARTUP_TRACE=1` to see more, including each plugin.

## Gateway WebSocket logs

By default, `openclaw gateway` logs failed requests, parse errors, and requests that take at least one second. With `--verbose`, it logs all requests. Fast successful requests are logged at `debug`.

| Flag               | Behavior                                    |
| ------------------ | ------------------------------------------- |
| `--ws-log auto`    | Default. Same as `compact` when verbose     |
| `--ws-log compact` | Paired request/response output when verbose |
| `--ws-log full`    | Full per-frame output when verbose          |
| `--compact`        | Alias for `--ws-log compact`                |

```bash
openclaw gateway --verbose --ws-log full
```

Each new connection logs one `client connected` line with the client, role, version, address, and user. Many of these lines from one client mean that it reconnects too often. A polling script should keep one connection open.

## Model transport diagnostics

<a id="targeted-model-transport-diagnostics" />

When a model call fails, the log has a `Model request failed` line with the provider, model, status, and error code. The status tells you the cause, for example `404 model_not_found` for an unknown model or `401 invalid_api_key` for a bad key. The provider's own message is not logged.

If OpenClaw stopped the request, `abortReason` says why:

| `abortReason`                                        | Meaning                                        |
| ---------------------------------------------------- | ---------------------------------------------- |
| `first_event_timeout`, `idle_timeout`, `no_progress` | The provider did not answer or stopped sending |
| `request_deadline`, `session_watchdog`               | The request or session took too long           |
| `restart`                                            | The Gateway restarted                          |
| `superseded`                                         | A newer run replaced this one                  |
| `caller_abort`                                       | Someone cancelled it                           |

To see more about model calls only, set these variables when you start the Gateway:

```bash
OPENCLAW_DEBUG_MODEL_TRANSPORT=1 openclaw gateway
OPENCLAW_DEBUG_MODEL_PAYLOAD=tools OPENCLAW_DEBUG_SSE=events openclaw gateway
```

| Flag                                         | Effect                                                                                    |
| -------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `OPENCLAW_DEBUG_MODEL_TRANSPORT=1`           | Log each step of a request at `info`                                                      |
| `OPENCLAW_DEBUG_MODEL_PAYLOAD=summary`       | Add a short summary of the request                                                        |
| `OPENCLAW_DEBUG_MODEL_PAYLOAD=tools`         | Add the names of all tools sent to the model                                              |
| `OPENCLAW_DEBUG_MODEL_PAYLOAD=full-redacted` | Add the request as JSON. Secrets are removed, but **prompts and message text can remain** |
| `OPENCLAW_DEBUG_SSE=events`                  | Log when the reply starts and ends                                                        |
| `OPENCLAW_DEBUG_SSE=peek`                    | Also log the first five reply events, where supported                                     |
| `OPENCLAW_DEBUG_CODE_MODE=1`                 | Log Code Mode details and model calls at `info`                                           |

For an HTTP `400`, the log includes a redacted `providerError` when available.

To see why a reply failed after it had started, set `logging.level` to `debug` and keep `diagnostics.enabled` on. Debug logs can contain message content. Set the level back to `info` when you are done.

## Diagnosing slow replies

When a reply takes a long time to start, look for these lines:

```bash
openclaw logs --follow --plain | rg 'timings|agent turn milestone|liveness warning'
```

A warning appears when preparation takes 10 seconds, or 5 seconds in one stage. A `liveness warning` at the same time means that the whole Gateway was slow; see [CPU pressure and event-loop delay](/gateway/health#cpu-pressure-and-event-loop-delay). To log shorter delays, use [profiler flags](/diagnostics/flags#profiler-flags).

For local models, "Waiting for the local model to respond" means that the model server has not answered yet. `openclaw gateway stability` shows its `processing` and `wait~` times.

## Diagnostic log messages

These lines contain IDs, counts, and times, never message text. Most appear only when something takes longer than about one second.

| Message                                                                                                                               | Meaning                                                                                                                 |
| ------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `lane task error`                                                                                                                     | A run stopped. `staleReason`, `pendingTools`, or `operatorAuthorityReason` can say why.                                 |
| `reply watchdog:`                                                                                                                     | A stuck reply was stopped, or could not be stopped.                                                                     |
| `steering rejected; applying follow-up policy`, `chat steering rejected; falling back to follow-up dispatch`                          | Your message could not change the current run, so it was handled as a follow-up.                                        |
| `chat pending input aborted`                                                                                                          | A waiting message was cancelled before the agent used it.                                                               |
| `Chat input is being admitted`                                                                                                        | A message was refused because an earlier one was still being accepted. Send it again.                                   |
| `Model request failed`, `Assistant attempt failed`, `provider-error`                                                                  | A model call failed. See [Model transport diagnostics](#model-transport-diagnostics).                                   |
| `[anthropic] replayed thinking dropped: N block(s)`                                                                                   | Anthropic removed old thinking from the history.                                                                        |
| `[anthropic] server-side context edit: cleared N tool results`                                                                        | Anthropic removed old tool results. See [Session pruning](/concepts/session-pruning#direct-anthropic-api-key-requests). |
| `slow chat send`                                                                                                                      | A message took at least one second to be accepted or started.                                                           |
| `main-thread stall`                                                                                                                   | The Gateway was blocked. See [Main-thread stall logs](/gateway/health#main-thread-stall-logs).                          |
| `model catalog worker failed`                                                                                                         | Loading the model list ran out of memory, crashed, or timed out.                                                        |
| `slow SQLite ...`, `SQLite ... failed`, `slow agent database reservation`, `slow OpenClaw agent database open`, `state lease expired` | The database is slow or busy. Check the disk and free space.                                                            |
| `session lifecycle queue waiting`, `slow session ...`, `slow Codex catalog ...`, `slow workboard cards list`                          | Loading or changing sessions is slow.                                                                                   |
| `cron: slow list page`, `cron: slow list request`                                                                                     | Loading automation jobs is slow.                                                                                        |
| `slow Git content read`, `slow managed worktree removal`, `slow Git ref mutation`                                                     | Git work is slow.                                                                                                       |
| `plugins/cleanup`                                                                                                                     | A plugin failed to clean up after a session was reset or deleted.                                                       |

## Redaction

<Warning>
The log file itself is **not redacted**. Only its owner can read it (mode `0600`). Review it before you share it, or use `openclaw logs` or a [diagnostics export](/gateway/diagnostics).
</Warning>

OpenClaw redacts secrets when logs leave the file: in `openclaw logs`, the Control UI, the console, support exports, and OpenTelemetry. You cannot turn this off.

- The default patterns cover API keys, tokens, passwords in flags and JSON fields, authorization headers, PEM blocks, and payment card fields.
- `logging.redactPatterns` replaces these defaults. Use a regular expression, or `/pattern/flags` for your own flags. Some protections, such as authorization headers and AWS secret keys, always apply.
- Values of 18 characters or more keep their first 6 and last 4 characters. Shorter ones become `***`.
- An invalid pattern is skipped with a warning.

<Warning>
Session transcripts, tool arguments, and tool results are not redacted. If an agent reads a `.env` file, its content is in the session history and in the [agent database](/reference/database-schemas#database-layout). Protect the state directory, and review transcripts before you share them.
</Warning>

## Diagnostics and OpenTelemetry

OpenClaw also records diagnostic events for metrics and traces. They are on by default; turn them off with `diagnostics.enabled: false`.

- [OpenTelemetry export](/gateway/opentelemetry) sends metrics, traces, and logs to a collector. To send logs too, set `diagnostics.otel.logsExporter` to `otlp`, `stdout`, or `both`.
- [Prometheus metrics](/gateway/prometheus) can be scraped from the Gateway.
- [Diagnostics flags](/diagnostics/flags) add debug logs for one area, such as `telegram.*`. Set `diagnostics.flags` or `OPENCLAW_DIAGNOSTICS=...`.

## Troubleshooting

- **Gateway not reachable?** Run `openclaw doctor` first.
- **Logs empty?** Check that the Gateway is running, and check the path in `logging.file`.
- **Need more detail?** Set `logging.level` to `debug` or `trace` and retry.

## Related

- [`openclaw logs`](/cli/logs): tail Gateway logs over RPC from the CLI
- [OpenTelemetry export](/gateway/opentelemetry): OTLP/HTTP export, metric and span catalog, privacy model
- [Diagnostics flags](/diagnostics/flags): targeted debug-log flags
- [Diagnostics export](/gateway/diagnostics): support bundles
- [Configuration reference](/gateway/config-observability#diagnostics): full `diagnostics.*` field reference
- [macOS logging](/platforms/mac/logging): unified logging for the macOS app
