---
summary: "LINE Messaging API plugin setup, config, and usage"
read_when:
  - You want to connect OpenClaw to LINE
  - You need LINE webhook + credential setup
  - You want LINE-specific message options
title: LINE
---

The official LINE plugin receives LINE Messaging API webhooks on the Gateway. It supports direct messages, group chats, media, locations, Flex messages, template messages, quick replies, and quote replies (same chat only). It does not support reactions or threads.

## Install

```bash
openclaw plugins install @openclaw/line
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

For a custom path, set `channels.line.webhookPath` or `channels.line.accounts.<id>.webhookPath` and update the URL. Webhook bodies are limited to 64 KB. Events in LINE's `standby` mode get no reply.

## Inbound durability

Enable **Webhook redelivery** in the LINE Developers Console so LINE re-sends events OpenClaw could not save. [LINE redelivery](https://developers.line.biz/en/docs/messaging-api/receiving-messages/#webhook-redelivery) is best effort; events may arrive late, out of order, or twice.

- OpenClaw answers `200` only after an event is saved, with the header `x-openclaw-delivery-accepted: durable`. Verification pings, standby-only batches, and errors omit the header. If saving fails, the webhook returns `500`.
- Failed deliveries are retried, including after a Gateway restart, and delay later events in that chat. After 8 failed attempts the event is dead-lettered as `retry-limit-exceeded`.
- `invalid-event`, `delivery-side-effects-committed`, and `authentication-failed` (LINE API 401/403) dead-letter immediately.
- A crash during delivery can replay the turn.

To recover dead-lettered events, see [Troubleshooting](#troubleshooting).

## Configure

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

For public DMs, set `dmPolicy: "open"` and `allowFrom: ["*"]`.

Credentials resolve in this order:

1. Inline `channelAccessToken` and `channelSecret`
2. `tokenFile` and `secretFile`, which must be regular files (symlinks are rejected)
3. `LINE_CHANNEL_ACCESS_TOKEN` and `LINE_CHANNEL_SECRET` env vars (default account only)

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

Direct messages default to pairing. Messages from unknown senders are ignored until you approve their code:

```bash
openclaw pairing list line
openclaw pairing approve line <CODE>
```

| Key under `channels.line` | Values                                                                                                                                                                  |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dmPolicy`                | `pairing \| allowlist \| open \| disabled` (default `pairing`)                                                                                                          |
| `allowFrom`               | LINE user IDs for DMs. Public DMs need `dmPolicy: "open"` and `["*"]`                                                                                                   |
| `groupPolicy`             | `allowlist \| open \| disabled` (default `allowlist`, also when `channels.line` is missing entirely)                                                                    |
| `groupAllowFrom`          | LINE user IDs for groups. DM `allowFrom` entries do not admit group senders. With `allowlist`, set this or a per-group `allowFrom`; an empty list blocks group messages |
| `groups.<groupId>`        | Per-group `allowFrom`, `enabled`, `requireMention`, `systemPrompt`, `skills`                                                                                            |
| `groups."*"`              | Defaults for every group and room. A named entry overrides it field by field                                                                                            |

Allowlists also accept `accessGroup:<name>` ([Access groups](/channels/access-groups)). LINE IDs are case-sensitive: users are `U` + 32 hex chars, groups `C` + 32, rooms `R` + 32. See [Groups](/channels/groups) for shared rules.

Quoting one of the bot's recent messages counts as a mention. Set `channels.defaults.implicitMentions.quotedBot: false` to require an explicit mention; LINE has no channel-level `implicitMentions`. Quoting messages from before the last Gateway restart does not count.

## Directory

`openclaw directory peers list --channel line` lists configured user IDs. `openclaw directory groups list --channel line` lists configured group and room IDs. Both read config only: no live LINE roster, pairing approvals, `*`, or `accessGroup:<name>` entries. See [Directory](/cli/directory).

## Group join introductions

