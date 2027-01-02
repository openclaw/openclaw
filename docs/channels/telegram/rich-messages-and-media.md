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
    By default, outbound text uses standard Telegram HTML messages: bold, italic, links, code, spoilers, and quotes.

    Opt into Bot API 10.3 rich messages for headings, tables, details, checklists, rich media, formulas, maps, and collages:

```json5
{
  channels: {
    telegram: {
      richMessages: true,
    },
  },
}
```

    Keep this off unless every client used with the bot can render rich messages. Some current Desktop, Web, Android, and third-party clients show them as unsupported. `/status` shows whether rich messages are on for the current session.

    - Media captions still use Telegram HTML, capped at 1024 characters. Rich lists in captions become marker lines, and asides become blockquotes.
    - Long text splits automatically. Tables over 20 columns become code blocks.
    - Unsupported or unclosed HTML stays visible as text. Entities decode once: `&amp;` displays `&`, and `&amp;amp;` displays literal `&amp;`.
    - `channels.telegram.linkPreview: false` disables link previews and automatic entity detection for rich text. Use a labeled Markdown link for URLs containing `&`, which are otherwise not tappable.
    - `<tg-time unix="1647531900" format="wDT">22:45 tomorrow</tg-time>` shows a date in the reader's time zone and language. Formats: `r` relative, `w` weekday, `d`/`D` short/long date, `t`/`T` short/long time. `unix` is in seconds, up to 2038-01-19. Telegram rejects dates more than about three years ahead, and the message falls back to plain text. Clients that cannot format the date show the tag text.

  </Accordion>

  <Accordion title="Inline buttons">
    Set the scope globally or per account (`channels.telegram.accounts.<id>.capabilities`):

