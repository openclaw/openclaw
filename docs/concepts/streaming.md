---
summary: "How replies stream to channels: block replies, live previews, chunk sizes, and progress drafts"
read_when:
  - Setting up block streaming, live previews, or chunk limits for a channel
  - Migrating older streaming config keys
  - Debugging duplicate or early block replies, or channel previews
title: "Streaming and chunking"
---

A channel can show a reply before it is finished in two ways:

- **Preview streaming:** one temporary message is updated while the agent works. Telegram, Discord, Slack, Matrix, Mattermost, and Microsoft Teams support this.
- **Block streaming:** finished parts of the answer are sent as separate, normal messages. It is off by default.

Channels do not get token-by-token output. A preview can lag slightly, but the final
reply always has the full text.

<a id="stream-chunks-or-everything" />

## Choose a setup

| You want                                   | Set                                                                                 |
| ------------------------------------------ | ----------------------------------------------------------------------------------- |
| One live message that updates              | `channels.<channel>.streaming.mode: "partial"`                                      |
| A status while working, then the answer    | `channels.<channel>.streaming.mode: "progress"`                                     |
| Separate messages as the answer is written | `agents.defaults.blockStreamingDefault: "on"` and `blockStreamingBreak: "text_end"` |
| Only the finished answer                   | `channels.<channel>.streaming.mode: "off"`, with block streaming off                |

## Preview streaming modes

Set `channels.<channel>.streaming.mode`:

| Mode       | Behavior                                                |
| ---------- | ------------------------------------------------------- |
| `off`      | No preview                                              |
| `partial`  | One preview, replaced with the latest text              |
| `block`    | The preview grows in larger steps                       |
| `progress` | A status preview while the agent works, then the answer |

`mode: "block"` changes how the preview updates. It does not turn on block streaming;
use `streaming.block.enabled` for that. Two channels differ:

- **Microsoft Teams:** `block` turns off native streaming, and the reply arrives as normal messages.
- **Mattermost:** `block` keeps finished text and tool activity as separate posts.

### Channel mapping

| Channel    | Default mode | `progress` looks like                         |
| ---------- | ------------ | --------------------------------------------- |
| Discord    | `progress`   | Editable progress draft                       |
| Mattermost | `partial`    | One status post                               |
| MS Teams   | `partial`    | Native progress stream in personal chats      |
| Slack      | `progress`   | Native card in threads; quiet outside threads |
| Telegram   | `progress`   | Editable progress draft                       |

All five support `off`, `partial`, `block`, and `progress`.

Discord preview size keys, under `channels.discord.streaming.preview.chunk`:

| Key               | Default                                        |
| ----------------- | ---------------------------------------------- |
| `minChars`        | `200`                                          |
| `maxChars`        | `800`, limited by the channel `textChunkLimit` |
| `breakPreference` | `"paragraph"`                                  |

Telegram block previews rotate at the selected chunk object’s `maxChars`;
`minChars` and `breakPreference` do not control rotation. An account’s chunk object
replaces the channel object, so include `maxChars` there to keep a custom maximum.
Mattermost, Slack, and MS Teams do not use `streaming.preview.chunk` sizes.

<a id="runtime-behavior" />

## Channel behavior

### Telegram

- The final answer replaces the preview text. A long answer reuses the preview for its first part and sends the rest as new messages.
- `block` mode starts a new message at `streaming.preview.chunk.maxChars`.
- `progress` mode removes the status draft when the answer is sent. The draft stays while subagents finish.
- `mode: "off"` also hides progress messages. Approval prompts, media, and errors still arrive.
- There is no preview when Telegram block streaming is on, or when you reply to a selected quote and `replyToMode` is not `"off"`.
- `/reasoning stream` shows reasoning in a temporary preview.
- Plans use native checkboxes when `channels.telegram.richMessages` is `true`.

See [Telegram](/channels/telegram).

### Discord

- There is no preview when Discord block streaming is on.
- `progress` shows a headline, plan milestones, approval requests, and enabled commentary and reasoning. It does not show tool names or failed commands. Set `streaming.progress.toolProgress: true` for the tool log.
- The draft is deleted when the answer is delivered. If the turn fails, the draft stays.

### Slack

