---
summary: "Yuanbao bot overview, features, and configuration"
read_when:
  - You want to connect a Yuanbao bot
  - You are configuring the Yuanbao channel
title: Yuanbao
---

The external `openclaw-plugin-yuanbao` plugin connects bots on Yuanbao, Tencent's AI assistant platform, to OpenClaw for direct messages and group chats. The Tencent Yuanbao team maintains it. The settings below come from the plugin's own documentation and can change with the plugin.

## Quick start

Requires OpenClaw 2026.4.10 or above. Check with `openclaw --version`; upgrade with `openclaw update`.

<Steps>
  <Step title="Add the Yuanbao channel with your credentials">
  ```bash
  openclaw channels add --channel yuanbao --token "appKey:appSecret"
  ```
  Get the key and secret from the Yuanbao app by creating a bot in your application settings.
  </Step>

  <Step title="Verify the channel">
  <a id="restart-the-gateway-to-apply-the-change" />
  Config changes follow [hot reload](/gateway/configuration/hot-reload). Check that the channel is ready:
  ```bash
  openclaw channels status --probe
  ```
  Start the Gateway if it is offline.
  </Step>
</Steps>

### Interactive setup (alternative)

```bash
openclaw channels login --channel yuanbao
```

Follow the prompts to enter your App Key (`appKey`) and App Secret (`appSecret`).

## Access control

### Direct messages

`channels.yuanbao.dm.policy`:

| Value            | Behavior                                          |
| ---------------- | ------------------------------------------------- |
| `open` (default) | Allow all users                                   |
| `pairing`        | Unknown users get a pairing code; approve via CLI |
| `allowlist`      | Only users in `allowFrom` can chat                |
| `disabled`       | Disable all DMs                                   |

Approve a pairing request:

```bash
openclaw pairing list yuanbao
openclaw pairing approve yuanbao <CODE>
```

### Group chats

`channels.yuanbao.requireMention` (default `true`): require an @mention before the bot responds in a group. Replying to the bot's own message is treated as an implicit mention.

## Configuration examples

Basic setup, open DM policy:

```json5
{
  channels: {
    yuanbao: {
      appKey: "your_app_key",
      appSecret: "your_app_secret",
      dm: {
        policy: "open",
      },
    },
  },
}
```

Restrict DMs to specific users:

```json5
{
  channels: {
    yuanbao: {
      appKey: "your_app_key",
      appSecret: "your_app_secret",
      dm: {
        policy: "allowlist",
        allowFrom: ["user_id_1", "user_id_2"],
      },
    },
  },
}
```

Outbound delivery tuning:

```json5
{
  channels: {
    yuanbao: {
      outboundQueueStrategy: "merge-text",
      minChars: 2800, // buffer until this many chars
      maxChars: 3000, // force split above this limit
      idleMs: 5000, // auto-flush after idle timeout (ms)
    },
  },
}
```

Set `outboundQueueStrategy: "immediate"` to send each chunk without buffering.

## Common commands

| Command    | Description                 |
| ---------- | --------------------------- |
| `/help`    | Show available commands     |
| `/status`  | Show bot status             |
| `/new`     | Start a new session         |
| `/stop`    | Stop the current run        |
| `/restart` | Restart OpenClaw            |
| `/compact` | Compact the session context |

These commands also appear in Yuanbao's command menu after the Gateway starts.

## Troubleshooting

**Bot does not respond in group chats:**

1. Confirm the bot is added to the group
2. Confirm you @mention the bot (required by default)
3. Check logs: `openclaw logs --follow`

**Bot does not receive messages:**

1. Confirm the bot is created and approved in the Yuanbao app
2. Confirm `appKey` and `appSecret` are correctly configured
3. Confirm the gateway is running: `openclaw gateway status`
4. Check logs: `openclaw logs --follow`

**Bot sends empty or fallback replies:**

1. Check whether the AI model is returning valid content
2. Default fallback reply: "暂时无法解答，你可以换个问题问问我哦"
3. Customize with `channels.yuanbao.fallbackReply`

**App Secret leaked:**

1. Reset the App Secret in the Yuanbao app
2. Update the value in your config
3. Verify that [hot reload](/gateway/configuration/hot-reload) applied the new credentials with `openclaw channels status --probe`.

## Advanced configuration

### Multiple accounts

```json5
{
  channels: {
    yuanbao: {
      defaultAccount: "main",
      accounts: {
        main: {
          appKey: "key_xxx",
          appSecret: "secret_xxx",
          name: "Primary bot",
        },
        backup: {
          appKey: "key_yyy",
          appSecret: "secret_yyy",
          name: "Backup bot",
          enabled: false,
        },
      },
    },
  },
}
```

