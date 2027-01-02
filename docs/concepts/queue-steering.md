---
summary: "What happens when a message steers an active run, who can steer, and how to cancel a pending steer"
read_when:
  - Explaining how steer behaves while an agent is using tools
  - Explaining why steering does not cancel an already-running tool
  - Deciding who can steer another person's turn
  - Comparing steering with followup, collect, and interrupt queue modes
title: "Steering queue"
---

Steering adds a new message to a turn that is already running, so the agent can
change course without starting over. It is the default behavior for ordinary
messages. Slack DMs are the exception: they default to `followup`.

This page covers ordinary messages in `steer` mode. For the explicit command, see
[Steer](/tools/steer). For all modes and options, see
[Command queue](/concepts/queue).

## Modes

| Mode        | While a run is active                           | Afterwards                                                                   |
| ----------- | ----------------------------------------------- | ---------------------------------------------------------------------------- |
| `steer`     | Adds the message to the active run when it can. | If the run cannot take it, the message waits and runs next.                  |
| `followup`  | Does not steer.                                 | Runs queued messages one by one after the run ends.                          |
| `collect`   | Does not steer.                                 | Combines compatible queued messages into one turn after the debounce window. |
| `interrupt` | Aborts the active run.                          | Starts the newest message.                                                   |

`collect` keeps Discord and Telegram messages as separate turns.

<a id="tool-launch-boundaries" />

## Runtime boundary

The agent reads a steer between steps, not in the middle of one:

