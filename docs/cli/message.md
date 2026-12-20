---
summary: "CLI reference for `openclaw message` (send + channel actions)"
read_when:
  - Adding or modifying message CLI actions
  - Changing outbound channel behavior
title: "Message"
---

# `openclaw message`

Use `openclaw message` to send messages and run actions supported by your
configured channel plugins.

```bash
openclaw message <subcommand> [flags]
```

## Channel selection

- If exactly one configured channel is enabled, it becomes the default. If more
  than one is enabled, specify `--channel <name>`.
- Setting `channels.<id>.enabled` to `false` excludes that channel from selection.
  A send that names a disabled channel fails without switching destinations.
  Direct sends use the local setting. For sends delegated to an explicitly
  selected Gateway, the Gateway checks its own channel setting.
- Run `openclaw channels list` to find your channel and account IDs. Use
  `--account <id>` to select a bot when a channel has multiple accounts.
- Channel-prefixed targets (for example `discord:channel:123`) resolve the
  owning plugin without an explicit `--channel`.

With an explicit channel, Gateway-owned actions such as `read --channel discord`
validate config without running local state migrations. They require a reachable
Gateway. Local actions, broadcasts, dry-runs, and commands that need local channel
discovery retain local config and plugin preparation.

## Agent ownership

`openclaw message` uses the configured
[System Agent](/gateway/config-agents/heartbeat-compaction-and-streaming#agents.defaults.systemagent)
as its agent owner, falling back to a retained legacy owner or the sole configured
agent when the System Agent is unset.

In an explicit multi-agent configuration without an owner, the command stops
before sending. Choose an existing agent ID from `openclaw agents list`, set it
as the System Agent, then retry:

```bash
openclaw config set agents.defaults.systemAgent.agentId <id>
```

This setting also selects the owner for other ambient system work. The message
command does not accept `--agent`; `--channel` and `--account` select the channel
and channel account.

## Target formats (`-t, --target`)

| Channel             | Format                                                                                                     |
| ------------------- | ---------------------------------------------------------------------------------------------------------- |
| Discord             | `channel:<id>`, `user:<id>`, `<@id>` mention, or a bare numeric id (treated as a channel id)               |
| Google Chat         | `spaces/<spaceId>` or `users/<userId>`                                                                     |
| iMessage            | handle, `chat_id:<id>`, `chat_guid:<guid>`, or `chat_identifier:<id>`                                      |
| Mattermost (plugin) | `channel:<id>`, `user:<id>`, `@username`, or a bare id (treated as a channel)                              |
| Matrix              | `@user:server`, `!room:server`, or `#alias:server`                                                         |
| Microsoft Teams     | `conversation:<id>` (`19:...@thread.tacv2`), a bare conversation id, or `user:<aad-object-id>`             |
| Signal              | `+E.164`, `group:<id>`, `uuid:<id>`, `username:<name>`/`u:<name>`, or any of these prefixed with `signal:` |
| Slack               | `channel:<id>` or `user:<id>` (a bare id is treated as a channel)                                          |
| Telegram            | chat id, `@username`, or a forum topic target: `<chatId>:topic:<topicId>` (or `--thread-id <topicId>`)     |
| WhatsApp            | E.164, group JID (`...@g.us`), or Channel/Newsletter JID (`...@newsletter`)                                |

Channel name lookup: for providers with a directory (Discord/Slack/etc), names
like `Help` or `#help` resolve via the directory cache, falling back to a live
directory lookup on a cache miss where the provider supports it.

## Common flags

Every action accepts: `--channel <name>`, `--account <id>`, `--json`,
`--dry-run`, `--verbose`. Actions that take a destination also accept
`-t, --target <dest>`.

Human-readable summaries and tables neutralize terminal control sequences from
channel-provided text before styling. `--json` retains the original channel data.

An explicitly empty or whitespace-only `--account` value is rejected. Omit the
option to use the existing default or bound account, including when a shell
variable is empty. Nonblank account values keep their existing selection rules.

An explicitly empty or whitespace-only `--channel` value is also rejected. Omit
the option to select the sole configured channel, or use a channel-prefixed
target when supported.

Discord message bodies, captions, poll context, and component text retain
leading indentation. Existing empty-message validation still applies.
Ordinary message and caption delivery still trims trailing whitespace.

Local message actions run the loaded plugins' shutdown hooks before exiting, including
after an action fails. These hooks have a 2.5-second overall budget and do not change
the action's exit status. `message read` skips these shutdown hooks. The executable
then drains shared-state database workers within its existing five-second cleanup
budget. If plugin disposal is still pending, it records a deferral and schedules that
drain after disposal settles, preserving state for unfinished writes without making
the command wait again. Cleanup warnings preserve the action's result; they do not
claim the unfinished cleanup completed.

## SecretRef resolution

`openclaw message` resolves channel SecretRefs before running the action,
scoped as narrowly as possible:

- channel-scoped when `--channel` is set (or inferred from a prefixed target)
- account-scoped when `--account` is also set
- all configured channels when neither is set

Unresolved SecretRefs on unrelated channels never block a targeted action; an
unresolved SecretRef on the selected channel/account fails the action closed.

## Actions

### Core

| Action          | Channels                                                                                                        | Required                                                       | Notes                                                                                                                                                                                                                                                                                                  |
| --------------- | --------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `send`          | Discord, Google Chat, iMessage, Matrix, Mattermost (plugin), Microsoft Teams, Signal, Slack, Telegram, WhatsApp | `--target`, plus one of `--message`/`--media`/`--presentation` | See [Send](#send) below.                                                                                                                                                                                                                                                                               |
| `poll`          | Discord, Matrix, Microsoft Teams, Telegram, WhatsApp                                                            | `--target`, `--poll-question`, `--poll-option` (repeat)        | See [Poll](#poll) below.                                                                                                                                                                                                                                                                               |
| `react`         | Discord, Matrix, Nextcloud Talk, Signal, Slack, Telegram, WhatsApp                                              | `--message-id`, `--target`                                     | `--emoji`, `--remove` (needs `--emoji`; omit it to clear own reactions where supported, see [Reactions](/tools/reactions)). WhatsApp: `--participant`, `--from-me`. Signal group reactions require `--target-author` or `--target-author-uuid`. Nextcloud Talk only adds reactions; `--remove` errors. |
| `reactions`     | Discord, Matrix, Microsoft Teams, Slack                                                                         | `--message-id`, `--target`                                     | `--limit`.                                                                                                                                                                                                                                                                                             |
| `read`          | Discord, Matrix, Microsoft Teams, Slack                                                                         | `--target`                                                     | `--limit`, `--message-id`, `--before`, `--after`. Discord: `--around`. Slack: `--message-id` reads a specific timestamp, combine with `--thread-id` for an exact thread reply. Matrix: `--before`/`--after` take a `nextBatch`/`prevBatch` token from a previous read, not an event id.                |
| `edit`          | Discord, Matrix, Microsoft Teams, Slack, Telegram                                                               | `--message-id`, `--message`, `--target`                        | Telegram forum threads use `--thread-id`.                                                                                                                                                                                                                                                              |
| `delete`        | Discord, Matrix, Microsoft Teams, Slack, Telegram                                                               | `--message-id`, `--target`                                     |                                                                                                                                                                                                                                                                                                        |
| `pin` / `unpin` | Discord, Matrix, Microsoft Teams, Slack                                                                         | `--message-id`, `--target`                                     | `unpin` also accepts `--pinned-message-id` (Microsoft Teams: the pin/list-pins resource id, not the chat message id).                                                                                                                                                                                  |
| `pins` (list)   | Discord, Matrix, Microsoft Teams, Slack                                                                         | `--target`                                                     | `--limit`.                                                                                                                                                                                                                                                                                             |
| `permissions`   | Discord, Matrix                                                                                                 | `--target`                                                     | Matrix: available only when encryption is enabled and verification actions are allowed.                                                                                                                                                                                                                |
| `search`        | Discord, Microsoft Teams                                                                                        | `--query`                                                      | `--guild-id` (Discord; resolved from `--channel-id` when omitted), `--channel-id` (required for Microsoft Teams as Graph `<team-id>/<channel-id>`), `--channel-ids` (repeat), `--author-id`, `--author-ids` (repeat), `--limit`.                                                                       |
| `member info`   | Discord, Matrix, Microsoft Teams, Slack                                                                         | `--user-id`                                                    | `--channel-id` (required for Matrix and Microsoft Teams), `--guild-id` (Discord).                                                                                                                                                                                                                      |

On Discord, Matrix, and Slack, `pins --limit <n>` returns at most `<n>` pinned
messages in the same order as an unlimited listing, including in `--json` output.
Omit `--limit` to list all pins on these channels.

Reaction listings show labels, counts, and available users as plain terminal text.
Use `--json` for the complete channel result.

The legacy `message read --include-thread` spelling remains accepted for existing
scripts but has no effect.

### Member info

Use `--channel-id` to select a Matrix room or a Microsoft Teams standard channel.
Teams requires the Graph `<team-id>/<channel-id>` form because the CLI has no
current conversation. Provider access and membership checks still apply.

```bash
openclaw message member info --channel matrix \
  --channel-id '!room:example.org' --user-id '@member:example.org'

openclaw message member info --channel msteams \
  --channel-id '<team-id>/<channel-id>' --user-id '<aad-object-id>'
```

### Send

When a local Gateway owns the state directory, it sends the message and
records the session route. The CLI uses the Gateway's authorization and media
rules for that send. If the Gateway cannot confirm the outcome, check the
destination before retrying. With the Gateway stopped, channels that support
direct delivery can still send from the CLI.

```bash
openclaw message send --channel discord \
  --target channel:123 --message "hi" --reply-to 456
```

- `--media <path-or-url>`: attach image/audio/video/document (local path or
  URL). Repeat to send multiple files in order; Telegram groups consecutive
  photos into [albums](/channels/telegram/media#photo-albums).
- `--presentation <json>`: shared payload with `text`, `context`, `divider`,
  `chart`, `table`, `buttons`, and `select` blocks, rendered per channel
  capability. See [Message Presentation](/plugins/message-presentation).
- `--delivery <json>`: generic delivery preferences, for example `{"pin":
  true}`. `--pin` is shorthand for pinned delivery when the channel supports
  it.
- `--reply-to <id>` selects a message to reply to. `--thread-id <id>` selects
  a [thread destination](#threads) on channels that accept one. On Slack,
  both flags refer to the parent message timestamp.
- `--force-document`: preserve original image bytes on Slack, or send
  images/GIFs/videos as documents on Telegram and WhatsApp, to avoid channel
  compression.
- `--silent` (Telegram, Discord): send without a notification.
- `--gif-playback` (WhatsApp only): treat video media as GIF playback.

When a send is suppressed by a message hook, fails, or only partially succeeds,
the command explains the outcome and exits nonzero. Partial delivery keeps any
confirmed message ID. JSON failures include `ok: false`, `deliveryStatus`, and
`error`; successful JSON responses retain their existing shape.

Session transcript mirrors show attachment filenames while retaining their media
references. Different attachments with the same filename and caption remain
distinct; repeating the same text and media at the transcript tail is deduplicated.

```bash
openclaw message send --channel discord \
  --target channel:123 --message "Choose:" \
  --presentation '{"blocks":[{"type":"buttons","buttons":[{"label":"Approve","value":"approve","style":"success"},{"label":"Decline","value":"decline","style":"danger"}]}]}'
```

```bash
openclaw message send --channel telegram --target @mychat --message "Choose:" \
  --presentation '{"blocks":[{"type":"buttons","buttons":[{"label":"Yes","value":"cmd:yes"},{"label":"No","value":"cmd:no"}]}]}'
```

Slack renders supported chart blocks natively; other channels receive the same
data as readable text:

```bash
openclaw message send --channel slack --target channel:C123 \
  --presentation '{"blocks":[{"type":"chart","chartType":"bar","title":"Quarterly revenue","categories":["Q1","Q2"],"series":[{"name":"Revenue","values":[120,145]}],"xLabel":"Quarter"}]}'
```

Slack also renders explicit table blocks natively. Other channels receive the
caption and every row in a fixed text format:

```bash
openclaw message send --channel slack --target channel:C123 \
  --presentation '{"title":"Pipeline report","blocks":[{"type":"table","caption":"Open pipeline","headers":["Account","Stage","ARR"],"rows":[["Acme","Won",125000],["Globex","Review",82000]],"rowHeaderColumnIndex":0}]}'
```

Telegram Mini App buttons use `webApp` (`web_app` still parses for legacy
JSON) and only render in private chats between a user and the bot:

```bash
openclaw message send --channel telegram --target 123456789 --message "Open app:" \
  --presentation '{"blocks":[{"type":"buttons","buttons":[{"label":"Launch","webApp":{"url":"https://example.com/app"}}]}]}'
```

```bash
openclaw message send --channel telegram --target @mychat \
  --media ./diagram.png --force-document
```

```bash
openclaw message send --channel telegram --target @mychat \
  --message "Trip photos" --media ./photo-1.jpg --media ./photo-2.jpg
```

```bash
openclaw message send --channel msteams \
  --target conversation:19:abc@thread.tacv2 \
  --presentation '{"title":"Status update","blocks":[{"type":"text","text":"Build completed"}]}'
```

### Poll

```bash
openclaw message poll --channel discord \
  --target channel:123 \
  --poll-question "Snack?" \
  --poll-option Pizza --poll-option Sushi \
  --poll-multi --poll-duration-hours 48
```

- `--poll-option <choice>`: repeat 2-12 times.
- `--poll-multi`: allow multiple selections.
- Discord: `--poll-duration-hours`, `--silent`, `--message`.
- Telegram: `--poll-duration-seconds <n>` (5-604800; up to seven days), `--silent`,
  `--poll-anonymous` / `--poll-public`, `--thread-id`.

```bash
openclaw message poll --channel telegram \
  --target @mychat \
  --poll-question "Lunch?" \
  --poll-option Pizza --poll-option Sushi \
  --poll-duration-seconds 120 --silent
```

```bash
openclaw message poll --channel msteams \
  --target conversation:19:abc@thread.tacv2 \
  --poll-question "Lunch?" \
  --poll-option Pizza --poll-option Sushi
```

### Threads

Check the [account's capabilities](/cli/channels#capabilities-check) before choosing a command.

```bash
openclaw channels capabilities --channel telegram --account work --json
```

Look for the operation in `threadActions`. For example, `"reply": "send"`
means you can use `message thread reply` and the plugin will send to the
selected thread. If the account can reply but cannot list threads, get the
address from the chat app.

- If the thread has its own address, use it as `--target`.
- If the channel uses a parent conversation and a thread ID, give both
  `--target` and `--thread-id`. Copy the ID exactly, including leading zeros
  and punctuation.
- If replies start a thread on a message, use the root message ID. A
  separate `--reply-to` can quote another message only when the channel
  supports both.

Telegram supports topic creation and replies in forum groups and private chats with topics enabled.
To [find known topics](/channels/telegram/threads-and-sessions#find-a-topic), run
`openclaw message thread list --channel telegram --account work --target=-1001`.
Use `--page-token` with the same `--target` to continue a known thread listing. Discord guild listings use `--guild-id`. To page through archived guild threads, use `--include-archived` with `--channel-id` and `--before`.

To [preview missing Telegram topics](/channels/telegram/threads-and-sessions#import-missing-topics),
use `message thread import` with the same channel, account and parent chat.
Supply `--topic <id-or-link>` once per topic or `--snapshot <file>`.
The command previews resolved addresses by default. Omit `--dry-run`.
Add `--apply` only after reviewing the preview.

Create a topic with the parent chat ID. Use the returned topic ID in the reply target.
For example, if Telegram returns topic ID `23`, run the second command as shown.

```bash
openclaw message thread create --channel telegram --target=-1001 --thread-name "Builds"
openclaw message thread reply --channel telegram --target=-1001:topic:23 --message "Build passed"
```

For a Telegram forum or bot DM, you can also pass the parent as `--target` and
the topic number as `--thread-id`. If both forms supply an ID, they must match.
Use the full `:direct-topic:` address for channel inbox replies. `--reply-to`
selects a message to quote inside the destination.

To rename a topic, choose an icon or remove the current icon, use the same topic address.

```bash
openclaw message thread edit --channel telegram --target=-1001:topic:23 --thread-name "Releases"
openclaw message emoji list --channel telegram --channel-id=-1001 --topic-icons
openclaw message thread edit --channel telegram --target=-1001:topic:23 --icon-custom-emoji-id ""
```

If Telegram accepts a rename but OpenClaw warns that local state may be stale,
check the name in Telegram. Once storage is available, repeat the same edit only
if the name still matches. This refreshes the saved title without undoing a later rename.

Copy the ID beside an icon into `--icon-custom-emoji-id` on create or edit.
For scripts, add `--json` and read `payload.topicIcons[].identifier`.
Icon lookup requires reactions and either topic creation or editing to be enabled.
For General, edits can change the name only. Channel inbox topics support replies only.

Use `thread close` and `thread reopen` with a forum topic address. For General,
`thread hide` and `thread unhide` also work. [Enable topic management](/channels/telegram/threads-and-sessions#manage-a-forum-topic)
on the selected account first.

For [permanent topic deletion](/channels/telegram/threads-and-sessions#delete-a-topic), `thread delete` requires a direct administrator, `--account`, a full `--target`, and a matching `--confirm-delete`. Copy the entire confirmation shown by the Gateway after verifying the destination. It includes the bot ID for private topics and an endpoint identifier for a custom Bot API root. Deletion removes every message in the topic.

Discord supports the following commands.

- `thread create`: channels Discord. Required: `--thread-name`, `--target`
  (channel id). Optional: `--message-id`, `--message`, `--auto-archive-min` and
  `--applied-tags <id>` (repeat for each forum tag).
- `thread list`: channels Discord. Required: `--guild-id`. Optional:
  `--channel-id`, `--include-archived`, `--before`, `--limit`.
- `thread reply`: channels Discord. Required: `--target` (thread id),
  `--message`. Optional: `--media`, `--reply-to`.

Use the Discord thread's own ID as the target for replies, archiving and
reopening. OpenClaw checks the destination before sending a reply. An
inaccessible thread or a parent channel stops the reply.

```bash
openclaw message thread archive --channel discord --target channel:123456789
openclaw message thread reopen --channel discord --target channel:123456789
```

Keep both `actions.threads` and `actions.channels` enabled on the selected
Discord account. The direct CLI needs Gateway admin access for these two
controls. Generic `channel-edit` uses the channels gate. Both paths check
the Discord sender's permissions. Archiving and reopening locked threads
require Manage Threads. A member with access can reopen an unlocked
thread with Send Messages in Threads. Send Messages on the parent alone
is insufficient. Private threads still require access. See
[Discord's permissions](https://docs.discord.com/developers/resources/channel#modify-channel).

Discord `thread list` returns active threads by default. `--include-archived`
selects public archived threads in the parent specified by `--channel-id`, which
is required for this mode. It does not combine active threads with public or
private archives.

With `--json`, `payload.source` and `payload.query` identify the selected listing.
A true `payload.complete` means there are no more pages in that listing, not
that all thread history has been searched.
Pass `payload.nextBefore` to `--before` with the same guild and parent filters.
The CLI returns all visible active threads when you omit both paging flags.
Use `--limit` to set a page size. With `--before` alone, the CLI returns up to
100 active threads. The active cursor is the last visible thread ID.
Public archive pages use an ISO 8601 archive timestamp. If `payload.hasMore`
is true but `payload.nextBefore` is missing, the response has no usable cursor.

The direct operator can see active private threads the selected bot can access
within the configured scope. Delegated lists only include private threads when
OpenClaw can verify the Discord sender's access on that account. Thread and
membership results use the same filter. Delegated active pages return at most
100 threads. If a visibility check fails, retry the same page after checking
the bot's access.

```bash
openclaw message thread list --channel discord --guild-id 123 \
  --channel-id 456 --include-archived --json
```

If you already know a thread id, `message read --channel discord --target
channel:<thread-id> --limit <n>` can read a bounded page under the existing
channel policy and provider access checks. An empty public archive listing does
not establish whether a private thread exists or is readable. A known id does
not bypass those checks or guarantee access to all private content.

### Emojis

- `emoji list` supports Discord (`--guild-id`), Slack and Telegram (`--channel-id`). Add `--topic-icons` on Telegram to list topic icons.
- `emoji upload`: Discord. Required: `--guild-id`, `--emoji-name`, `--media`.
  Optional: `--role-ids` (repeat).

### Stickers

- `sticker send`: Discord. Required: `--target`, `--sticker-id` (repeat).
  Optional: `--message`.
- `sticker upload`: Discord. Required: `--guild-id`, `--sticker-name`,
  `--sticker-desc`, `--sticker-tags`, `--media`.

### Roles, channels, voice, events (Discord)

- `role info`: `--guild-id`.
- `role add` / `role remove`: `--guild-id`, `--user-id`, `--role-id`.
- `channel info`: `--target`.
- `channel list`: `--guild-id`.
- `voice status`: `--guild-id`, `--user-id`.
- `event list`: `--guild-id`.
- `event create`: required `--guild-id`, `--event-name`, `--start-time`;
  optional `--end-time`, `--desc`, `--channel-id`, `--location`,
  `--event-type`, `--image <url-or-path>`.

### Moderation (Discord)

- `timeout`: `--guild-id`, `--user-id`; optional `--duration-min` or
  `--until` (omit both to clear the timeout), `--reason`.
- `kick`: `--guild-id`, `--user-id`, `--reason`.
- `ban`: `--guild-id`, `--user-id`, `--delete-days`, `--reason`.

### Broadcast

```bash
openclaw message broadcast --targets <target...> [--channel all] [--message <text>] [--media <url>] [--dry-run]
```

Sends one payload to multiple targets. `--targets` takes a space-separated
list. Use `--channel all` to target every configured provider.

If any target fails, is suppressed, or only partially delivers, the broadcast
exits nonzero. Text output identifies failed targets; JSON reports `ok: false`
and retains every target's result, including failures returned by channel plugins.

## Related

- [CLI reference](/cli)
- [Agent send](/tools/agent-send)
- [Message Presentation](/plugins/message-presentation)
