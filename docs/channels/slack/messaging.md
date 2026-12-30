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

Reply threading, history, chunking, streaming, reaction, and unfurl settings apply to the next message without reconnecting Slack.

## Ack reactions

OpenClaw can add an emoji to an inbound message while it processes it. With `messages.statusReactions.enabled: true`, a failure briefly shows an error reaction.

### Emoji (`ackReaction`)

The first value set wins: `channels.slack.accounts.<accountId>.ackReaction`, `channels.slack.ackReaction`, `messages.ackReaction`, then the agent identity emoji (`agents.entries.*.identity.emoji`, else `"eyes"`). Use Slack shortcodes. `""` disables the reaction.

### Scope (`messages.ackReactionScope`)

There is no Slack account or channel override.

| Value                      | Reacts on                                                                       |
| -------------------------- | ------------------------------------------------------------------------------- |
| `"all"`                    | DMs and groups, including ambient room events                                   |
| `"direct"`                 | DMs only                                                                        |
| `"group-all"`              | every group message except ambient room events (no DMs)                         |
| `"group-mentions"` default | group messages that mention the bot, or opted-in group mentionables; **no DMs** |
| `"off"` / `"none"`         | never                                                                           |

With the default scope, a message that [joins a running task](/concepts/queue-steering), DMs included, gets 👍 if the bot has not reacted to it. An empty `ackReaction` or message-tool-only replies turn this off.

## Text streaming

`channels.slack.streaming.mode` controls live previews:

| Mode                 | Behavior                                                                                                                                                       |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `off`                | No live preview.                                                                                                                                               |
| `partial`            | Replace the preview text with the latest partial output.                                                                                                       |
| `block`              | Append chunked preview updates.                                                                                                                                |
| `progress` (default) | Structured progress in a reply thread: a native task card when Slack supports it, else a Block Kit session card. Outside reply threads, only the final answer. |

Keys under `channels.slack`:

| Key                                  | Default    | Description                                                                                                                            |
| ------------------------------------ | ---------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `streaming.nativeTransport`          | `true`     | Use Slack native text streaming in `partial` mode. `false` uses a draft preview.                                                       |
| `streaming.chunkMode`                | unset      | `"newline"` splits outbound text paragraph-first.                                                                                      |
| `streaming.progress.toolProgress`    | `false`    | Add per-tool rows to the native card, or tool activity, plan checklist, and totals to the Block Kit card.                              |
| `streaming.preview.toolProgress`     | `true`     | Tool previews in `partial` and `block` modes.                                                                                          |
| `streaming.progress.commandText`     | `"status"` | `"status"` hides raw command/exec text. `"raw"` shows it. Also `streaming.preview.commandText`.                                        |
| `streaming.progress.commentary`      | unset      | Unset: native cards show model commentary as rows. `false` shows the latest commentary as the card title.                              |
| `streaming.progress.nativeTaskCards` | `true`     | `false` uses the Block Kit session card for threaded turns.                                                                            |
| `streaming.progress.style`           | unset      | `"compact"` posts one plain-text progress draft. `"card"` keeps a card. Unset uses a card unless `toolProgress` is explicitly `false`. |
| `streaming.progress.label`           | unset      | Card title string, or `false`.                                                                                                         |
| `streaming.progress.maxLines`        | unset (50) | Task rows per native message (2-50). Overflow continues in another message.                                                            |

Show the tool log while hiding raw command text:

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

Legacy keys `channels.slack.streamMode`, boolean `channels.slack.streaming`, `channels.slack.chunkMode`, and `channels.slack.nativeStreaming` are not read at runtime. Run `openclaw doctor --fix` to rewrite them.

### Top-level turns

In `progress` mode, a turn without a reply thread (a top-level DM, or a channel with `replyToMode: "off"`) shows only a temporary typing reaction, then the final answer. Any explicit `streaming.progress` setting except `nativeTaskCards: true`, such as `commentary: true`, opts these turns into a preview.

### Native task cards

For threaded turns, one streamed message holds a live card and ends with the answer.

- By default, rows are the model's commentary, plan steps, and approval requests. Tool calls and intermediate tool failures appear only with `progress.toolProgress: true`.
- The card appears only when activity lasts beyond a short delay, so a plain question gets none.
- A finished card is titled **Completed**, **Failed**, or **Stopped** unless `progress.label` is set. **Waiting for results** means the agent paused for a follow-up. **No final reply** means the turn ended without a visible reply.

### Block Kit and compact progress

