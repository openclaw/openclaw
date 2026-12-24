---
summary: "Bot-to-bot loop protection defaults and channel overrides"
read_when:
  - Configuring bot-authored channel messages
  - Tuning bot-to-bot loop protection
title: "Bot loop protection"
sidebarTitle: "Bot loop protection"
---

OpenClaw can accept messages written by other bots. Discord, Mattermost, and Slack accept them by default under the normal mention and access rules; `allowBots: false` turns this off. Telegram has no `allowBots` and checks a bot's message like a person's.

Loop protection stops two bots from replying to each other rapidly. It counts messages between a pair of bots, in both directions, in one conversation. When the pair exceeds the limit, OpenClaw ignores the pair during a cooldown. Slower exchanges can continue.

## Defaults

Loop protection is on for every supporting channel. Built-in defaults:

| Key                  | Default | Meaning                                             |
| -------------------- | ------- | --------------------------------------------------- |
| `enabled`            | `true`  | Guard active for channels that support it.          |
| `maxEventsPerWindow` | `20`    | Events a bot pair can exchange within the window.   |
| `windowSeconds`      | `60`    | Sliding window length.                              |
| `cooldownSeconds`    | `60`    | Suppression time after the pair exceeds the budget. |

It does not affect messages from people.

## Configure shared defaults

Set `channels.defaults.botLoopProtection` once to give every supporting channel the same baseline. Feishu and Telegram use only this shared setting.

```json5
{
  channels: {
    defaults: {
      botLoopProtection: {
        maxEventsPerWindow: 20,
        windowSeconds: 60,
        cooldownSeconds: 60,
      },
    },
  },
}
```

Set `enabled: false` only when your channel policy intentionally allows bot-to-bot conversations without automatic suppression.

## Override per channel, account, or room

Supporting channels layer their own config over the shared default, key by key. Precedence, narrowest first:

1. `channels.<channel>.<room-or-space>.botLoopProtection`, when the channel supports per-conversation overrides
2. `channels.<channel>.accounts.<account>.botLoopProtection`, when the channel supports accounts
3. `channels.<channel>.botLoopProtection`, when the channel supports top-level defaults
4. `channels.defaults.botLoopProtection`
5. built-in defaults

```json5
{
  channels: {
    defaults: {
      botLoopProtection: {
        maxEventsPerWindow: 20,
      },
    },
    discord: {
      botLoopProtection: {
        maxEventsPerWindow: 8,
      },
      accounts: {
        secondary: {
          allowBots: true,
          botLoopProtection: {
            maxEventsPerWindow: 5,
            cooldownSeconds: 90,
          },
        },
      },
    },
    googlechat: {
      allowBots: true,
      groups: {
        "spaces/AAAA": {
          botLoopProtection: {
            maxEventsPerWindow: 5,
          },
        },
      },
    },
    matrix: {
      allowBots: "mentions",
      groups: {
        "!roomid:example.org": {
          botLoopProtection: {
            maxEventsPerWindow: 5,
          },
        },
      },
    },
    slack: {
      allowBots: "mentions",
      botLoopProtection: {
        maxEventsPerWindow: 8,
      },
    },
  },
}
```

## Channel support

| Channel     | What counts                                                                                                               |
| ----------- | ------------------------------------------------------------------------------------------------------------------------- |
| Discord     | Messages from bot authors, per account and channel.                                                                       |
| Feishu      | Accepted bot messages in groups, per account and chat. Shared setting only.                                               |
| Google Chat | Accepted bot messages, per account and space.                                                                             |
| Matrix      | Messages between configured Matrix bot accounts, per room.                                                                |
| Mattermost  | Accepted bot posts, per account and channel. See [Mattermost](/channels/mattermost#posts-from-other-bots).                |
| Slack       | Accepted bot messages, per account and channel.                                                                           |
| Telegram    | Messages another bot sends as itself, per account and chat. One limit covers every topic of a forum. Shared setting only. |

On Telegram, each dropped message writes a `telegram: bot-loop protection dropped message ...` line to the Gateway log. Messages posted on behalf of a chat, such as anonymous group admins and channel posts, do not count, so two bots that post only as a channel are not limited.

Plugin authors: see [SDK runtime](/plugins/sdk-runtime#reusable-runtime-utilities).

## Internal agent group rounds

[Agent group threads](/channels/broadcast-groups) have their own limits for agents that
share one inbound message: at most 4 rounds (`maxRounds`) and 32 participant turns
(`maxTurns`). These do not replace loop protection for messages from other bots; keep
both enabled.
