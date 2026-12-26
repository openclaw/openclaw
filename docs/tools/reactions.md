---
summary: "Reaction tool semantics across all supported channels"
read_when:
  - Working on reactions in any channel
  - Understanding how emoji reactions differ across platforms
title: "Reactions"
---

The agent adds and removes emoji reactions with the `message` tool's `react`
action. Behavior varies by channel. [Reactions in the Control UI](/concepts/multi-user#reactions)
on channel messages also appear in the channel.

## How it works

```json
{
  "action": "react",
  "messageId": "msg-123",
  "emoji": "thumbsup"
}
```

- `emoji` is required when adding a reaction.
- An empty `emoji` (`""`) removes the bot's reactions on channels that support it.
- `remove: true` removes one specific emoji and needs a non-empty `emoji`.
- `clearAll: true` (Feishu/Lark only) removes every reaction the bot placed on the
  message. Use it with an empty `emoji`.
- `trackToolCalls: true` shows the turn's status on the message that got the reaction, on
  channels with status reactions.

The separate `emoji-list` action lists the emoji a channel accepts. See your
[channel's page](/channels) for what it returns and how to enable it.

## Channel behavior

<AccordionGroup>
  <Accordion title="Discord and Slack">
    - Empty `emoji` removes all of the bot's reactions on the message.
    - `remove: true` removes just the specified emoji.

  </Accordion>

  <Accordion title="Nextcloud Talk">
    - Adding reactions only: `emoji` is required and must be non-empty.
    - Removing reactions is not supported. `remove: true` returns an error.
    - Requires the Talk bot registered with the `reaction` feature (see [Nextcloud Talk channel docs](/channels/nextcloud-talk)).
    - Inbound: `channels.nextcloud-talk.reactionNotifications: "all"` starts an agent turn for each reaction a user adds (default `"off"`). See [Reaction turns](/channels/nextcloud-talk#reaction-turns).

  </Accordion>

  <Accordion title="Telegram">
    - `emoji-list` returns the reactions allowed in the current chat, including custom emoji ids. `channels.telegram.actions.reactions` controls both `react` and `emoji-list`.
    - Empty `emoji` or `remove: true` removes the bot's reactions. `remove: true` still needs a non-empty `emoji`.

  </Accordion>

  <Accordion title="WhatsApp">
    - Empty `emoji` or `remove: true` removes the bot's reaction. `remove: true` still needs a non-empty `emoji`.
    - The bot has one reaction per message. A new reaction replaces it.

  </Accordion>

  <Accordion title="Zalo Personal (zalouser)">
    - Requires non-empty `emoji` for both add and remove.
    - `remove: true` removes that specific emoji reaction.

  </Accordion>

  <Accordion title="Feishu/Lark">
    - `emoji` is mapped to a Feishu `emoji_type`, such as `SMILE`, `THUMBSUP`, or `HEART`.
    - `remove: true` removes the bot's reaction of that type.
    - Empty `emoji` with `clearAll: true` removes all of the bot's reactions.

  </Accordion>

  <Accordion title="Signal">
    `channels.signal.reactionNotifications` controls which reactions from users the agent sees:

    - `"own"` (default): reactions to bot messages
    - `"all"`: all reactions
    - `"allowlist"`: reactions from senders in `channels.signal.reactionAllowlist`
    - `"off"`: none

  </Accordion>

  <Accordion title="iMessage">
    - Outbound reactions are iMessage tapbacks (`love`, `like`, `dislike`, `laugh`, `emphasize`, and `question`). `emoji` must map to one of these kinds to add a reaction.
    - `remove: true` without a recognized tapback kind removes all tapback kinds. With a recognized kind it removes just that one.

  </Accordion>
</AccordionGroup>

## Reaction level

`reactionLevel` sets how often the agent sends its own reactions. Values: `off`, `ack`,
`minimal`, or `extensive`.

- [Telegram reaction level](/channels/telegram#feature-reference) - `channels.telegram.reactionLevel` (default `minimal`)
- [WhatsApp reaction level](/channels/whatsapp#reaction-level) - `channels.whatsapp.reactionLevel` (default `minimal`)
- [Signal reactions](/channels/signal#reactions-message-tool) - `channels.signal.reactionLevel` (default `minimal`)

## Related

- [Agent Send](/tools/agent-send) - the `message` tool that includes `react`
- [Channels](/channels) - channel-specific configuration
