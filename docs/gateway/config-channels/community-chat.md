---
summary: "Per-channel config keys for Discord, Matrix, and IRC"
read_when:
  - Configuring Discord, Matrix, or IRC
  - Setting Discord guild, voice, presence, or exec approval keys
  - Choosing Matrix auth, proxy, or auto-join behavior
title: "Configuration — community chat channels"
---

Settings for Discord, Matrix, and IRC under `channels.*`. For behavior every channel shares, see [Shared channel policies](/gateway/config-channels/shared-policies).

## Discord

```json5
{
  channels: {
    discord: {
      enabled: true,
      token: "your-bot-token",
      mediaMaxMb: 100,
      allowBots: true,
      actions: {
        reactions: true,
        stickers: true,
        polls: true,
        permissions: true,
        messages: true,
        threads: true,
        pins: true,
        search: true,
        memberInfo: true,
        roleInfo: true,
        roles: false,
        channelInfo: true,
        voiceStatus: true,
        events: true,
        moderation: false,
      },
      replyToMode: "off", // off | first | all | batched
      dmPolicy: "pairing",
      allowFrom: ["1234567890", "123456789012345678"],
      dm: { enabled: true, groupEnabled: false, groupChannels: ["openclaw-dm"] },
      guilds: {
        "123456789012345678": {
          slug: "friends-of-openclaw",
          requireMention: false,
          ignoreOtherMentions: true,
          reactionNotifications: "own",
          users: ["987654321098765432"],
          channels: {
            general: { enabled: true },
            help: {
              enabled: true,
              requireMention: true,
              users: ["987654321098765432"],
              skills: ["docs"],
              systemPrompt: "Short answers only.",
            },
          },
        },
      },
      historyLimit: 20,
      textChunkLimit: 2000,
      suppressEmbeds: true,
      streaming: {
        mode: "progress", // default for Discord
        chunkMode: "length", // length | newline
        progress: {
          label: "auto",
          maxLines: 8,
          maxLineChars: 120,
          toolProgress: true,
        },
      },
      maxLinesPerMessage: 17,
      threadBindings: {
        enabled: true,
        idleHours: 24,
        maxAgeHours: 0,
        spawnSessions: true,
        defaultSpawnContext: "fork",
      },
      voice: {
        enabled: true,
        autoJoin: [
          {
            guildId: "123456789012345678",
            channelId: "234567890123456789",
            whenOccupied: true,
          },
        ],
        daveEncryption: true,
        decryptionFailureTolerance: 36,
        connectTimeoutMs: 30000,
        reconnectGraceMs: 15000,
        tts: {
          provider: "openai",
          providers: { openai: { speakerVoice: "alloy" } },
        },
      },
      execApprovals: {
        enabled: "auto", // true | false | "auto"
        approvers: ["987654321098765432"],
        agentFilter: ["default"],
        sessionFilter: ["discord:"],
        target: "dm", // dm | channel | both
        cleanupAfterResolve: false,
      },
    },
  },
}
```

Keys are under `channels.discord`. Most also work under `channels.discord.accounts.<accountId>`.

