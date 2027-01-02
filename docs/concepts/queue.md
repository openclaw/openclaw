---
doc-schema-version: 1
summary: "Queue modes, options, concurrency limits, and per-session overrides for incoming messages"
read_when:
  - Changing auto-reply execution or concurrency
  - Explaining /queue modes or message steering behavior
  - Diagnosing queued or stuck sessions
title: "Command queue"
---

OpenClaw runs one agent turn at a time per session. Messages that arrive during a
turn steer it, wait, or replace it, depending on the queue mode. Different sessions
run in parallel, up to a configurable limit.

Typing indicators start as soon as a message is queued, on channels that support
them.

## Queue modes

`/queue` controls what ordinary messages do while a session has an active run:

- `steer` (default): add the message to the active run at its next step. If the run cannot take it, the message runs next. See [Steering queue](/concepts/queue-steering).
- `followup`: run each message as its own turn after the current run ends.
- `collect`: combine compatible queued messages into one turn after the debounce window. Messages must share routing, permissions, and execution settings. Messages from Discord, Telegram, and other channels with durable intake stay separate turns, so `collect` acts like `followup` there.
- `interrupt`: abort the active run, then run the newest message. A Gateway restart does not resume the aborted run.

When a turn ends, waiting messages from people run before background results, such as
subagent and command output. They keep the order they were sent in. After five messages
from people in a row, the oldest waiting entry that can start gets the next turn.

In the Control UI and native apps, the turn also counts as running while the agent waits
for its subagents or for a command result it promised to report. With `followup` or
`collect`, your message waits for that answer. With `steer` or `interrupt`, it does not.

A `/followup` message keeps its place in the queue, so a normal message you send later
can run before it.

