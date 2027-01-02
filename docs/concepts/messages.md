---
summary: "How messages reach your agent and how replies come back: batching, queueing, streaming, prefixes, and silence"
read_when:
  - A reply is missing, split, or silent
  - You want to change message batching, queueing, or streaming
  - You want to show or hide model reasoning
title: "Messages"
---

OpenClaw receives messages from your connected apps and routes them to a conversation. A reply can reach the conversation before you see it on your device.

## Find a missing reply

After a connection drops, reopen the same chat or channel thread. If you have access to the conversation in the OpenClaw App UI, check its history there too. A saved answer may be available even if the original notification never arrived.

For example, if you asked your agent to send an email, check your sent folder before asking again. A missing reply doesn’t tell you whether the agent sent the email. Sending the same request again can start another task.

If you expected a scheduled message, [check the automation’s delivery status](/automation/cron-jobs/delivery#check-a-report) instead.

## How messages reach your agent

```text
Inbound message
  -> routing/bindings -> session key
  -> dedupe + debounce
  -> queue (if a run is already active)
  -> agent run (streaming + tools)
  -> outbound replies (channel limits + chunking)
```

Main config sections:

- `messages.*` for prefixes, queueing, inbound debounce, and group behavior.
- `agents.defaults.*` for block streaming, chunking, and silent-reply defaults.
- `channels.<channel>.*` for per-channel limits and streaming.

See [Configuration](/gateway/configuration) for the full schema.

## Inbound dedupe

Channels can send the same message again after a reconnect. OpenClaw ignores repeats for 20 minutes, up to 5,000 recent messages, so a repeat does not start a second run.

## Inbound debouncing

`messages.inbound` combines several quick text messages from one sender into one agent turn. It waits for a short quiet period, so a long message can still arrive in more than one turn. The reply is threaded to the most recent message.

```json5
{
  messages: {
    inbound: {
      debounceMs: 2000,
      byChannel: {
        discord: 1500,
        slack: 1500,
        whatsapp: 5000,
      },
    },
  },
}
```

- `messages.inbound.byChannel.<channel>` wins over `messages.inbound.debounceMs`. Either one overrides the channel default. `0` turns batching off.
- Telegram waits 300 ms by default. Other channels do not wait unless you configure it.
- Messages with media are sent at once. So are control commands such as stop, abort, and status.
- Telegram waits up to 1,500 ms for the rest of a long paste (4,000 characters or more), even with batching off. Forwarded messages have their own waiting time.
- iMessage needs no special setting for link previews with `imsg` 0.13.1 or newer.

Changes apply without a reconnect on Discord, Feishu, iMessage, Mattermost, Microsoft Teams, Signal, Slack, Telegram, and WhatsApp.

## Sessions and devices

The Gateway stores sessions and transcripts, not your devices.

- Direct chats share the agent's main session by default.
- Each group or channel has its own session.

Several devices and channels can use the same session, but a chat app does not show everything from the others. The Control UI and TUI show the full transcript.

If a live update fails after a message is saved, reload the session to see it. If a run fails before it answers, the chat shows one failure notice.

If you send the same text again, the agent treats it as a new request.

See [Session management](/concepts/session).

<a id="prompt-bodies-and-history-context" />

## Group history the agent sees

In groups and channels, the agent also gets recent messages that did not start a run, such as messages without a mention. This history is marked as untrusted. Each message carries its sender's name.

Set the history size with `messages.groupChat.historyLimit`, or per channel with keys such as `channels.slack.historyLimit` and `channels.telegram.accounts.<id>.historyLimit`. `0` turns it off.

### Text fields for channel plugins

| Field             | Purpose                                                                                     |
| ----------------- | ------------------------------------------------------------------------------------------- |
| `BodyForAgent`    | Text the model sees for this turn. Falls back to `CommandBody`, `RawBody`, then `Body`.     |
| `BodyForCommands` | Clean text for commands and directives. Same fallback. Set it when `Body` includes history. |
| `CommandBody`     | Legacy. Use `BodyForCommands`.                                                              |
| `RawBody`         | Deprecated alias for `CommandBody`.                                                         |
| `Body`            | Legacy combined prompt, which can include history.                                          |

For tool results, put text the model must read in `content`. The model never sees `details`; see [Tool policy hooks](/plugins/hooks/tool-policy).

## Queueing and followups

When a run is already active, a new message joins it by default. `messages.queue.mode` controls this:

| Mode              | Behavior                                            |
| ----------------- | --------------------------------------------------- |
| `steer` (default) | Inject the new prompt into the active run.          |
| `followup`        | Run the message after the active run finishes.      |
| `collect`         | Batch compatible messages into one later turn.      |
| `interrupt`       | Abort the active run, then start the newest prompt. |

In `collect` mode, some channels, including Discord and Telegram, still give each message its own later turn.

| Key                                  | Default     | Meaning                                                            |
| ------------------------------------ | ----------- | ------------------------------------------------------------------ |
| `messages.queue.cap`                 | `20`        | Most messages that can wait.                                       |
| `messages.queue.drop`                | `summarize` | What happens when the queue is full: `summarize`, `old`, or `new`. |
| `messages.queue.byChannel`           | -           | Mode per channel.                                                  |
| `messages.queue.debounceMsByChannel` | 500 ms      | Quiet time per channel before queued messages are combined.        |

Details: [Command queue](/concepts/queue) and [Steering queue](/concepts/queue-steering).

<a id="channel-run-ownership" />

If an accepted message fails before it is answered, direct chats and messages addressed to the agent get a short error reply. The message is not run again. If the agent stopped partway, check for completed actions before you ask again.

## Streaming, chunking, and batching

Block streaming sends parts of a reply as the model writes them. Chunking follows each channel's text limit and does not split fenced code.

| Key                                      | Values                                    | Meaning                                        |
| ---------------------------------------- | ----------------------------------------- | ---------------------------------------------- |
| `agents.defaults.blockStreamingDefault`  | `on`, `off` (default)                     | Block streaming for all channels.              |
| `agents.defaults.blockStreamingBreak`    | `text_end`, `message_end`                 | When a block is sent.                          |
| `agents.defaults.blockStreamingChunk`    | `minChars`, `maxChars`, `breakPreference` | Block size.                                    |
| `agents.defaults.blockStreamingCoalesce` | Object                                    | Combines small blocks after an idle time.      |
| `agents.defaults.humanDelay`             | Object                                    | Human-like pause between block replies.        |
| `*.streaming.block.enabled`              | Boolean                                   | Turns block streaming on or off for a channel. |
| `*.streaming.block.coalesce`             | Object                                    | Combines small blocks for a channel.           |

QQ Bot has no `streaming.block` keys. It streams blocks unless `channels.qqbot.streaming.mode` is `"off"`. `openclaw doctor --fix` moves old flat keys to the current ones.

Details: [Streaming + chunking](/concepts/streaming).

## Reasoning visibility and tokens

- `/reasoning on|off|stream` shows, hides, or streams the model's reasoning.
- Reasoning counts toward token usage even when hidden.
- On Telegram, `stream` shows reasoning in a temporary bubble that is deleted after the final reply. Use `/reasoning on` to keep it.

Details: [Thinking + reasoning directives](/tools/thinking) and [Token use](/reference/token-use).

## Prefixes, threading, and replies

- Set a reply prefix with `channels.<channel>.responsePrefix`, or per account with `channels.<channel>.accounts.<id>.responsePrefix`. The account value wins, and `""` turns off an inherited prefix. `messages.responsePrefix` is the fallback for channels without their own setting. Not every channel supports prefixes.
- Use `"auto"` for the agent's name, or a template such as `"[{model}]"` for the selected model.
- Messages sent with the `message` tool or the CLI also get the prefix. If the prefix needs the model, provider, or thinking level, they are sent without it.
- `replyToMode` controls reply threading. Defaults differ per channel.

Details: [Configuration](/gateway/config-agents/messages-and-talk#messages) and channel docs.

## Agent reactions to WebChat prompts

In WebChat, the agent can react to your current prompt with the `message` tool:

```json
{ "action": "react", "emoji": "👍" }
```

- Leave out the target and message ID to react to the current prompt. `remove: true` with the same emoji removes the reaction.
- With `final: true`, the reaction is the whole reply and the turn ends. Without it, the agent continues.
- The reaction appears in session history. It is not copied to a connected chat app.
- Runs without a prompt, such as heartbeats, cannot react to one. To react in a chat app, pass `channel`, `target`, and `messageId`.

## Silent replies

The agent ends a turn without a reply by answering with only `NO_REPLY`. Case and surrounding spaces do not matter. Use this after a cross-chat send, a reaction, or group chatter that needs no answer.

| The agent's final text                           | What you see                                     |
| ------------------------------------------------ | ------------------------------------------------ |
| Only `NO_REPLY`                                  | Nothing. Unsent text from the turn is discarded. |
| `NO_REPLY` on the first line, then text          | The text, without the first `NO_REPLY` line      |
| Text, then `NO_REPLY` alone on the last line     | The text                                         |
| `NO_REPLY.`, `"NO_REPLY"`, or part of a sentence | Exactly that text                                |

Errors, voice messages, and generated audio are still delivered. Messages already sent are not taken back, and pending work continues. Sub-agent tasks and other runs that owe a result cannot end with `NO_REPLY`.

**In groups.** Mention and access rules decide which messages reach the agent. To let it stay silent on messages that do not address it, set `agents.defaults.silentReply.group: "allow"`. Override this per surface with `surfaces.<id>.silentReply.group`. A [Decision Model](/concepts/decision-models#group-participation) can decide before each group reply, and [ambient room events](/channels/ambient-room-events) can stay silent.

**When an answer is missing.** An empty answer is not the same as `NO_REPLY`. When you are owed a reply, OpenClaw tries again without repeating completed actions, then tries any fallback models. If there is still no answer, you see "No answer was returned. Ask again if you still need one." Failed heartbeats, cron jobs, and other background work are recorded without this notice.

**Error detail.** Missing sign-in, rate-limit, and overload messages are always delivered. Other errors in direct chats are short. Turn on `/verbose full` to see the details.

The old `HEARTBEAT_OK` marker is honored only as a legacy acknowledgement in an external group or channel turn that would otherwise owe a reply: acknowledgement-only output ends that turn silently instead of posting the missing-answer notice. It does not make direct replies, private or result-required runs, or literal cron command and script announcements silent. Use `NO_REPLY` in new workspace instructions.

## Related

- [Channel inbound API](/plugins/sdk-channel-inbound) - receive orchestration and acknowledgment policy
- [Channel outbound API](/plugins/sdk-channel-outbound) - durable sends and delivery receipts
- [Streaming](/concepts/streaming) - real-time message delivery
- [Retry](/concepts/retry) - message delivery retry behavior
- [Queue](/concepts/queue) - message processing queue
- [Channels](/channels) - messaging platform integrations