- The current model response finishes normally.
- A tool that is already running finishes. In the Control UI, **Steer** ends a wait for subagents or a background process. A foreground command can finish first. If a [Code Mode](/tools/code-mode) script waits for its command (`awaitResults`), that wait ends after 3 seconds and the command continues in the background. To change the 3 seconds, set `code-mode.steered-command` in the [timeout map](/gateway/configuration-reference#operation-timeouts). Other Code Mode scripts keep their own time limit, and a command run without Code Mode finishes first. Other clients and channels end the wait for a foreground command at once.
- Tool calls that have not started can be skipped. The first tool call of a response always runs, and a steer never skips tools that were started in parallel before it arrived.
- The model then sees the tool results and your message together, before it decides what to do next.

A message that another session sends with [`sessions_send`](/concepts/session-tool#sending-cross-session-messages)
does not cut a step short. All tool calls in the step run, waits run to their end, and the
agent reads the message afterwards. A person's message that arrives in the meantime still cuts
the step short, and the agent then reads both in the order they arrived. The exception is a message from the session's own subagent: it
can still end a wait or skip tool calls, so that the agent can answer.

Skipped tools show as **Skipped** in the Control UI, with the result
`Skipped to process an incoming message.` That can also happen when an internal
update arrives, such as a subagent report, so it does not always mean that a
person sent a message. In the built-in runtime, a background command's result
handed to the run that started it never skips a tool or ends a wait; the model
reads it at its next step.

In the built-in runtime, steered messages waiting at the same step can share a
reply. Others may queue separately. Use `/followup <message>` to request a
separate turn.

Steering does not stop a running tool. Use `/stop` or `/queue interrupt` for that.

### When a run cannot be steered

The message stays queued, keeps its order, and runs when the active run finishes.
This happens when:

- the run is a Codex review or a manual compaction
- the message has images and the runtime does not accept them, or a `before_agent_run` hook must inspect them
- the message needs different permissions, a different workspace, or an explicitly selected account
- in the native apps, an earlier chat message from a person is still waiting for its turn. The Gateway does not count background results or waiting `/followup` messages
- the turn has finished or handed off

If the model request fails while a steer is waiting, OpenClaw retries the original
message first. The steer runs afterwards as its own turn.

The fallback is quiet: OpenClaw confirms queueing only when you send `/followup`.
The exception is Telegram, which shows a
[temporary notice](/channels/telegram/messaging#ack-reactions) while a message waits.

### Runtime differences

- **Codex** receives all messages from the debounce window as one `turn/steer` request and applies it at its next model step. Codex decides what that interrupts, also for messages from other sessions. See [Codex queue steering](/plugins/codex-harness/queue-and-feedback#queue-steering).
- **The local Claude CLI backend** accepts text and images. Claude decides whether a steer joins the current answer or starts another answer in the same run. A message from a person ends the wait for an OpenClaw command, background process, or subagent, from every client including the Control UI. A message from another session does not, unless the session's own subagent sends it with the owner's permissions. When a wait ends, the command continues in the background and the agent can collect its output. A command waiting for approval keeps waiting for that decision. Claude's own tools, such as its web search, finish first.
- **CLI backends from plugins** accept steering when the plugin supports it. See [CLI backend plugins](/plugins/cli-backend-plugins).

### In the Control UI

Waiting messages are labeled **Queued** and appear above the composer, including
after a reconnect. **Queue** waits until the turn ends. **Steer** gives one message
priority and shows **Steering…** until the message enters the conversation. If the
current reply cannot take it, it starts the next turn under its sender's
permissions. **Stop** ends the current turn. While your own turn waits for an answer to a
[question](/tools/ask-user) in this chat, a message you type steers, even with **Queue**.

A message that appears in the chat, or a send that was acknowledged, has not
necessarily been read by the model yet.

## Scope

### Another person's turn

`messages.queue.allowCollaborativeSteering` defaults to `true`: people in the same
conversation can steer each other's turns.

<Warning>
A steered message runs with the permissions of the person who started the turn. If
Bob steers Alice's turn, he can influence actions that Alice may take and he may
not. Bob stays the author of his message. Set the option to `false` to keep each
person's work separate.
</Warning>

| Situation                                                                    | What happens                                                                                 |
| ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Same signed-in person, same conversation                                     | Steers, whatever the option says. Reconnecting does not change this.                         |
| Another person, option `true`                                                | Steers under the original requester's permissions.                                           |
| Another person in a Discord server channel or thread                         | Runs as a separate turn, even with the option `true`. `/steer` and `/tell` still work.       |
| Another person, option `false`                                               | Queues as their own turn, with their identity and permissions. Only Telegram shows a notice. |
| Another person, option `false` and `collaborativeSteeringFallback: "reject"` | Refused and not queued. The sender must resend with `/followup`.                             |
| A message from another bot account                                           | Queues as a separate turn.                                                                   |

Setting the option to `false` separates distinct requester identities, not
browsers: Control UI connections without a personal sign-in use the
[shared owner profile](/concepts/user-model#the-shared-owner-profile) and can
still steer each other's turns. On a Gateway without a login, a proxied connection
needs `operator.admin` to steer. With the option `false`, proxied and direct
connections there also stay separate from each other.

OpenClaw does not judge whether two messages from the same person are about the
same topic. Use `/followup <message>` for an unrelated request.

With `messages.queue.collaborativeSteeringFallback: "reject"`, the refused sender
sees:

> Someone else’s turn is still running, and collaborative steering is disabled. Your message wasn’t queued. Resend it as `/followup <message>` to run it afterward.
>
> Admins can enable collaborative steering with messages.queue.allowCollaborativeSteering: true.

Queueing does not isolate conversation history. Later turns still read the shared
history.

### Steering from another channel or device

- When an administrator has [linked your channel identity](/concepts/user-model#channel-identity-links), you can steer your own active session from another channel, even with collaborative steering disabled. You still need access to that channel and session.
- Matching display names or a shared token do not prove that two senders are the same person.
- With a shared token or password (Shared Owner), the Control UI and a channel participant can steer each other's turns in the same session. If collaborative steering is disabled, the Control UI side needs `operator.admin`, and the channel sender must be an owner through `commands.ownerAllowFrom` or a linked profile with `operator.admin`. Pairing or a channel allowlist alone is not enough.

### Automations and subagents

- A Gateway owner with `operator.admin` can steer an active automation, loop, or visible subagent turn in a session they can access.
- When a subagent completion or a background command resumes your conversation, you can steer that turn from the channel it answers on. Other people and other channels wait for the next turn.
- When another session started the turn with `sessions_send` and [does not wait for a reply](/concepts/session-tool#send-a-message), a message you type in web chat joins it. Your message waits for its own turn if the sender waits for the reply or spawned this chat as its subagent, if the result is posted to a channel, if you write from a messaging channel, the TUI, or a native app, or if the turn runs on an ACP agent.
- In web chat, a message sent during a scheduled job waits for its own turn, even if the job normally announces results. This keeps your answer separate when the job has nothing to report.
- In messaging channels, your message waits for its own reply during a silent job. Owners can steer a job that announces its result from the chat it reports to. If the job reports somewhere else, or to more than that chat, your message waits and is answered in your own chat.
- Messages wait for a follow-up turn during private or silent wakes, recovery turns with no original requester, and turns that run with a narrower tool list than the conversation.
- Messages from `sessions_send` carry no authority. See [Session tools](/concepts/session-tool#sending-cross-session-messages).

### What steering never does

- It does not change the running turn's permissions, tools, model, approval destination, or [personal `USER.md` context](/concepts/user-model#personal-user-files-on-a-shared-gateway).
- It does not let another person answer or cancel a pending question.
- A request in plain language to stop is not a stop. Use `/stop`.

## Message status for clients

The `runId` returned by `chat.send` identifies that message until it settles:

- A steered message completes after the active run takes it. The active run continues.
- A message that falls back to a follow-up completes when that turn finishes, with that turn's result.
- In a `collect` batch, every message gets the batch's result.
- A rejected, canceled, or dropped message gets its final event at once.

## Canceling a pending steer

Withdraw a message that is still waiting with `chat.abort({ sessionKey, runId })`,
using the `runId` from that message's `chat.send`. The active run continues, and the
message does not run later. To send the message again, use a new message ID; the old
ID returns a cancellation error.

Once delivery starts, a cancel may come too late. If OpenClaw cannot confirm
delivery, it reports the uncertainty and does not send the message again. Use
`/stop` to stop the work itself.

## Debounce

The queue debounce applies to `followup` and `collect`. In `steer` mode it applies
only to Codex, where it sets how long OpenClaw waits to batch messages. The built-in
runtime takes steers at its next step.

## Troubleshoot steering

Gateway logs give a `reason` for a rejected steer and, when known, a
`runtimeReason`:

| Code                        | Meaning                                                    |
| --------------------------- | ---------------------------------------------------------- |
| `tool_boundary_timeout`     | A tool was still running at an explicit delivery deadline. |
| `transcript_commit_timeout` | Delivery was not confirmed in time, with no tool running.  |

Slow-send logs show where a message waited, under
`detail.reply.admission.`: `active_run_wait`, `mailbox_wait`, `inputs_wait`,
`followup_barrier_wait`, and `successor_barrier_wait`.

## Related

- [Command queue](/concepts/queue)
- [Steer](/tools/steer)
- [Messages](/concepts/messages)
- [Agent loop](/concepts/agent-loop)
- [Codex queue steering and feedback upload](/plugins/codex-harness/queue-and-feedback#queue-steering)