Slack DMs default to `followup`, so a second message gets its own turn. Slack's
[inbound debounce](/concepts/messages#inbound-debouncing) can still combine messages
before they reach the queue.

In Discord server channels and threads, ordinary messages from different people
always run as separate turns.

## Configure

<a id="defaults" />

```json5
{
  messages: {
    queue: {
      mode: "steer",
      allowCollaborativeSteering: false,
      cap: 20,
      drop: "summarize",
      byChannel: { discord: "collect", x: "followup" },
      debounceMsByChannel: { discord: 1000, x: 500 },
    },
  },
}
```

| Key under `messages.queue`      | Default                           | Meaning                                                                                                                               |
| ------------------------------- | --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `mode`                          | `steer` (`followup` in Slack DMs) | Queue mode for all channels.                                                                                                          |
| `byChannel.<channel>`           | -                                 | Queue mode for one channel.                                                                                                           |
| `debounceMsByChannel.<channel>` | `500`                             | Debounce window for one channel, in milliseconds.                                                                                     |
| `cap`                           | `20`                              | Most queued messages per session that run as their own turns.                                                                         |
| `drop`                          | `summarize`                       | What happens above `cap`. See [Queue options](#queue-options).                                                                        |
| `allowCollaborativeSteering`    | `true`                            | Let people steer each other's turns, with the original requester's permissions. See [Steering scope](/concepts/queue-steering#scope). |
| `collaborativeSteeringFallback` | `"queue"`                         | With collaborative steering off, `"reject"` refuses the message until the sender uses `/followup`.                                    |

Channel IDs from installed plugins work in both maps. Validation warns about an ID
that no installed channel uses; install the plugin or correct the key.

## Queue options

- `debounce`: wait time before queued follow-ups or a collect batch run. In `steer` mode it applies only to Codex. Bare numbers are milliseconds; `ms`, `s`, `m`, `h`, and `d` also work. Use `debounce:0` to skip the wait.
- `cap`: most queued messages per session that run as their own turns. Values below `1` are ignored.
- `drop: "summarize"` (default): above the cap, run the oldest queued messages together as one turn, under the header `[Queued messages while agent was busy]`. Each message keeps its full text and sender.
- `drop: "old"`: discard the oldest queued messages. The agent never reads their text; its next turn gets a notice such as `Dropped 2 queued messages because the session queue was full (drop: old). Latest sender: "Ana".` A Gateway restart before that turn loses the notice.
- `drop: "new"`: reject the newest message when the queue is full.

Discarded messages are not replayed. Optional room events that nobody addressed to
the agent are dropped before user requests. With `summarize`, a pending turn in the
same room gets short previews of up to 20 of them as background context.

## Per-session overrides

- `/queue <steer|followup|collect|interrupt>` as a standalone message sets the mode for this session.
- Options combine: `/queue collect debounce:0.5s cap:25 drop:summarize`
- `/queue default` or `/queue reset` clears the override.

### Precedence

Mode: session `/queue` override, then `messages.queue.byChannel.<channel>`, then
`messages.queue.mode`, then the default.

Debounce: session `/queue` option, then `messages.queue.debounceMsByChannel`, then
the channel plugin's default, then 500 ms. `cap` and `drop` have no per-channel keys.

## One-message followup

`/followup <message>` runs one message as a new turn without changing the queue
mode. It waits behind active and queued work, stays out of collect batches, and does
not answer a pending question. It does not move ahead of waiting background results.
In an idle session it starts at once.

You get an acknowledgment when the message is queued. If it was refused, for
example because `drop: "new"` hit the cap, the reply says that it was not queued.

If the turn ahead of a queued message is stuck, the sender is told that the message
has not run and what to do. Gateway clients show this on the queued message instead
of in the chat. The Gateway TUI does not show it.

## Answering a pending question

When the agent has asked a question, your next plain-text message answers it before
any queue handling. OpenClaw checks the answer against the permissions of the run
that asked. If those permissions changed, or the run ended, you get a refusal.

If OpenClaw cannot confirm that the answer was saved, it tells you and does not send
it again. Check the conversation before you retry.

## Steer and streaming

With channel streaming set to `partial` or `block`, steering can look like several
short replies: the preview may finalize early, and a new one starts after the steer
is accepted. Use `/queue interrupt` to abort the current run on a new message.

<a id="queued-turn-cancellation" />

## Cancel queued messages

- `/stop`, or `chat.abort` without a `runId`, cancels the queued turns you may control, then aborts the active runs. Messages sent after the stop are kept. Messages queued before a restart are also kept while the interrupted turn waits for an access check; see [Restart recovery](/gateway/restart-recovery).
- `chat.abort` with a `runId` cancels only that queued message or run.
- Removing a queued message in the Control UI also hides it and its attachments. It does not come back after a reconnect.
- You can cancel your own queued message from another device while you still have access to the conversation. Another person's message stays under their control.
- Once `collect` has combined messages into a turn, cancel the latest message to stop that turn. Canceling an older one has no effect.

A canceled or expired queued message never ends the active turn.

`openclaw chat` and `openclaw tui --local` support the same four modes, but not
`/steer <message>`.

<a id="scope-and-guarantees" />

## Input durability

The Gateway saves messages sent with `chat.send` to an existing session before
acknowledging them. This covers the Control UI, TUI, CLI, native apps, and RPC
clients. During [compaction](/concepts/compaction), messages are saved in order
and wait to run until compaction finishes.

If the Control UI is still waiting for confirmation, leave the message in place.
It retries automatically with the same ID. Sending a new copy can create a second turn.

An accepted turn continues if your client disconnects, but it loses any access
that is revoked. Channels with durable intake keep their own record of messages until a turn
takes them.

After a restart or crash:

- An interrupted turn gets one resume message. Queued messages then run in order, if their senders still have access.
- Messages from people and automation follow-ups do not wait for older command results. Those results arrive one at a time.
- A message already in the transcript does not run twice, even when it is sent again with the same key.
- Stopped, reset, deleted, and dropped messages do not come back.
- A message whose original source cannot be recovered ends with the cause `restart-unrecoverable`. Send it again.

A channel message that repeatedly fails before its turn starts is set aside only
after both eight failed attempts and 24 hours. Until then, it stays ahead of later
messages.

If another run still holds the Codex thread, OpenClaw waits up to 10 minutes. If the
thread stays busy, the reply says that the message was not processed, and you can
send it again.

See [Restart recovery](/gateway/restart-recovery#automatic-resume).

The chat shows where a message came from when it was not the Web UI, for example
`Alice · via CLI`. The app name does not prove identity or grant permissions.

<a id="how-it-works" />

<a id="lanes-and-scope" />

## Concurrency limits

| Work                             | Limit                                     | Default                                 |
| -------------------------------- | ----------------------------------------- | --------------------------------------- |
| Turns across all sessions        | `agents.defaults.maxConcurrent`           | `max(8, available CPU parallelism * 4)` |
| Subagents                        | `agents.defaults.subagents.maxConcurrent` | `8` per spawning session                |
| [Swarm](/tools/swarm) collectors | `tools.swarm.maxConcurrent`               | `32` per group                          |

- `maxChildrenPerAgent`, `maxChildrenPerGroup`, and `maxTotalPerGroup` limit how many children can exist. They are separate from these limits.
- Spoken requests from phone calls, meetings and most Talk sessions share their own pool, also sized by `agents.defaults.maxConcurrent`, so they don't wait for text turns in other chats. Requests in one chat still run one at a time. Text and speech together can run up to twice the limit. Requests on a [CLI backend](/gateway/cli-backends) use that backend's own queue.
- Cron jobs and heartbeats use their own capacity, so slow background work does not block replies.
- [Codex-native subagents](/plugins/codex-harness) use Codex's own scheduler.
- Foreground work can overtake normal work by up to 15 seconds and background work by up to 30 seconds. Running turns are never interrupted for priority.

## Background work

Background completions from plugins share one Gateway-wide limit, also set by
`agents.defaults.subagents.maxConcurrent`. Set it to `1` to run them one at a time.
Skill Workshop reviews run one at a time.

The Control UI **System busyness** overlay and `diagnostics.lanes` show plugin
completions in the `subagent` row and Workshop reviews in the `background` row.

## Troubleshooting

With verbose logging, a run that waited more than about two seconds logs
`queued for ...ms`. Those lines confirm that the queue is moving.

| Log or status                        | Meaning                                                                                                                                                  |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lane wait exceeded`                 | A run waited for capacity. `activeAhead` is the count when it queued; `activeNow` is the count just before it started.                                   |
| `waiting`                            | The message has not started yet.                                                                                                                         |
| `session.long_running`               | Active work with recent progress, or a slow model call. Usually no action is needed.                                                                     |
| `session.stalled`                    | Active work with no recent progress. OpenClaw tries to stop it.                                                                                          |
| `session.stuck`                      | Stale session state with no owner. OpenClaw tries to recover it.                                                                                         |
| `mailboxBlocker`                     | Why a waiting message was not picked, for example `active`, `stale-claim`, `withdrawal-hold`, or `other-input`. `mailboxWait` is how long it has waited. |
| `reply watchdog: ... action=blocked` | A stopped turn did not finish cleanup. `cleanup` and `cleanupFailures` say why.                                                                          |

The `session.*` states appear when diagnostics are enabled.

When a stalled turn is stopped before it replied, OpenClaw makes one attempt to
continue the request from the saved transcript. A next queued message from the same
sender and route takes over that work. If the attempt also stalls, you get the
"stopped making progress" notice. Send the request again. If the attempt runs out
of time, the notice says the request took too long. Check the conversation for
completed work before you try again.

If a session stays blocked, continue in another session, or
[restart the Gateway](/gateway/restart-recovery).

## Related

- [Steering queue](/concepts/queue-steering)
- [Steer](/tools/steer)
- [Session controller](/concepts/session-controller)
- [Session management](/concepts/session)
- [Agent loop](/concepts/agent-loop)
- [Retry policy](/concepts/retry)