- In a thread, `progress` shows one card with the plan and the final answer. The card appears only when the agent does real work.
- Outside a thread, `progress` shows only a temporary `hourglass_flowing_sand` reaction and then the answer. Set `typingReaction` to change it, or `""` to turn it off. Any explicit `streaming.progress` setting except `nativeTaskCards: true` adds a preview there.
- `streaming.progress.toolProgress: true` adds tool activity.
- `streaming.progress.nativeTaskCards: false` uses a Block Kit card instead of the native one.
- `streaming.nativeTransport` (default `true`) uses Slack's native streaming in `partial` mode. Native streaming and the assistant status need a reply thread. Top-level DMs use an edited preview.
- Cards link to the session (**Open in OpenClaw**) when `gateway.publicOrigin` is set and `gateway.controlUi.enabled` is not `false`.
- A failed turn keeps its card, marked **Failed**.
- A turn with a preview sends no block replies.

For one short commentary line and no tool details, set `commentary: true`,
`label: false`, `maxLines: 1`, and `toolProgress: false` under `streaming.progress`.

See [Slack messaging](/channels/slack/messaging).

### Mattermost

- `partial` and `progress` update one post, which becomes the final answer.
- If something else was posted after the preview, or the preview is gone, the answer is sent as a new post.

### Matrix

- The preview becomes the final answer. For media or errors, the preview is removed and the reply is sent as a new message.

<a id="tool-progress-preview-updates" />

## Tool progress

Previews can show short lines such as "searching the web" while tools run, and short notes
that the model writes between tool calls.

| Key                               | Default    | Meaning                                              |
| --------------------------------- | ---------- | ---------------------------------------------------- |
| `streaming.preview.toolProgress`  | `true`     | Tool lines in `partial` and `block` previews.        |
| `streaming.preview.commandText`   | `"status"` | `"raw"` shows the command text in those previews.    |
| `streaming.progress.toolProgress` | `false`    | The tool log in `progress` drafts.                   |
| `streaming.progress.commandText`  | `"status"` | `"raw"` shows the command text in `progress` drafts. |

Tool lines are not shown when the preview mode is `off` or block streaming has taken over
the message.

This example shows tool progress in Telegram without command text:

```json
{
  "channels": {
    "telegram": {
      "streaming": {
        "mode": "progress",
        "progress": {
          "toolProgress": true,
          "commandText": "status"
        }
      }
    }
  }
}
```

The same progress keys work for `channels.discord`, `channels.matrix`,
`channels.mattermost`, `channels.msteams`, and Slack. On Matrix, use
`streaming.progress.commandText` for command text in partial and progress previews;
`streaming.preview.commandText` is not supported in the channel configuration.

## Progress draft rendering

| Key                               | Default       | Behavior                                       |
| --------------------------------- | ------------- | ---------------------------------------------- |
| `streaming.progress.maxLines`     | `8`           | Most progress lines below the title            |
| `streaming.progress.maxLineChars` | `120`         | Longest line before it is cut at a word        |
| `streaming.progress.label`        | `"auto"`      | Title: your own text, or `false` to hide it    |
| `streaming.progress.labels`       | built-in list | Titles to choose from when `label` is `"auto"` |

Slack uses its own card layout. The limits still apply to the text in the card.
[Progress cards](/tools/progress-card) show the current plan in all preview modes.

### Commentary progress lane

`streaming.progress.commentary: true` shows the model's short notes between tool calls. It
is `false` by default, but Slack cards show the notes anyway:

```json
{
  "channels": {
    "discord": {
      "streaming": { "mode": "progress", "progress": { "commentary": true } }
    }
  }
}
```

