---
summary: "Check the health of the running Gateway with `openclaw health`"
read_when:
  - You want to quickly check the running Gateway's health
title: "Health"
---

# `openclaw health`

Show the health of the running Gateway, its channels, and its plugins.

```bash
openclaw health
openclaw health --verbose
openclaw health --json
```

## Options

| Flag             | Default | Description                                                                            |
| ---------------- | ------- | -------------------------------------------------------------------------------------- |
| `--json`         | `false` | Print JSON instead of text.                                                            |
| `--timeout <ms>` | `60000` | Connection timeout in milliseconds.                                                    |
| `--verbose`      | `false` | Check every channel account now and show all accounts, agents, and connection details. |
| `--debug`        | `false` | Same as `--verbose`.                                                                   |

## Behavior

Without `--verbose`, the command shows the latest completed check for the default
agent's accounts, not a new one.

- A stopped channel shows its startup error when there is one. A disabled account
  shows `disabled`.
- A channel shows `logged-out` when an enabled, configured account has logged out,
  even if the primary account is healthy.
- Text output lists up to 20 plugin problems.
- A **delivery queue warning** counts messages that could not be sent or processed.
  Its age is that of the oldest failure. To inspect or retry incoming messages, use
  [`openclaw channels dead-letters`](/cli/channels#inbound-dead-letters).
- **Delivery history** counts old failures that will not be retried. It is not a
  warning.
- If the config cannot be read, the command names the file and the error.

If the Gateway is still starting when the timeout ends, the command does not fail.
JSON then contains `{ "status": "starting", "startupPhase": "…" }`.

## JSON output

`--json` returns channels, per-account checks, plugins, event-loop health, delivery
queue warnings, and session stores for each agent.

| Field                            | Meaning                                                                                                        |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `ok`                             | The request succeeded. It does not mean that everything is healthy.                                            |
| `coreReady`                      | The Gateway is ready now.                                                                                      |
| `ts`                             | When the check ran. `0` means that the first check has not finished.                                           |
| `deliveryQueues.ingressPressure` | Channel accounts whose incoming messages may be held up. See [Gateway health](/gateway/health#queue-warnings). |

## Related

- [CLI reference](/cli)
- [`openclaw status`](/cli/status) — local diagnosis and channel checks without a full health snapshot
- [Gateway health](/gateway/health)
