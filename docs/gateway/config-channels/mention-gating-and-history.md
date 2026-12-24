---
summary: "Group mention gating, visible reply modes, DM history limits, and self-chat mode"
read_when:
  - Deciding when the agent replies in a group or channel
  - Debugging a group @mention that types then goes silent
  - Limiting how much DM history the agent sees
title: "Configuration — group mention gating and history"
---

When the agent answers in a group, how its reply is posted, and how much history it sees.

## Group chat mention gating

By default, the agent answers a group message only when someone mentions it. This applies to WhatsApp, Telegram, Discord, Google Chat, and iMessage groups.

Two kinds of mention count:

- **Native mentions**: the platform's own @-mentions. Ignored in WhatsApp self-chat mode.
- **Text patterns**: regular expressions in `agents.entries.*.groupChat.mentionPatterns`. Invalid or unsafe patterns are ignored.

If a channel has no native mentions and no pattern is set, mentions are not required.

```json5
{
  messages: {
    visibleReplies: "automatic", // direct chats
    groupChat: {
      historyLimit: 50,
      unmentionedInbound: "room_event", // unmentioned messages become quiet context
      visibleReplies: "message_tool", // the agent must call message(action=send) to post
    },
  },
  agents: {
    entries: {
      main: {
        groupChat: { mentionPatterns: ["@openclaw", "openclaw"] },
      },
    },
  },
}
```

| Key                                     | Description                                                                                                                         |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `messages.groupChat.historyLimit`       | Recent group messages the agent sees. `0` disables. Override with `channels.<channel>.historyLimit` or per account.                 |
| `messages.groupChat.unmentionedInbound` | `"room_event"` passes unmentioned messages to the agent as quiet context. See [Ambient room events](/channels/ambient-room-events). |
| `messages.groupChat.visibleReplies`     | How replies are posted in groups and channels.                                                                                      |
| `messages.visibleReplies`               | The same, for all chats. The group setting overrides it.                                                                            |

### Visible replies

- `"automatic"` (default for groups and WebChat) posts the agent's final answer.
- `"message_tool"` posts only what the agent sends with `message(action=send)`. Other text stays private, so the agent can stay quiet in a busy room. Use it with a model that calls tools reliably.

When `messages.visibleReplies` is unset, other direct chats use the selected runtime's default.

In `"message_tool"` mode, if a required reply is not sent, OpenClaw asks the model once more. If that also fails, the chat shows "No answer was returned. Ask again if you still need one." Use `/model` to pick another model, or `/model default` to clear the session's model.

If tool policy blocks the message tool, replies are posted automatically and `openclaw doctor` warns.

**The agent types in a group, then says nothing**

The log shows `dispatch complete (queuedFinal=false, replies=0)`, and DMs work. The group uses `"message_tool"` and the model did not call the message tool. Either use a stronger tool-calling model or set `messages.groupChat.visibleReplies: "automatic"`. The change applies without a restart.

### DM history limits

```json5
{
  channels: {
    telegram: {
      dmHistoryLimit: 30,
      dms: {
        "123456789": { historyLimit: 50 },
      },
    },
  },
}
```

These limits count recent user turns. They do not delete stored messages. The first match wins:

1. `dms.<id>.historyLimit`
2. `dmHistoryLimit`
3. No limit

An account's settings are checked before the channel's. An account's own `dms` map replaces the channel's `dms` map, so repeat any entries you still need.

The limits do not apply to DMs that share the main session, or to native runtimes such as Codex, which manage their own history.

A channel can also add recent messages as extra context. Telegram looks those up by user ID, while the session limit uses the linked identity from `session.identityLinks`. Set both keys to limit both:

```json5
{
  session: {
    dmScope: "per-channel-peer",
    identityLinks: { alice: ["telegram:123456789"] },
  },
  channels: {
    telegram: {
      accounts: {
        work: {
          dms: {
            "123456789": { historyLimit: 2 }, // Telegram supplemental context
            alice: { historyLimit: 2 }, // Embedded session transcript
          },
        },
      },
    },
  },
}
```

Reply context and saved compaction summaries can add more than the configured count.

### Self-chat mode

Add your own number to `allowFrom` to message the agent from your own account. It then ignores native @-mentions and answers only text patterns:

```json5
{
  channels: {
    whatsapp: {
      allowFrom: ["+15555550123"],
      groups: { "*": { requireMention: true } },
    },
  },
  agents: {
    entries: {
      main: {
        groupChat: { mentionPatterns: ["reisponde", "@openclaw"] },
      },
    },
  },
}
```
