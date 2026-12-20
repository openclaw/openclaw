---
summary: "CLI reference for `openclaw system` (system events, heartbeat, presence)"
read_when:
  - You want to enqueue a system event without creating a cron job
  - You need the compatibility controls for migrated heartbeat jobs
  - You want to inspect system presence entries
title: "System"
---

# `openclaw system`

System-level helpers for the Gateway: enqueue system events, control migrated
monitor jobs through legacy interfaces, and view presence.

All `system` subcommands use Gateway RPC and accept the shared client flags:

| Flag                    | Default                              | Description                                                                                                                                                                                            |
| ----------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--url <url>`           | `gateway.remote.url` when configured | Gateway WebSocket URL.                                                                                                                                                                                 |
| `--port <port>`         | none                                 | Local Gateway port.                                                                                                                                                                                    |
| `--token <token>`       | none                                 | Gateway token (if required).                                                                                                                                                                           |
| `--password <password>` | none                                 | Gateway password (if required).                                                                                                                                                                        |
| `--timeout <ms>`        | `30000`                              | RPC timeout in milliseconds.                                                                                                                                                                           |
| `--expect-final`        | off                                  | Accepted as a shared client flag, but has no effect on system commands.                                                                                                                                |
| `--json`                | off                                  | Output JSON. `heartbeat last/enable/disable` and `system presence` always print the raw RPC JSON payload regardless of this flag; `system event` uses it to switch between JSON and a plain `ok` line. |

## Common commands

```bash
openclaw system event --text "Check for urgent follow-ups" --mode now
openclaw system event --text "Check for urgent follow-ups" --url ws://127.0.0.1:18789 --token "$OPENCLAW_GATEWAY_TOKEN"
openclaw system heartbeat enable
openclaw system heartbeat last
openclaw system presence
```

## `system event`

Use `--mode now` to submit a system event to ordinary session execution. It
targets the **main** session by default and waits behind existing work. The
legacy default mode, `next-heartbeat`, waits for a suitable scheduled
automation for that session. It reports an error if no eligible automation exists.
A run-once watcher that is already running cannot receive a new deferred event.
Another eligible reminder receives it instead, or the command reports the same
no-eligible-automation error.
Omit `--session-key` to queue a deferred event before the first main chat.
Accepting it creates the conversation. If an earlier webhook is waiting for its
reminder to open main after an upgrade, let that reminder run before retrying.
If the reminder cannot run, adjust its active hours or schedule. Disabling it discards the waiting notice.
When that automation is due, your event starts a separate turn with your
permissions. The scheduled automation keeps its own permissions and instructions.
A one-shot reminder can receive the event even if it must wait for its active
hours. If another reminder can run before that window opens, it can receive the
notice instead. When both one-shots must wait, the one whose window opens first
can receive the notice even if it was due later. A reminder with an empty window
(equal start and end) cannot. OpenClaw skips recurring reminders whose schedules
miss their active hours. When the schedule and active hours use different time
zones, OpenClaw checks up to 366 upcoming active windows for a scheduled run.
This can cover several years for monthly reminders. It accounts for seasonal
clock changes, scheduled seconds and the reminder’s stagger delay.
For interval reminders, OpenClaw checks both the original
schedule and the next run. It can still assign the event to a reminder if only
the original schedule fits. If a delay shifts every later run outside the
window, the event can wait indefinitely.
If a cron reminder’s next run is outside its active hours, another reminder can
receive the notice while the first one is still outside its active hours, even
if the first reminder skips several scheduled runs. This also works
when the schedule and active hours use different time zones.
An interval reminder also lets another reminder carry the notice before its next
active window opens, without predicting when the interval will next run.
If the Gateway restarts before that automation runs, the event stays with it
when the original sign-in can be recovered. If the sign-in was not saved,
including for events accepted before requester tracking, the Gateway refuses the
event. The original conversation shows a notice asking you to submit it again.
The same applies if your permissions or sign-in end before the event starts.
If you change a reminder’s schedule, its pending notice follows the rescheduled run, even if you switch between a repeating reminder and a one-shot.
Disabling or removing the job discards its pending notices.
It does not move to another reminder or to the next user message.
Use an explicit automation schedule when you need delayed work.

The command returns when the Gateway accepts the event, not when execution or
delivery finishes. `--expect-final` does not wait for an agent response.

Pass `--session-key` to target a specific session, for example to relay an
async-task completion back to the channel that started it. Prefer an
agent-qualified key. For example, if the `ops` agent is configured:

```bash
openclaw system event --text "Deploy finished" --session-key agent:ops:main --mode now
```

A targeted event stays with the selected session. Events assigned to another
session or a scheduled job stay with their own execution owner.

<Note>
**Timing exception with `--session-key`:** when `--session-key` is supplied,
`--mode next-heartbeat` collapses to an immediate targeted wake instead of
waiting for the next scheduled tick. Prefer `--mode now` to state that intent
explicitly. Create an automation when you want delayed delivery.
</Note>

Flags:

- `--text <text>`: required system event text.
- `--mode <mode>`: `now` or `next-heartbeat` (default).
- `--session-key <sessionKey>`: optional; target a specific agent session
  instead of the agent's main session. The Gateway rejects malformed
  agent-qualified keys, keys for unknown agents, targets that conflict with the
  caller's agent scope, and subagent sessions. Rejected targets do not fall back
  to the main session.

## `system heartbeat last|enable|disable`

- `last`: show the last compatibility heartbeat event.
- `enable`: enable the migrated/default proactive jobs recorded by setup or Doctor.
- `disable`: disable those jobs.

These compatibility controls do not affect unrelated automations and do not
recreate deleted jobs. If no converted/default job remains, use ordinary
`openclaw automations` commands or run Doctor to finish a pending migration.

## `system presence`

List the current system presence entries the Gateway knows about (nodes,
instances, and similar status lines).

## Notes

- Requires a running Gateway reachable by your current config (local or
  remote).
- Ordinary system events are not saved across restarts.
- Ctrl-C or SIGTERM cancels a pending `system presence` or `system heartbeat last`
  query without printing a late response. The CLI exits with status 130 or 143.
  System events and heartbeat changes already sent to the Gateway keep waiting
  for their acceptance receipt during cleanup.

## Related

- [CLI reference](/cli)
