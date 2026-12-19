---
summary: "Slack acknowledgements, streaming previews, slash commands, threads and sessions, media, native charts and tables, approvals, and events"
read_when:
  - Changing how OpenClaw acknowledges an inbound Slack message
  - Configuring live progress cards or draft previews
  - Choosing between one slash command and native commands
  - Working out which OpenClaw session a Slack message lands on
  - Configuring reply threading, reply tags, or Agent View DMs
  - Sending voice clips or files to OpenClaw in Slack, or debugging a skipped attachment
  - Rendering charts or tables natively in Slack, or approving exec and plugin requests from Slack
  - Working out which Slack events become system events, or enabling presence wakes
title: "Slack message behavior"
sidebarTitle: "Message behavior"
---

How Slack messages reach OpenClaw sessions, what a conversation looks like while OpenClaw works, and how replies, media, and interactive surfaces are delivered.

Reply threading, history limits, text chunk limits, streaming, typing reactions, unfurl settings, and ack scope apply to the next admitted message without reconnecting Slack. A reply already in progress keeps the settings it started with. The same applies to account overrides.

## Ack reactions

`ackReaction` sends an acknowledgement emoji while OpenClaw processes an inbound message. `ackReactionScope` decides _when_ that emoji is sent.

The acknowledgement stays static during work. With `messages.statusReactions.enabled: true`, a failure briefly shows an error reaction before the acknowledgement returns. Tool calls, thinking, and compaction do not add reactions, and successful completion does not flash a success emoji.

### Emoji (`ackReaction`)

Resolution order:

- `channels.slack.accounts.<accountId>.ackReaction`
- `channels.slack.ackReaction`
- `messages.ackReaction`
- agent identity emoji fallback (`agents.entries.*.identity.emoji`, else `"eyes"` / 👀)

Slack expects shortcodes (for example `"eyes"`). Use `""` to disable the reaction for the Slack account or globally.

### Scope (`messages.ackReactionScope`)

Slack reads scope from `messages.ackReactionScope` (default `"group-mentions"`). There is no Slack account or channel override.

| Value                      | Reacts on                                                                       |
| -------------------------- | ------------------------------------------------------------------------------- |
| `"all"`                    | DMs and groups, including ambient room events                                   |
| `"direct"`                 | DMs only                                                                        |
| `"group-all"`              | every group message except ambient room events (no DMs)                         |
| `"group-mentions"` default | group messages that mention the bot, or opted-in group mentionables; **no DMs** |
| `"off"` / `"none"`         | never                                                                           |

<Note>
To see `ackReaction` on inbound Slack DMs and quiet room events, set `messages.ackReactionScope` to `"all"`.
</Note>

```json5
{
  messages: {
    ackReaction: "eyes",
    ackReactionScope: "all", // react in DMs and groups
  },
}
```

## Text streaming

`channels.slack.streaming.mode` controls live preview behavior:

| Mode                 | Behavior                                                                                                                                                       |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `off`                | No live preview.                                                                                                                                               |
| `partial`            | Replace the preview text with the latest partial output.                                                                                                       |
| `block`              | Append chunked preview updates.                                                                                                                                |
| `progress` (default) | Structured progress in a reply thread: a native task card when Slack supports it, else a Block Kit session card. Outside reply threads, only the final answer. |

| Key                                  | Type                    | Default    | Description                                                                                                                                                            |
| ------------------------------------ | ----------------------- | ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `streaming.nativeTransport`          | boolean                 | `true`     | Use Slack native text streaming in `partial` mode.                                                                                                                     |
| `streaming.chunkMode`                | `"newline"` or unset    | unset      | `"newline"` splits outbound text paragraph-first.                                                                                                                      |
| `streaming.progress.toolProgress`    | boolean                 | `false`    | Add per-tool rows to the native card, or tool activity, plan checklist, and tool/file/time totals to the Block Kit card.                                               |
| `streaming.preview.toolProgress`     | boolean                 | `true`     | Tool previews in `partial` and `block` modes.                                                                                                                          |
| `streaming.progress.commandText`     | `"status"` \| `"raw"`   | `"status"` | `status` keeps compact tool lines and hides raw command/exec text. `raw` shows command text. Also `streaming.preview.commandText`.                                     |
| `streaming.progress.commentary`      | boolean                 | unset      | Unset: native cards show model commentary as card rows. `false` shows the latest commentary as the card title. Any explicit value opts top-level turns into a preview. |
| `streaming.progress.nativeTaskCards` | boolean                 | `true`     | `false` falls back to the Block Kit session card for threaded turns.                                                                                                   |
| `streaming.progress.style`           | `"card"` \| `"compact"` | unset      | `compact` posts one plain-text progress draft instead of a card. Unset uses a card unless `toolProgress` is explicitly `false`.                                        |
| `streaming.progress.label`           | string or `false`       | unset      | Explicit card title.                                                                                                                                                   |
| `streaming.progress.maxLines`        | number (2-50)           | unset (50) | Task rows per native message. Overflow continues in another message.                                                                                                   |

Show the tool log while hiding raw command/exec text:

