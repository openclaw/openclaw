---
summary: "Which Feishu message types OpenClaw receives and sends, including stickers and thread replies"
read_when:
  - Checking whether Feishu supports a message type
  - Enabling sticker replies or sticker keyword search
title: "Feishu message types"
sidebarTitle: "Message types"
---

## Reading messages and chat information

The agent can read messages, reactions, pins, chat and member information, and the
directory. [Access controls](/channels/feishu/access-control) apply. In a direct chat,
member lookups return only the current sender.

The `channel-list` action matches `query` against user IDs and names. `limit`
defaults to 50. A lookup that needs more than 100 pages fails.

## Supported message types

### Receive

- ✅ Text
- ✅ Rich text (post)
- ✅ Images
- ✅ Files
- ✅ Audio
- ✅ Video/media
- ✅ Stickers

- **Stickers:** the agent sees `<sticker key="..."/>`, not the image. Feishu/Lark does not support downloading stickers.
- **Merged forwards:** the agent sees up to 50 messages with their original senders and UTC times.
- **Voice notes:** the agent receives the transcript when Feishu supplies one or `tools.media.audio` is configured. Otherwise it receives a `<media:audio>` placeholder and the saved file.
- **Commands:** slash commands and directives in forwarded cards, shared chats, and merged forwards are never run.

### Send

- ✅ Text
- ✅ Images
- ✅ Files
- ✅ Audio
- ✅ Video/media
- ✅ Interactive cards (including streaming updates)
- ✅ Stickers previously received by the same bot (requires `actions.sticker`)
- ⚠️ Rich text (post-style formatting; doesn't support full Feishu/Lark authoring capabilities)

Ogg/Opus audio is sent as a native voice bubble. Other audio formats are converted
only when the reply requests voice delivery (message tool `asVoice`, or a TTS voice
note); otherwise they are sent as files. Conversion needs `ffmpeg`. If it is missing
or fails, OpenClaw sends a file and logs the reason.

Videos get a preview cover when `ffmpeg` is available. Otherwise the video is sent
as a file attachment.

Feishu message retries reuse the same UUID, but a new send gets a new one.
If an automation sends a report to both a direct message and a group,
[check each destination before retrying](/automation/cron-jobs/troubleshooting#a-report-runs-again-after-midnight).

### Sticker replies

Enable the sticker action to let the agent resend stickers:

```json5
{
  channels: {
    feishu: {
      actions: { sticker: true },
    },
  },
}
```

For one account only, set `channels.feishu.accounts.<id>.actions.sticker: true`
instead. An account-level `actions` object **replaces**, rather than merges
with, the channel-level object. Repeat any action gates you want to preserve.
For example, keep reactions disabled while enabling stickers for `work`:

```json5
{
  channels: {
    feishu: {
      actions: { reactions: false },
      accounts: {
        work: {
          actions: { reactions: false, sticker: true },
        },
      },
    },
  },
}
```

Send a sticker to that bot first, then ask it to resend the sticker.
The shared `message` tool uses `action: "sticker"` with the received `file_key`
in `fileId` or the first entry of `stickerId`. In multi-account setups, use the
same `accountId` that received the sticker.

Only stickers previously received by that bot can be sent. Uploading new
stickers, downloading sticker resources, and searching the sticker store are
not supported.

### Sticker keyword search

Add a curated sticker set to let the agent find a received sticker by keyword.
First send each sticker to the bot and ask it for the received `file_key`.
Then add keys and your own labels to the existing Feishu configuration:

```json5
{
  channels: {
    feishu: {
      actions: { sticker: true },
      stickerSets: {
        cli_work: {
          file_received_key: ["thumbs up", "赞", "👍"],
        },
      },
    },
  },
}
```

Replace `cli_work` with the bot's actual app ID and `file_received_key` with
the key received by that bot. `stickerSets` belongs directly under
`channels.feishu`, not inside an account. Each bot searches only its own set.

Ask the agent to “send a thumbs up sticker.” It uses the `message` tool with
`action: "sticker-search"`, `query: "thumbs up"`, and the intended `accountId`,
then sends a returned `fileId` with `action: "sticker"` on that same account.

Search matches any part of a keyword and ignores case. `truncated: true` means
some matches were left out; use a narrower query.

| Item                 | Limit                                      |
| -------------------- | ------------------------------------------ |
| Bot sets             | 32                                         |
| Stickers per set     | 256                                        |
| Keywords per sticker | 1–8, each 1–64 characters, no outer spaces |
| File key             | 512 characters                             |
| Query                | 1–128 characters                           |
| `limit`              | 1–10, default 5                            |
| Results              | 3 KiB of JSON                              |

### Threads and replies

- ✅ Inline replies
- ✅ Thread replies
- ✅ Media replies stay thread-aware when replying to a thread message

Topic-group session routing is covered under
[Group session scope and topic threads](/channels/feishu/advanced-configuration#group-session-scope-and-topic-threads).
