---
summary: "Telegram rich messages, inline buttons, message actions, polls, exec approvals, widgets, media, and stickers"
read_when:
  - Sending buttons, rich blocks, widgets, polls, media, or stickers from an agent
  - Approving exec requests from inside Telegram
  - Debugging Telegram attachments that fail to download
title: "Telegram rich messages and media"
sidebarTitle: "Rich messages and media"
---

How OpenClaw formats rich Telegram messages and sends buttons, polls, approvals, widgets, and media. For message flow, previews, commands, topics, and reactions, see [Telegram message behavior](/channels/telegram/messaging).

## Rich messages and approvals

<AccordionGroup>
  <Accordion title="Rich message formatting">
    Outbound text uses standard Telegram HTML messages by default, readable across current clients: bold, italic, links, code, spoilers, quotes — not Bot API 10.3 rich-only blocks (native tables, details, rich media, formulas). Fenced code keeps its literal content and spacing.

    Opt into Bot API 10.3 rich messages:

```json5
{
  channels: {
    telegram: {
      richMessages: true,
    },
  },
}
```

    When enabled, every agent turn delivered to this bot/account (replies, heartbeats, cron announces, and subagent announces) is told rich messages are available, with the supported Markdown + HTML-island authoring contract. Markdown renders as typed Bot API 10.3 rich blocks (headings, tables, details, checklists, rich media, formulas, maps, collages). Media captions still use Telegram HTML captions, capped at 1024 characters.

    Rich body text preserves parsed Markdown spaces and newlines. Entities decode once: `&amp;` displays `&`, while `\&amp;` and `&amp;amp;` display literal `&amp;`. Escaped tags such as `&lt;b&gt;` stay visible text. Unsupported HTML stays visible without suppressing Markdown formatting inside it.

    Model text stays away from Telegram's rich-Markdown sigils, so currency like `$400-600K` is not parsed as math. Long rich text splits automatically across Telegram's limits. Tables over the 20-column limit fall back to a code block. A table followed by a quote, list, heading, code block, or paragraph stays a separate block; tables authored inside a quote or list stay inside that container.

    Default: off, for client compatibility — some current Desktop, Web, Android, and third-party clients render accepted rich messages as unsupported. Keep this off unless every client used with the bot can render them. `/status` shows whether the current session has rich messages on or off.

    With rich messages off, tight numbered Markdown lists keep indented bullet children attached to their parent. Caller-authored HTML escapes literal `<` characters, and a supported start tag without a matching end tag (such as `<b>` mentioned in prose) stays visible as text instead of making Telegram reject the message.

    Link previews are on by default. `channels.telegram.linkPreview: false` disables automatic entity detection for rich text. Bare URLs stay tappable, except URLs containing `&`, which stay plain; use a labeled Markdown link for those.

    `<tg-time unix="1647531900" format="wDT">22:45 tomorrow</tg-time>` becomes a native rich date-time shown in the reader's time zone and language: `r` relative, `w` weekday, `d`/`D` short/long date, `t`/`T` short/long time; without `format` the text shows as-is. `unix` is in seconds and must fit Telegram's 32-bit time (up to 2038-01-19). Telegram rejects dates more than about three years ahead, and such a message falls back to plain text. The tag text is the fallback for clients that cannot format the date, so formatting inside a valid tag is dropped. A tag with a missing or invalid `unix` or `format` is sent as its ordinary content.

  </Accordion>

  <Accordion title="Inline buttons">
    Configure inline keyboard scope, globally or per account:

