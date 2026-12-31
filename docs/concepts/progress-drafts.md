---
summary: "Show one status message that updates while the agent works"
read_when:
  - Turning on or changing progress updates in a chat channel
  - Choosing between partial, block, and progress modes
  - Progress messages or the final answer do not look as expected
title: "Progress drafts"
---

A progress draft is one chat message that OpenClaw edits while the agent works, instead of several "still working" messages. When the work is done, you get the final answer.

```text
Checking the streaming behavior and running the focused tests.
✅ Read the channel docs
▸ Run the focused tests
▢ Summarize the result
```

Discord and Telegram use progress drafts by default. For other channels, set `channels.<channel>.streaming.mode: "progress"`. See the [defaults for every channel](/concepts/streaming#channel-mapping).

## Quick start

```json5
{
  channels: {
    discord: {
      streaming: {
        mode: "progress",
      },
    },
  },
}
```

The draft appears after about 1.5 seconds of work, so a quick text reply does not get one.

## What users see

| Part           | What it shows                                                                        |
| -------------- | ------------------------------------------------------------------------------------ |
| Headline       | On Discord and Telegram, what the agent says it is doing.                            |
| Label          | An optional word such as `Working`.                                                  |
| Progress lines | Plan steps and approval requests, plus commentary and reasoning if you turn them on. |
| Tool log       | Optional tool lines, such as `Bash: run tests`. Off by default.                      |

Telegram also shows the current operation and the status of delegated tasks. Failed tools and commands are hidden unless you turn on the tool log. If the whole turn fails, you get an error message.

## Choose a mode

`channels.<channel>.streaming.mode` controls the visible in-progress behavior:

| Mode       | Best for                         | What appears in chat                              |
| ---------- | -------------------------------- | ------------------------------------------------- |
| `off`      | Quiet channels                   | Only the final answer.                            |
| `partial`  | Watching answer text appear      | One draft edited with the latest answer text.     |
| `block`    | Larger answer-preview chunks     | One preview updated or appended in bigger chunks. |
| `progress` | Tool-heavy or long-running turns | One status draft, then the final answer.          |

Pick `progress` to show what is happening, `partial` to watch the answer appear, and `block` for larger preview pieces. On Discord and Telegram, `block` still edits a preview. To send separate reply blocks, use `streaming.block.enabled`.

## Settings

All keys are under `channels.<channel>.streaming.progress`:

| Key            | Default    | Meaning                                                                                                |
| -------------- | ---------- | ------------------------------------------------------------------------------------------------------ |
| `label`        | `"auto"`   | `"auto"`, your own text, or `false` for none. The automatic label is hidden while there is a headline. |
| `labels`       | `Working`  | Words that `"auto"` can choose from.                                                                   |
| `toolProgress` | `false`    | Adds the tool log.                                                                                     |
| `commandText`  | `"status"` | `"raw"` also shows command text in the tool log.                                                       |
| `commentary`   | `false`    | Shows the agent's comments between tool lines.                                                         |
| `narration`    | `true`     | On Discord, lets the utility model write a headline when the agent is quiet.                           |
| `maxLines`     | `8`        | How many lines stay visible.                                                                           |
| `maxLineChars` | `120`      | Longest line, in characters. Longer lines are shortened.                                               |

For example, to show the tool log with your own label and fewer lines:

```json5
{
  channels: {
    discord: {
      streaming: {
        mode: "progress",
        progress: {
          label: "Investigating",
          toolProgress: true,
          maxLines: 4,
        },
      },
    },
  },
}
```

## Configure labels

To use your own words, keep `label: "auto"` and set `labels`:

```json5
{
  channels: {
    discord: {
      streaming: {
        mode: "progress",
        progress: {
          label: "auto",
          labels: ["Checking", "Reading", "Testing", "Finishing"],
        },
      },
    },
  },
}
```

<a id="control-progress-lines" />
<a id="hide-tooltask-lines" />
<a id="show-the-tool-log" />

## The tool log

With `toolProgress: true`, the draft lists tools as they run, including failures. Discord and Telegram add an icon to each line, such as `📖 Read: from docs/index.md`. The full tool details are always in the session transcript.

On Telegram, set `toolProgress: false` explicitly to hide the current operation and delegated tasks too.

### Detail mode

`agents.defaults.toolProgressDetail` sets how much detail tool lines show, in drafts and in `/verbose`. The default is `"explain"`. `"raw"` adds the underlying detail. To see command text in drafts, also set `commandText: "raw"`:

| Mode      | Progress line                                                |
| --------- | ------------------------------------------------------------ |
| `explain` | `check js syntax for /tmp/app.js`                            |
| `raw`     | `check js syntax for /tmp/app.js · node --check /tmp/app.js` |

<a id="commandexec-text" />

### Commentary lane

With `commentary: true`, the draft shows the agent's comments (💬, for example "I'll check... then ...") between tool lines, instead of in the headline. See [Commentary progress lane](/concepts/streaming#commentary-progress-lane).

### Status headline

On Discord and Telegram, the headline is what the agent writes before it uses tools. It is not part of the final answer.

On Discord, if the agent writes nothing or is quiet for about 20 seconds, the [utility model](/concepts/models#utility-model) writes a short headline:

```text
Updating the default model in your config, then restarting the gateway to pick
it up. One agent listing call failed and is being retried.
```

The utility model gets your request and short tool summaries, never command output or tool results. By default, narration uses the small model on the provider and account selected for the reply. Without a small model or configured utility fallback, narration is off. To turn this off, set `narration: false`. The agent's own headlines stay.

### Line limits

When the draft is full, older lines scroll away. Approval requests keep priority. Long paths and commands are shortened in the middle.

### Progress from your own tools

A tool can report progress while it runs. Return a partial result with empty `content` and public channel metadata:

```json
{
  "content": [],
  "progress": {
    "text": "Fetching page content...",
    "visibility": "channel",
    "privacy": "public",
    "id": "web_fetch:fetching"
  }
}
```

Only `progress.text` is shown, and the model does not see it. To show it only for slow calls, use `scheduleToolProgress` with a delay:

```typescript
const clearProgressTimer = scheduleToolProgress(
  onUpdate,
  { text: "Fetching page content...", id: "web_fetch:fetching" },
  5_000,
  { signal },
);

try {
  return await runToolWork();
} finally {
  clearProgressTimer();
}
```

<Warning>
Everyone in the chat can see progress text. Never put secrets, arguments, fetched content, or command output in it.
</Warning>

Channel plugins turn on tool icons with the `toolIcons` option of `createChannelProgressDraftCompositor`.

## Channel behavior

| Channel         | What it does while working                                                                                                                                                         | When the answer is ready                                                                                       |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Discord         | Edits one message.                                                                                                                                                                 | Sends the answer, then deletes the draft. If the turn fails, the draft stays.                                  |
| Matrix          | Edits one event.                                                                                                                                                                   | See [Finalization](#finalization).                                                                             |
| Mattermost      | Edits one post.                                                                                                                                                                    | See [Finalization](#finalization). `block` mode switches between text and tool posts.                          |
| Microsoft Teams | Native Teams stream in personal chats.                                                                                                                                             | Finishes the stream. `block` mode uses Teams block delivery.                                                   |
| Slack           | Threaded turns default to a card; unconfigured top-level turns show a typing reaction. See [Slack top-level turns](/channels/slack/messaging#top-level-turns) for preview opt-ins. | With `progress.style: "compact"`, sends the answer, then deletes the draft. If sending fails, the draft stays. |
| Telegram        | Edits one message.                                                                                                                                                                 | See [Finalization](#finalization). If someone writes in between, the draft moves below their message.          |

Channels that cannot edit messages show a typing indicator, or only the final answer. See [Streaming and chunking](/concepts/streaming).

## Finalization

In `partial` and `block` modes, OpenClaw turns the draft into the final answer when it can. It sends a new message instead when the answer has media, an approval prompt, a specific reply target, or too much text, or when the edit fails.

If the agent hands work to sub-agents, the draft can stay visible until they finish. The final answer is a separate message.

## Troubleshooting

**I only see the final answer.**

Check that `channels.<channel>.streaming.mode` is `progress` for that channel or account. Some group and quote replies cannot show a draft.

**I see the label but no tool lines.**

Set `streaming.progress.toolProgress: true`.

**I see a new final message instead of an edited draft.**

This is normal in the cases listed under [Finalization](#finalization).

**I still see separate progress messages.**

The turn is probably not using a draft. Check that `streaming.mode` is not `"off"`, and that the channel can create a draft for that message.

## Related

- [Streaming and chunking](/concepts/streaming)
- [Messages](/concepts/messages)
- [Channel configuration](/gateway/config-channels)
- [Discord](/channels/discord)
- [Matrix](/channels/matrix)
- [Microsoft Teams](/channels/msteams)
- [Slack](/channels/slack)
- [Telegram](/channels/telegram)
- [Mattermost](/channels/mattermost)
