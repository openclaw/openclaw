---
summary: "Per-channel config keys for WhatsApp, Telegram, Signal, iMessage, and LINE"
read_when:
  - Configuring WhatsApp, Telegram, Signal, iMessage, or LINE
  - Troubleshooting bot tokens, pairing, or media limits on a personal messaging channel
  - Setting up the iMessage SSH wrapper for a remote Messages Mac
title: "Configuration — personal messaging channels"
---

Settings for WhatsApp, Telegram, Signal, iMessage, and LINE under `channels.*`. For behavior every channel shares, see [Shared channel policies](/gateway/config-channels/shared-policies).

To bind a WhatsApp, Telegram, or iMessage chat to an ACP agent, see [ACP Agents](/tools/acp-agents#persistent-channel-bindings).

## WhatsApp

WhatsApp starts automatically once an account is linked. See [WhatsApp](/channels/whatsapp) for setup.

```json5
{
  channels: {
    whatsapp: {
      enabled: true,
      dmPolicy: "pairing", // pairing | allowlist | open | disabled
      allowFrom: ["+15555550123", "+447700900123"],
      textChunkLimit: 4000,
      streaming: { chunkMode: "length" }, // length | newline
      mediaMaxMb: 50,
      sendReadReceipts: true, // blue ticks (false in self-chat mode)
      groups: {
        "*": { requireMention: true },
      },
      groupPolicy: "allowlist",
      groupAllowFrom: ["+15551234567"],
    },
  },
}
```

<Accordion title="Multi-account WhatsApp">

```json5
{
  channels: {
    whatsapp: {
      accounts: {
        default: {},
        personal: {},
        biz: {
          // authDir: "~/.openclaw/credentials/whatsapp/biz",
        },
      },
    },
  },
}
```

- The account named `default` is used when none is named, otherwise the first account ID in sorted order. `channels.whatsapp.defaultAccount` overrides this.
- `sendReadReceipts`, `dmPolicy`, and `allowFrom` can be set per account.
- `openclaw doctor` moves an older single-account sign-in into `whatsapp/default`.

</Accordion>

## Telegram

```json5
{
  channels: {
    telegram: {
      enabled: true,
      botToken: "your-bot-token",
      dmPolicy: "pairing",
      allowFrom: ["tg:123456789"],
      groups: {
        "*": { requireMention: true },
        "-1001234567890": {
          allowFrom: ["tg:987654321"],
          systemPrompt: "Keep answers brief.",
          topics: {
            "99": {
              requireMention: false,
              skills: ["search"],
              systemPrompt: "Stay on topic.",
            },
          },
        },
      },
      customCommands: [
        { command: "backup", description: "Git backup" },
        { command: "generate", description: "Create an image" },
      ],
      historyLimit: 50,
      replyToMode: "first", // off | first | all | batched
      linkPreview: true,
      streaming: { mode: "partial" }, // off | partial | block | progress (default: progress)
      actions: { reactions: true, sendMessage: true },
      reactionNotifications: "own", // off | own | all
      mediaMaxMb: 100,
      network: {
        autoSelectFamily: true,
        dnsResultOrder: "ipv4first",
      },
      apiRoot: "https://api.telegram.org",
      trustedLocalFileRoots: ["/srv/telegram-bot-api-data"],
      proxy: "socks5://localhost:9050",
      webhookUrl: "https://example.com/telegram-webhook",
      webhookSecret: "secret",
      webhookPath: "/telegram-webhook",
    },
  },
}
```

| Key                      | Default                    | Description                                                                                                                                      |
| ------------------------ | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `botToken`, `tokenFile`  | `TELEGRAM_BOT_TOKEN`       | Bot token, or a regular file that holds it. Symlinks are rejected. The environment variable applies to the default account only.                 |
| `defaultAccount`         | unset                      | Account to use when none is named. Set it when you have two or more accounts.                                                                    |
| `joinIntro`              | `true`                     | Post one introduction when the bot joins an allowed group. Also per account. See [group join introductions](/channels#group-join-introductions). |
| `customCommands`         | unset                      | Extra entries in the bot menu.                                                                                                                   |
| `actions.reactions`      | `true`                     | Allow reactions and `emoji-list`.                                                                                                                |
| `configWrites`           | `true`                     | `false` blocks config changes from Telegram, including `/config` and updates after a group becomes a supergroup.                                 |
| `apiRoot`                | `https://api.telegram.org` | Bot API root, without `/bot<TOKEN>`.                                                                                                             |
| `trustedLocalFileRoots`  | unset                      | Host folders OpenClaw may read when you run your own Bot API server in `--local` mode. Mount the server's data volume on the OpenClaw host.      |
| `network.dnsResultOrder` | `"ipv4first"`              | Address order for DNS results.                                                                                                                   |

For retries, see [Retry policy](/concepts/retry).

## Signal

```json5
{
  channels: {
    signal: {
      enabled: true,
      account: "+15555550123", // optional account binding
      dmPolicy: "pairing",
      allowFrom: ["+15551234567", "uuid:123e4567-e89b-12d3-a456-426614174000"],
      configWrites: true,
      reactionNotifications: "own", // off | own | all | allowlist
      reactionAllowlist: ["+15551234567", "uuid:123e4567-e89b-12d3-a456-426614174000"],
      historyLimit: 50,
    },
  },
}
```

| Key                     | Default | Description                                                     |
| ----------------------- | ------- | --------------------------------------------------------------- |
| `account`               | unset   | Signal account to use at startup.                               |
| `defaultAccount`        | unset   | Account to use when none is named.                              |
| `configWrites`          | `true`  | Allow config changes from Signal.                               |
| `reactionNotifications` | `own`   | `off`, `own`, `all`, or `allowlist` (from `reactionAllowlist`). |

## iMessage

OpenClaw talks to Messages through the `imsg` command. It needs a Mac that is signed in to Messages, with Full Disk Access and Automation permission.

If the Gateway runs on another machine, set `cliPath` to an SSH wrapper on the Gateway host and `remoteHost` to the Messages Mac. Test sending with `imsg send` through the wrapper before you rely on it. macOS can allow reads but block sends with AppleEvents error `-1743`. See [iMessage](/channels/imessage).

BlueBubbles is not supported. To migrate `channels.bluebubbles`, see [Coming from BlueBubbles](/channels/imessage-from-bluebubbles).

```json5
{
  channels: {
    imessage: {
      enabled: true,
      cliPath: "/home/openclaw/.openclaw/scripts/imsg-ssh",
      dbPath: "/Users/user/Library/Messages/chat.db",
      remoteHost: "user@messages-mac",
      dmPolicy: "pairing",
      allowFrom: ["+15555550123", "user@example.com", "chat_id:123"],
      historyLimit: 50,
      includeAttachments: false,
      attachmentRoots: ["/Users/*/Library/Messages/Attachments"],
      remoteAttachmentRoots: ["/Users/*/Library/Messages/Attachments"],
      mediaMaxMb: 16,
      service: "auto",
      sendTransport: "auto",
      region: "US",
      actions: {
        reactions: true,
        edit: true,
        unsend: true,
        reply: true,
        sendWithEffect: true,
        sendAttachment: true,
      },
    },
  },
}
```

| Key                                        | Default                                 | Description                                                                                              |
| ------------------------------------------ | --------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `cliPath`                                  | local `imsg`                            | Command to run. For SSH, an absolute path on the Gateway host.                                           |
| `remoteHost`                               | auto-detected for simple wrappers       | The Messages Mac, as `host` or `user@host`. Its host key must already be in `~/.ssh/known_hosts`.        |
| `dbPath`                                   | local Messages database                 | For SSH, an absolute path on the Messages Mac.                                                           |
| `includeAttachments`                       | `false`                                 | Pass inbound media to the agent.                                                                         |
| `attachmentRoots`, `remoteAttachmentRoots` | `/Users/*/Library/Messages/Attachments` | Folders that inbound attachments may come from.                                                          |
| `service`                                  | `auto`                                  | `imessage`, `sms`, or `auto`. An `imessage:` or `sms:` prefix on the target wins.                        |
| `sendTransport`                            | `auto`                                  | `auto` uses the private API bridge when it runs, then AppleScript. `bridge` or `applescript` forces one. |
| `region`                                   | `US`                                    | Country code used to read local phone numbers.                                                           |
| `actions.*`                                | see example                             | Private API actions. They also need support reported by `openclaw channels status --probe`.              |
| `configWrites`                             | `true`                                  | Allow config changes from iMessage.                                                                      |
| `groups`                                   | unset                                   | Group settings. With `groupPolicy: "allowlist"`, list each `chat_id` or `"*"`. Other groups are ignored. |
| `defaultAccount`                           | unset                                   | Account to use when none is named.                                                                       |

- Prefer `chat_id:<id>` targets. List them with `imsg chats --limit 20`.
- With a remote Mac, sent files are copied to a temporary path there. If cleanup fails, OpenClaw warns and a private copy can remain.
- Messages missed during a restart are recovered automatically. `catchup.enabled: true` still works but is deprecated.

<Accordion title="iMessage SSH wrapper example">

```bash
#!/usr/bin/env bash
exec ssh -T messages-mac imsg "$@"
```

With remote `imsg` v0.13.4, poll votes must use `pollOptionId`, and replies to the second or later attachment in a message are unavailable.

</Accordion>

## LINE

Settings are under `channels.line`. See [LINE](/channels/line) for webhook setup and access policy.

`joinIntro` (default `true`) posts one introduction when the bot joins an allowed group or multi-person room. Also per account. See [group join introductions](/channels#group-join-introductions).
