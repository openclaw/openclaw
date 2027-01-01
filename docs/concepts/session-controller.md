---
doc-schema-version: 1
summary: "What Stop, reset, delete, and compact do to active turns, waiting messages, and subagents"
read_when:
  - You want to know what Stop, reset, delete, or compact affects
  - A session is blocked after a stop
title: "Session controller"
---

The session controller decides which turn runs next in a session. A session runs one
turn at a time. When something stops or changes the session, the next turn waits
until the previous one has finished its writes.

This page explains what each action does to work in progress. For queue modes and
limits, see [Command queue](/concepts/queue). Plugin authors who run a harness should
read [Harness attempt runtime](/plugins/sdk-agent-harness/attempt-runtime).

<a id="queue-policy" />

## Queue modes and the next turn

| Mode        | Effect on the active turn and waiting messages                                           |
| ----------- | ---------------------------------------------------------------------------------------- |
| `steer`     | Adds the message to the active turn, or queues it when the turn cannot take it.          |
| `followup`  | Runs waiting messages later, in order.                                                   |
| `collect`   | Combines compatible waiting messages after the debounce window.                          |
| `interrupt` | Cancels the active turn and runs this message next. Older waiting messages run after it. |

A heartbeat is skipped while other work is active in the session.

## Stop semantics

| What you use                                    | Active run                            | Waiting messages                                                                | Subagents                                |
| ----------------------------------------------- | ------------------------------------- | ------------------------------------------------------------------------------- | ---------------------------------------- |
| `/stop` in a channel                            | Stops                                 | All canceled                                                                    | Stopped                                  |
| `chat.abort` without a run ID, or `/acp cancel` | Stops                                 | All canceled                                                                    | Children of the stopped runs are stopped |
| `sessions.abort` with only a session key        | Stops                                 | Kept, unless you pass `clearQueued: true`. Held if you pass `pauseQueued: true` | All stopped                              |
| Abort with one run ID                           | Stops only if that run is active      | Only that message is canceled, if it is queued                                  | That turn's subagents are stopped        |
| Canceling a Talk voice session                  | Stops                                 | Kept                                                                            | That turn's subagents are stopped        |
| `/queue interrupt`                              | Stops                                 | Kept                                                                            | Kept                                     |
| Gateway restart                                 | Stops, then resumes after the restart | Kept                                                                            | Stopped; they resume on their own        |
| Losing operator access                          | Stops                                 | That operator's waiting messages are canceled                                   | Kept                                     |

- The first five actions run the `command:stop` hook once.
- Stopping subagents affects background subagents only. A child session that you opened as its own chat keeps running until you stop it there.
- Messages that you send after a stop are kept and run later.
- `pauseQueued: true` holds the messages that were waiting at the time of the stop, also after a restart. Newer messages still run. If you also pass a `runId`, this applies only while that run is active. An admin holds every waiting message. Anyone else holds only their own, and other people's messages still run. Someone connected without a user profile can't hold anything while another person's message is waiting. The response then has `queuePaused: false`. Stopping a subagent that hasn't started yet still cancels its waiting messages. The session row shows the time of the latest pause as `queuePausedAt`. To run all held messages in order, call `sessions.patch` with `queuePausedAt: null`.
- To change the order of waiting messages, call `sessions.patch` with `queueOrder`, a list of their run IDs. They run first, in that order. Messages you leave out follow in their current order. The order also applies after a restart.
- To edit a waiting message, call `chat.send` with the new text, a new `idempotencyKey`, `queueMode: "followup"` and `replacesQueued` set to the run ID of the original. The new message takes over its place and its pause. Only one of the two ever runs, also after a restart. If the original has already started or was removed, the request fails with `details.reason: "queued-message-gone"` and nothing is sent. Only the person who sent the original can edit it. Needs the `chat.send.replacesQueued` [capability](/gateway/protocol/handshake)
- After a restart, while the Gateway is still waiting to check access for an interrupted turn, a session-wide stop ends that turn but not the messages queued before the restart. They run afterwards, in order. See [Restart recovery](/gateway/restart-recovery).
- A stopped reply keeps the text it had already streamed. If the Gateway is killed within about two seconds of the stop, that text can be lost.
- A run that is already finishing can no longer be canceled. A session-wide stop still clears the queue and stops subagents.

<a id="lifecycle-mutations" />

## Reset, delete, and compact

| Action                                     | Active run                 | Waiting messages | Waiting command results           | Subagents                    |
| ------------------------------------------ | -------------------------- | ---------------- | --------------------------------- | ---------------------------- |
| Reset (`/new`, `/reset`, `sessions.reset`) | Stops                      | Canceled         | Discarded                         | Stopped                      |
| Automatic reset (daily or idle)            | Stops                      | Canceled         | Delivered to the new conversation | Stopped                      |
| Delete (`sessions.delete`)                 | Stops                      | Canceled         | Discarded                         | Stopped after the active run |
| Compact (`/compact`, `sessions.compact`)   | Stops if it can be stopped | Kept             | Kept                              | Kept                         |

A command result is the output of a background command that finished while the session
was busy.

These actions wait up to 15 seconds for the active turn to finish its writes. If the
turn takes longer, the action fails with
`Session <key> did not settle before <action> preemption timed out`. Check the
session status, then try again.

<a id="liveness-and-restart" />

## Blocked sessions

OpenClaw stops a turn that makes no progress. Waiting for capacity, an approval, an
answer from you, or a tool with its own deadline does not count as being stuck.

If a stopped turn does not finish cleanup, the session reports that it is blocked and
accepts no new turn. Continue in a separate session, or ask the operator to restart
the Gateway.

If Stop takes too long or the session keeps running anyway, an operator with admin
access can tell all of its work to stop without waiting for it with
[`openclaw sessions force-kill`](/cli/sessions#force-kill). The session takes new
messages once its turns let go. If it stays blocked, restart the Gateway.

After a restart, the Gateway resumes interrupted turns and then runs saved messages
in order. See [Restart recovery](/gateway/restart-recovery) and
[Input durability](/concepts/queue#input-durability).

## Related

- [Command queue](/concepts/queue)
- [Steering queue](/concepts/queue-steering)
- [Session management](/concepts/session)
- [Restart recovery](/gateway/restart-recovery)
