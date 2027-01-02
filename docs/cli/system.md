---
summary: "CLI reference for `openclaw system` (system events, heartbeat, presence)"
read_when:
  - You want to enqueue a system event without creating a cron job
  - You need the compatibility controls for migrated heartbeat jobs
  - You want to inspect system presence entries
title: "System"
---

# `openclaw system`

Send system events to an agent, control migrated heartbeat jobs, and view presence.
All commands need a running Gateway.

```bash
openclaw system event --text "Check for urgent follow-ups" --mode now
openclaw system event --text "Deploy finished" --session-key agent:ops:main --mode now
openclaw system heartbeat enable
openclaw system heartbeat last
openclaw system presence
```

All subcommands accept these flags:

| Flag                    | Default                       | Description                                                           |
| ----------------------- | ----------------------------- | --------------------------------------------------------------------- |
| `--url <url>`           | configured Gateway connection | Gateway WebSocket URL. `gateway.remote.url` applies in remote mode.   |
| `--port <port>`         | none                          | Local Gateway port.                                                   |
| `--token <token>`       | none                          | Gateway token (if required).                                          |
| `--password <password>` | none                          | Gateway password (if required).                                       |
| `--timeout <ms>`        | `30000`                       | RPC timeout in milliseconds.                                          |
| `--expect-final`        | off                           | Accepted, but has no effect here.                                     |
| `--json`                | off                           | JSON output for `system event`. The other commands always print JSON. |

## `system event`

| Flag                         | Description                                                                                                  |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `--text <text>`              | Event text. Required.                                                                                        |
| `--mode <mode>`              | `now`, or `next-heartbeat` (default).                                                                        |
| `--session-key <sessionKey>` | Target session, such as `agent:ops:main`. Default: the agent's main session. Subagent sessions are rejected. |

The command returns when the Gateway accepts the event. It does not wait for the
agent to finish. The agent can answer `NO_REPLY` when the event needs no reply.
Ordinary system events are not saved across Gateway restarts.

- **`--mode now`** runs the event after any work already in progress. Use this for
  most cases.
- **`--mode next-heartbeat`** holds the event until a scheduled automation of that
  session is due, then runs it as a separate turn with your permissions. The
  command fails if no suitable automation exists. With `--session-key`, the event
  runs immediately instead.

A held event can be lost or delayed:

- Disabling or removing the automation discards it.
- An automation whose runs fall outside its active hours can delay it.
- After a Gateway restart, or if your sign-in or permissions end, the Gateway can
  refuse the event. The conversation then shows a notice asking you to send it
  again.

To run work at a set time, create an [automation](/automation/cron-jobs) instead.

## `system heartbeat last|enable|disable`

- `last`: show the last heartbeat event.
- `enable` / `disable`: turn on or off the proactive jobs that setup or Doctor
  created from heartbeat settings.

`enable` and `disable` exit with code 1 and print a JSON error if the Gateway
rejects the change or doesn't confirm the requested state. If confirmation is
missing, some automations may already have changed. Run
`openclaw automations list --all --json` against the same Gateway and check
the affected automations' `enabled` values before retrying.

These commands do not affect other automations or recreate deleted jobs. If no
such job remains, use `openclaw automations`, or run Doctor to finish a pending
migration.

## `system presence`

List the presence entries the Gateway knows about, such as nodes and instances.

## Related

- [CLI reference](/cli)