```json5
{
  channels: {
    telegram: {
      capabilities: {
        inlineButtons: "allowlist",
      },
    },
  },
}
```

    | Scope                                   | Effect                                                              |
    | --------------------------------------- | ------------------------------------------------------------------- |
    | `off`                                   | No inline buttons                                                   |
    | `dm`, `group`                           | Buttons only in that chat type                                      |
    | `all`                                   | Buttons everywhere. Legacy `capabilities: ["inlineButtons"]` maps here |
    | `allowlist` (default)                   | Clicks require an authorized sender                                 |

    An account with `capabilities: []` inherits the channel setting. Buttons also need the `message` tool allowed by [tool policy](/gateway/config-tools/tool-policy) and `channels.telegram.actions.sendMessage` enabled. `ask_user` uses these buttons for one single-select question; **Other…** opens Telegram's reply input.

    Example:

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

    For a Mini App button, use `action: { type: "web-app", url: "https://example.com/app" }`. These work only in private chats between a user and the bot.

    - Buttons with `disabled: true` never trigger a callback. With `richMessages` off, the label moves into the message text.
    - Clicks no plugin handles reach the agent as `callback_data: <value>`. A value that starts with `/` does not run as a command; use `action: { type: "command" }` for that.
    - A callback value can be at most 62 UTF-8 bytes.
    - When the plugin that sent a control no longer handles it, Telegram removes the controls and replies "This action is no longer available."

  </Accordion>

  <Accordion title="Telegram message actions for agents and automation">
    | Action (alias)                     | Parameters                                                                          |
    | ---------------------------------- | ----------------------------------------------------------------------------------- |
    | `sendMessage` (`send`)             | `to`, `content`, optional `mediaUrl`, `replyToMessageId`, `messageThreadId`         |
    | `react`                            | `chatId`, `messageId`, `emoji`                                                      |
    | `emoji-list`                       | optional `chatId`, `limit`                                                          |
    | `deleteMessage` (`delete`)         | `chatId`, `messageId`                                                               |
    | `editMessage` (`edit`)             | `chatId`, `messageId`, plus `content`, `caption`, or a button `presentation`        |
    | `createForumTopic` (`topic-create`) | `chatId`, `name`, optional `iconColor`, `iconCustomEmojiId`                        |
    | `sendDice` (`dice`)                | `to`, optional `diceEmoji`, `replyToMessageId`, `messageThreadId`                   |
    | `sticker`, `sticker-search`        | See [Stickers](#stickers)                                                           |

    To keep buttons when editing text, send the new `content` with the complete `presentation`.

    Set a gate under `channels.telegram.actions` to `false` to disable it: `sendMessage` (also disables polls and dice), `poll`, `deleteMessage`, `reactions` (covers `react` and `emoji-list`), `editMessage`, `createForumTopic`, and `editForumTopic`. `sticker` is off by default; set it to `true` to enable it.

    `emoji-list` returns the reactions allowed in the current chat; pass an entry's `identifier` to `react`. `limit` defaults to and cannot exceed 100. Agents cannot inspect another chat; direct operators may provide a different `chatId`. For removal, see [/tools/reactions](/tools/reactions).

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

    | Option                                          | Effect                                                                                      |
    | ----------------------------------------------- | ------------------------------------------------------------------------------------------- |
    | `--poll-option`                                 | Repeat 2-12 times                                                                           |
    | `--poll-duration-seconds`                       | 5-604800 (up to seven days)                                                                 |
    | `--poll-anonymous`, `--poll-public`             | Voter visibility                                                                            |
    | `--thread-id`                                   | Forum topic (or use a `:topic:` target)                                                     |
    | `--presentation` with `buttons` blocks          | Inline keyboard on a send, when `channels.telegram.capabilities.inlineButtons` allows it    |
    | `--pin` or `--delivery '{"pin":true}'`          | Pin the sent message when the bot can pin                                                   |
    | `--force-document`                              | Send images, GIFs, and videos as documents                                                  |
    | `effectId` (alias `effect`), message tool only  | Numeric Bot API `message_effect_id`, applied to the first message in private chats          |

  </Accordion>

  <Accordion title="Dice rolls">
    Telegram's `sendDice` plays an animated roll and picks the outcome server-side. The value cannot be requested, which is the point: neither the agent nor the operator can influence it, so a roll shown in chat is verifiable by everyone who sees the animation.

    It rides the same gate as ordinary sending, so no separate switch is needed: wherever the
    bot may post, it may roll. Call the message tool with `action: "dice"`:

```json
{
  "action": "dice",
  "target": "-1001234567890",
  "threadId": "42",
  "replyTo": "1234",
  "diceEmoji": "🎲"
}
```

    Only `action` is required. Without `target` the roll goes to the current conversation, `threadId` selects a forum topic, and `replyTo` attaches the roll to a message.

    By default, a confirmed roll in the conversation that started the turn completes the reply and ends the turn. Pass `final: false` when the agent should continue, for example to comment on the value or roll again.

    `diceEmoji` accepts 🎲 🎯 🏀 ⚽ 🎳 🎰 and defaults to 🎲; it carries its own name so the dice group does not retitle the `emoji` parameter reactions use. A trailing emoji presentation selector (⚽️) is accepted and normalized; any other value is rejected before the request is sent. Each emoji has its own value range (1-6 for 🎲 🎯 🎳, 1-5 for 🏀 ⚽, 1-64 for 🎰). The result carries `messageId`, `chatId`, `emoji`, and the rolled `value`, so the caller learns the outcome immediately without re-reading the chat.

  </Accordion>

  <Accordion title="Exec approvals in Telegram">
    Approvers get exec approval prompts by DM, and optionally in the originating chat or topic. Keys under `channels.telegram.execApprovals`:

    | Key                            | Meaning                                                                                  |
    | ------------------------------ | ---------------------------------------------------------------------------------------- |
    | `enabled`                      | `"auto"` enables when at least one approver is resolvable                                |
    | `approvers`                    | Numeric Telegram user IDs; falls back to numeric IDs from `commands.ownerAllowFrom`      |
    | `target`                       | `dm` (default), `channel`, or `both`                                                     |
    | `agentFilter`, `sessionFilter` | Limit which requests Telegram handles                                                    |

    <Warning>
    Channel delivery shows the command text in the chat. Enable `channel` or `both` only in trusted groups and topics.
    </Warning>

    - `channels.telegram.allowFrom`, `groupAllowFrom`, and `defaultTo` do not make someone an approver.
    - Pairing approval sets `commands.ownerAllowFrom` only with the CLI's `--owner` flag or the Control UI's owner checkbox, and only when no command owner exists yet. If a paired sender lacks owner access, the refusal shows the command to set it.
    - Exec approvals expire after 30 minutes by default.
    - Approval buttons also need `channels.telegram.capabilities.inlineButtons` to allow the target chat type.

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

    Keep this off unless every Telegram client used with the bot is current; older clients cannot render widgets. The setting also works per account (`channels.telegram.accounts.<id>.widgets`), and `/status` shows it. Private bot chat topics are supported. Groups and channels always use the normal widget surfaces.

    - **No network.** Widgets cannot load CDNs, libraries, or remote images. Use inline SVG or canvas and `data:` URLs.
    - **Limits.** 32 KB of HTML and 4 KB after compression, no text inputs, and at most 10 requests per minute per widget. Widget code cannot send `/` or `!` commands.
    - **Trial run.** OpenClaw tests the widget in a sandbox first and returns errors to the agent to fix.
    - **Taps.** `TelegramWidget.request(data)` reaches the agent as `widget_request: <data>`. The agent updates the widget in place by calling `show_widget` with only a new `state` (at most 1,024 bytes).
    - **Refused delivery.** The production Bot API can refuse widgets for ordinary bots with `INPUT_MEDIA_WIDGET_NOT_ALLOWED`. The agent then answers in plain text.

  </Accordion>
</AccordionGroup>

## Media and attachments

<AccordionGroup>
  <Accordion title="Photo albums, audio, video, and stickers">
    ### Photo albums

    Send multiple image attachments in one `message` tool call. OpenClaw groups photos into albums of up to 10, in order.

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

    The caption goes on the first photo; text over the caption limit follows as a separate message. Documents, other media types, and messages with inline buttons are sent separately.

    ### Audio messages

    Audio is sent as a file by default. Use `asVoice: true`, or the `[[audio_as_voice]]` tag in an agent reply, to send a voice note. Inbound voice notes reach the agent as labeled transcripts, and mention detection uses the transcript.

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

    Use `asVideoNote: true` for a video note. Video notes have no captions; message text is sent separately.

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

    Send one `location` object, without message text or media. Coordinates send a pin; adding both `name` and `address` sends a venue card.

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

    Inbound static WEBP stickers are described with `agents.defaults.imageModel` (or an automatically selected image model), and descriptions are cached. Animated TGS and video WEBM stickers arrive as their emoji, or `<media:sticker>` if there is none. Context fields: `Sticker.emoji`, `Sticker.setName`, `Sticker.fileId`, `Sticker.fileUniqueId`, `Sticker.cachedDescription`.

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

A message's attachments share two minutes for lookup and download, and replied-to media gets two more. If one fails, OpenClaw still delivers the message: the agent sees `[media unavailable: download failed]`, and the chat gets "⚠️ Failed to download media. Please try again." Other photos of an album still arrive. Send the failed attachment again to retry.