```json
{
  "channels": {
    "slack": {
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

### Top-level turns

In `progress` mode, a turn without a reply-thread target posts no preview or progress message unless you explicitly select a presentation. This includes channel replies with effective `replyToMode: "off"` and plain top-level DMs. These turns use a temporary typing reaction and deliver the final answer once. Any explicit `streaming.progress` setting, such as `commentary: true` or a custom `label`, opts top-level turns into a preview. `nativeTaskCards: true` only affects threads. An empty `streaming.progress` object, or only `streaming.mode: "progress"`, keeps the quiet default. This applies to the effective settings after root and account overrides merge.

### Native task cards

For threaded turns, including Agent View, Assistant View, and Slack-managed threads, the whole turn is one streamed message with a live plan/task card that ends with the answer in the same message.

- By default, card rows are the model's commentary: each short note the model writes between tool calls becomes a row, the newest in progress. Commentary appears only on the card. Tool calls do not get rows, and intermediate tool failures are hidden. Authored plan steps and approval requests get their own rows.
- With `progress.toolProgress: true`, the card shows per-tool rows, including tool failures, and commentary streams as message text.
- The card appears only once tool or plan activity is still running after a short delay, so a plain question gets no card. Routine updates coalesce at one-second intervals.
- While the turn runs, the card is titled **Working**. After 30 seconds on one activity, the newest row shows elapsed time, such as `Running the full test suite. · 2m 15s`. Before the first commentary, one row names the running tool (with its command when `commandText` is `raw`), otherwise `Thinking`.
- Finished cards are titled **Completed**, **Failed**, or **Stopped** unless `progress.label` is set. **Waiting for results** means the agent paused for a follow-up; **No final reply** means the turn ended without a visible reply.
- If Slack already closed the stream when a turn fails, OpenClaw posts a separate **Failed** card in the thread.

### Block Kit and compact progress

Set `progress.nativeTaskCards: false` to use the Block Kit session card. It shows commentary, italic narration and reasoning, and actionable approval requests. The card adds no emoji, bold text, or status headings, except a plain Failed line. A card is posted only once it has something to show. A working or successful card whose last visible row goes away is deleted. Failed turns keep their card marked Failed, and a failed turn with no reply posts a plain Failed card. With `progress.toolProgress: true`, the detailed card adds recent tool activity, a plan checklist with a completed-step count, error and recovery rows, and tool/file/time totals. Finished detailed cards keep only file diff totals.

Set `progress.style: "compact"` for one plain-text progress draft. Setting `progress.toolProgress: false` explicitly also selects compact style when `style` is unset. Set `style: "card"` to keep a card with `toolProgress: false`, or to use a Block Kit card for top-level turns. Commentary appears as italic text. The final response is posted as a new message, then the preview is deleted after Slack confirms delivery.

```json5
{
  channels: {
    slack: {
      streaming: {
        mode: "progress",
        progress: {
          style: "compact",
          label: false,
          commentary: true,
          toolProgress: false,
        },
      },
    },
  },
}
```

With replies `off` in a channel, a reply under a live Block Kit card or compact progress message stays in the original session. The progress message stays as the thread parent, and the final answer still appears in the channel. With `partial` or `block`, a reply under a live answer preview uses normal thread routing.

For streamed preambles, Slack waits for the first complete preamble before it creates the message, so the notification contains the full thought.

### Session links

Cards link the session with **Open in OpenClaw** only when `gateway.publicOrigin` is set and the Control UI is not disabled with `gateway.controlUi.enabled: false`. If the Control UI is served below a path prefix, also set `gateway.controlUi.basePath`. When a turn spawns visible work sessions, the finished card links to them with **Open work session** (up to five links); hidden subagents do not replace the conversation link.

### Delivery rules

- Native text streaming and Slack session status need a reply thread. Thread selection follows `replyToMode`.
- If someone replies in the thread while a native progress card is visible, the next update or the final answer appears in a new message below their reply.
- Top-level Slack DMs stay off-thread by default. Agent View and Assistant View keep their thread-based native progress.
- Custom outbound username/icon settings keep previews enabled. The preview stays app-authored and the customized final is delivered separately, because Slack does not allow deletion of impersonated messages.
- Media, non-text payloads, compact progress finals, oversized text, split block payloads, and failed edits use normal delivery.
- If native streaming expires or is rejected mid-turn, later progress uses a temporary draft and the final reply uses normal delivery. Stop requests still suppress later output.
- Slack HTTP 429 rejections are retried up to twice after Slack's `Retry-After` delay.
- If Slack rejects a stream for the recipient, scope, or size (`msg_too_long`), buffered text falls back to normal delivery. An ambiguous streaming failure reports failure and does not resend text Slack may already have accepted.

Use draft preview instead of Slack native text streaming:

```json5
{
  channels: {
    slack: {
      streaming: {
        mode: "partial",
        nativeTransport: false,
      },
    },
  },
}
```

Legacy keys are not read at runtime. Run `openclaw doctor --fix` to rewrite them:

| Legacy key                                                        | Current key                                                                    |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `channels.slack.streamMode` (`replace \| status_final \| append`) | `channels.slack.streaming.mode`                                                |
| boolean `channels.slack.streaming`                                | `channels.slack.streaming.mode` and `channels.slack.streaming.nativeTransport` |
| `channels.slack.chunkMode`                                        | `channels.slack.streaming.chunkMode`                                           |
| `channels.slack.nativeStreaming`                                  | `channels.slack.streaming.nativeTransport`                                     |

### Reasoning cards

With `agents.defaults.reasoningDefault: "stream"` (or a per-agent `reasoningDefault`), native Slack progress cards show reasoning as short 🧠 task rows. The newest row stays in progress until the reasoning phase ends.

- Detailed cards (`progress.toolProgress: true`) interleave reasoning and tool rows. Finished detailed cards use `Thought for <n>s, <k> tool calls` unless `progress.label` is set.
- Quiet cards (`progress.toolProgress: false`) show reasoning below their summary row, without tool rows.

`progress.maxLines` caps all task rows per native message: reasoning, tool, plan, summary, and attention rows. When unset, native messages hold up to Slack's [50-row limit](https://docs.slack.dev/reference/block-kit/blocks/plan-block/).

#### Continuation messages

Native progress turns continue in a new message in the same thread when they approach Slack's size or row limits, or once the stream is eight minutes old (Slack closes native streams after about ten minutes). The old card closes as `Thinking, continued below` and the next opens as `Thinking, continued`. Rows still in progress on the closed card are marked complete; running tools continue on later messages.

The answer appears under the last card when it fits, otherwise in its own message. Slack may display continuation cards in bursts, and a thread's working status can hide streamed cards until it clears.

```json5
{
  channels: {
    slack: {
      streaming: {
        mode: "progress",
        progress: { toolProgress: true },
      },
    },
  },
}
```

## Typing reaction fallback

`typingReaction` adds a temporary reaction to the inbound Slack message while OpenClaw processes a reply, then removes it. Thread replies use Slack's `processing` session status instead.

Resolution order:

- `channels.slack.accounts.<accountId>.typingReaction`
- `channels.slack.typingReaction`
- `"hourglass_flowing_sand"` for default `progress` turns without a reply thread or an explicit progress presentation; otherwise no typing reaction.

Slack expects shortcodes. Use `""` to disable the typing reaction, including the default for quiet top-level turns.

## Question buttons

When an `ask_user` question is answered, canceled, or expires, OpenClaw updates the question card with its outcome. Only that question's answer buttons are removed.

## Commands and slash behavior

Slash commands appear in Slack as a single configured command or as multiple native commands. `channels.slack.slashCommand` defaults:

| Key             | Default         |
| --------------- | --------------- |
| `enabled`       | `false`         |
| `name`          | `"openclaw"`    |
| `sessionPrefix` | `"slack:slash"` |
| `ephemeral`     | `true`          |

```txt
/openclaw /help
```

Native commands need [additional manifest settings](/channels/slack/manifest-and-scopes#additional-manifest-settings) and `channels.slack.commands.native: true` (or `commands.native: true` globally). Native command auto-mode is **off** for Slack, so `commands.native: "auto"` does not enable them.

```txt
/help
```

Native argument menus render as one of these, in priority order:

- 3-5 short-enough options: an overflow ("...") menu
- more than 100 options, with async option filtering available: external select
- 1-2 options, or any option whose encoded value is too long for a select: button blocks
- otherwise (6-100 options, or more than 100 without async filtering): static select menu, chunked at 100 options per menu

```txt
/think
```

Slash sessions use isolated keys like `agent:<agentId>:slack:slash:<userId>` and route command executions to the target conversation session with `CommandTargetSessionKey`.

## Threading, sessions, and reply tags

- DMs route as `direct`; channels as `channel`; MPIMs as `group`.
- Route bindings accept raw peer IDs and Slack target forms such as `channel:C12345678`, `user:U12345678`, and `<@U12345678>`.
- With default `session.dmScope=main`, ordinary Slack DMs use the agent main session. Agent View roots and Assistant View threads stay isolated as `:thread:<threadTs>` sessions; see [Agent View DMs](#agent-view-dms).
- Channel sessions: `agent:<agentId>:slack:channel:<channelId>`. Top-level channel messages stay on this session, even when `replyToMode` is not `off`.
- Channel, MPIM, Agent View, and Assistant View thread replies use the parent `thread_ts` as a session suffix (`:thread:<threadTs>`). Ordinary DM reply threads stay on the base DM session but still load their Slack thread as context.
- An eligible top-level channel root that is expected to start a visible thread is seeded into `agent:<agentId>:slack:channel:<channelId>:thread:<rootTs>`, so the root and its replies share one session. This applies to `app_mention` events, bot or mention-pattern matches, and `requireMention: false` channels with `replyToMode` not `off`.
- In a channel or group DM, a reply under the original request stays with the running task, even with `replyToMode: "off"`. Channel replies still follow the mention policy. After the task finishes, new replies use the normal thread session.
- Thread follow-ups keep permitted root text as context, including after compaction. Queued follow-ups read the current root when their turn starts, including edits received while another turn was active, even if `historyLimit` is `0`. Forwarded messages keep both the added note and the quoted text, and label the quote with the original author's name when Slack provides it.

| Key                                                   | Type                                   | Default  | Description                                                                                                                                                                                                                                                                         |
| ----------------------------------------------------- | -------------------------------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `channels.slack.replyToMode`                          | `off` \| `first` \| `all` \| `batched` | `off`    | Outbound reply threading.                                                                                                                                                                                                                                                           |
| `channels.slack.replyToModeByChatType`                | object                                 | unset    | Per `direct` \| `group` \| `channel` override.                                                                                                                                                                                                                                      |
| `channels.slack.channels.<id>.replyToMode`            | as above                               | unset    | Per-channel override for channel and private-channel messages.                                                                                                                                                                                                                      |
| `channels.slack.dm.replyToMode`                       | as above                               | unset    | Legacy fallback for direct chats.                                                                                                                                                                                                                                                   |
| `channels.slack.thread.historyScope`                  | `thread` \| `channel`                  | `thread` | History source for thread sessions.                                                                                                                                                                                                                                                 |
| `channels.slack.thread.inheritParent`                 | boolean                                | `false`  | Inherit the parent session in new thread sessions.                                                                                                                                                                                                                                  |
| `channels.slack.thread.initialHistoryLimit`           | number                                 | `20`     | Existing thread messages fetched when a thread session starts. `0` disables. Bounded by `historyLimit` in rooms.                                                                                                                                                                    |
| `channels.slack.implicitMentions.replyToBot`          | boolean                                | `true`   | A reply to the bot's own message bypasses mention gating.                                                                                                                                                                                                                           |
| `channels.slack.implicitMentions.threadParticipation` | boolean                                | `true`   | A plain follow-up bypasses mention gating when the bot already replied in the thread or is still handling an explicitly addressed turn. An unanswered turn adds no lasting participation. `false` disables this bypass. Doctor migrates the former `thread.requireExplicitMention`. |
| `requireMentionInBotThreads`                          | boolean                                | unset    | In threads this bot started: `false` allows unmentioned replies; `true` requires a mention. Root, account, or channel scope. See [bot-created threads](/channels/slack/access-control#bot-created-threads).                                                                         |

Account overrides for implicit mentions live at `channels.slack.accounts.<id>.implicitMentions`; shared defaults at `channels.defaults.implicitMentions`.

Manual reply tags:

- `[[reply_to_current]]`
- `[[reply_to:<id>]]`

When reply threading is enabled, streaming replies honor the final answer's explicit target. If it differs from the preview's thread, the final answer is sent separately.

<Note>
`replyToMode="off"` disables optional outbound reply threading, including explicit `[[reply_to_*]]` tags. Agent View and Assistant View replies and status stay on the visible root regardless. It does not flatten inbound thread sessions. Telegram differs: it honors explicit tags in `"off"` mode, because Telegram replies stay visible inline.
</Note>

`message` tool thread behavior:

- `replyBroadcast: true` with `action: "send"` and `threadId` or `replyTo` also broadcasts the thread reply to the parent channel (Slack `reply_broadcast`). It works for text and Block Kit sends, not media uploads, including when the tool targets a channel such as `channel:C123`.
- A `message` call inside a Slack thread that targets the same channel inherits the thread according to the effective `replyToMode`. Set `topLevel: true` (or `threadId: null`) on `send` or `upload-file` to post a new parent-channel message.

Delayed `sessions_send` completions and visible `sessions_spawn` completions keep the request's destination. With `replyToMode: "off"`, a top-level request stays top-level; a request inside a Slack thread stays in that thread.

### Agent View DMs

Slack Agent View (`features.agent_view`) is Slack's messaging experience for AI apps. In the app's **Messages** tab, each top-level composer message starts a new root that Slack threads; follow-ups go inside that root's thread. OpenClaw treats every root as a separate conversation:

- Each root gets a `:thread:<rootTs>` suffix on the base session that `session.dmScope` selects. With `per-channel-peer`: `agent:main:slack:direct:U12345678:thread:1777244748.777299`. With `main`: `agent:main:main:thread:1777244748.777299`.
- Follow-ups in the root's thread stay on that session. A new top-level message starts a new session.
- Replies and thread status stay on the visible root regardless of `replyToMode`.
- Slack's active-view entities (`app_context`) reach the agent only as structured untrusted context. A DM without `app_context` clears the entities for that turn.

OpenClaw detects Agent View from an `app_context_changed` event, a DM that carries `app_context`, or Slack's response to the suggested-prompts call made when a member opens the **Messages** tab. A DM whose `thread_ts` equals its `ts` is a Slack-managed root. Until a signal is seen, a plain DM root follows ordinary DM routing.

Detection survives Gateway restarts once the Slack app ID is known. Socket Mode reads the app ID from the app token at startup. HTTP mode learns it from the first signed event and logs `slack app id <id> learned from signed event`. Relay mode keeps detection only for the running process. Apps on `features.assistant_view` keep Assistant View threads; see [Additional manifest settings](/channels/slack/manifest-and-scopes#additional-manifest-settings).

### Recent room history

Admitted channel and group turns fetch a recent window from Slack, including after a Gateway restart.

| Key                                        | Default | Maximum | Description                                                                                                                     |
| ------------------------------------------ | ------- | ------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `channels.slack.historyLimit`              | `50`    | 200     | Room window. Falls back to `messages.groupChat.historyLimit`. `0` disables room history, including initial room thread history. |
| `channels.slack.dmHistoryLimit`            | `0`     | 200     | Observed DM context. `0` disables.                                                                                              |
| `channels.slack.dms.<userId>.historyLimit` | `0`     | 200     | Per-DM override.                                                                                                                |

Account overrides apply. The JSON integer maximum (`9007199254740991`) selects each key's default. These keys also control embedded session transcript trimming, where `0` means no trimming.

- With `requireMention: true`, messages that fail the mention gates do not start turns or history reads.
- Slack is the source: edits, deletions, retention, token scopes, and availability govern what is retrieved. OpenClaw keeps no separate archive.
- The current message, debounced source messages, and later messages are excluded. Unchanged requests that already have a completed answer in the session transcript are not quoted again.
- Thread-scoped history reads only that thread and stops after three pages. If that does not reach the recent end, OpenClaw logs an omission. Initial read failures omit history but keep the message. A transient deferred refresh may retain the previously prepared window, including confirmed matching edits received during that refresh. Deleted or inaccessible history remains omitted. Required opening-message reads follow the separate retry behavior below.
- With `thread.historyScope: "channel"`, the recent window uses the channel timeline; initial thread seeding stays separate.
- Recent-window media recovery tries at most four image attachments. With thread-scoped history, the first mention in an existing thread also recovers images from earlier replies in the initial history window.
- Before a thread reply runs, OpenClaw rereads the opening message. If Slack is still temporarily unavailable after its API retries, the turn stops with a visible retry notice instead of answering without the opener or using a stale copy. Deleted or inaccessible openers remain omitted.
- On the first reply in a room thread the bot started, the assistant receives its full opening message, even if `historyLimit` or `thread.initialHistoryLimit` is `0`.

`message(action="read")` pages through older Slack messages, subject to Slack access and retention.

## Voice input

To speak to OpenClaw in Slack, send a Slack audio clip to the OpenClaw app.

- **[Slack audio clips](https://slack.com/help/articles/4406235165587-Record-audio-and-video-clips-in-Slack)** are Slack files you can post in an OpenClaw DM, channel, or thread. OpenClaw downloads the clip with the bot token and sends it through the [audio transcription pipeline](/nodes/audio). The recommended manifest includes the required `files:read` scope. Clips follow Slack file-retention policy.
- **[Slackbot voice dictation](https://slack.com/help/articles/202026038-How-to-use-Slackbot)** is a Slack-owned feature in the user's private Slackbot conversation. Slack sends no audio or dictation event to third-party apps, so OpenClaw cannot receive it.

In a channel with `requireMention: true`, a captionless audio clip can pass the gate by speaking a configured mention pattern (`agents.entries.*.groupChat.mentionPatterns`, falling back to `messages.groupChat.mentionPatterns`). OpenClaw authorizes the sender before it downloads the clip and admits it only when the transcript matches. A nonmatching transcript is discarded with the clip. Speech cannot carry a native `@bot` mention, so configure a spoken-name pattern or type a mention. Transcript echoes are sent only after admission.

## Media, chunking, and delivery

### Inbound attachments

Slack files are downloaded from Slack's private URLs with the bot token and written to the media store. File placeholders include the Slack `fileId` so agents can fetch the original with `download-file`. If a download stalls or fails, the message is still processed with the file placeholder.

The per-file cap is `channels.slack.accounts.<id>.mediaMaxMb`, then `channels.slack.mediaMaxMb`, then `agents.defaults.mediaMaxMb`, then Slack's 1 GB file limit. A changed cap applies to the next message or `downloadFile` call without a restart.

SSH sandboxes copy files up to the largest of 50 MiB, `agents.defaults.mediaMaxMb`, and the Slack account or channel `mediaMaxMb`. Remote workspaces on another host copy up to 50 MiB, or `agents.defaults.mediaMaxMb` when higher. For a file over its limit, the agent gets a note with the file name, size, and limit, and the turn still runs.

### Outbound text and files

- Text chunks use `channels.slack.textChunkLimit` (default `8000`, capped at Slack's message-length limit).
- `channels.slack.streaming.chunkMode="newline"` enables paragraph-first splitting.
- File sends use Slack upload APIs and can reply in threads (`thread_ts`). Long captions use the first chunk as the upload comment and send the rest as follow-up messages.
- Text and context blocks preserve code formatting and literal backslashes.
- The outbound media cap is `channels.slack.mediaMaxMb` when set; otherwise MIME-kind defaults from the media pipeline.
- Block Kit sections keep all fields, within Slack's block limits and 40,000-character message text limit.

### Delivery targets

Use `user:<id>` for DMs and `channel:<id>` for channels. Text and block sends can post directly to a user ID. File uploads and threaded sends to a user ID resolve the DM conversation first.

## Attachment media reference

Audio clips can be transcribed, images can go through media understanding or directly to a vision-capable reply model, and other files remain available as file context.

### Downloading an attachment by file ID

The `message` tool's `download-file` action needs a Slack `fileId` from a message or file placeholder. It uses the current Slack channel unless you give `channelId`. An explicit `threadId` also requires the file to be shared in that thread. Images up to 20 MB return as image content; larger images return a saved file path.

OpenClaw checks the channel's access policy and fresh `files.info` share evidence before it downloads. Read credentials, Slack/GovSlack host restrictions, HTTPS and redirect checks, and `channels.slack.mediaMaxMb` apply.

### Supported media types

| Media type                     | Source               | Behavior                                                                          | Notes                                                                   |
| ------------------------------ | -------------------- | --------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Slack audio clips              | Slack file URL       | Downloaded and routed through audio transcription                                 | Requires `files:read` and a working `tools.media.audio` model or CLI    |
| JPEG / PNG / GIF / WebP images | Slack file URL       | Downloaded and attached to the turn for vision-capable handling                   | Per-file cap: `channels.slack.mediaMaxMb` (default 1 GB, Slack's limit) |
| PDF files                      | Slack file URL       | Downloaded and exposed as file context for tools such as `download-file` or `pdf` | Not converted into image-vision input                                   |
| Other files                    | Slack file URL       | Downloaded when possible and exposed as file context                              | Binary files are not treated as image input                             |
| Thread replies                 | Thread starter files | Root-message files can be added as context when the reply has no direct media     | File-only starters use an attachment placeholder                        |
| Multi-file messages            | Multiple Slack files | Each file is evaluated independently                                              | Capped at eight files per message                                       |

### Inbound pipeline

1. OpenClaw downloads the file from Slack's private URL with the bot token.
2. The file is written to the media store.
3. Media paths and content types are added to the inbound context.
4. Audio clips go to transcription; image-capable model and tool paths can use images from the same context.
5. Other files remain available as file metadata or media references.

### Thread-root attachment inheritance

- If a thread reply has no direct media, files and forwarded/shared image or file attachments from the root message can be added as thread-starter context.
- Root media is added only while seeding a new or reset thread session, not on later text-only replies.
- Direct reply attachments take precedence over root attachments.
- A files-only root is represented with an attachment placeholder.

### Multi-attachment handling

- Each attachment is processed independently, in Slack's file order, and references are combined in the message context.
- A failed download does not block others. Failed or blocked files stay in the context with a short reason and produce one warning each.
- Files beyond the eight-file limit are not downloaded and carry an `omitted: 8-file limit` reason. Long unavailable-file lists are truncated but keep the total count.

### Size, download, and model limits

- **Size cap**: 1 GB per file by default (Slack's limit), set with `channels.slack.mediaMaxMb`. A file over the cap is listed as unavailable with the cap, a request for a smaller file, and the setting to raise.
- **Audio transcription cap**: the selected audio-capable `tools.media.models[]` entry's `maxBytes` also applies.
- **Download failures**: files Slack cannot serve, expired URLs, inaccessible or oversize files, and Slack auth/login HTML responses are skipped, not reported as unsupported formats.
- **Vision model**: image analysis uses the reply model when it supports vision, or `agents.defaults.imageModel`.

### Known limits

| Scenario                                      | Behavior                                                                           | Workaround                                                                    |
| --------------------------------------------- | ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Expired Slack file URL                        | File skipped; no error shown                                                       | Re-upload the file in Slack                                                   |
| Audio transcription unavailable               | Clip remains attached but no transcript is produced                                | Configure `tools.media.audio` or install a supported local transcription CLI  |
| Captionless clip does not pass a mention gate | Dropped after private speculative transcription; transcript and download discarded | Configure a spoken-name mention pattern, add a typed bot mention, or use a DM |
| Vision model not configured                   | Images are stored as media references but not analyzed                             | Configure `agents.defaults.imageModel` or use a vision-capable reply model    |
| Files over a configured `mediaMaxMb`          | Skipped; the reason names the cap and the key                                      | Increase `channels.slack.mediaMaxMb` (no restart needed)                      |
| Forwarded/shared attachments                  | Text and Slack-hosted image/file media are best-effort                             | Re-share directly in the OpenClaw thread                                      |
| PDF attachments                               | Stored as file context, not routed through image vision                            | Use `download-file` for file metadata or the `pdf` tool for PDF analysis      |

<a id="related-documentation" />See also [Media understanding](/nodes/media-understanding), [Audio and voice notes](/nodes/audio), and the [PDF tool](/tools/pdf).

## Native charts

When a reply has both authored text and presentation blocks, OpenClaw does not repeat text the blocks already show. Authored Markdown uses the Slack account's formatting settings.

Slack's [`data_visualization` Block Kit block](https://docs.slack.dev/reference/block-kit/blocks/data-visualization-block/) renders line, bar, area, and pie charts in messages. OpenClaw maps the portable `presentation` `chart` block to it. Only normal `chat:write` access is needed: no extra scope, upload, renderer, or Slack setting. Slack publishes no paid-plan restriction for app-sent charts. Charts are message-only, not App Home, modal, or Canvas content.

```json
{
  "blocks": [
    {
      "type": "chart",
      "chartType": "bar",
      "title": "Quarterly revenue",
      "categories": ["Q1", "Q2"],
      "series": [{ "name": "Revenue", "values": [120, 145] }],
      "xLabel": "Quarter"
    }
  ]
}
```

Slack's limits are checked before native rendering:

- title and optional axis labels: 50 characters
- pie: 1-12 positive segments
- line/bar/area: 1-12 uniquely named series and 1-20 shared categories
- segment, category, and series labels: 20 characters
- every series has one finite value for every category; non-pie values may be negative
- at most two charts per message; more charts continue in follow-up messages, in order

Every chart also carries a text representation for screen readers, notifications, session mirroring, and clients that cannot render it. Other channels receive the same chart data as text unless they support native charts.

## Native tables

Slack's [`data_table` Block Kit block](https://docs.slack.dev/reference/block-kit/blocks/data-table-block/) renders rows and columns in messages. OpenClaw maps an explicit `presentation` `table` block to `data_table`, not to Slack's legacy [`table` block](https://docs.slack.dev/reference/block-kit/blocks/table-block/). Only normal `chat:write` access is needed.

```json
{
  "blocks": [
    {
      "type": "table",
      "caption": "Open pipeline",
      "headers": ["Account", "Stage", "ARR"],
      "rows": [
        ["Acme", "Won", 125000],
        ["Globex", "Review", 82000]
      ],
      "rowHeaderColumnIndex": 0
    }
  ]
}
```

Header and string cells map to Slack `raw_text` cells; numeric cells map to `raw_number` for native sorting and filtering. `rowHeaderColumnIndex` marks that zero-based column as row headers.

Slack's `data_table` limits are checked before native rendering:

- 1-20 columns
- 1-100 data rows, plus the header row
- the same number of cells in every row
- at most 10,000 characters across all table cells in one message

A table that cannot render natively becomes complete text, split into ordered chunks if needed. Table edits that do not fit fail with a size error instead of dropping rows.

Every native table carries a text representation. Chart and table values stay literal in it, so cell data such as `<@U123>` does not become a mention. If Slack rejects native chart or table blocks with `invalid_blocks`, OpenClaw removes the native data blocks, keeps sibling blocks such as buttons and selects, and sends the complete chart and table text with Slack formatting disabled. Slash-command replies stay within Slack's five-call `response_url` budget, or fail before posting a batch.

Only explicit `presentation` table blocks become native tables. Markdown pipe tables stay as authored text. Trusted Slack-native producers can still pass raw blocks through `channelData.slack.blocks`; portable agent, CLI, and plugin output should use `presentation`.

Inbound pasted spreadsheet content (a legacy `table` block in top-level blocks or attachments) reaches the agent as delimiter-safe TSV in live input, thread context, and `read` actions. Rich-text dates without Slack fallback text render as ISO UTC instants, such as `2023-11-14T22:13:20.000Z`.

## Plugin-owned modal submissions

Slack plugins that register an interactive handler can receive modal `view_submission` and `view_closed` events. Route a modal to the plugin with one of these:

- Set `callback_id` to `openclaw:<namespace>:<payload>`.
- Or keep an existing `callback_id` and put `pluginInteractiveData: "<namespace>:<payload>"` in the modal `private_metadata`.

The handler receives `ctx.interaction.kind` (`view_submission` or `view_closed`), normalized `inputs`, and the raw `stateValues` object. Callback-id routing alone invokes the handler; include the modal `private_metadata` user/session routing fields when the modal should also produce an agent-visible system event. The agent receives a compact, redacted `Slack interaction: ...` system event. If the handler returns `systemEvent.summary`, `systemEvent.reference`, or `systemEvent.data`, those fields are included in that event.

## Native approvals in Slack

Slack can act as a native approval client with Block Kit buttons, instead of the Web UI or terminal. With `interactivity` enabled in the Slack app, approval prompts render as buttons in the conversation. When buttons are present, they are the primary approval path; a manual `/approve` command appears only when chat approvals are unavailable. Same-chat `/approve` also works in Slack channels and DMs that support commands.

| Key                                      | Type                          | Default | Description                                                                    |
| ---------------------------------------- | ----------------------------- | ------- | ------------------------------------------------------------------------------ |
| `channels.slack.execApprovals.enabled`   | `true` \| `"auto"` \| `false` | unset   | Native exec approval delivery. Unset or `false` disables it.                   |
| `channels.slack.execApprovals.approvers` | string[]                      | unset   | Exec approvers. Falls back to `commands.ownerAllowFrom`.                       |
| `channels.slack.execApprovals.target`    | `dm` \| `channel` \| `both`   | `dm`    | Where exec approval prompts go.                                                |
| `agentFilter`, `sessionFilter`           | filters                       | unset   | Limit which requests Slack handles.                                            |
| `approvals.plugin.slack.approvers`       | string[]                      | unset   | Default Slack plugin reviewers. An explicit empty list denies Slack decisions. |
| `approvals.plugin.slack.plugins`         | object                        | unset   | Reviewer overrides for a native tool plugin and individual tools.              |

- Native exec approvals need `enabled: true` or `"auto"` and at least one resolved exec approver.
- Plugin approvals use Slack buttons when Slack is the native approval client for the originating session, when `approvals.plugin` routes to the originating Slack session or a Slack target, or when a nonempty `approvals.plugin.slack` reviewer list applies. Plugin approval DMs use those reviewers; without them, `channels.slack.allowFrom`, named-account `allowFrom`, or the account default route.
- Disabling Slack exec approvals does not disable plugin approvals enabled through `approvals.plugin`.
- Reviewer IDs are raw `U…`/`W…` IDs in the selected account or `team:<workspace-id>:user:<user-id>`. See [Plugin permission requests](/plugins/plugin-permission-requests#route-approval-prompts) for precedence and tool keys.
- Approver authorization is enforced: exec-only approvers cannot approve plugin requests.
- For Enterprise Grid org installs, the originating event's workspace is used for the prompt, approver DM, button callback, and final update. Delivery is blocked when an org-installed account lacks that workspace scope.
- If Slack may have received a card but the reply is lost, OpenClaw does not send a second prompt.

Use command owners as approvers:

```json5
{
  channels: {
    slack: {
      execApprovals: { enabled: "auto" },
    },
  },
  commands: {
    ownerAllowFrom: ["slack:U12345678"],
  },
}
```

Override approvers and deliver to the origin chat too:

```json5
{
  channels: {
    slack: {
      execApprovals: {
        enabled: true,
        approvers: ["U12345678"],
        target: "both",
      },
    },
  },
}
```

Shared `approvals.exec` and `approvals.plugin` forwarding are separate: use them to route prompts to other chats or out-of-band targets. Slack native delivery suppresses plugin forwarding only when Slack handles the request natively. See [Exec approvals](/tools/exec-approvals).

## Events and operational behavior

- Message edits/deletes, reaction add/remove, member join/leave, channel created/renamed, and pin add/remove events become system events.
- Thread broadcasts ("Also send to channel" replies) are processed as normal user messages.
- If the system-event queue is full, the warning counts waiting notices by source (for example `slack:reaction`) and names the refused source; unknown sources appear as `unknown`.
- Reaction, pin, member, edit/delete, and interaction events are dropped when OpenClaw cannot learn the conversation type. Grant the manifest's `channels:read`, `groups:read`, and `mpim:read` scopes to avoid this.
- When the bot joins an allowed channel, it posts one introduction based on the channel name, purpose or topic, and recent messages. Never in DMs. Disable with `channels.slack.joinIntro: false` or per account with `channels.slack.accounts.<accountId>.joinIntro`. See [group join introductions](/channels#group-join-introductions).
- `channel_id_changed` can migrate channel config keys when `configWrites` is enabled.
- Channel topic/purpose and Agent View `app_context` are untrusted context.
- Thread starter and initial thread-history context are filtered by configured sender allowlists.
- Block actions, shortcuts, and modal interactions emit structured `Slack interaction: ...` system events:
  - block actions: selected values, labels, picker values, and `workflow_*` metadata
  - global shortcuts: callback and actor metadata, routed to the actor's direct session
  - message shortcuts: callback, actor, channel, thread, and selected-message context
  - modal `view_submission` and `view_closed` events with routed channel metadata and form inputs

Define global or message shortcuts in your Slack app with any non-empty callback ID. OpenClaw applies the same DM/channel sender policy as other interactions. Trigger IDs and response URLs are redacted from agent context.

A channel `users` list governs shortcuts, buttons, and modals in that channel. Only `commands.ownerAllowFrom` owners can use them without being on the list; DM allowlists and pairing approvals do not grant that exception. Approval controls keep their own authorization.

### Presence events

Slack does not send presence changes to apps. OpenClaw can instead poll [`users.getPresence`](https://docs.slack.dev/reference/methods/users.getPresence/) for human participants whose messages passed Slack access and routing checks. The bot token needs `users:read`, included in the recommended manifest.

```json5
{
  channels: {
    slack: {
      presenceEvents: {
        mode: "auto",
        prompt: "Do not send a greeting. Stay silent.",
      },
      channels: {
        C0123456789: { presenceEvents: { mode: "on" } },
        C0987654321: { presenceEvents: { mode: "off" } },
      },
    },
  },
}
```

| Mode            | Behavior                                                                                                                             |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `off` (default) | No polling.                                                                                                                          |
| `auto`          | DMs, MPIMs, and Slack threads active in the last 24 hours with at most 8 observed human participants. No top-level channel sessions. |
| `on`            | The same conversations without the participant cap, plus top-level channel sessions.                                                 |

Use `channels.<channel-id>.presenceEvents` to force or suppress one channel.

OpenClaw polls at most 45 workspace-user pairs per minute per Slack account and wakes only on an observed `away` to `active` transition. An 8-hour cooldown applies per account, workspace, and user. The event goes to that person's most recently active eligible conversation and tells the agent to check memory and timezone context before it sends one short greeting or stays silent.

The event includes `observed_away_at_ms`, `observed_active_at_ms`, and `observed_away_duration_ms`. The duration is between sampled states, not exact time away, and it records what Slack reported, not whether the person was at the keyboard.

`presenceEvents.prompt` replaces the default greeting guidance; `channels.<channel-id>.presenceEvents.prompt` overrides it per channel. It is limited to 20,000 characters. An empty string omits event guidance and leaves the decision to workspace instructions such as `AGENTS.md`. Enterprise Grid org-wide installs poll a workspace only after an authorized event identifies it.