On Discord and Telegram, the note is also used as the headline when this is off. See
[Progress drafts](/concepts/progress-drafts#status-headline).

## Block streaming (channel messages)

Defaults go under `agents.defaults`. The last five keys go under `channels.<channel>` or
one of its accounts.

| Key                        | Values                                               | Default                                                               |
| -------------------------- | ---------------------------------------------------- | --------------------------------------------------------------------- |
| `blockStreamingDefault`    | `"on"`, `"off"`                                      | `"off"`                                                               |
| `blockStreamingBreak`      | `"text_end"`, `"message_end"`                        | `"text_end"`                                                          |
| `blockStreamingChunk`      | `{ minChars, maxChars, breakPreference? }`           | `800`, `1200`                                                         |
| `blockStreamingCoalesce`   | `{ minChars?, maxChars?, idleMs? }`                  | `idleMs: 1000`. Discord, Signal, and Slack also use `minChars: 1500`. |
| `streaming.block.enabled`  | `true`, `false`                                      | Follows `blockStreamingDefault`                                       |
| `streaming.block.coalesce` | Same shape as `blockStreamingCoalesce`               | -                                                                     |
| `streaming.chunkMode`      | `"length"`, `"newline"` (split at blank lines first) | `"length"`                                                            |
| `textChunkLimit`           | Hard limit per message, in characters                | `4000`                                                                |
| `maxLinesPerMessage`       | Discord only: splits tall replies                    | `17`                                                                  |

`text_end` sends blocks while the answer is written. `message_end` waits for the full
message and then sends it, in several parts if it is long.

Exceptions:

- Matrix sends block replies only with `streaming.block.enabled: true`.
- On Discord and Telegram, a preview mode that you set yourself wins over `blockStreamingDefault: "on"`. Set `streaming.block.enabled: true` to use block replies there.
- QQ Bot has no `streaming.block` keys. It sends block replies unless `channels.qqbot.streaming.mode` is `"off"`.
- If a hook that changes replies prevents Telegram previews, finished blocks are sent as normal messages, unless block streaming is explicitly off.

<a id="chunking-algorithm-low-high-bounds" />

### How text is split

- A block is sent once it has `minChars`, and split before `maxChars`.
- Splits prefer paragraphs, then lines, then sentences, then spaces.
- Code fences stay valid. A fence that is too long is closed and opened again.
- A table stays in one message when it fits. Larger tables split between rows and usually repeat the header.

<a id="coalescing-merge-streamed-blocks" />

### Merge small blocks

`blockStreamingCoalesce` joins small blocks before they are sent. OpenClaw sends the
joined text after a pause of `idleMs`, or when it reaches `maxChars`. The end of the reply
always sends what is left.

<a id="human-like-pacing-between-blocks" />

### Pause between blocks

`agents.defaults.humanDelay` adds a random pause between block replies. Override it per
agent with `agents.entries.*.humanDelay`.

| `mode`          | Pause              |
| --------------- | ------------------ |
| `off` (default) | None               |
| `natural`       | 800-2500 ms        |
| `custom`        | `minMs` to `maxMs` |

<a id="media-delivery-with-block-streaming" />

### Media

Media can arrive at message boundaries even when block streaming is off. If the final
answer repeats media that was already sent, the media is not sent twice; new text still
arrives. Plugins must send streaming media in payload fields such as `mediaUrl` or
`mediaUrls`; text is not parsed for attachments.

<a id="pending-text-phases" />

## Text phases and final replies

Some providers mark which text is commentary and which is the final answer, for example
OpenAI Responses. Others, including Chat Completions and native Ollama, do not. For those
providers, visible text streams as it arrives. With [automatic tool-loop recovery](/tools/loop-detection#automatic-recovery)
on and tools available, previews still update, but unmarked text waits for the
response to finish before it becomes a separate channel message.

With block streaming off, the final channel reply is the text after the last tool call.
Without tool calls, it is all visible text. Text that a preview already showed is not
taken back. Hidden reasoning stays hidden.

When a `before_agent_finalize` plugin hook validates answers, the reply waits for that
check. Messages that were already sent are not removed.

Provider plugins should omit `openclawDelivery.textPhaseRequiresTerminal`. It is ignored.

<a id="control-ui-startup-status" />

## Control UI status

Before the first text or tool call, the Control UI shows what the run is preparing:
workspace, environment, context, or model. The session stays marked as active until the
reply is fully delivered.

## Legacy key migration

Run `openclaw doctor --fix` before you start the Gateway to move older keys to the nested
`streaming` object. OpenClaw does not read the old forms, and config validation rejects the
flat keys in the first row.

| Channel      | Older keys                                              | New keys                                      |
| ------------ | ------------------------------------------------------- | --------------------------------------------- |
| All channels | `chunkMode`, `blockStreaming`, `blockStreamingCoalesce` | `streaming.chunkMode`, `streaming.block.*`    |
| Discord      | `streamMode`, boolean `streaming`                       | `streaming.mode`                              |
| Feishu       | boolean `streaming`                                     | `streaming.mode`                              |
| Matrix       | text or boolean `streaming`                             | `streaming.mode`                              |
| QQ Bot       | boolean `streaming`, `streaming.c2cStreamApi`           | `streaming.mode`, `streaming.nativeTransport` |
| Slack        | `streamMode`, boolean `streaming`, `nativeStreaming`    | `streaming.mode`, `streaming.nativeTransport` |
| Telegram     | `streamMode`, text or boolean `streaming`               | `streaming.mode`                              |

## Related

- [Progress drafts](/concepts/progress-drafts) - visible work-in-progress messages
- [Messages](/concepts/messages) - message lifecycle and delivery
- [Retry](/concepts/retry) - retry behavior on delivery failure
- [Typing indicators](/concepts/typing-indicators) - typing state while a turn runs
- [Agent loop](/concepts/agent-loop) - the turn lifecycle
- [Channel outbound API](/plugins/sdk-channel-outbound) - for channel plugin authors
- [Channels](/channels) - per-channel streaming support
