---
summary: "DM policy, guild allowlists, mention gating, role routing, command auth, and action gates"
read_when:
  - Deciding who may talk to the Discord bot and where
  - Routing guild channels or roles to specific agents
  - Gating Discord message actions and native commands
title: "Discord access control"
sidebarTitle: "Access control"
---

Who may reach the bot, which guild channels it answers in, and which Discord actions it is allowed to take.

## Access control and routing

<Tabs>
  <Tab title="DM policy">
    `channels.discord.dmPolicy` (default `pairing`) and the DM allowlist `channels.discord.allowFrom` follow the shared [DM policies](/channels/pairing#dm-policies). `allowlist` requires at least one `allowFrom` sender.

    Multi-account precedence:

    - Omitted account `dmPolicy` and `groupPolicy` inherit the channel root. Explicit account policies win; with neither scope set, defaults remain `pairing` and `allowlist` respectively.
    - `channels.discord.accounts.default.allowFrom` applies only to the `default` account.
    - For one account, `allowFrom` takes precedence over legacy `dm.allowFrom`.
    - Named accounts inherit `channels.discord.allowFrom` when their own `allowFrom` and legacy `dm.allowFrom` are unset.
    - Named accounts do not inherit `channels.discord.accounts.default.allowFrom`.

    Legacy `channels.discord.dm.policy` and `channels.discord.dm.allowFrom` still work. `openclaw doctor --fix` migrates them to `dmPolicy` and `allowFrom` when it can do so without changing access.

    **Allow DMs from linked Gateway roles**

    To let maintainers connect without individual pairing approvals, configure Discord browser sign-in and set the roles on the **specific bot account**. Use Gateway role names, not Discord server roles.

    | Account key | Type | Default | Effect |
    | --- | --- | --- | --- |
    | `dmAllowRoles` | `string[]` | `[]` | Admit ordinary DMs from linked users with a current matching Gateway role. |

    For example, set `channels.discord.accounts.team.dmAllowRoles` to `["maintainer"]` on a bot using `dmPolicy: "pairing"`. An eligible person signs in to the Control UI, opens **Profile → Discord account**, selects the bot, and chooses **Connect**. The separate [DM link code](/concepts/user-model#connect-your-own-channel-account) still requires existing DM access.

    This rule also works alongside an existing allowlist. It applies to verified links, including existing links, and checks the effective role (including a configured default) on each message. Removing the role or disconnecting the link ends this grant. Independent allowlist entries and pairing approvals still apply. The rule does not enable disabled DMs, authorize commands, or change guild access.

    DM target format for delivery:

    - `user:<id>`
    - `<@id>` mention

    Bare numeric IDs normally resolve as channel IDs when a channel default is active, but IDs listed in the account's effective DM `allowFrom` are treated as user DM targets for compatibility.

  </Tab>

  <Tab title="Access groups">
    Discord DMs and text command authorization can use `accessGroup:<name>` entries in `channels.discord.allowFrom`. Static `type: "message.senders"` groups are covered in [Access groups](/channels/access-groups). Discord also supports `type: "discord.channelAudience"`, where a Discord channel's current `ViewChannel` audience defines membership dynamically.

    A Discord text channel has no separate member list. `type: "discord.channelAudience"` models membership as: the DM sender is a member of the configured guild and currently has effective `ViewChannel` permission on the configured channel after role and channel overwrites are applied.

    Example: allow anyone who can see `#maintainers` to DM the bot, while keeping DMs closed to everyone else.

```json5
{
  accessGroups: {
    maintainers: {
      type: "discord.channelAudience",
      guildId: "1456350064065904867",
      channelId: "1456744319972282449",
      membership: "canViewChannel",
    },
  },
  channels: {
    discord: {
      dmPolicy: "allowlist",
      allowFrom: ["accessGroup:maintainers"],
    },
  },
}
```

    You can mix dynamic and static entries:

```json5
{
  accessGroups: {
    maintainers: {
      type: "discord.channelAudience",
      guildId: "1456350064065904867",
      channelId: "1456744319972282449",
    },
  },
  channels: {
    discord: {
      dmPolicy: "allowlist",
      allowFrom: ["accessGroup:maintainers", "discord:123456789012345678"],
    },
  },
}
```

    Failed lookups grant no access. If Discord returns `Missing Access`, the member lookup fails, or the channel belongs to a different guild, the DM sender is treated as unauthorized.

    Enable the Discord Developer Portal **Server Members Intent** when using channel-audience access groups. DMs do not include guild member state, so OpenClaw resolves the member through Discord REST at authorization time.

  </Tab>

  <Tab title="Guild policy">
    Guild handling is controlled by `channels.discord.groupPolicy` (`open`, `allowlist`, or `disabled`; see [Group policy](/channels/groups#group-policy)). The default when `channels.discord` exists is `allowlist`.

    `allowlist` behavior:

    - guild must match `channels.discord.guilds` (`id` preferred, slug accepted)
    - optional sender allowlists: `users` (stable IDs recommended) and `roles` (role IDs only); if either is configured, senders are allowed when they match `users` OR `roles`
    - direct name/tag matching is disabled by default; enable `channels.discord.dangerouslyAllowNameMatching: true` only as break-glass compatibility mode
    - names/tags are supported for `users`, but IDs are safer; `openclaw security audit` warns when name/tag entries are used
    - if a guild has `channels` configured, non-listed channels are denied
    - if a guild has no `channels` block, all channels in that allowlisted guild are allowed

    To replace a server-name key, copy the intended server's numeric ID from Discord
    and run `openclaw doctor --fix` in a terminal. Enter the ID when Doctor shows
    the rule's config path. Doctor moves the entire rule, including channel, role,
    user, and tool restrictions. If the ID already has a rule in that scope,
    review both entries and resolve the conflict in your config.

    Unattended Doctor checks each configured bot's server directory. If several
    servers match a name rule, Doctor records their IDs on that rule and pauses
    incoming events from those servers for that bot, including after restart.
    Other servers continue working. To resume, run interactive repair or rename
    the rule to the intended server ID in your config. These steps apply to both
    `channels.discord.guilds` and `channels.discord.accounts.<account>.guilds`.

    The pause takes effect when Doctor saves the server IDs. If Nix or another
    deployment manager makes the config read-only, Doctor reports the matching
    IDs and config path and continues diagnosis. Incoming activity follows the
    existing rules. Rename the rule to the intended numeric ID in your
    deployment source and redeploy. If another process edited a writable config
    during the lookup, review that edit and rerun Doctor.

    Before manually downgrading to a release that predates this check, resolve
    each paused rule with interactive Doctor. If you rekey it by hand, also
    remove `doctorPausedGuildIds` from the rekeyed rule so the older release can
    read it.

    Example:

```json5
{
  channels: {
    discord: {
      groupPolicy: "allowlist",
      guilds: {
        "123456789012345678": {
          requireMention: true,
          ignoreOtherMentions: true,
          users: ["987654321098765432"],
          roles: ["123456789012345678"],
          channels: {
            general: { enabled: true },
            help: { enabled: true, requireMention: true },
          },
        },
      },
    },
  },
}
```

    The legacy per-channel `allow` key is migrated to `enabled` by `openclaw doctor --fix`.

    Without a `channels.discord` block, the Gateway does not auto-start Discord from `DISCORD_BOT_TOKEN`. Once the block exists, `DISCORD_BOT_TOKEN` remains the default-account token fallback. Passing `--ambient-channels` opts into env-only auto-configuration; that path uses `groupPolicy="allowlist"` and logs a warning, even if `channels.defaults.groupPolicy` is `open`.

  </Tab>

  <Tab title="Mentions and group DMs">
    Guild messages are mention-gated by default. An explicit bot mention, a configured mention pattern, or a reply to the bot counts; see [Mention gating](/channels/groups#mention-gating-default).

    When writing outbound Discord messages, use the supported mention syntax: `<@USER_ID>` for users, `<#CHANNEL_ID>` for channels, and `<@&ROLE_ID>` for roles. Do not use the legacy `<@!USER_ID>` nickname mention form.

    `requireMention` is configured per guild/channel (`channels.discord.guilds...`).

    <a id="bot-created-threads" />
    Set `requireMentionInBotThreads: false` on a guild or channel to accept unmentioned follow-ups in threads created by this bot, including threads created through message tools. Channel values override the guild setting. Set it to `true` to require a mention in those threads, including when `autoThread` is enabled; conversational reply-to-bot signals alone do not bypass that requirement. Omitted preserves existing behavior: bot-owned threads bypass mentions only when `autoThread` is enabled. Thread-bound sessions retain their own route activation rules.

    Merge this into the existing guild entry, preserving its channel and sender allowlists:

    ```json5
    {
      channels: {
        discord: {
          intents: { messageContent: true },
          guilds: {
            "123456789012345678": {
              requireMention: true,
              requireMentionInBotThreads: false,
            },
          },
        },
      },
    }
    ```

    For a named account, use `channels.discord.accounts.<accountId>.intents` and `.guilds`. To limit the override to one parent channel, add `requireMentionInBotThreads: false` to its existing guild `channels.<channelId>` entry. Adding a new channel map also changes the [guild allowlist](/channels/discord/access-control#guild-channel-maps-are-allowlists).

    Guild/channel and sender allowlists still apply. Parent channels and threads created by other users keep their configured mention requirements; unknown thread ownership does not enable the override. Enable **Message Content Intent** in the [Discord Developer Portal](/channels/discord/setup#quick-setup) as well as `intents.messageContent` in OpenClaw. Without it, Discord omits ordinary unmentioned guild-message content. Verify by having the bot create a thread and sending an unmentioned follow-up there from an allowed account. See [bot-created thread policy](/channels/groups#bot-created-threads) for other channels.

    `ignoreOtherMentions` optionally drops messages addressed to another identity but not the bot. This covers explicit user/role mentions (excluding @everyone/@here) and replies to another non-webhook bot. An explicit mention of the current bot still wins. If several messages arrive in a burst, a message addressed to someone else does not suppress a neighboring request.

    Group DMs:

    - default: ignored (`dm.groupEnabled=false`)
    - optional allowlist via `dm.groupChannels` (channel IDs or slugs)

  </Tab>
</Tabs>

### Guild channel maps are allowlists

A guild entry with no `channels` map lets the bot work in every channel it can see, subject to the guild's `requireMention` and `users` rules. **Adding even one channel entry turns the map into an allowlist**: any channel not matched by an entry is denied, not merely left at guild defaults.

This surprises people who add one channel to give it special settings and find the bot has gone silent everywhere else. Use the `"*"` wildcard key to keep the rest of the guild reachable:

```json5
{
  channels: {
    discord: {
      guilds: {
        YOUR_SERVER_ID: {
          requireMention: true,
          users: ["YOUR_USER_ID"],
          channels: {
            // always-on room: everyone in it can talk to the bot, no mention needed
            YOUR_CHANNEL_ID: { enabled: true, requireMention: false, users: ["*"] },
            // every other channel keeps the guild defaults
            "*": { enabled: true, requireMention: true },
          },
        },
      },
    },
  },
}
```

Channel entries override guild-level values, so a channel entry with `users: ["*"]` opens that one room to any sender even when the guild `users` list is narrow. Entries match by channel ID, name, or slug, and a thread falls back to its parent channel's entry. Names can use non-Latin scripts; use channel IDs for emoji-only names.

Channel ID entries win; name or slug keys resolved at startup or on a policy reload bind tool and mention policies to that channel ID, so a thread or renamed channel with the same name does not inherit them. Unresolved name keys still match by name, so use channel IDs for entries that grant extra tools.

When a thread or forum post matches a parent channel entry, that entry's configured tool policy, including sender overrides, carries into the agent. An explicit thread ID entry takes precedence over the parent. With `autoThread`, the message that opens the thread also keeps the tool policy of the channel it was posted in.

Guild names must resolve to a single server at policy load. If lookup fails or multiple servers match, the name grants no access. Explicit wildcard rules still apply. Resolved guild-name entries also keep their tool policies bound to the guild ID. An explicit guild ID entry takes precedence over a resolved name, and each account replaces its bindings on policy reload.

### Applying access-policy changes

Changes to `groupPolicy`, `dmPolicy`, `allowFrom`, `dm`, `guilds`, `allowBots`, and
`dangerouslyAllowNameMatching`, at `channels.discord` or under
`channels.discord.accounts.<accountId>`, apply to new messages and interactions
without restarting the Discord connection. If a name-based entry is still resolving
when an interaction arrives, components show an ephemeral policy-updating message
and autocomplete returns no choices; retry the interaction.

Token, application ID, proxy, intents, command registration, voice configuration,
and account enablement restart the channel.

### Role-based agent routing

Use `bindings[].match.roles` to route Discord guild members to different agents by role ID. Role-based bindings accept role IDs only and are evaluated after peer or parent-peer bindings and before guild-only bindings. If a binding also sets other match fields (for example `peer` + `guildId` + `roles`), all configured fields must match.

```json5
{
  bindings: [
    {
      agentId: "opus",
      match: {
        channel: "discord",
        guildId: "123456789012345678",
        roles: ["111111111111111111"],
      },
    },
    {
      agentId: "sonnet",
      match: {
        channel: "discord",
        guildId: "123456789012345678",
      },
    },
  ],
}
```

## Native commands and command auth

- `commands.native` defaults to `"auto"` and is enabled for Discord.
- Per-channel override: `channels.discord.commands.native`.
- `commands.native=false` skips Discord slash-command registration and cleanup during startup. Previously registered commands may remain visible in Discord until you remove them from the Discord app.
- Native command auth uses the same Discord allowlists/policies as normal message handling.
- Commands may still be visible in the Discord UI for unauthorized users; execution enforces OpenClaw auth and replies "not authorized".
- Default slash command settings: `ephemeral: true` (`channels.discord.slashCommand.ephemeral`).

See [Slash commands](/tools/slash-commands) for the command catalog and behavior.

## Tools and action gates

Discord message actions cover messaging, channel admin, moderation, presence, and metadata.

Core examples:

- messaging: `sendMessage`, `readMessages`, `editMessage`, `deleteMessage`, `threadReply`
- reactions: `react`, `reactions`, `emoji-list`
- moderation: `timeout`, `kick`, `ban`
- presence: `setPresence`

Use `emoji-list` to discover the current server's custom emoji:

```json
{ "action": "emoji-list", "channel": "discord", "limit": 25 }
```

`guildId` defaults to the current conversation's server; provide it explicitly to query another server. Results are sorted by name, and `limit` defaults to and cannot exceed 100:

```json
{
  "ok": true,
  "emojis": [
    { "name": "dance", "identifier": "dance:456", "animated": true },
    { "name": "party", "identifier": "party:123" }
  ]
}
```

Pass `identifier` directly to `react`. Discord accepts Unicode emoji, custom `name:id` identifiers, and the `<:name:id>` or `<a:name:id>` forms. `emoji-list`, `react`, and `reactions` are all controlled by `channels.discord.actions.reactions`.

The `event-create` action accepts an optional `image` parameter (URL or local file path) to set the scheduled event cover image.

The `list-pins` action retrieves all pinned messages across Discord's paginated pin list. Pin actions are controlled by `channels.discord.actions.pins`.

Action gates live under `channels.discord.actions.*`.

Default gate behavior:

| Action group                                                                                                                                                             | Default  |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------- |
| reactions, messages, threads, pins, polls, search, memberInfo, roleInfo, channelInfo, channels, voiceStatus, events, stickers, emojiUploads, stickerUploads, permissions | enabled  |
| roles                                                                                                                                                                    | disabled |
| moderation                                                                                                                                                               | disabled |
| presence                                                                                                                                                                 | disabled |
