---
summary: "Read and follow Gateway logs with `openclaw logs`"
read_when:
  - You need to tail Gateway logs remotely (without SSH)
  - You want JSON log lines for tooling
title: "Logs"
---

# `openclaw logs`

Read the Gateway log file through the Gateway, on this computer or a remote one.

```bash
openclaw logs
openclaw logs --follow
openclaw --profile work logs --follow
openclaw logs --limit 500 --max-bytes 500000
openclaw logs --url wss://gateway-host:18789 --token "$OPENCLAW_GATEWAY_TOKEN"
```

## Options

| Flag              | Default  | Description                                                |
| ----------------- | -------- | ---------------------------------------------------------- |
| `--follow`        | off      | Keep printing new lines.                                   |
| `--limit <n>`     | `200`    | Maximum lines, up to 5,000.                                |
| `--max-bytes <n>` | `250000` | Maximum bytes to read, up to 1,000,000.                    |
| `--interval <ms>` | `1000`   | How often to check while following.                        |
| `--json`          | off      | Print one JSON event per line.                             |
| `--plain`         | off      | Print plain text without styling.                          |
| `--no-color`      | off      | Disable colors.                                            |
| `--local-time`    | on       | Show times in your timezone.                               |
| `--utc`           | off      | Show times in UTC. Cannot be combined with `--local-time`. |

## Shared Gateway RPC options

| Flag                    | Default | Description                                                                                                       |
| ----------------------- | ------- | ----------------------------------------------------------------------------------------------------------------- |
| `--url <url>`           | config  | Gateway WebSocket URL. Pass `--token` or `--password` with it; credentials from the config are not used.          |
| `--port <port>`         | config  | Local Gateway on this port. Overrides the remote URL and `OPENCLAW_GATEWAY_URL`. Cannot be combined with `--url`. |
| `--token <token>`       | config  | Gateway token.                                                                                                    |
| `--password <password>` | config  | Gateway password.                                                                                                 |
| `--timeout <ms>`        | `30000` | Request timeout.                                                                                                  |
| `--expect-final`        | off     | Wait for a final response from an agent-backed call.                                                              |

## When the Gateway is not available

- Without `--follow`, the command reads the local log file when the local Gateway
  does not answer. It never does this with `--url`.
- With `--follow`, it reconnects up to 8 times after a dropped connection and prints
  `[logs] gateway reconnected` when it succeeds. On Linux it can switch to the
  systemd journal of the Gateway, and prints the source it uses.
- If your config cannot be read, `openclaw logs` suggests `openclaw doctor --fix`.
  With `--port` and `--token` or `--password`, with `--url`, or with
  `OPENCLAW_GATEWAY_URL`, it still attempts that Gateway over RPC. For other
  local targets, it reads the local log file immediately.

Log files are in `logs/` in the state directory: `openclaw-YYYY-MM-DD.log`, or
`openclaw-<profile>-YYYY-MM-DD.log` for a named profile. See
[Where logs live](/gateway/logging#where-logs-live).

## When credentials are missing

If the Gateway created a temporary token at startup, `openclaw health` can work
while `openclaw logs` reports `requires credentials before opening a websocket`.
For the default local connection, `logs` doesn't use the CLI's device pairing.
Supply a configured token or password with the options above to read logs through
the Gateway.

During config recovery, read the foreground Gateway's console output or open the
path shown in its `log file:` startup line. See
[Where logs live](/gateway/logging#where-logs-live) for default paths.
The automatic local-file fallback doesn't handle this missing-credentials error.

## JSON output

`--json` prints one JSON object per line on stdout. Check `type` first:

- `log`: a parsed record with `message` and `raw`, plus optional `time`, `level`,
  `subsystem`, `module`, and `plugin`.
- `raw`: a line that was not a JSON object, kept in `raw`.
- `meta`: the log source, sent first and whenever it changes.
- `notice`: a tail warning such as truncation or a cursor reset, in `message`.

To keep only log lines: `openclaw logs --json | jq -c 'select(.type == "log" or .type == "raw")'`.

With `--follow --json`:

- `{"type":"notice"}` on stderr reports retries and reconnects.
- `{"type":"meta"}` reports a change of log source. `sourceKind` is `"file"` or
  `"journal"`. The journal also has `localFallback: true`, `service.pid`, and
  `service.unit`.
- Keep a separate cursor for each `sourceKind`. Lines can repeat after a switch.

If the logs cannot be read, stderr gets `{"type":"error",...}` with `message`,
`error`, `details`, and `hint`. An invalid option prints the
[standard failure envelope](/cli#json-failures) on stdout. Both exit with status `1`.

## Related

- [Logging](/gateway/logging)
- [Gateway CLI](/cli/gateway)
- [CLI reference](/cli)
