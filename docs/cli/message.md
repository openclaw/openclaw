---
summary: "Send messages, polls, and reactions, and manage channels with `openclaw message`"
read_when:
  - Sending a message, file, or poll from a terminal or script
  - Reading, editing, or reacting to channel messages from the CLI
title: "Message"
---

# `openclaw message`

Send messages and run channel actions from the command line.

```bash
openclaw message send --channel telegram --target @mychat --message "hi"
```

## Channel selection

With one enabled channel, you can leave out `--channel`. With more, pass
`--channel <name>` or put the channel in the target, for example
`discord:channel:123`.

Values are `discord`, `googlechat`, `imessage`, `matrix`, `mattermost` (needs the
plugin), `msteams`, `signal`, `slack`, `telegram`, and `whatsapp`. A channel with
`channels.<id>.enabled: false` cannot be used.

## Agent ownership

Messages are sent for the
[System Agent](/gateway/config-agents/heartbeat-compaction-and-streaming#agents.defaults.systemagent),
or for your only agent. If you have several agents and no System Agent, the command
stops before sending. Set one, which also affects other system work:

```bash
openclaw config set agents.defaults.systemAgent.agentId <id>
```

There is no `--agent` option.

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

Where the channel has a directory, such as Discord and Slack, you can also use a name
like `#help`.

## Common flags

| Flag                  | Description                                                                               |
| --------------------- | ----------------------------------------------------------------------------------------- |
| `--channel <name>`    | Channel to use.                                                                           |
| `--account <id>`      | Channel account to use. Leave it out for the default account; an empty value is an error. |
| `-t, --target <dest>` | Where to send, for actions that need a destination.                                       |
| `--dry-run`           | Show what would happen without doing it.                                                  |
| `--json`              | Print the full result as JSON.                                                            |
| `--verbose`           | Print more detail.                                                                        |

If a [SecretRef](/gateway/secrets) for the selected channel or account cannot be
resolved, the action fails. Problems with other channels do not matter.

Some actions, such as `read --channel discord`, need a running Gateway.

## Actions

### Core

| Action          | Channels                                                                                                        | Required                                                       | Notes                                                                                                                                                                                                                                                                                                                                                                                 |
| --------------- | --------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `send`          | Discord, Google Chat, iMessage, Matrix, Mattermost (plugin), Microsoft Teams, Signal, Slack, Telegram, WhatsApp | `--target`, plus one of `--message`/`--media`/`--presentation` | See [Send](#send).                                                                                                                                                                                                                                                                                                                                                                    |
| `poll`          | Discord, Matrix, Microsoft Teams, Telegram, WhatsApp                                                            | `--target`, `--poll-question`, `--poll-option` (repeat)        | See [Poll](#poll).                                                                                                                                                                                                                                                                                                                                                                    |
| `react`         | Discord, Matrix, Mattermost (plugin), Nextcloud Talk, Signal, Slack, Telegram, WhatsApp                         | `--message-id`, `--target`                                     | `--emoji`, `--remove` (needs `--emoji`; omit it to clear own reactions where supported, see [Reactions](/tools/reactions)). WhatsApp: `--participant`, `--from-me`. Signal group reactions require `--target-author` or `--target-author-uuid`. Nextcloud Talk only adds reactions; `--remove` errors.                                                                                |
| `reactions`     | Discord, Matrix, Microsoft Teams, Slack                                                                         | `--message-id`, `--target`                                     | `--limit`.                                                                                                                                                                                                                                                                                                                                                                            |
| `read`          | Discord, Matrix, Mattermost (plugin), Microsoft Teams, Slack                                                    | `--target`                                                     | `--limit`, `--message-id`, `--before`, `--after`. Discord: `--around`. Slack: `--message-id` reads a specific timestamp, combine with `--thread-id` for an exact thread reply. Matrix: `--before`/`--after` take a `nextBatch`/`prevBatch` token from a previous read, not an event id. Mattermost needs `channels.mattermost.actions.messages`; `--before`/`--after` take a post id. |
| `edit`          | Discord, Matrix, Mattermost (plugin), Microsoft Teams, Slack, Telegram                                          | `--message-id`, `--message`, `--target`                        | Telegram forum threads use `--thread-id`. Mattermost needs `channels.mattermost.actions.messageWrites`.                                                                                                                                                                                                                                                                               |
| `delete`        | Discord, Matrix, Mattermost (plugin), Microsoft Teams, Slack, Telegram                                          | `--message-id`, `--target`                                     | Mattermost needs `channels.mattermost.actions.messageWrites`.                                                                                                                                                                                                                                                                                                                         |
| `pin` / `unpin` | Discord, Matrix, Mattermost (plugin), Microsoft Teams, Slack                                                    | `--message-id`, `--target`                                     | `unpin` also accepts `--pinned-message-id` (Microsoft Teams: the pin/list-pins resource id, not the chat message id). Mattermost needs `channels.mattermost.actions.pins`.                                                                                                                                                                                                            |
| `pins` (list)   | Discord, Matrix, Mattermost (plugin), Microsoft Teams, Slack                                                    | `--target`                                                     | `--limit`. Mattermost needs `channels.mattermost.actions.pins`.                                                                                                                                                                                                                                                                                                                       |
| `permissions`   | Discord, Matrix                                                                                                 | `--target`                                                     | Matrix: available only when encryption is enabled and verification actions are allowed.                                                                                                                                                                                                                                                                                               |
| `search`        | Discord, Mattermost (plugin), Microsoft Teams                                                                   | `--query`                                                      | `--guild-id` (Discord; resolved from `--channel-id` when omitted), `--channel-id` (required for Microsoft Teams as Graph `<team-id>/<channel-id>`; required for Mattermost, which takes no `--target` and needs `channels.mattermost.actions.search`), `--channel-ids` (repeat), `--author-id`, `--author-ids` (repeat), `--limit`.                                                   |
| `member info`   | Discord, Matrix, Mattermost (plugin), Microsoft Teams, Slack                                                    | `--user-id`                                                    | `--channel-id` (required for Matrix and Microsoft Teams), `--guild-id` (Discord). Mattermost needs `channels.mattermost.actions.memberInfo`.                                                                                                                                                                                                                                          |

`pins` lists every pin on Discord, Matrix, and Slack unless you set `--limit`.

### Member info

Matrix needs a room and Microsoft Teams a standard channel, as `<team-id>/<channel-id>`:

```bash
openclaw message member info --channel matrix \
  --channel-id '!room:example.org' --user-id '@member:example.org'

openclaw message member info --channel msteams \
  --channel-id '<team-id>/<channel-id>' --user-id '<aad-object-id>'
```

### Send

```bash
openclaw message send --channel discord \
  --target channel:123 --message "hi" --reply-to 456
```

| Flag                    | Description                                                                                                                    |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `--message <text>`      | Message text.                                                                                                                  |
| `--media <path-or-url>` | Attach a file. Repeat for more. Telegram groups photos into [albums](/channels/telegram/rich-messages-and-media#photo-albums). |
| `--presentation <json>` | Buttons, selects, tables, charts, and text blocks. See [Message Presentation](/plugins/message-presentation).                  |
| `--pin`                 | Pin the message where supported. The same as `--delivery '{"pin": true}'`.                                                     |
| `--delivery <json>`     | Delivery preferences.                                                                                                          |
| `--reply-to <id>`       | Reply to a message. On Slack, a thread timestamp.                                                                              |
| `--thread-id <id>`      | Telegram forum topic, or Slack thread timestamp.                                                                               |
| `--force-document`      | Send images and videos without channel compression (Slack, Telegram, WhatsApp).                                                |
| `--silent`              | Send without a notification (Telegram, Discord).                                                                               |
| `--gif-playback`        | Play a video as a GIF (WhatsApp).                                                                                              |

<Warning>
Do not send again just because the result is not "sent". When the command reports **pending delivery**, the Gateway will deliver the message later, and sending again creates a duplicate. In JSON, `payload.status` is `delivery_queued` and `payload.delivered` is `false`. If the connection to the Gateway fails, look in the chat before you retry.
</Warning>

The command exits nonzero when a send fails, is blocked by a hook, or is only partly
delivered. JSON then has `ok: false`, `deliveryStatus`, and `error`.

Buttons:

```bash
openclaw message send --channel discord \
  --target channel:123 --message "Choose:" \
  --presentation '{"blocks":[{"type":"buttons","buttons":[{"label":"Approve","value":"approve","style":"success"},{"label":"Decline","value":"decline","style":"danger"}]}]}'
```

Slack shows charts and tables natively. Other channels get them as text:

```bash
openclaw message send --channel slack --target channel:C123 \
  --presentation '{"blocks":[{"type":"chart","chartType":"bar","title":"Quarterly revenue","categories":["Q1","Q2"],"series":[{"name":"Revenue","values":[120,145]}],"xLabel":"Quarter"}]}'
```

```bash
openclaw message send --channel slack --target channel:C123 \
  --presentation '{"title":"Pipeline report","blocks":[{"type":"table","caption":"Open pipeline","headers":["Account","Stage","ARR"],"rows":[["Acme","Won",125000],["Globex","Review",82000]],"rowHeaderColumnIndex":0}]}'
```

Telegram Mini App buttons use `webApp` and work only in private chats with the bot:

```bash
openclaw message send --channel telegram --target 123456789 --message "Open app:" \
  --presentation '{"blocks":[{"type":"buttons","buttons":[{"label":"Launch","webApp":{"url":"https://example.com/app"}}]}]}'
```

Several files:

```bash
openclaw message send --channel telegram --target @mychat \
  --message "Trip photos" --media ./photo-1.jpg --media ./photo-2.jpg
```

### Poll

```bash
openclaw message poll --channel discord \
  --target channel:123 \
  --poll-question "Snack?" \
  --poll-option Pizza --poll-option Sushi \
  --poll-multi --poll-duration-hours 48
```

| Flag                                | Channels          | Description                   |
| ----------------------------------- | ----------------- | ----------------------------- |
| `--poll-option <choice>`            | all               | Repeat 2 to 12 times.         |
| `--poll-multi`                      | all               | Allow several answers.        |
| `--poll-duration-hours <n>`         | Discord           | How long the poll stays open. |
| `--poll-duration-seconds <n>`       | Telegram          | 5 to 604800 (seven days).     |
| `--poll-anonymous`, `--poll-public` | Telegram          | Hide or show who voted.       |
| `--thread-id <id>`                  | Telegram          | Forum topic.                  |
| `--silent`                          | Discord, Telegram | Send without a notification.  |
| `--message <text>`                  | Discord           | Text to send with the poll.   |

### Threads (Discord)

| Action          | Required                                 | Optional                                                    |
| --------------- | ---------------------------------------- | ----------------------------------------------------------- |
| `thread create` | `--thread-name`, `--target` (channel id) | `--message-id`, `--message`, `--auto-archive-min`           |
| `thread list`   | `--guild-id`                             | `--channel-id`, `--include-archived`, `--before`, `--limit` |
| `thread reply`  | `--target` (thread id), `--message`      | `--media`, `--reply-to`                                     |

`thread list` shows active threads. To see public archived threads instead, add
`--include-archived` and `--channel-id`:

```bash
openclaw message thread list --channel discord --guild-id 123 \
  --channel-id 456 --include-archived --json
```

If `payload.hasMore` is true, pass `payload.nextBefore` to `--before` for the next page.
Private archived threads are not listed. If you know a thread's id, read it with
`message read --channel discord --target channel:<thread-id>`.

### Emojis and stickers

| Action           | Channels                            | Required                                                                      | Optional                |
| ---------------- | ----------------------------------- | ----------------------------------------------------------------------------- | ----------------------- |
| `emoji list`     | Discord, Mattermost (plugin), Slack | `--guild-id` (Discord)                                                        | `--limit` (Mattermost). |
| `emoji upload`   | Discord                             | `--guild-id`, `--emoji-name`, `--media`                                       | `--role-ids` (repeat)   |
| `sticker send`   | Discord                             | `--target`, `--sticker-id` (repeat)                                           | `--message`             |
| `sticker upload` | Discord                             | `--guild-id`, `--sticker-name`, `--sticker-desc`, `--sticker-tags`, `--media` |                         |

### Server management (Discord)

| Action                    | Required                                     | Optional                                                                                      |
| ------------------------- | -------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `role info`               | `--guild-id`                                 |                                                                                               |
| `role add`, `role remove` | `--guild-id`, `--user-id`, `--role-id`       |                                                                                               |
| `channel info`            | `--target`                                   |                                                                                               |
| `channel list`            | `--guild-id`                                 |                                                                                               |
| `voice status`            | `--guild-id`, `--user-id`                    |                                                                                               |
| `event list`              | `--guild-id`                                 |                                                                                               |
| `event create`            | `--guild-id`, `--event-name`, `--start-time` | `--end-time`, `--desc`, `--channel-id`, `--location`, `--event-type`, `--image <url-or-path>` |
| `timeout`                 | `--guild-id`, `--user-id`                    | `--duration-min` or `--until` (leave out both to end the timeout), `--reason`                 |
| `kick`                    | `--guild-id`, `--user-id`                    | `--reason`                                                                                    |
| `ban`                     | `--guild-id`, `--user-id`                    | `--delete-days`, `--reason`                                                                   |

### Broadcast

```bash
openclaw message broadcast --targets <target...> [--channel all] [--message <text>] [--media <url>] [--dry-run]
```

Sends one message to several targets. Separate the targets with spaces. Use
`--channel all` for every configured channel.

The command exits nonzero if any target fails. The output names the failed targets. As
with `send`, do not send again to targets that are pending (`delivery_queued`).

## Related

- [CLI reference](/cli)
- [Agent send](/tools/agent-send)
- [Message Presentation](/plugins/message-presentation)
