---
summary: "LINE Messaging API plugin setup, config, and usage"
read_when:
  - You want to connect OpenClaw to LINE
  - You need LINE webhook + credential setup
  - You want LINE-specific message options
title: LINE
---

LINE connects through the LINE Messaging API. The plugin receives webhooks on the Gateway and authenticates with your channel access token and channel secret.

Status: official plugin, installed separately. Supports direct messages, group chats, media, locations, Flex messages, template messages, quick replies, and quote replies (same chat only). Delivery receipts identify the conversation and each sent message. No reactions or threads.

## Install

```bash
openclaw plugins install @openclaw/line
```

Local checkout (when running from a git repo):

```bash
openclaw plugins install ./path/to/local/line-plugin
```

## Setup

1. Create a LINE Developers account and open the Console:
   [https://developers.line.biz/console/](https://developers.line.biz/console/)
2. Create (or pick) a Provider and add a **Messaging API** channel.
3. Copy the **Channel access token** and **Channel secret** from the channel settings.
4. Enable **Use webhook** in the Messaging API settings.
5. Set the webhook URL to your Gateway endpoint (HTTPS required):

```text
https://gateway-host/line/webhook
```

For a custom path, set `channels.line.webhookPath` or `channels.line.accounts.<id>.webhookPath` and update the URL.

The Gateway answers LINE's webhook verification request. Events in LINE's `standby` mode (another channel holds chat control) are acknowledged without a reply. Webhook bodies are limited to 64 KB before signature verification.

## Inbound durability

OpenClaw answers `200` only after an event is saved, and processes it afterwards. That `200` carries `x-openclaw-delivery-accepted: durable`; verification pings, standby-only batches, and errors omit it, so a reverse proxy can require it. If saving fails, the webhook returns `500`.

- Events in one chat (`group:<groupId>`, `room:<roomId>`, or `user:<userId>`) run in received order. A retrying event delays later events in that chat, not other chats.
- Failed deliveries are retried with exponential backoff, including after a Gateway restart. After 8 failed attempts the event is dead-lettered as `retry-limit-exceeded`.
- These reasons dead-letter immediately: `invalid-event` (stored payload no longer parses), `delivery-side-effects-committed`, and `authentication-failed` (LINE API 401/403).
- A delivery that does not start an agent turn within 5 minutes is retried with `handler-timeout` as its last error.
- Delivery is at least once: a crash during delivery can replay the turn. Repeated webhooks for the same event (by message ID, else `webhookEventId`) are ignored for up to 30 days or 4096 records per account.

A `500` helps only if LINE re-sends the event. Enable **Webhook redelivery** in the Messaging API settings of the LINE Developers Console. LINE documents redelivery as best effort; events may arrive late, out of order, or twice. See [Redeliver a webhook that failed to be received](https://developers.line.biz/en/docs/messaging-api/receiving-messages/#webhook-redelivery).

Dead-lettered events can be inspected and, depending on the reason, recovered. See [Inbound dead letters](/cli/channels#inbound-dead-letters) and [Troubleshooting](#troubleshooting).

## Configure

Minimal config:

```json5
{
  channels: {
    line: {
      enabled: true,
      channelAccessToken: "LINE_CHANNEL_ACCESS_TOKEN",
      channelSecret: "LINE_CHANNEL_SECRET",
      dmPolicy: "pairing",
    },
  },
}
```

Public DM config:

```json5
{
  channels: {
    line: {
      enabled: true,
      channelAccessToken: "LINE_CHANNEL_ACCESS_TOKEN",
      channelSecret: "LINE_CHANNEL_SECRET",
      dmPolicy: "open",
      allowFrom: ["*"],
    },
  },
}
```

Env vars (default account only):

- `LINE_CHANNEL_ACCESS_TOKEN`
- `LINE_CHANNEL_SECRET`

Token/secret files:

```json5
{
  channels: {
    line: {
      tokenFile: "/path/to/line-token.txt",
      secretFile: "/path/to/line-secret.txt",
    },
  },
}
```

`tokenFile` and `secretFile` must point to regular files. Symlinks are rejected.
Inline config values win over files. Env vars are the last fallback for the default account.

Multiple accounts:

```json5
{
  channels: {
    line: {
      accounts: {
        marketing: {
          channelAccessToken: "...",
          channelSecret: "...",
          webhookPath: "/line/marketing",
        },
      },
    },
  },
}
```

## Access control

Direct messages default to pairing. Unknown senders get a pairing code and their
messages are ignored until approved:

```bash
openclaw pairing list line
openclaw pairing approve line <CODE>
```

Allowlists and policies:

- `channels.line.dmPolicy`: `pairing | allowlist | open | disabled` (default `pairing`)
- `channels.line.allowFrom`: allowlisted LINE user IDs for DMs. `dmPolicy: "open"` requires `["*"]`
- `channels.line.groupPolicy`: `allowlist | open | disabled` (default `allowlist`)
- `channels.line.groupAllowFrom`: allowlisted LINE user IDs for groups. DM `allowFrom` entries do not admit group senders
- Per-group overrides: `channels.line.groups.<groupId>.allowFrom` (plus `enabled`, `requireMention`, `systemPrompt`, `skills`). With
  `groupPolicy: "allowlist"`, set `groupAllowFrom` or the per-group `allowFrom`. An empty group allowlist blocks group messages even when DMs are open.
- `channels.line.groups."*"` holds defaults for every group and room. A named entry overrides it field by field; fields the named entry omits (including `enabled` and `allowFrom`) come from `"*"`. See [Groups](/channels/groups).
- Quoting one of the bot's recent messages counts as a mention. Set `channels.defaults.implicitMentions.quotedBot: false` to require an explicit mention (LINE has no channel-level `implicitMentions`). Quoting older messages, or ones sent before the last Gateway restart, still needs a mention.
- Editing a skipped group message updates the history the bot sees but does not start a reply. Edits to a waiting question apply until the runtime submits it (Claude CLI may use the earlier text).
- Static sender access groups can be referenced from `allowFrom`, `groupAllowFrom`, and per-group `allowFrom` with `accessGroup:<name>`. See [Access groups](/channels/access-groups).
- If `channels.line` is missing entirely, group checks use `groupPolicy="allowlist"` (even if `channels.defaults.groupPolicy` is set).

LINE IDs are case-sensitive: users are `U` + 32 hex chars, groups `C` + 32 hex chars, rooms `R` + 32 hex chars.

## Directory

`openclaw directory peers list --channel line` lists user IDs from the account's `allowFrom`, `groupAllowFrom`, and per-group `allowFrom`. `openclaw directory groups list --channel line` lists configured group and room IDs. `*` and `accessGroup:<name>` entries are omitted. Options: `--account`, `--query`, `--limit`, `--json` ([Directory](/cli/directory)).

Both lists read config only: no live LINE roster and no pairing approvals.

## Group join introductions

When the bot joins an allowed group or multi-person room, it posts one introduction using the group name (rooms have none) and asks what the room wants from it. LINE cannot read earlier messages.

Introductions are on by default. Set `channels.line.joinIntro: false` to disable them, or `channels.line.accounts.<accountId>.joinIntro` per account. They never run in one-to-one chats or when another member joins. See [group join introductions](/channels#group-join-introductions).

## Message behavior

- Text is chunked at 5000 characters.
- `channels.line.historyLimit` sets how many group messages are included as context (per account: `channels.line.accounts.<accountId>.historyLimit`). Fallback: `messages.groupChat.historyLimit`, then 50. Max 200; `9007199254740991` selects the default of 50. `0` disables the extra context without erasing the transcript.
- Markdown is stripped. Code blocks and tables become Flex cards when possible.
- Streaming responses are buffered; LINE receives full chunks. The loading animation shows only in one-to-one chats (including heartbeat turns).
- Media downloads are capped by `channels.line.mediaMaxMb` (default 10). Inbound media is saved under `~/.openclaw/media/inbound/`.
- Sender and group names are looked up and cached for five minutes. If a lookup fails, the raw ID is used. Rooms keep their room ID.
- Inline emoji with empty `()` alternative text reach the agent as `[emoji]`; other alternatives such as `(hello)` are kept.
- Several images sent in one action are combined into one turn, in LINE's reported order (or arrival order on LINE 11.15 and earlier for Android). An incomplete set is delivered after a few seconds with what arrived. Later messages in the chat wait behind it. A model without native vision reads only the first image unless `tools.media.image.attachments` sets both `mode: "all"` and `maxAttachments`.

`channels.line.responsePrefix` adds a prefix to reply text. Override it for one
account with `channels.line.accounts.<accountId>.responsePrefix`; set `""` to
disable an inherited prefix. See [reply prefixes](/concepts/messages#prefixes-threading-and-replies)
for `"auto"` and template values.

## Reply quoting

`channels.line.replyToMode` controls native quote replies (the reply visibly quotes the message it answers):

| Value             | Behavior                             |
| ----------------- | ------------------------------------ |
| `"off"` (default) | Do not quote automatically           |
| `"first"`         | Quote only the first reply of a turn |
| `"all"`           | Quote every reply of a turn          |

`"batched"` and `replyToModeByChatType` are rejected on LINE. Per-account override: `channels.line.accounts.<id>.replyToMode`.

```json5
{ channels: { line: { replyToMode: "all" } } }
```

`"off"` disables automatic quoting only; an explicit reply tag from the agent is still honored.

A reply is sent unquoted when:

- The quoted message is not text, image, video, or sticker.
- The reply contains only Flex cards, media, or location pins (otherwise the first message that can carry a quote gets it).
- It answers one of the bot's own messages, a skipped group-history message, or a button tap.
- The quoted message is older than the last Gateway restart or the 500 most recent per account, or the send comes from a separate process such as `openclaw message send`.

If LINE rejects a quote with HTTP 400, OpenClaw resends without it. See [LINE quote messages](https://developers.line.biz/en/docs/messaging-api/sending-messages/#send-quote-messages).

## Block streaming

Block streaming sends each completed assistant block as its own LINE message
instead of waiting for the whole reply. It is off by default, and
`channels.line.streaming` decides it for LINE alone:

```json5
{ channels: { line: { streaming: { block: { enabled: true } } } } }
```

| Setting                          | Effect                                                               |
| -------------------------------- | -------------------------------------------------------------------- |
| `streaming.block.enabled: true`  | Send completed blocks as they finish, whatever the agent default is  |
| `streaming.block.enabled: false` | Keep LINE on whole replies even when the agent default is `on`       |
| unset (default)                  | Follow `agents.defaults.blockStreamingDefault`                       |
| `streaming.block.coalesce`       | Merge small blocks before sending (`minChars`, `maxChars`, `idleMs`) |
| `streaming.chunkMode`            | `length` (default) or `newline` to split on paragraph boundaries     |

Per-account override: `channels.line.accounts.<id>.streaming`. See [Streaming](/concepts/streaming).

Each block is a separate LINE message and counts against the monthly quota. Raise `coalesce.minChars` (default 800) to send fewer, larger blocks. LINE cannot edit sent messages, so there is no `streaming.mode` or `streaming.preview`.

## Structured rich messages

Use the shared presentation fields for portable choices. `buttons` blocks become a Flex card with the presentation's title and text; `select` blocks become quick replies. A two-button block is the portable confirm form. A presentation with only a `select` has no card; its title and text are added to the reply text. LINE shows at most 13 quick replies per message, across all `select` blocks; overflow options are listed in the text. Quick-reply labels are cut to 20 characters.

LINE does not expose the built-in [`ask_user`](/tools/ask-user) tool; the agent asks in ordinary messages. In direct chats, a runtime-authored question with one single-select, non-secret question and two to four distinct options gets tappable options on the Flex card. Anything else, and all group and room questions, stays as text; reply with the option text. **Other…** is listed under `Actions:` in the card text, not as a button.

Controls stay visible after the question ends. A late tap gets `That question is no longer waiting for an answer.` Taps follow normal admission and pairing rules.

```json5
{
  action: "send",
  message: "Choose an action",
  presentation: {
    title: "Menu",
    blocks: [
      {
        type: "buttons",
        buttons: [
          { label: "Status", action: { type: "command", command: "/status" } },
          { label: "Website", action: { type: "url", url: "https://example.com" } },
        ],
      },
      {
        type: "select",
        placeholder: "Pick one",
        options: [
          { label: "Alpha", action: { type: "callback", value: "alpha" } },
          { label: "Help", action: { type: "command", command: "/help" } },
        ],
      },
    ],
  },
}
```

LINE-only output uses `channelData.line` on `message(action="send")`: one location and/or one `card`. Card types: `media_player`, `event`, `agenda`, `device`, `appletv_remote`.

```json5
{
  action: "send",
  message: "Here you go",
  channelData: {
    line: {
      location: {
        title: "Office",
        address: "123 Main St",
        latitude: 35.681236,
        longitude: 139.767125,
      },
      card: {
        type: "event",
        title: "Team meeting",
        date: "2026-08-18",
        time: "10:00",
        location: "Conference room",
        description: "Weekly planning",
      },
    },
  },
}
```

Other card shapes:

```json5 validate=false
{ type: "media_player", title: "Song", artist: "Artist", source: "Living Room", status: "playing", imageUrl: "https://example.com/cover.jpg" }
{ type: "agenda", title: "Today", events: [{ title: "Standup", time: "09:00", location: "Online" }] }
{ type: "device", name: "TV", deviceType: "Streaming box", status: "Playing", controls: [{ label: "Pause", action: "pause" }] }
{ type: "appletv_remote", name: "Living Room", status: "Playing" }
```

Double-bracket strings such as `[[buttons: ...]]` are plain text and are not
interpreted as rich-message instructions.

The LINE plugin also ships a `/card` command for Flex message presets:

```text
/card info "Welcome" "Thanks for joining!"
```

Card images and icons must use HTTPS. Malformed or non-HTTPS images are removed, with an "Image unavailable" note when it fits LINE's 30 KB bubble and 50 KB carousel limits. Unusable video heroes fall back to their alternative content. Invalid thumbnails are removed (for carousels, from every column). Text and buttons stay.

Malformed quick replies are dropped. Camera, photo-library, and location actions work only as quick replies; rich-menu switching is not allowed in messages. Unsupported controls show as unavailable. Callback data is never truncated.

## ACP support

`/acp spawn <agent> --bind here` binds the current LINE chat to an ACP session. Configured ACP bindings work as on other channels. See [ACP agents](/tools/acp-agents).

## Outbound media

- **Images**: the preview defaults to the media URL.
- **Videos**: require `channelData.line.previewImageUrl`.
- **Audio**: duration defaults to 60 seconds unless `channelData.line.durationMs` is set.

Without `mediaKind`, the type is inferred from the URL suffix: JPEG/PNG, MP4, MP3/M4A. Suffixless URLs are sent as images. Other suffixes, and MP4 without a preview, are sent as text links.

Media URLs must be public HTTPS, at most 2000 characters. Loopback, link-local, and private-network hosts are rejected.

To send local files, set `gateway.publicOrigin` to the Gateway's public HTTPS origin and forward `/line/media/` to the Gateway. Each file gets a secret URL that anyone holding it can fetch for 10 minutes. CLI local-media sends need the Gateway running. `channels.line.mediaMaxMb` limits each file (default 10 MB). At most 64 files and 64 MiB are held at once; beyond that a send fails. Without a public origin, local sends fail with setup guidance.

## Troubleshooting

- **Webhook verification fails:** check that the webhook URL is HTTPS and the
  `channelSecret` matches the LINE console.
- **No inbound events:** run `openclaw channels status --probe` (without `--probe` the webhook state is not checked). It reports whether the webhook URL is registered and **Use webhook** is on in the LINE Developers Console; OpenClaw does not set either. If both are on, confirm the path matches `channels.line.webhookPath` and LINE can reach the Gateway.
- **Media download errors:** raise `channels.line.mediaMaxMb` if media exceeds the
  default limit.
- **Pushes refused with HTTP 429:** run `openclaw channels status --channel line --probe --json`. The account's `quota` shows `used` and `limit`; missing quota means unknown, not unlimited. Check the plan in LINE Official Account Manager. 429 can also mean rate limits. Replies do not use the monthly push allowance. See [LINE message pricing](https://developers.line.biz/en/docs/messaging-api/pricing/).
- **Bot silently skips messages (events dead-lettered):** `openclaw logs` shows `line: spooled update <id> ... dead-lettered` with the reason. List with `openclaw channels dead-letters list --channel line --account default`. `resubmit` does not check the reason. After fixing the cause (for example `retry-limit-exceeded` after a provider outage), run `openclaw channels dead-letters resubmit <event-id> --channel line --account default`. Never resubmit `delivery-side-effects-committed`: it repeats work already done, such as a second reply. `openclaw health` reports dead-letter counts and `openclaw doctor` names affected accounts.
- **`handler-timeout` retries:** delivery stalled before the agent turn started, usually during inbound media download or while the Gateway was not accepting work. Running turns are never cut off. Logs show `applying retry policy (handler-timeout)`. Repeated stalls end as `retry-limit-exceeded`. Check `openclaw logs --follow` around the event id.

## Related

- [Channels Overview](/channels) — all supported channels
- [Pairing](/channels/pairing) — DM authentication and pairing flow
- [Groups](/channels/groups) — group chat behavior and mention gating
- [Channel routing](/channels/channel-routing) — session routing for messages
- [Security](/gateway/security) — access model and hardening