```json5
{
  channels: {
    telegram: {
      capabilities: {
        inlineButtons: "allowlist",
      },
      accounts: {
        main: {
          capabilities: {
            inlineButtons: "allowlist",
          },
        },
      },
    },
  },
}
```

    Scopes: `off`, `dm`, `group`, `all`, `allowlist` (default). Legacy `capabilities: ["inlineButtons"]` maps to `"all"`. An account with `capabilities: []` inherits the channel capabilities. Use `capabilities: { inlineButtons: "off" }` to disable inline buttons explicitly.

    `ask_user` uses these native controls for one single-select question. Choices use one row each, and **Other…** opens Telegram's reply input.

    Availability follows the layered [tool policy](/gateway/config-tools/tool-policy). A Telegram account must be configured and enabled, the `message` tool must be allowed for the run, and `channels.telegram.actions.sendMessage` must not be disabled. For button-bearing sends, `inlineButtons: "off"` blocks the controls, while `"dm"` and `"group"` restrict the target chat type. Callback clicks are authorized separately by Telegram access policy; `"allowlist"` applies the configured sender authorization.

    Shared `message` tool example:

```json5
{
  action: "send",
  channel: "telegram",
  to: "123456789",
  message: "Choose an option:",
  presentation: {
    blocks: [
      {
        type: "buttons",
        buttons: [
          { label: "Yes", action: { type: "callback", value: "yes" }, style: "success" },
          { label: "No", action: { type: "callback", value: "no" }, style: "danger" },
          { label: "Cancel", action: { type: "callback", value: "cancel" } },
        ],
      },
    ],
  },
}
```

    Mini App button (private chats between a user and the bot only):

