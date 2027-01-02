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

    - Account `dmPolicy` and `groupPolicy` follow the [shared account schema](/gateway/config-channels/shared-policies#multi-account-all-channels).
    - Named accounts inherit `channels.discord.allowFrom` when they set no `allowFrom` of their own. They do not inherit `channels.discord.accounts.default.allowFrom`, which applies only to the `default` account.

    Legacy `channels.discord.dm.policy` and `channels.discord.dm.allowFrom` still work. `openclaw doctor --fix` migrates them when it can do so without changing access.

    **Allow DMs from linked Gateway roles**

    To let maintainers connect without individual pairing approvals, configure Discord browser sign-in and set the roles on the **specific bot account**. Use Gateway role names, not Discord server roles.

    | Account key | Type | Default | Effect |
    | --- | --- | --- | --- |
    | `dmAllowRoles` | `string[]` | `[]` | Admit ordinary DMs from linked users with a current matching Gateway role. |

    For example, set `channels.discord.accounts.team.dmAllowRoles` to `["maintainer"]` on a bot using `dmPolicy: "pairing"`. An eligible person signs in to the Control UI, opens **Profile → Discord account**, selects the bot, and chooses **Connect**. The separate [DM link code](/concepts/user-model#connect-your-own-channel-account) still requires existing DM access.

    The role is checked on each message. Removing the role or disconnecting the link ends this access. Allowlist entries and pairing approvals still apply. The rule does not enable disabled DMs, authorize commands, or change guild access.

    DM target format for delivery:

    - `user:<id>`
    - `<@id>` mention

    A bare numeric ID normally means a channel. IDs listed in the account's DM `allowFrom` are treated as users.

  </Tab>

  <Tab title="Access groups">
    Discord DMs and text command authorization can use `accessGroup:<name>` entries in `channels.discord.allowFrom`; see [Access groups](/channels/access-groups). With `type: "discord.channelAudience"`, the group contains every server member who can currently view a given channel.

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

    You can add static entries to the same `allowFrom` list, such as `"discord:123456789012345678"`.

    Enable the Discord Developer Portal **Server Members Intent** when using these groups. Failed lookups, `Missing Access`, or a channel in a different guild grant no access.

  </Tab>

  <Tab title="Guild policy">
    Guild handling is controlled by `channels.discord.groupPolicy` (`open`, `allowlist`, or `disabled`; see [Group policy](/channels/groups#group-policy)). The default when `channels.discord` exists is `allowlist`.

    `allowlist` behavior:

    - guild must match `channels.discord.guilds` (`id` preferred, slug accepted)
    - optional sender allowlists: `users` (stable IDs recommended) and `roles` (role IDs only); if either is configured, senders are allowed when they match `users` OR `roles`
    - name/tag entries in `users` match only with `channels.discord.dangerouslyAllowNameMatching: true`; IDs are safer, and `openclaw security audit` warns about names
    - if a guild has `channels` configured, non-listed channels are denied
    - if a guild has no `channels` block, all channels in that allowlisted guild are allowed

    Use numeric server IDs as `guilds` keys. To replace a server-name key, copy the
    server's ID from Discord and run `openclaw doctor --fix` in a terminal. Enter the
    ID when Doctor shows the rule's config path. Doctor moves the entire rule. If the
    ID already has a rule there, resolve the conflict in your config. For read-only
    deployments, update the deployment source and redeploy.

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

    Discord does not start from `DISCORD_BOT_TOKEN` alone; it needs a `channels.discord` block. The token then serves the default account. Passing `--ambient-channels` allows env-only setup, always with `groupPolicy="allowlist"`.

  </Tab>

  <Tab title="Mentions and group DMs">
    Guild messages are mention-gated by default. An explicit bot mention, a configured mention pattern, or a reply to the bot counts; see [Mention gating](/channels/groups#mention-gating-default).

    When writing outbound Discord messages, use the supported mention syntax: `<@USER_ID>` for users, `<#CHANNEL_ID>` for channels, and `<@&ROLE_ID>` for roles. Do not use the legacy `<@!USER_ID>` nickname mention form.

    `requireMention` is configured per guild/channel (`channels.discord.guilds...`).

    <a id="bot-created-threads" />
    Set `requireMentionInBotThreads: false` on a guild or channel to accept unmentioned follow-ups in threads created by this bot. Set it to `true` to require a mention there, even with `autoThread`. When unset, bot-owned threads skip mentions only when `autoThread` is enabled. Channel values override the guild setting.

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

    Allowlists still apply, and threads created by other users keep their mention requirements. Enable **Message Content Intent** in the [Discord Developer Portal](/channels/discord/setup#quick-setup) as well as `intents.messageContent` in OpenClaw; without it, Discord omits the text of unmentioned messages. To verify, have the bot create a thread and send an unmentioned follow-up there. See [bot-created thread policy](/channels/groups#bot-created-threads) for other channels.

    `ignoreOtherMentions` drops messages addressed to someone else but not the bot: user or role mentions (excluding @everyone/@here) and replies to another bot.

    Group DMs:

    - default: ignored (`dm.groupEnabled=false`)
    - optional allowlist via `dm.groupChannels` (channel IDs or slugs)

  </Tab>
</Tabs>

### Guild channel maps are allowlists

A guild entry with no `channels` map lets the bot work in every channel it can see, subject to the guild's `requireMention` and `users` rules. **Adding even one channel entry turns the map into an allowlist**: any channel without an entry is denied. Use the `"*"` wildcard key to keep the rest of the guild reachable:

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

Channel entries override guild-level values, so a channel entry with `users: ["*"]` opens that one room to any sender. Entries match by channel ID, name, or slug. Channel IDs win; use them for emoji-only names and for entries that grant extra tools. If OpenClaw can't link an entry's name to exactly this channel, an entry for a shortened name (`caf` for `#café`) or for another channel with the same name can only narrow the server's tools. An unlinked entry written as `#lobby` can set the tools, but for access it can only restrict: `lobby` or `*` has to allow the channel too, and the other settings, such as `requireMention`, come from that entry. If several unlinked entries match the channel's name, every one that lists `users` or `roles` must allow the sender, a disabled one blocks the channel, and the additional entries can only narrow the tools.

A thread or forum post uses its parent channel's entry, including its tool policy, unless the thread ID has its own entry.

A server name must match exactly one server. If the lookup fails or several match, the name grants no access.

### Applying access-policy changes

Changes to `groupPolicy`, `dmPolicy`, `allowFrom`, `dm`, `guilds`, `allowBots`, and
`dangerouslyAllowNameMatching` apply to new messages without restarting the Discord
connection. If a button reports that the policy is updating, try again.

Token, application ID, proxy, intents, command registration, voice configuration,
and account enablement restart the channel.

### Role-based agent routing

Use `bindings[].match.roles` to route Discord guild members to different agents by role ID. Role bindings are checked after peer or parent-peer bindings and before guild-only bindings. If a binding also sets other match fields, all of them must match.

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
- `commands.native=false` skips Discord slash-command registration and cleanup. Previously registered commands may stay visible until you remove them from the Discord app.
- Commands use the same Discord allowlists and policies as messages. Unauthorized users may still see them, but get "not authorized".
- Replies to slash commands are private by default (`channels.discord.slashCommand.ephemeral: true`).

See [Slash commands](/tools/slash-commands) for the command catalog and behavior.

## Tools and action gates

Discord message actions include:

- messaging: `sendMessage`, `readMessages`, `editMessage`, `deleteMessage`, `threadReply`
- reactions: `react`, `reactions`, `emoji-list`
- moderation: `timeout`, `kick`, `ban`
- presence: `setPresence`

Use `emoji-list` to discover the current server's custom emoji:

```json
{ "action": "emoji-list", "channel": "discord", "limit": 25 }
```

`guildId` defaults to the current conversation's server; provide it explicitly to query another server. In DMs or sessions without a current server channel, provide `guildId` or a server channel with `channelId`. Results are sorted by name, and `limit` defaults to and cannot exceed 100:

```json
{
  "ok": true,
  "emojis": [
    { "name": "dance", "identifier": "dance:456", "animated": true },
    { "name": "party", "identifier": "party:123" }
  ]
}
```

Pass `identifier` directly to `react`. Discord accepts Unicode emoji, custom `name:id` identifiers, and the `<:name:id>` or `<a:name:id>` forms.

`event-create` accepts an optional `image` (URL or local file path) for the event cover. `list-pins` returns all pinned messages.

Turn action groups on or off under `channels.discord.actions.*`. The `reactions` group also covers `emoji-list`. Defaults:

| Action group                                                                                                                                                             | Default  |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------- |
| reactions, messages, threads, pins, polls, search, memberInfo, roleInfo, channelInfo, channels, voiceStatus, events, stickers, emojiUploads, stickerUploads, permissions | enabled  |
| roles                                                                                                                                                                    | disabled |
| moderation                                                                                                                                                               | disabled |
| presence                                                                                                                                                                 | disabled |
