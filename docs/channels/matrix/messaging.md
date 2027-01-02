---
summary: "Inbound restart recovery, streaming previews, voice-note transcription, galleries, and reactions"
read_when:
  - Turning on live reply previews in Matrix
  - Configuring Matrix ack reactions and custom emotes
title: "Matrix message behavior"
sidebarTitle: "Messaging"
---

## Inbound delivery across restarts

Messages survive a Gateway restart and are handled in order within each room. An
encrypted message that is still waiting for its keys does not block later ones, so it
can be handled after newer messages.

On first login, OpenClaw ignores messages sent before it started.

## Final reply recovery

If sending a final reply fails temporarily, OpenClaw sends it again, including after a
restart, without posting it twice. This does not cover the final edit of a streaming preview.

## Streaming previews

Streaming is off by default. `streaming.mode` controls the live preview. `streaming.block.enabled` controls whether each completed block stays as its own message.

```json5
{
  channels: {
    matrix: {
      streaming: { mode: "partial" },
    },
  },
}
```

Previews also show tool progress by default. To hide those lines but keep the live answer:

```json5
{
  channels: {
    matrix: {
      streaming: {
        mode: "partial",
        preview: {
          toolProgress: false,
        },
      },
    },
  },
}
```

The full config accepts `{ mode, chunkMode, block, preview, progress }`:

```json5
{
  channels: {
    matrix: {
      streaming: {
        mode: "progress",
        progress: {
          label: "auto", // pick from configured or built-in labels (false to hide)
          labels: ["Thinking", "Writing", "Searching"], // candidates for label: "auto"
          maxLines: 8, // max rolling progress lines (default: 8)
          maxLineChars: 120, // max chars per line before truncation (default: 120)
          toolProgress: true, // rolling tool log in the progress draft (default: false)
        },
      },
    },
  },
}
```

With `progress.toolProgress: false`, the draft shows only the headline, commentary, plan milestones, and approval requests. Tool failures are hidden, but final task errors are still sent.

| `streaming.mode`  | Behavior                                                                                                                                                             |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `"off"` (default) | Wait for the full reply, send once.                                                                                                                                  |
| `"partial"`       | Edit one normal text message in place as the model writes the current block. Stock clients may notify on the first preview, not the final edit.                      |
| `"quiet"`         | Same as `"partial"` but the message is a non-notifying notice. Notifications for the finished message need a [push rule](/channels/matrix-push-rules) per recipient. |
| `"progress"`      | Sends individual compact progress lines using a progress draft.                                                                                                      |

`streaming.block.enabled` (default `false`) is independent of `streaming.mode`:

| `streaming.mode`        | `block.enabled: true`                                               | `block.enabled: false` (default)                     |
| ----------------------- | ------------------------------------------------------------------- | ---------------------------------------------------- |
| `"partial"` / `"quiet"` | Live draft for the current block, completed blocks kept as messages | Live draft for the current block, finalized in place |
| `"off"`                 | One notifying Matrix message per finished block                     | One notifying Matrix message for the full reply      |

Notes:

- Previews do not trigger mention alerts. Final replies do.
- If a preview grows past Matrix's event size limit, OpenClaw sends only the final reply.
- If the final reply cannot be sent, the preview stays visible.
- Previews use extra Matrix API calls. Use `streaming.mode: "off"` if you hit rate limits.
- `openclaw doctor --fix` converts older `streaming`, `blockStreaming`, and `chunkMode` values.

## Voice messages

OpenClaw transcribes voice notes and audio files, including in encrypted rooms. Saying the bot's name in a voice note counts as a mention.

Set the provider under `tools.media.audio`; see [Media tools overview](/tools/media-overview). Set `tools.media.audio.enabled: false` to turn transcription off for all channels.

## Galleries

Several photos, videos, or files sent as one gallery message ([MSC4274](https://github.com/matrix-org/matrix-spec-proposals/pull/4274)) all reach the agent, in the order sent. OpenClaw does not send galleries.

- Without a caption, the agent sees `[matrix gallery: N attachments]`.
- OpenClaw downloads up to 20 items, and `mediaMaxMb` applies to each one. Items it cannot deliver are counted in the message, such as `[matrix gallery: 1 of 3 attachments unavailable]`.
- Audio in a gallery is not checked for mentions.
- With `historyLimit` set, a gallery that did not trigger the agent appears in room history as text only.
- Gallery edits are ignored.

## Reactions

`channels.matrix.actions.reactions` turns these agent actions on or off:

- `react` adds a reaction. `emoji=""` removes all of the bot's reactions on that message; `remove: true` removes only the given emoji.
- `reactions` lists the reactions on a message.
- `emoji-list` lists up to 100 custom emoji from the room's packs and the bot's personal pack. Pass an entry's `identifier` to `react`, not its `mxc://` URL. Whether the image shows depends on the Matrix client.

**Resolution order** (first defined value wins):

| Setting                 | Order                                                                               |
| ----------------------- | ----------------------------------------------------------------------------------- |
| `ackReaction`           | per-account -> channel -> `messages.ackReaction` -> agent identity emoji fallback   |
| `ackReactionScope`      | per-account -> channel -> `messages.ackReactionScope` -> default `"group-mentions"` |
| `reactionNotifications` | per-account -> channel -> default `"own"`                                           |

With the default `ackReactionScope`, a message that joins a running task gets 👍 if it has no ack reaction. This includes DMs. An empty `ackReaction` or any other scope turns it off, and it does not appear where the agent replies only through the message tool.

`reactionNotifications: "own"` tells the agent when someone reacts to one of its messages. Removed reactions are not reported.
