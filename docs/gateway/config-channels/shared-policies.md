---
summary: "Shared channel keys: DM and group access policies, model overrides, channel defaults, and multi-account setup"
read_when:
  - Setting DM policy, group policy, or mention defaults for every channel
  - Pinning a channel or DM peer to a specific model
  - Running more than one account on a channel
title: "Configuration — shared channel policies"
---

Settings that work the same way on every channel: who can message the agent, which model a chat uses, and how to run several accounts.

## DM and group access

All channels support DM policies and group policies:

| DM policy           | Behavior                                                                         |
| ------------------- | -------------------------------------------------------------------------------- |
| `pairing` (default) | Unknown senders get a one-time pairing code; owner must approve                  |
| `allowlist`         | Only senders in `allowFrom` (or paired allow store)                              |
| `open`              | Allow all inbound DMs if `allowFrom` includes `"*"`; otherwise that list decides |
| `disabled`          | Ignore all inbound DMs                                                           |

QQBot is an exception: its `allowFrom` list can also limit only approvals. See [QQBot](/channels/qqbot). For how entries and `"*"` match, see [Pairing](/channels/pairing).

| Group policy          | Behavior                                               |
| --------------------- | ------------------------------------------------------ |
| `allowlist` (default) | Only groups matching the configured allowlist          |
| `open`                | Bypass group allowlists (mention-gating still applies) |
| `disabled`            | Block all group/room messages                          |

- `channels.defaults.groupPolicy` applies only when a channel leaves `groupPolicy` unset. The channels on the [per-channel pages](/gateway/config-channels) already default to `allowlist`, so set `channels.<channel>.groupPolicy` to change them.
- If a channel has no config section at all, groups use `allowlist` and startup logs a warning.
- Pairing codes expire after 1 hour. Each account can have 3 pending requests.

## Channel model overrides

`channels.modelByChannel` sets the model for a channel, topic, or DM. Values are `provider/model` or a configured alias. A model chosen in the session, for example with `/model`, wins. Changes apply without a Gateway restart.

For groups and threads, the key is the channel's group ID, topic ID, or channel name. For DMs, it is the sender:

| Channel  | DM key form         | Example                                      |
| -------- | ------------------- | -------------------------------------------- |
| Discord  | raw user ID         | `987654321`                                  |
| Feishu   | `feishu:ou_...`     | `feishu:ou_a8b6cab7e945387de5f253775d9b4d85` |
| Matrix   | Matrix user ID      | `@user:matrix.org`                           |
| Slack    | `user:U...`         | `user:U12345`                                |
| Telegram | raw user ID         | `123456789`                                  |
| WhatsApp | phone number or JID | `15551234567`                                |

```json5
{
  channels: {
    modelByChannel: {
      discord: {
        "123456789012345678": "anthropic/claude-opus-4-6",
      },
      slack: {
        C1234567890: "openai/gpt-6-astra",
        "user:U12345": "openai/gpt-5.4-mini",
      },
      telegram: {
        "-1001234567890": "openai/gpt-5.4-mini",
        "-1001234567890:topic:99": "anthropic/claude-sonnet-4-6",
        "123456789": "openai/gpt-4.1",
      },
    },
  },
}
```

<a id="channel-defaults-and-heartbeat" />

## Channel defaults

`channels.defaults` applies to every channel that does not set its own value. Changes apply without a Gateway restart:

```json5
{
  channels: {
    defaults: {
      groupPolicy: "allowlist", // open | allowlist | disabled
      contextVisibility: "all", // all | allowlist | allowlist_quote
      implicitMentions: {
        replyToBot: true,
        quotedBot: true,
        threadParticipation: true,
      },
    },
  },
}
```

| Key                                    | Default     | Description                                                                                                                                                                                        |
| -------------------------------------- | ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `groupPolicy`                          | `allowlist` | Fallback group policy.                                                                                                                                                                             |
| `contextVisibility`                    | `all`       | Quoted, thread, and history context the agent sees. `allowlist` keeps only allowed senders. `allowlist_quote` also keeps the quoted message. Override with `channels.<channel>.contextVisibility`. |
| `implicitMentions.replyToBot`          | `true`      | A reply to the bot counts as a mention.                                                                                                                                                            |
| `implicitMentions.quotedBot`           | `true`      | Quoting the bot counts as a mention.                                                                                                                                                               |
| `implicitMentions.threadParticipation` | `true`      | A message in a thread the bot joined counts as a mention.                                                                                                                                          |

Only these bundled channels read `implicitMentions`:

- **Mattermost, Slack, Tlon**: also accept it under `channels.<channel>` and per account.
- **LINE**: reads `channels.defaults` only.
- **Signal**: reads `quotedBot` only, and it stays off until an account opts in. See [Signal](/channels/signal#access-control-dms-+-groups).

On other channels, these always count as mentions. Native @-mentions always count. See [Mention gating](/channels/groups#mention-gating-default).

`openclaw doctor --fix` moves old `heartbeatVisibility` settings to each automation. See [Heartbeat migration](/gateway/heartbeat).

## Multi-account (all channels)

Run several accounts on one channel, each with its own ID:

```json5
{
  channels: {
    telegram: {
      accounts: {
        default: {
          name: "Primary bot",
          botToken: "123456:ABC...",
        },
        alerts: {
          name: "Alerts bot",
          botToken: "987654:XYZ...",
        },
      },
    },
  },
}
```

Every channel that supports accounts shares these keys:

| Key                                        | Type    | Default   | Description                                                                                |
| ------------------------------------------ | ------- | --------- | ------------------------------------------------------------------------------------------ |
| `channels.<channel>.accounts`              | object  | unset     | Named accounts keyed by account ID. Each entry takes that channel's account keys.          |
| `channels.<channel>.accounts.<id>.name`    | string  | unset     | Display label for the account.                                                             |
| `channels.<channel>.accounts.<id>.enabled` | boolean | `true`    | Start or skip this account.                                                                |
| `channels.<channel>.defaultAccount`        | string  | `default` | Account used when a command, route, or outbound send omits `accountId`. Channel root only. |

- Set `defaultAccount` or name one account `default` when you have two or more. Otherwise the first account ID is used and `openclaw doctor` warns.
- Token environment variables apply only to the default account.
- Channel settings apply to every account unless the account overrides them. This includes `dmPolicy` and `groupPolicy` on Discord, Google Chat, iMessage, Microsoft Teams, Signal, Slack, Telegram, and WhatsApp.
- WhatsApp accounts read `accounts.default` before the channel's own settings. Google Chat reads it after them.
- Each Microsoft Teams account has its own bot identity and webhook path.
- Use `bindings[].match.accountId` to route an account to an agent. Bindings without an `accountId` match the default account.
- When you add a second account with `openclaw channels add`, OpenClaw first moves the existing one into `accounts.default` so it keeps working. If ClickClack, Google Chat, IRC, Nextcloud Talk, Slack, or Zalo already has named accounts, shared settings such as `groups` and `actions` stay at the top level. On ClickClack, Google Chat, and Slack, a new account uses the shared `defaultTo` unless it has its own. Matrix can keep an existing named account instead. `openclaw doctor --fix` repairs configs that mix both forms.
