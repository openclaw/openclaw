---
summary: "Let supported group rooms provide quiet context unless the agent sends with the message tool"
read_when:
  - Configuring always-on group or channel rooms
  - You want the agent to watch room chatter without posting final text automatically
  - Debugging typing and token usage with no visible room message
title: "Ambient room events"
sidebarTitle: "Ambient room events"
---

Ambient room events let the agent read unmentioned group or channel chatter as quiet context. The agent can update memory and session state, but the room stays silent unless the agent calls the `message` tool.

Supported today: Discord guild channels, Slack channels and private channels, Slack multi-person DMs, and Telegram groups or supergroups. Other group channels keep their existing group behavior unless their channel page says they support ambient room events.

## Recommended setup

Set the global group-chat behavior:

```json5
{
  messages: {
    groupChat: {
      unmentionedInbound: "room_event",
      visibleReplies: "message_tool",
      historyLimit: 50,
    },
  },
}
```

Then make the room always-on by disabling mention gating for that room. The room must still pass its normal `groupPolicy`, room allowlist, and sender allowlist.

## Prerequisites

Two settings silently disable ambient room events even when `unmentionedInbound: "room_event"` is set.

**Mention gating must be off for the room.** With `requireMention: true`, unmentioned messages don't become room events.

**The agent needs the `message` tool.** The `minimal` and `coding` tool profiles do not include it, so an agent on `tools.profile: "coding"` listens but can never speak. Add it when the profile omits it:

```json5
{
  agents: {
    entries: {
      "<agent-id>": {
        tools: { alsoAllow: ["message"] },
      },
    },
  },
}
```

Send a test message to check that the agent can post. With `gateway.reload.mode: "off"`, restart the Gateway to apply config changes.

## What changes

With `messages.groupChat.unmentionedInbound: "room_event"`, unmentioned messages in allowed rooms become quiet room events. Mentions, commands, stop requests, and direct messages stay ordinary requests.

For room events, final assistant text is private. The agent must call `message(action=send)` to post. Typing indicators and status reactions are off. The exception is `messages.ackReactionScope: "all"`, which still adds the ack reaction; use a narrower scope or `"off"` for complete silence.

## Discord example

```json5
{
  messages: {
    groupChat: {
      unmentionedInbound: "room_event",
      visibleReplies: "message_tool",
      historyLimit: 50,
    },
  },
  channels: {
    discord: {
      groupPolicy: "allowlist",
      guilds: {
        "<DISCORD_SERVER_ID>": {
          requireMention: false,
          users: ["<YOUR_DISCORD_USER_ID>"],
        },
      },
    },
  },
}
```

Use per-channel Discord config when only one channel should be ambient. Under `groupPolicy: "allowlist"`, listing the channel is what allows it (`enabled: false` disables an entry):

```json5
{
  channels: {
    discord: {
      groupPolicy: "allowlist",
      guilds: {
        "<DISCORD_SERVER_ID>": {
          channels: {
            "<DISCORD_CHANNEL_ID_OR_NAME>": {
              requireMention: false,
            },
          },
        },
      },
    },
  },
}
```

## Slack example

Slack channel allowlists are ID-first. Use channel IDs such as `C12345678`, not `#channel-name`. Listing the channel under `channels.slack.channels` is what allows it (`enabled: false` disables an entry):

```json5
{
  messages: {
    groupChat: {
      unmentionedInbound: "room_event",
      visibleReplies: "message_tool",
      historyLimit: 50,
    },
  },
  channels: {
    slack: {
      groupPolicy: "allowlist",
      channels: {
        "<SLACK_CHANNEL_ID>": {
          requireMention: false,
        },
      },
    },
  },
}
```

## Telegram example

For Telegram groups, the bot must be able to see normal group messages. If `requireMention: false`, disable BotFather privacy mode or use another Telegram setup that delivers full group traffic to the bot.

```json5
{
  messages: {
    groupChat: {
      unmentionedInbound: "room_event",
      visibleReplies: "message_tool",
      historyLimit: 50,
    },
  },
  channels: {
    telegram: {
      groups: {
        "<TELEGRAM_GROUP_CHAT_ID>": {
          groupPolicy: "open",
          requireMention: false,
        },
      },
    },
  },
}
```

Telegram group IDs are usually negative numbers such as `-1001234567890`. Read `chat.id` from `openclaw logs --follow`, forward a group message to an ID helper bot, or inspect Bot API `getUpdates`.

## Agent specific policy

Use an agent override when only one agent should treat unmentioned chatter as ambient context:

```json5
{
  messages: {
    groupChat: {
      visibleReplies: "message_tool",
    },
  },
  agents: {
    entries: {
      main: {
        groupChat: {
          unmentionedInbound: "room_event",
          mentionPatterns: ["@openclaw", "openclaw"],
        },
      },
    },
  },
}
```

The agent value overrides the global one.

## Visible reply modes

`messages.groupChat.visibleReplies` controls ordinary group requests, such as mentions. It defaults to `"automatic"`, which posts final text. For ambient rooms, `"message_tool"` is recommended with models that reliably use tools: the agent posts only by calling the message tool, and other final text stays private.

Room events always require `message(action=send)` to post, whatever this setting is.

## History

`messages.groupChat.historyLimit` sets the global group history default (50 when unset; a non-negative integer). Set it or a channel's `historyLimit` to `0` to disable group history context for that scope. Channels can override the global value with `channels.<channel>.historyLimit`, and some channels also support per-account history limits.

Telegram requests and room events include only messages since the previous turn, including those posted while the bot was answering it. Room events also include the bot's own messages. A session's first request, and every request to an [ACP agent](/tools/acp-agents), instead includes messages after the bot's last one; room events there include the full recent window. Run `openclaw doctor --fix` to remove the retired Telegram `includeGroupHistoryContext` key.

When a busy session's queue is full, room events are dropped before user requests. See [Queue options](/concepts/queue#queue-options).

## Troubleshooting

If the room shows typing or token usage but no visible message:

1. Confirm the room is allowed by the channel allowlist and sender allowlist.
2. Confirm `requireMention: false` is set at the room level you expect.
3. Check whether `messages.groupChat.unmentionedInbound` or the agent override is `"room_event"`.
4. Inspect logs for suppressed final payload metadata or `didSendViaMessagingTool: false`.
5. For normal group requests, keep or restore `messages.groupChat.visibleReplies: "automatic"` if you want final replies posted automatically. For ambient rooms using `message_tool`, use a model/runtime that reliably calls tools.

If Telegram ambient rooms do not trigger at all, check BotFather privacy mode and verify the Gateway is receiving normal group messages.

If Slack ambient rooms do not trigger, verify the channel key is the Slack channel ID and the app has the history scope for that room type: `channels:history` (public), `groups:history` (private), or `mpim:history` (multi-person DMs).

## Related

- [Groups](/channels/groups)
- [Discord](/channels/discord)
- [Slack](/channels/slack)
- [Telegram](/channels/telegram)
- [Channel troubleshooting](/channels/troubleshooting)
- [Channel configuration reference](/gateway/config-channels)