| Key                            | Default                                                                                 | Description                                                                                                                                                                      |
| ------------------------------ | --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `token`                        | `DISCORD_BOT_TOKEN`                                                                     | Bot token. The environment variable applies to the default account only.                                                                                                         |
| `defaultAccount`               | see [shared rules](/gateway/config-channels/shared-policies#multi-account-all-channels) | Account to use when none is named.                                                                                                                                               |
| `joinIntro`                    | `true`                                                                                  | Post one introduction when the bot joins an allowed server. It may read up to 100 recent messages. See [group join introductions](/channels#group-join-introductions).           |
| `allowBots`                    | `true`                                                                                  | Let other bots trigger turns. `false` blocks them. `"mentions"` requires a mention. To limit bot loops, see [bot loop protection](/channels/bot-loop-protection).                |
| `actions.reactions`            | `true`                                                                                  | Allow `react`, `reactions`, and `emoji-list`.                                                                                                                                    |
| `mentionAliases`               | unset                                                                                   | Map `@handle` text to a Discord user ID in outgoing messages.                                                                                                                    |
| `textChunkLimit`               | `2000`                                                                                  | Maximum characters per message. Higher values are capped at 2,000.                                                                                                               |
| `maxLinesPerMessage`           | `17`                                                                                    | Split messages taller than this.                                                                                                                                                 |
| `suppressEmbeds`               | `true`                                                                                  | Hide link previews in outgoing messages.                                                                                                                                         |
| `streaming.mode`               | `progress`                                                                              | `progress` shows one editable work message. `partial` and `block` preview the answer. `off` disables streaming.                                                                  |
| `agentComponents.ttlMs`        | `1800000`                                                                               | How long buttons and other components stay usable. Maximum: `86400000` (24 hours).                                                                                               |
| `autoPresence`                 | unset                                                                                   | Show runtime health as the bot's status: online, idle, or do not disturb.                                                                                                        |
| `intents.messageContent`       | `true`                                                                                  | Set `false` only if Discord does not grant the Message Content intent. The bot then reads DMs and messages that mention it. Keep `requireMention: true` on every server channel. |
| `dangerouslyAllowNameMatching` | off                                                                                     | Match users by name or tag. Names can change, so use IDs instead.                                                                                                                |

- Address deliveries to `user:<id>` (DM) or `channel:<id>`. Bare numeric IDs are rejected.
- Prefer server IDs over slugs. A slug is lowercase with `-` for spaces. Channel names have no `#`.
- `openclaw doctor --fix` converts the old flat streaming keys: `streamMode`, `chunkMode`, `blockStreaming`, `draftChunk`, and `blockStreamingCoalesce`.
- To bind a channel or thread to an ACP agent, see [ACP Agents](/tools/acp-agents#persistent-channel-bindings).

**Servers** (`guilds.<id>`, also per channel):

| Key                     | Default | Description                                                              |
| ----------------------- | ------- | ------------------------------------------------------------------------ |
| `ignoreOtherMentions`   | off     | Ignore messages that mention or reply to someone else and not the bot.   |
| `reactionNotifications` | `own`   | `off`, `own` (the bot's messages), `all`, or `allowlist` (from `users`). |
| `presenceEvents`        | unset   | Tell the agent when a member comes online. See below.                    |

`presenceEvents` posts arrivals to the agent for one `channelId`. Members must be
able to view that channel and pass the `users`/`roles` allowlist.
`presenceEvents.users` narrows it further. It requires
`intents.presence: true`, the Presence Intent in Discord's Developer Portal, and
an enabled agent heartbeat.

- The same person is greeted at most once every eight hours.
- `burstLimit` and `burstWindowSeconds` limit events per server. Default: 8 per 60 seconds.
- `reconnectSuppressSeconds` sets a quiet period after a new Discord connection. Default: `300`. `0` disables it.

**Thread bindings** (`threadBindings`) override [`session.threadBindings`](/gateway/config-agents/sessions#thread-bindings) for Discord. Manage them in chat with `/session unbind`, `/session idle`, `/session max-age`, and `/agents`.

**Voice** (`voice`):

| Key                          | Default                   | Description                                         |
| ---------------------------- | ------------------------- | --------------------------------------------------- |
| `enabled`                    | off for text-only configs | Turn on voice channel conversations.                |
| `autoJoin[].whenOccupied`    | `false`                   | Join only while a person is in the channel.         |
| `model`                      | agent model               | Model for voice replies.                            |
| `daveEncryption`             | `true`                    | Discord end-to-end voice encryption.                |
| `decryptionFailureTolerance` | `36`                      | Failures allowed before the voice library recovers. |
| `connectTimeoutMs`           | `30000`                   | Time to wait when joining.                          |
| `reconnectGraceMs`           | `15000`                   | Time a dropped session has to start reconnecting.   |

The bot does not listen while it is speaking, so you cannot interrupt it by voice.

**Exec approvals** (`execApprovals`):

| Key                            | Default                   | Description                                                                  |
| ------------------------------ | ------------------------- | ---------------------------------------------------------------------------- |
| `enabled`                      | off                       | `true` or `"auto"` sends approval prompts to Discord when approvers are set. |
| `approvers`                    | `commands.ownerAllowFrom` | Discord user IDs who can approve.                                            |
| `agentFilter`, `sessionFilter` | all                       | Limit prompts to agent IDs or session key patterns (substring or regex).     |
| `target`                       | `"dm"`                    | `"dm"`, `"channel"`, or `"both"`. Only approvers can use the buttons.        |
| `cleanupAfterResolve`          | `false`                   | Delete approval DMs once decided or timed out.                               |

## Matrix

```json5
{
  channels: {
    matrix: {
      enabled: true,
      homeserver: "https://matrix.example.org",
      accessToken: "syt_bot_xxx",
      proxy: "http://127.0.0.1:7890",
      encryption: true,
      initialSyncLimit: 20,
      defaultAccount: "ops",
      accounts: {
        ops: {
          name: "Ops",
          userId: "@ops:example.org",
          accessToken: "syt_ops_xxx",
        },
        alerts: {
          userId: "@alerts:example.org",
          password: "secret",
          proxy: "http://127.0.0.1:7891",
        },
      },
    },
  },
}
```

| Key                                                        | Default                            | Description                                                                                                                                                          |
| ---------------------------------------------------------- | ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `accessToken`                                              | unset                              | Token sign-in. For password sign-in, set `userId` and `password` instead.                                                                                            |
| `proxy`                                                    | unset                              | HTTP(S) proxy for all Matrix traffic.                                                                                                                                |
| `network.dangerouslyAllowPrivateNetwork`                   | off                                | Allow a homeserver on a private network.                                                                                                                             |
| `defaultAccount`                                           | unset                              | Preferred account in a multi-account setup.                                                                                                                          |
| `autoJoin`                                                 | `"off"`                            | Accept invites: `"off"`, `"allowlist"` (with `autoJoinAllowlist`), or `"always"`. When off, rooms and new DM invites are ignored.                                    |
| `joinIntro`                                                | `true`                             | Post one introduction when the bot joins an allowed room. It may read up to 100 recent messages. See [group join introductions](/channels#group-join-introductions). |
| `dm.sessionScope`                                          | `per-user`                         | `per-room` gives each DM room its own session.                                                                                                                       |
| `execApprovals.enabled`                                    | `"auto"`                           | Send approval prompts to Matrix when approvers are set.                                                                                                              |
| `execApprovals.approvers`                                  | Account's effective `dm.allowFrom` | Matrix user IDs who can approve, such as `@owner:example.org`.                                                                                                       |
| `execApprovals.agentFilter`, `execApprovals.sessionFilter` | all                                | Limit prompts to agent IDs or session key patterns.                                                                                                                  |
| `execApprovals.target`                                     | `"dm"`                             | `"dm"`, `"channel"`, or `"both"`.                                                                                                                                    |

`proxy`, `joinIntro`, and `execApprovals` also work under `channels.matrix.accounts.<id>`.

See [Matrix](/channels/matrix) for full setup and targeting rules.

## IRC

```json5
{
  channels: {
    irc: {
      enabled: true,
      dmPolicy: "pairing",
      configWrites: true,
      nickserv: {
        enabled: true,
        service: "NickServ",
        password: "${IRC_NICKSERV_PASSWORD}",
        register: false,
        registerEmail: "bot@example.com",
      },
    },
  },
}
```

`channels.irc.defaultAccount` selects the account to use when none is named. See [IRC](/channels/irc) for host, port, TLS, channels, and access settings.