The Block Kit card shows commentary, narration, reasoning, and approval requests, plus tool activity, a plan checklist, and totals with `progress.toolProgress: true`. Failed turns keep a card marked Failed.

Compact style posts one plain-text draft. The final answer is a new message, and the draft is deleted once Slack confirms delivery:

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

### Session links

Cards show **Open in OpenClaw** when `gateway.publicOrigin` is set and `gateway.controlUi.enabled` is not `false`. Also set `gateway.controlUi.basePath` if the Control UI is served below a path prefix. Finished cards link up to five visible spawned sessions with **Open work session**.

### Delivery rules

- Native text streaming and Slack session status need a reply thread.
- If someone replies while a native card is visible, the next update or final answer appears in a new message below their reply.
- With a custom username or icon, the preview stays app-authored and the customized final is sent separately.
- Media, oversized text, and failed edits or streams use normal delivery. If OpenClaw cannot tell whether Slack accepted streamed text, it reports a failure instead of resending.

### Reasoning cards

With `agents.defaults.reasoningDefault: "stream"` (or a per-agent `reasoningDefault`), native cards show reasoning as short task rows. These count toward `progress.maxLines`, which cannot exceed Slack's [50-row limit](https://docs.slack.dev/reference/block-kit/blocks/plan-block/).

#### Continuation messages

Long turns continue in a new message in the same thread, titled `Thinking, continued`, when a card nears Slack's size, row, or time limits (about eight minutes).

## Typing reaction fallback

`typingReaction` adds a temporary reaction while OpenClaw processes a reply. Thread replies use Slack's `processing` session status instead. `channels.slack.accounts.<accountId>.typingReaction` wins over `channels.slack.typingReaction`. The default is `"hourglass_flowing_sand"` for quiet [top-level turns](#top-level-turns) and none otherwise. `""` disables it.

<a id="question-buttons" />

## Commands and slash behavior

Use one configured command (`/openclaw /help`) or multiple native commands (`/help`). `channels.slack.slashCommand` defaults:

| Key             | Default         |
| --------------- | --------------- |
| `enabled`       | `false`         |
| `name`          | `"openclaw"`    |
| `sessionPrefix` | `"slack:slash"` |
| `ephemeral`     | `true`          |