`defaultAccount` and the other shared account keys follow the [shared account schema](/gateway/config-channels/shared-policies#multi-account-all-channels).

### Multi-agent routing

Use `bindings` to route Yuanbao DMs or groups to different agents:

```json5
{
  agents: {
    ownership: "explicit",
    defaults: {
      systemAgent: { agentId: "main" },
    },
    entries: {
      main: { workspace: "~/.openclaw/workspace" },
      "agent-a": { workspace: "/home/user/agent-a" },
      "agent-b": { workspace: "/home/user/agent-b" },
    },
  },
  bindings: [
    {
      agentId: "agent-a",
      match: {
        channel: "yuanbao",
        peer: { kind: "direct", id: "user_xxx" },
      },
    },
    {
      agentId: "agent-b",
      match: {
        channel: "yuanbao",
        peer: { kind: "group", id: "group_zzz" },
      },
    },
    { agentId: "main", match: { channel: "yuanbao", accountId: "*" } },
  ],
  talk: { agentId: "main" },
}
```

- `match.channel`: `"yuanbao"`
- `match.peer.kind`: `"direct"` (DM) or `"group"` (group chat)
- `match.peer.id`: user ID or group code

<a id="message-limits" />
<a id="streaming" />
<a id="group-chat-history-context" />
<a id="reply-to-mode" />
<a id="markdown-hint-injection" />
<a id="debug-mode" />

## Configuration reference

Full configuration: [Gateway configuration](/gateway/configuration)

| Setting                                    | Description                                                             | Default                                |
| ------------------------------------------ | ----------------------------------------------------------------------- | -------------------------------------- |
| `channels.yuanbao.enabled`                 | Enable/disable the channel                                              | `true`                                 |
| `channels.yuanbao.defaultAccount`          | Default account for outbound routing                                    | `default`                              |
| `channels.yuanbao.accounts.<id>.appKey`    | App Key (signing + ticket generation)                                   | -                                      |
| `channels.yuanbao.accounts.<id>.appSecret` | App Secret (signing)                                                    | -                                      |
| `channels.yuanbao.accounts.<id>.token`     | Pre-signed token (skips automatic ticket signing)                       | -                                      |
| `channels.yuanbao.accounts.<id>.name`      | Account display name                                                    | -                                      |
| `channels.yuanbao.accounts.<id>.enabled`   | Enable/disable a specific account                                       | `true`                                 |
| `channels.yuanbao.dm.policy`               | DM policy                                                               | `open`                                 |
| `channels.yuanbao.dm.allowFrom`            | DM allowlist (user ID list)                                             | -                                      |
| `channels.yuanbao.requireMention`          | Require @mention in groups                                              | `true`                                 |
| `channels.yuanbao.overflowPolicy`          | Long message handling (`split` or `stop`)                               | `split`                                |
| `channels.yuanbao.replyToMode`             | Quote no reply, the first reply, or every reply (`off`, `first`, `all`) | `first`                                |
| `channels.yuanbao.outboundQueueStrategy`   | Outbound strategy (`merge-text` or `immediate`)                         | `merge-text`                           |
| `channels.yuanbao.minChars`                | Merge-text: min chars to trigger send                                   | `2800`                                 |
| `channels.yuanbao.maxChars`                | Merge-text: max chars per message                                       | `3000`                                 |
| `channels.yuanbao.idleMs`                  | Merge-text: idle timeout before auto-flush (ms)                         | `5000`                                 |
| `channels.yuanbao.mediaMaxMb`              | Media size limit (MB)                                                   | `20`                                   |
| `channels.yuanbao.historyLimit`            | Group messages kept as context; `0` disables                            | `100`                                  |
| `channels.yuanbao.disableBlockStreaming`   | Send the full reply in one message instead of chunks                    | `false`                                |
| `channels.yuanbao.fallbackReply`           | Fallback reply when the model returns no content                        | `暂时无法解答，你可以换个问题问问我哦` |
| `channels.yuanbao.markdownHintEnabled`     | Tell the model not to wrap replies in a code block                      | `true`                                 |
| `channels.yuanbao.debugBotIds`             | Debug allowlist bot IDs (unsanitized logs)                              | `[]`                                   |

## Supported message types

**Receive:** text, images, files, audio/voice, video, stickers/custom emoji, custom elements (link cards).

**Send:** text (markdown), images, files, audio, video, stickers.

**Threads and replies:** quote replies (configurable via `replyToMode`); thread replies are not supported by the platform.

## Related

- [Channels Overview](/channels) - all supported channels
- [Pairing](/channels/pairing) - DM authentication and pairing flow
- [Groups](/channels/groups) - group chat behavior and mention gating
- [Channel routing](/channels/channel-routing) - session routing for messages
- [Security](/gateway/security) - access model and hardening
