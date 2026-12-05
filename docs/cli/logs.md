---
summary: "CLI reference for `openclaw logs` (tail gateway logs via RPC)"
read_when:
  - You need to tail Gateway logs remotely (without SSH)
  - You want JSON log lines for tooling
title: "Logs"
---

# `openclaw logs`

Tail Gateway file logs over RPC. Works in remote mode.

## Options

- `--limit <n>`: max log lines to return (default `200`)
- `--max-bytes <n>`: max bytes to read from the log file (default `250000`)
- `--follow`: follow the log stream
- `--interval <ms>`: polling interval while following (default `1000`)
- `--json`: emit line-delimited JSON events
- `--plain`: plain text output without styled formatting
- `--no-color`: disable ANSI colors
- `--local-time`: render timestamps in your local timezone (default)
- `--utc`: render timestamps in UTC

`--local-time` and `--utc` are mutually exclusive. Passing both fails before a log
query; omitting both keeps local timestamps.

`--limit`, `--max-bytes`, and `--interval` require positive integers. Invalid
values exit with status `1` and name the option and accepted values on stderr,
without requiring debug mode. The CLI caps larger requests at 5,000 lines and
1,000,000 bytes per request.

Polling intervals larger than 2,147,000,000 ms are capped at that value to avoid timer overflow.

## Shared Gateway RPC options

- `--url <url>`: Gateway WebSocket URL
- `--port <port>`: select a local Gateway port, overriding the configured remote URL and `OPENCLAW_GATEWAY_URL`; cannot be combined with `--url`
- `--token <token>`: Gateway token
- `--password <password>`: Gateway password
- `--timeout <ms>`: timeout in ms (default `30000`)
- `--expect-final`: wait for a final response when the Gateway call is agent-backed

Passing `--url` skips auto-applied config credentials; include `--token` or `--password` explicitly if the target Gateway requires auth.

`--port` requires an integer from `1` to `65535`; empty or whitespace-only values are invalid. Omit the option to use the configured or environment target.

## Examples

```bash
openclaw logs
openclaw logs --follow
openclaw --dev logs --follow
openclaw --profile work logs --follow
openclaw logs --follow --interval 2000
openclaw logs --limit 500 --max-bytes 500000
openclaw logs --json
openclaw logs --plain
openclaw logs --no-color
openclaw logs --utc
openclaw logs --follow --local-time
openclaw logs --port 19083 --json
openclaw logs --url ws://127.0.0.1:18789 --token "$OPENCLAW_GATEWAY_TOKEN"
openclaw logs --url ws://127.0.0.1:18789 --password "$OPENCLAW_GATEWAY_PASSWORD"
```

In text output (default and `--plain`), terminal control characters inside log text, such as ANSI escape sequences, are removed, and embedded line breaks and tabs print as `\n`, `\r`, and `\t` so one record stays on one line. `--json` output is unchanged.

The command discovers the active file through the Gateway; local recovery uses
the same log-path resolver. Default files live under the selected state
directory's `logs/` directory, so `OPENCLAW_STATE_DIR` also isolates logs.
See [log locations and upgrade guidance](/logging#where-logs-live).
The selected root profile matches the Gateway's rolling file: the default
profile uses `openclaw-YYYY-MM-DD.log`, while named profiles use
`openclaw-<profile>-YYYY-MM-DD.log` (for example,
`openclaw-dev-YYYY-MM-DD.log`).

## JSON events

`--json` writes a stream of JSON objects, one per line. Read the `type` field
before interpreting each record:

| `type`   | Meaning on stdout                                                                                                                           |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `meta`   | Log-source metadata, emitted initially and when the source changes. Fields such as `file`, `sourceKind`, and `cursor` depend on the source. |
| `log`    | A parsed log record with `message` and `raw`. Optional fields include `time`, `level`, `subsystem`, `module`, and `plugin`.                 |
| `raw`    | A line that could not be parsed as a JSON object, preserved in `raw`.                                                                       |
| `notice` | A tail warning, such as truncation or a cursor reset; its text is in `message`.                                                             |

For example, with `jq` installed, keep both parsed and unparsed log records while
excluding metadata and tail notices:

```bash
openclaw logs --json | jq -c 'select(.type == "log" or .type == "raw")'
```

Connection and reconnection notices go to stderr, as do terminal log-fetch
errors. Keep stderr separate from stdout when consuming the event stream.
Argument-validation failures use a different JSON envelope; see below.

## Fallback and recovery behavior

- If local configuration cannot be read or parsed, `openclaw logs` reads local file logs and warns with `openclaw doctor --fix` guidance. This recovery also works with `--follow`; explicit URL targets retain their authentication requirements.
- If the implicit local loopback Gateway asks for pairing, closes during connect, or times out before `logs.tail` answers, `openclaw logs` falls back to the configured Gateway file log automatically. Explicit `--url` targets never use this fallback.
- `--follow` does not fall back to that configured file after an implicit local Gateway RPC failure — a stale side-by-side file could mislead a live tail. On Linux it instead uses the active user-systemd Gateway journal by PID when available (prints the selected source); otherwise it keeps retrying the live Gateway.
- During `--follow`, transient disconnects (WebSocket close, timeout, connection drop) trigger automatic reconnection with exponential backoff: up to 8 retries, capped at 30s between attempts. A warning prints to stderr on each retry, and a `[logs] gateway reconnected` notice prints once a poll succeeds. In `--json` mode both are emitted as `{"type":"notice"}` records on stderr. Authentication and invalid target errors still exit immediately.
- In `--follow --json` mode, log-source transitions are emitted as `{"type":"meta"}` records. Track cursors per `sourceKind`: a stream can move from Gateway file output (`sourceKind: "file"`) to local journal fallback (`sourceKind: "journal"`, `localFallback: true`, with `service.pid`/`service.unit`) and back to Gateway file output after recovery. Do not assume one stable source or cursor for the whole session, and tolerate overlapping lines when recovery replays the Gateway file cursor.
- When the Gateway reports a different log file path, `--follow` rereads the new file without the old byte cursor before printing its lines. The new tail still respects `--limit` and `--max-bytes`.

In `--json` mode, invalid `--port`, `--limit`, `--interval`, or `--max-bytes` values and conflicting `--url`/`--port` options produce the standard CLI failure envelope on stdout: `{"ok":false,"error":{"type":"cli_error","message":"..."}}`. Terminal log-fetch failures instead emit `{"type":"error",...}` on stderr. Both exit with status `1`.

In text mode, terminal log-fetch failures print the redacted error reason, selected Gateway connection details, and a doctor hint on stderr. A received RPC rejection is shown as the error, rather than reported as a Gateway reachability failure.

In JSON mode, terminal log-fetch errors use the same redacted failure reason for `message` and `error`, including RPC rejections, timeouts, disconnects, and invalid response payloads. The record retains connection `details` and a doctor `hint` on stderr; the command still exits with status `1`.

## Related

- [Logging overview](/logging)
- [Gateway CLI](/cli/gateway)
- [CLI reference](/cli)
- [Gateway logging](/gateway/logging)