Native commands need [additional manifest settings](/channels/slack/manifest-and-scopes#additional-manifest-settings) and `channels.slack.commands.native: true` (or `commands.native: true` globally). `commands.native: "auto"` does not enable them for Slack.

Slash sessions use isolated keys like `agent:<agentId>:slack:slash:<userId>`, but commands act on the target conversation's session.

## Threading, sessions, and reply tags

Route bindings accept raw peer IDs and forms such as `channel:C12345678`, `user:U12345678`, and `<@U12345678>`. DMs route as `direct`, channels as `channel`, and group DMs as `group`.

| Message                                                                  | Session                                                               |
| ------------------------------------------------------------------------ | --------------------------------------------------------------------- |
| DM, including ordinary DM reply threads (default `session.dmScope=main`) | Agent main session; thread replies still load their thread as context |
| Top-level channel message                                                | `agent:<agentId>:slack:channel:<channelId>`                           |
| Channel, group DM, Agent View, or Assistant View thread reply            | The base session plus `:thread:<threadTs>`                            |
| Top-level channel message expected to start a visible thread             | `agent:<agentId>:slack:channel:<channelId>:thread:<rootTs>`           |

The last row applies to app mentions, bot or mention-pattern matches, and `requireMention: false` channels with `replyToMode` not `off`. While a task is running, replies under the original request stay with that task, even with `replyToMode: "off"`.

Keys under `channels.slack`:

| Key                                    | Default  | Description                                                                                                                                                          |
| -------------------------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `replyToMode`                          | `off`    | Outbound reply threading: `off`, `first`, `all`, or `batched`.                                                                                                       |
| `replyToModeByChatType`                | unset    | Per `direct`, `group`, or `channel` override.                                                                                                                        |
| `channels.<id>.replyToMode`            | unset    | Per-channel override.                                                                                                                                                |
| `dm.replyToMode`                       | unset    | Retired. Run `openclaw doctor --fix` to move it to `replyToModeByChatType.direct`.                                                                                   |
| `thread.historyScope`                  | `thread` | History source for thread sessions: `thread` or `channel`.                                                                                                           |
| `thread.inheritParent`                 | `false`  | Inherit the parent session in new thread sessions.                                                                                                                   |
| `thread.initialHistoryLimit`           | `20`     | Existing messages fetched when a thread session starts. `0` disables. Bounded by `historyLimit` in rooms.                                                            |
| `implicitMentions.replyToBot`          | `true`   | A reply to the bot's own message bypasses mention gating.                                                                                                            |
| `implicitMentions.threadParticipation` | `true`   | A follow-up bypasses mention gating when the bot replied in the thread or is handling an addressed turn. Doctor migrates the former `thread.requireExplicitMention`. |
| `requireMentionInBotThreads`           | unset    | Root, account, or channel override for [bot-created threads](/channels/slack/access-control#bot-created-threads).                                                    |

Implicit mention overrides live at `channels.slack.accounts.<id>.implicitMentions`; shared defaults at `channels.defaults.implicitMentions`.

Manual reply tags are `[[reply_to_current]]` and `[[reply_to:<id>]]`.

<Note>
`replyToMode="off"` also disables explicit `[[reply_to_*]]` tags. Agent View and Assistant View replies stay on the visible root regardless. Inbound thread sessions are unchanged.
</Note>

`message` tool behavior:

- `replyBroadcast: true` with `action: "send"` and `threadId` or `replyTo` also posts the thread reply to the parent channel. It does not work for media uploads.
- A call inside a thread that targets the same channel inherits the thread according to `replyToMode`. Set `topLevel: true` (or `threadId: null`) on `send` or `upload-file` to post a new channel message.

Results from `sessions_send` and visible `sessions_spawn` return to the request's thread or channel.

### Agent View DMs

With Slack Agent View (`features.agent_view`), each top-level message in the app's **Messages** tab starts its own thread. OpenClaw treats each one as a separate conversation:

- Each root adds `:thread:<rootTs>` to the base session that `session.dmScope` selects, such as `agent:main:main:thread:1777244748.777299`.
- Replies stay on the visible root regardless of `replyToMode`.
- Slack's active-view entities (`app_context`) reach the agent as untrusted context.

OpenClaw detects Agent View from Slack events. Until it sees one, plain DMs follow ordinary routing. Apps on `features.assistant_view` keep Assistant View threads; see [Additional manifest settings](/channels/slack/manifest-and-scopes#additional-manifest-settings).

### Recent room history

Channel and group turns fetch a recent window from Slack, subject to Slack deletions, retention, and token scopes.

| Key                                        | Default | Maximum | Description                                                                                                 |
| ------------------------------------------ | ------- | ------- | ----------------------------------------------------------------------------------------------------------- |
| `channels.slack.historyLimit`              | `50`    | 200     | Room window. Falls back to `messages.groupChat.historyLimit`. `0` disables, including initial room threads. |
| `channels.slack.dmHistoryLimit`            | `0`     | 200     | Observed DM context. `0` disables.                                                                          |
| `channels.slack.dms.<userId>.historyLimit` | `0`     | 200     | Per-DM override.                                                                                            |

These keys also limit embedded session transcripts, where `0` means no trimming. Account overrides apply.

- With `requireMention: true`, messages that fail the mention gate start no turn or history read.
- Thread follow-ups always include the thread's root text, even with `historyLimit: 0`.
- Recent-window recovery includes at most four images.

Use `message(action="read")` to page through older messages.

## Voice input

Send a [Slack audio clip](https://slack.com/help/articles/4406235165587-Record-audio-and-video-clips-in-Slack) to the OpenClaw app in a DM, channel, or thread. OpenClaw sends it through the [audio transcription pipeline](/nodes/audio). It needs `files:read`, included in the recommended manifest. OpenClaw cannot receive [Slackbot voice dictation](https://slack.com/help/articles/202026038-How-to-use-Slackbot).

With `requireMention: true`, a captionless clip passes the gate when its transcript matches a configured mention pattern (`agents.entries.*.groupChat.mentionPatterns`, falling back to `messages.groupChat.mentionPatterns`). Otherwise the clip and transcript are discarded. Speech cannot carry a native `@bot` mention.

## Media, chunking, and delivery

### Inbound attachments

Files are downloaded with the bot token into the media store. If a download fails, the message is still processed with a file placeholder.

The per-file cap is the first value set of `channels.slack.accounts.<id>.mediaMaxMb`, `channels.slack.mediaMaxMb`, `agents.defaults.mediaMaxMb`, then Slack's 1 GB file limit.

SSH sandboxes copy files up to the largest of 50 MiB, `agents.defaults.mediaMaxMb`, and the Slack `mediaMaxMb`. Remote workspaces copy up to 50 MiB, or `agents.defaults.mediaMaxMb` when higher. For larger files, the agent gets a note with the name, size, and limit.

### Outbound text and files

- Text chunks use `channels.slack.textChunkLimit` (default `8000`, capped at Slack's message-length limit).
- Long captions use the first chunk as the upload comment and send the rest as follow-up messages.
- Outbound files use `channels.slack.accounts.<id>.mediaMaxMb`, then `channels.slack.mediaMaxMb`, then `agents.defaults.mediaMaxMb` when configured. Otherwise the defaults are 6 MB for images, 16 MB for audio and video, and 100 MB for documents. These are OpenClaw limits, not Slack’s upload limit. An operator can raise `channels.slack.mediaMaxMb`.
- A generated file rejected as too large is not retried unchanged. While the Gateway stays running, the requester gets a recovery turn with the limit and the setting to raise. After a restart, that recovery explanation is not guaranteed.

### Delivery targets

Use `user:<id>` for DMs and `channel:<id>` for channels. A custom name or icon, a file upload, or a threaded send to a user needs a DM conversation, so the app must be able to open one. If the scope is missing, a simple text send can still arrive without the custom name or icon.

## Attachment media reference

### Downloading an attachment by file ID

The `message` tool's `download-file` action takes a Slack `fileId` from a message or file placeholder. It uses the current channel unless you give `channelId`; with `threadId`, the file must be shared in that thread. Images up to 20 MB return as image content; other files return a saved path. Channel access policy and `channels.slack.mediaMaxMb` apply.

### Supported media types

| Media type                     | Behavior                                                                                |
| ------------------------------ | --------------------------------------------------------------------------------------- |
| Slack audio clips              | Transcribed. Requires `files:read` and a working `tools.media.audio` model or CLI       |
| JPEG / PNG / GIF / WebP images | Attached for vision-capable models                                                      |
| PDF files                      | File context for tools such as `download-file` or `pdf`; not converted into image input |
| Other files                    | File context when downloadable                                                          |
| Forwarded/shared attachments   | Best-effort; re-share directly if one is missing                                        |

<a id="inbound-pipeline" />

### Thread-root attachment inheritance

When a thread session starts and the reply has no attachments of its own, the root message's files are added as context. Later replies do not add them again.

### Multi-attachment handling

Up to eight files per message are downloaded, in Slack's order. Files beyond that carry an `omitted: 8-file limit` reason. A failed file stays listed with its reason and does not block the others.

<a id="size-download-and-model-limits" />
<a id="size,-download,-and-model-limits" />

### Known limits

| Scenario                                      | Behavior                                      | Workaround                                                                    |
| --------------------------------------------- | --------------------------------------------- | ----------------------------------------------------------------------------- |
| Expired Slack file URL                        | File skipped; no error shown                  | Re-upload the file in Slack                                                   |
| Audio transcription unavailable               | Clip stays attached without a transcript      | Configure `tools.media.audio` or install a supported local transcription CLI  |
| Audio over the transcription cap              | No transcript                                 | Raise `maxBytes` on the `tools.media.models[]` entry                          |
| Captionless clip does not pass a mention gate | Dropped                                       | Configure a spoken-name mention pattern, add a typed bot mention, or use a DM |
| Vision model not configured                   | Images are stored but not analyzed            | Configure `agents.defaults.imageModel` or use a vision-capable reply model    |
| Files over a configured `mediaMaxMb`          | Skipped; the reason names the cap and the key | Increase `channels.slack.mediaMaxMb` (no restart needed)                      |

<a id="related-documentation" />See also [Media understanding](/nodes/media-understanding), [Audio and voice notes](/nodes/audio), and the [PDF tool](/tools/pdf).

## Native charts

A portable `presentation` `chart` block renders as Slack's [`data_visualization` block](https://docs.slack.dev/reference/block-kit/blocks/data-visualization-block/). Charts and tables need only `chat:write`.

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

Limits:

- title and axis labels: 50 characters
- pie: 1-12 positive segments
- line/bar/area: 1-12 uniquely named series and 1-20 shared categories, with one finite value per category
- segment, category, and series labels: 20 characters
- two charts per message; more continue in follow-up messages

## Native tables

A `presentation` `table` block renders as Slack's [`data_table` block](https://docs.slack.dev/reference/block-kit/blocks/data-table-block/). Markdown pipe tables stay as text.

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

Numeric cells stay sortable. `rowHeaderColumnIndex` marks that zero-based column as row headers. Limits: 1-20 columns, 1-100 data rows plus the header, equal cells in every row, and 10,000 characters across all tables in one message.

Charts and tables always carry a text version, which is sent when Slack cannot render them natively. Table edits that do not fit fail with a size error instead of dropping rows. Slack-native producers can pass raw blocks through `channelData.slack.blocks`.

Pasted spreadsheet content reaches the agent as TSV.

## Plugin-owned modal submissions

Slack plugins with an interactive handler can receive modal `view_submission` and `view_closed` events. Route a modal with one of these:

- Set `callback_id` to `openclaw:<namespace>:<payload>`.
- Or put `pluginInteractiveData: "<namespace>:<payload>"` in the modal `private_metadata`.

The handler receives `ctx.interaction.kind`, normalized `inputs`, and the raw `stateValues` object. Include the user and session routing fields in `private_metadata` if the modal should also send the agent a redacted `Slack interaction: ...` system event. That event includes any `systemEvent.summary`, `systemEvent.reference`, or `systemEvent.data` the handler returns.

## Native approvals in Slack

With `interactivity` enabled in the Slack app, approval prompts render as buttons. Same-chat `/approve` also works where commands are supported.

| Key                                                         | Default | Description                                                                         |
| ----------------------------------------------------------- | ------- | ----------------------------------------------------------------------------------- |
| `channels.slack.execApprovals.enabled`                      | unset   | `true` or `"auto"` enables native exec approvals. Unset or `false` disables them.   |
| `channels.slack.execApprovals.approvers`                    | unset   | Exec approvers. Falls back to `commands.ownerAllowFrom`. At least one must resolve. |
| `channels.slack.execApprovals.target`                       | `dm`    | `dm`, `channel`, or `both`.                                                         |
| `channels.slack.execApprovals.agentFilter`, `sessionFilter` | unset   | Limit which requests Slack handles.                                                 |
| `approvals.plugin.slack.approvers`                          | unset   | Default Slack plugin reviewers. An explicit empty list denies Slack decisions.      |
| `approvals.plugin.slack.plugins`                            | unset   | Reviewer overrides for a native tool plugin and individual tools.                   |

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

- Exec approvers cannot approve plugin requests. Without `approvals.plugin.slack` reviewers, plugin approvals use `channels.slack.allowFrom`, the named account's `allowFrom`, or the account default route.
- Disabling Slack exec approvals does not disable plugin approvals enabled through `approvals.plugin`.
- Reviewer IDs are raw `U…`/`W…` IDs or `team:<workspace-id>:user:<user-id>`. See [Plugin permission requests](/plugins/plugin-permission-requests#route-approval-prompts).
- If Slack may have received a card but its response is lost, OpenClaw does not send a second prompt.

To route prompts to other chats, use the shared `approvals.exec` and `approvals.plugin` forwarding. See [Exec approvals](/tools/exec-approvals).

## Events and operational behavior

- Message edits and deletes, reactions, member joins and leaves, channel creation and renames, pins, shortcuts, block actions, and modals become system events. Thread broadcasts are processed as normal messages.
- Reaction, pin, member, edit/delete, and interaction events are dropped when OpenClaw cannot learn the conversation type. Grant `channels:read`, `groups:read`, and `mpim:read` to avoid this.
- When the bot joins an allowed channel, it posts one introduction. Disable it with `channels.slack.joinIntro: false` or `channels.slack.accounts.<accountId>.joinIntro`. See [group join introductions](/channels#group-join-introductions).
- `channel_id_changed` can migrate channel config keys when `configWrites` is enabled.
- Channel topic and purpose are untrusted context. Thread history is filtered by sender allowlists.

Define global or message shortcuts in your Slack app with any non-empty callback ID. The usual DM and channel sender policy applies. A channel `users` list also governs shortcuts, buttons, and modals there; only `commands.ownerAllowFrom` owners are exempt. Approval controls keep their own authorization.

### Presence events

OpenClaw can poll [`users.getPresence`](https://docs.slack.dev/reference/methods/users.getPresence/) for people it already talks to and wake the agent when one returns from `away` to `active`. The agent then decides whether to send one short greeting. The bot token needs `users:read`, included in the recommended manifest.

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

After waking for someone, OpenClaw waits 8 hours before waking for that person again. The event goes to that person's most recently active eligible conversation.

`presenceEvents.prompt` (up to 20,000 characters) replaces the default greeting guidance, and `channels.<channel-id>.presenceEvents.prompt` overrides it per channel. An empty string leaves the decision to workspace instructions such as `AGENTS.md`.