```json5
{
  action: "send",
  channel: "telegram",
  to: "123456789",
  message: "Open app:",
  presentation: {
    blocks: [
      {
        type: "buttons",
        buttons: [
          {
            label: "Launch",
            action: { type: "web-app", url: "https://example.com/app" },
          },
        ],
      },
    ],
  },
}
```

    Buttons with `disabled: true` never send a callback to the agent. With `richMessages` on, they render as Telegram disabled buttons. With `richMessages` off, the label moves to the message text instead, because older clients show a whole message containing a disabled button as unsupported.

    Callback values from `message` actions (send, edit, and replies) that no plugin interactive handler claims reach the agent as text: `callback_data: <value>`, including after a Gateway restart. A value that starts with `/` stays data and does not run as a command; use `action: { type: "command" }` for a command button. A callback value can be at most 62 UTF-8 bytes (Telegram's 64-byte `callback_data` limit minus 2 bytes OpenClaw uses). Other typed callback controls belong to the plugin that sent them; when no handler claims a tap, Telegram removes the controls and replies "This action is no longer available."

    Agent messages created from button clicks use the time OpenClaw received the click, not the original card's send time.

  </Accordion>

  <Accordion title="Telegram message actions for agents and automation">
    Actions:

    - `sendMessage` (`to`, `content`, optional `mediaUrl`, `replyToMessageId`, `messageThreadId`)
    - `react` (`chatId`, `messageId`, `emoji`)
    - `emoji-list` (optional `chatId`, `limit`)
    - `deleteMessage` (`chatId`, `messageId`)
    - `editMessage` (`chatId`, `messageId`, plus `content`, `caption`, or a button `presentation`)
    - `createForumTopic` (`chatId`, `name`, optional `iconColor`, `iconCustomEmojiId`)
    - `sendDice` (`to`, optional `diceEmoji`, `replyToMessageId`, `messageThreadId`)

    `editMessage` has no copy of the previous keyboard. To keep a known keyboard when editing text, send the new `content` with the complete `presentation`, including every button and its action. To update only the keyboard, send `chatId`, `messageId`, and the button `presentation`.

    Ergonomic aliases: `send`, `react`, `delete`, `edit`, `sticker`, `sticker-search`, `dice`, `topic-create`.

    Gating: `channels.telegram.actions.sendMessage`, `poll`, `deleteMessage`, `reactions`, `editMessage`, `createForumTopic`, and `editForumTopic` are enabled by default; set one to `false` to disable it. Poll creation requires both `sendMessage` and `poll`. `sticker` is disabled by default and must be enabled explicitly. `reactions` controls both `react` and `emoji-list`. Sends use the config and secrets snapshot from the last startup or reload, so `SecretRef` values are not re-resolved per send.

    Use `emoji-list` to inspect reactions in the current trusted chat and account. Agents cannot inspect another chat; direct operators may provide a different `chatId`. `limit` defaults to and cannot exceed 100:

```json
{
  "ok": true,
  "emojis": [
    { "name": "👍", "identifier": "👍" },
    { "identifier": "5368324170671202286", "type": "custom_emoji" }
  ]
}
```

    Pass a Unicode identifier or numeric custom emoji identifier directly to `react`. Chats without reaction restrictions return the known standard Telegram reactions and a `note` explaining that all standard reactions are allowed. When Telegram rejects a reaction, the error includes a short sample of allowed reactions when the lookup succeeds.

    Reaction removal semantics: [/tools/reactions](/tools/reactions).

  </Accordion>

  <Accordion title="Polls and send options">
    Polls use `openclaw message poll` and support forum topics:

```bash
openclaw message poll --channel telegram --target 123456789 \
  --poll-question "Ship it?" --poll-option "Yes" --poll-option "No"
openclaw message poll --channel telegram --target -1001234567890:topic:42 \
  --poll-question "Pick a time" --poll-option "10am" --poll-option "2pm" \
  --poll-duration-seconds 300 --poll-public
```

    Telegram-only poll flags: `--poll-duration-seconds` (5-604800; up to seven days), `--poll-anonymous`, `--poll-public`, `--thread-id` (or a `:topic:` target). `--poll-option` repeats 2-12 times (Telegram's option cap).

    Telegram send also supports `--presentation` with `buttons` blocks for inline keyboards (when `channels.telegram.capabilities.inlineButtons` allows it), `--pin` or `--delivery '{"pin":true}'` to request pinned delivery when the bot can pin in that chat, and `--force-document` to send outbound images, GIFs, and videos as documents instead of compressed/animated/video uploads.

    Message-tool sends accept `effectId` (alias `effect`) for Telegram message effects: a numeric Bot API `message_effect_id`. The effect applies once per send, on its first message (for location sends, on the location itself). Effects are forwarded only for known private chats; other targets and non-numeric effect names send without an effect.

    Action gating: `channels.telegram.actions.sendMessage=false` disables all outbound messages including polls; `channels.telegram.actions.poll=false` disables poll creation while leaving regular sends enabled.

  </Accordion>

  <Accordion title="Dice rolls">
    Telegram's `sendDice` plays an animated roll and picks the outcome server-side. The value cannot be requested, which is the point: neither the agent nor the operator can influence it, so a roll shown in chat is verifiable by everyone who sees the animation.

    It rides the same gate as ordinary sending, so no separate switch is needed: wherever the
    bot may post, it may roll. Call the message tool with `action: "dice"`:

```json
{ "action": "dice", "to": "-1001234567890", "diceEmoji": "🎲" }
```

    `diceEmoji` accepts 🎲 🎯 🏀 ⚽ 🎳 🎰 and defaults to 🎲; it carries its own name so the dice group does not retitle the `emoji` parameter reactions use. A trailing emoji presentation selector (⚽️) is accepted and normalized; any other value is rejected before the request is sent. Each emoji has its own value range (1-6 for 🎲 🎯 🎳, 1-5 for 🏀 ⚽, 1-64 for 🎰). The result carries `messageId`, `chatId`, `emoji`, and the rolled `value`, so the caller learns the outcome immediately without re-reading the chat.

  </Accordion>

  <Accordion title="Exec approvals in Telegram">
    Telegram supports exec approvals in approver DMs and can optionally post prompts in the originating chat or topic. Approvers must be numeric Telegram user IDs.

    - `channels.telegram.execApprovals.enabled` (`"auto"` enables when at least one approver is resolvable)
    - `channels.telegram.execApprovals.approvers` (falls back to numeric owner IDs from `commands.ownerAllowFrom`)
    - `channels.telegram.execApprovals.target`: `dm` (default) | `channel` | `both`
    - `agentFilter`, `sessionFilter`

    `channels.telegram.allowFrom`, `groupAllowFrom`, and `defaultTo` control who can talk to the bot and where it sends normal replies — they do not make someone an exec approver. DM pairing approval sets `commands.ownerAllowFrom` only with the CLI's `--owner` flag or the Control UI's explicit owner checkbox, and only when no command owner exists yet. One-owner setups can then use that owner without duplicating IDs under `execApprovals.approvers`.

    If an already-approved sender lacks owner access, the refusal from an owner-only command shows the exact command to set `commands.ownerAllowFrom`. Do not reuse the consumed pairing code.

    Channel delivery shows the command text in the chat; only enable `channel` or `both` in trusted groups/topics. In a forum topic, the approval prompt and follow-up stay in that topic. Exec approvals expire after 30 minutes by default.

    Delegated OpenClaw change approvals return their final result to the requesting chat or topic, even when the approval card was sent to an approver DM.

    Inline approval buttons also require `channels.telegram.capabilities.inlineButtons` to allow the target surface (`dm`, `group`, or `all`). Approval IDs prefixed with `plugin:` resolve through plugin approvals; others resolve through exec approvals first.

    See [Exec approvals](/tools/exec-approvals).

  </Accordion>

  <Accordion title="Message widgets">
    Opt in to send `show_widget` as a [Telegram message widget](https://core.telegram.org/bots/widgets) (Bot API 10.4), a small interactive card inside a private chat with the bot:

```json5
{
  channels: {
    telegram: {
      widgets: true,
    },
  },
}
```

    Default: off, for client compatibility. Older Telegram clients cannot render widgets, so keep this off unless every client used with the bot is current. The setting also works per account (`channels.telegram.accounts.<id>.widgets`). `/status` shows whether widgets are on. While it is off, `show_widget` uses the normal widget surfaces and taps on earlier widgets are dropped. Private bot chat topics are supported, and widget requests return to the originating topic. Groups, channels, and channel direct-message topics always use the normal widget surfaces.

    - **No network.** Widgets run in Telegram's sandbox without CDNs, libraries, or remote images. The agent draws charts with inline SVG or canvas and inlines images as `data:` URLs.
    - **Limits.** 32 KB of HTML and 4 KB after compression. There are no text inputs; widgets use buttons.
    - **Trial run.** Before sending, OpenClaw runs the widget once in a sandbox and taps every enabled button. Script errors, endless loops, removed elements, unsupported CSS (`vh`, `sticky`, scrolling, `color-mix()`), network use, element and CSS-rule limits, and `request()` outside a tap go back to the agent to fix before the widget is sent. Approximate findings (more than 16 translucent or shadowed elements, `undefined`/`NaN` on screen) are passed to the agent as notes while the widget is still sent. Widgets that use web APIs the trial run does not model, such as `URL`, are sent unchecked.
    - **Taps.** A widget that calls `TelegramWidget.request(data)` reaches the agent as `widget_request: <data>`. The agent answers by calling `show_widget` with only the new `state` (at most 1,024 bytes), which updates the tapped widget in place. New widget code always sends a new message, and a typed message always starts a new one.
    - **Refused delivery.** The production Bot API can refuse widgets for ordinary bots, even in private chats, with `INPUT_MEDIA_WIDGET_NOT_ALLOWED`. The agent then gets the Telegram error and answers in plain text. The `widgets` setting stays as you set it.
    - **Rate limits.** Widget code cannot send `/` or `!` commands. Each widget gets at most 10 requests per minute, and the same request text reaches the agent once per minute.

  </Accordion>
</AccordionGroup>

## Media and attachments

<AccordionGroup>
  <Accordion title="Photo albums, audio, video, and stickers">
    ### Photo albums

    Send multiple image attachments in one `message` tool call. OpenClaw groups consecutive photos into Telegram albums of up to 10 images, in their original order. Automatic replies with multiple photos use the same grouping. A single photo, including a final remainder of one, is sent separately.

```json5
{
  action: "send",
  channel: "telegram",
  to: "123456789",
  message: "Trip photos",
  attachments: [
    { type: "image", media: "https://example.com/photo-1.jpg" },
    { type: "image", media: "https://example.com/photo-2.jpg" },
  ],
}
```

    The caption goes on the first photo. Text that exceeds the caption limit follows the album as a separate message. Photos sent as documents, other media types, and messages with inline buttons are sent separately.

    Media captions use Telegram HTML rather than rich message blocks. Rich lists become separate marker lines (including nested lists and checkboxes), and asides become blockquotes. Caption edits use the same rendering.

    ### Audio messages

    Telegram distinguishes voice notes from audio files. Default: audio-file behavior; tag `[[audio_as_voice]]` in the agent reply to force a voice-note send. Inbound voice-note transcripts reach the agent quoted under a machine-transcription label, with the same sender and authority as a typed message; mention detection uses the raw transcript so mention-gated voice messages keep working.

    When `ffprobe` is installed, OpenClaw includes the duration for OGG/Opus, MP3, and M4A uploads so Telegram can display it. If duration probing fails, the upload proceeds without duration metadata.

```json5
{
  action: "send",
  channel: "telegram",
  to: "123456789",
  media: "https://example.com/voice.ogg",
  asVoice: true,
}
```

    ### Video messages

    Telegram distinguishes video files from video notes. Video notes do not support captions; provided message text sends separately.

```json5
{
  action: "send",
  channel: "telegram",
  to: "123456789",
  media: "https://example.com/video.mp4",
  asVideoNote: true,
}
```

    ### Locations and venues

    Use the `send` action with one standalone `location` object. Coordinates send a native pin; adding both `name` and `address` sends a native venue card. Location sends cannot be combined with message text or media.

```json5
{
  action: "send",
  channel: "telegram",
  to: "123456789",
  location: {
    latitude: 48.858844,
    longitude: 2.294351,
    accuracy: 12,
    name: "Eiffel Tower",
    address: "Champ de Mars, Paris",
  },
}
```

    ### Stickers

    Inbound: static WEBP is downloaded and processed (placeholder `<media:sticker>`). When sticker media is unavailable, including animated TGS and video WEBM, OpenClaw uses the sticker's emoji as the message text, or `<media:sticker>` if there is no emoji. Cached descriptions take precedence over this fallback.

    Sticker context fields: `Sticker.emoji`, `Sticker.setName`, `Sticker.fileId`, `Sticker.fileUniqueId`, `Sticker.cachedDescription`. Descriptions are cached to reduce repeated vision calls.

    Sticker descriptions use `agents.defaults.imageModel` before automatic image-model selection. The description uses one selected model and does not try the configured fallback list. A failed description is not cached; general media analysis can still run separately with its normal fallback handling.

    Enable sticker actions:

```json5
{
  channels: {
    telegram: {
      actions: {
        sticker: true,
      },
    },
  },
}
```

    Send:

```json5
{
  action: "sticker",
  channel: "telegram",
  to: "123456789",
  fileId: "CAACAgIAAxkBAAI...",
}
```

    Search cached stickers:

```json5
{
  action: "sticker-search",
  channel: "telegram",
  query: "cat waving",
  limit: 5,
}
```

  </Accordion>
</AccordionGroup>

### Inbound attachments that fail to download

A message's attachments (all photos of an album, all items of a forwarded burst) share two minutes for Telegram's `getFile` lookups and downloads, and replied-to media gets two more. If an attachment fails or runs out of time, OpenClaw still delivers the message: the agent sees the text with `[media unavailable: download failed]`, and the chat gets "⚠️ Failed to download media. Please try again." Later messages in the same chat or topic are not held behind the failed attachment, and the other photos of an album still arrive. A message interrupted by a Gateway shutdown is replayed after restart.