When the bot joins an allowed group or multi-person room, it posts one introduction and asks what the room wants from it. Set `channels.line.joinIntro: false` (or `channels.line.accounts.<accountId>.joinIntro`) to disable this. See [group join introductions](/channels#group-join-introductions).

## Message behavior

- Text messages split at 5,000 UTF-16 code units by default. Set `channels.line.textChunkLimit` to an integer of at least 2 so a character that needs a surrogate pair, such as 😀, fits in one message. An account’s `channels.line.accounts.<accountId>.textChunkLimit` overrides the channel setting. Values above 5,000 still split at 5,000.
- Markdown is stripped; code blocks and tables become Flex cards when possible.
- A push combines up to five message objects per request. A card, caption, and image passed to LINE together count as one monthly message per recipient, not three. Parts the Gateway hands off separately count separately. [LINE message pricing](https://developers.line.biz/en/docs/messaging-api/pricing/).
- If an attachment cannot be prepared, OpenClaw sends the usable parts. If LINE definitively rejects rich content with HTTP 400, OpenClaw tries the remaining text and quick replies without the rich content, then stops. It reports partial delivery if anything was sent. It does not resend accepted batches or start a text fallback when delivery is uncertain.
- If a reply-token request may already have reached LINE, OpenClaw does not push the same batch. It still pushes the rest of the answer, which was never attempted, and reports partial delivery if LINE accepted any of it. A new pairing code is the exception: unless LINE confirmed the reply, OpenClaw pushes the code once more, so it can arrive twice.
- The loading animation shows only in one-to-one chats.
- `channels.line.historyLimit` sets how many group messages are included as context (per account: `channels.line.accounts.<accountId>.historyLimit`). Fallback: `messages.groupChat.historyLimit`, then 50. Max 200. `0` disables the extra context.
- `channels.line.mediaMaxMb` (default 10) caps media. Inbound media is saved under `~/.openclaw/media/inbound/`.
- Several images sent in one action are combined into one turn; an incomplete set is delivered after a few seconds. A model without native vision reads only the first image unless `tools.media.image.attachments` sets both `mode: "all"` and `maxAttachments`.

`channels.line.responsePrefix` adds a prefix to reply text. Override it for one
account with `channels.line.accounts.<accountId>.responsePrefix`; set `""` to
disable an inherited prefix. See [reply prefixes](/concepts/messages#prefixes-threading-and-replies)
for `"auto"` and template values.

## Reply quoting

`channels.line.replyToMode` controls native quote replies. Per account: `channels.line.accounts.<id>.replyToMode`.

| Value             | Behavior                                                            |
| ----------------- | ------------------------------------------------------------------- |
| `"off"` (default) | Do not quote automatically. An explicit agent reply tag still works |
| `"first"`         | Quote only the first reply of a turn                                |
| `"all"`           | Quote every reply of a turn                                         |

`"batched"` and `replyToModeByChatType` are rejected on LINE.

The quote appears once on the answer, not on an attachment link or a location displayed as text. A reply is sent unquoted when:

- The quoted message is not text, image, video, or sticker.
- The reply contains only Flex cards, media, or location pins.
- It answers one of the bot's own messages, a skipped group-history message, or a button tap.
- The quoted message is older than the last Gateway restart or the 500 most recent per account, or the send comes from a separate process such as `openclaw message send`.
- LINE definitively rejects a quoted send with HTTP 400. If LINE rejects only the quote token, OpenClaw retries the same message without the quote, including any attachment. For other rejected rich pushes, it recovers the text and quick replies without resending the rich content. Text outside the rejected batch keeps its quote.

## Block streaming

Block streaming sends each completed assistant block as its own LINE message. It is off by default. Each block counts against the monthly quota.

```json5
{ channels: { line: { streaming: { block: { enabled: true } } } } }
```

| Setting                          | Effect                                                                                                      |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `streaming.block.enabled: true`  | Send completed blocks as they finish, whatever the agent default is                                         |
| `streaming.block.enabled: false` | Keep LINE on whole replies even when the agent default is `on`                                              |
| unset (default)                  | Follow `agents.defaults.blockStreamingDefault`                                                              |
| `streaming.block.coalesce`       | Merge small blocks (`minChars`, default 800; `maxChars`; `idleMs`). Raise `minChars` to send fewer messages |
| `streaming.chunkMode`            | `length` (default) or `newline` to split on paragraph boundaries                                            |

Per-account override: `channels.line.accounts.<id>.streaming`. LINE cannot edit sent messages, so there is no `streaming.mode` or `streaming.preview`. See [Streaming](/concepts/streaming).

## Structured rich messages

Use the shared presentation fields for portable choices. `buttons` blocks become a Flex card; `select` blocks become quick replies. LINE shows at most 13 quick replies per message, with labels cut to 20 characters; overflow options are listed in the text.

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

LINE does not expose the built-in [`ask_user`](/tools/ask-user) tool; the agent asks in ordinary messages. In direct chats, a runtime question with a single select and two to four distinct options gets tappable options. Answer anything else, including group and room questions, by typing the option text. A late tap gets `That question is no longer waiting for an answer.`

LINE-only output uses `channelData.line` on `message(action="send")`: one location and/or one `card`.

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

Double-bracket strings such as `[[buttons: ...]]` are plain text. The plugin also ships a `/card` command for Flex presets, for example `/card info "Welcome" "Thanks for joining!"`.

Card images and icons must use HTTPS; invalid ones are removed. Camera, photo-library, and location actions work only as quick replies.

## ACP support

`/acp spawn <agent> --bind here` binds the current LINE chat to an ACP session. See [ACP agents](/tools/acp-agents).

## Outbound media

Media URLs must be public HTTPS, at most 2000 characters. Private-network hosts are rejected.

- **Images**: the preview defaults to the media URL.
- **Videos**: require `channelData.line.previewImageUrl`.
- **Audio**: duration defaults to 60 seconds unless `channelData.line.durationMs` is set.

Without `mediaKind`, the type is inferred from the URL suffix: JPEG/PNG, MP4, MP3/M4A. Suffixless URLs are sent as images. Other suffixes, and MP4 without a preview, are sent as text links. If an attachment URL exceeds the configured text limit, LINE shows an **Open attachment** button instead. URLs too long for a LINE URI action (over 1,000 characters) stay intact in one text message. If LINE definitively rejects the button on push, text recovery also keeps the attachment link intact. This exception applies only to validated attachment URLs, not links typed in a message.

To send local files, set `gateway.publicOrigin` to the Gateway's public HTTPS origin and forward `/line/media/` to the Gateway, which must be running. Anyone holding a file's secret URL can fetch it for 10 minutes. At most 64 files and 64 MiB are held at once; beyond that a send fails.

## Troubleshooting

- **Webhook verification fails:** check that the webhook URL is HTTPS and the
  `channelSecret` matches the LINE console.
- **No inbound events:** run `openclaw channels status --probe`. It reports whether the webhook URL is registered and **Use webhook** is on. If both are, confirm the path matches `channels.line.webhookPath` and LINE can reach the Gateway.
- **Media download errors:** raise `channels.line.mediaMaxMb`.
- **Pushes refused with HTTP 429:** this can be a rate limit or the monthly quota. Run `openclaw channels status --channel line --probe --json`; `quota` shows `used` and `limit` (missing means unknown). Replies do not use the monthly push allowance. The first answer to a message is a reply, including one sent with the `message` tool; later messages in that turn, and answers after the reply token expires, are pushes. See [LINE message pricing](https://developers.line.biz/en/docs/messaging-api/pricing/).
- **Bot silently skips messages:** look for `line: spooled update <id> ... dead-lettered` and its reason in `openclaw logs`. Fix the cause, then list and resubmit ([Inbound dead letters](/cli/channels#inbound-dead-letters)):

  ```bash
  openclaw channels dead-letters list --channel line --account default
  openclaw channels dead-letters resubmit <event-id> --channel line --account default
  ```

  Never resubmit `delivery-side-effects-committed`: it repeats work already done, such as a second reply.

- **`handler-timeout` retries:** delivery stalled before the agent turn started, usually during inbound media download. Check `openclaw logs --follow` around the event id.

## Related

- [Channels Overview](/channels) — all supported channels
- [Pairing](/channels/pairing) — DM authentication and pairing flow
- [Groups](/channels/groups) — group chat behavior and mention gating
- [Channel routing](/channels/channel-routing) — session routing for messages
- [Security](/gateway/security) — access model and hardening
