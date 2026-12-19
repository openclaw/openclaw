---
summary: "Microsoft Teams DM and group policy, team and channel allowlists, and conversation IDs"
read_when:
  - Deciding who may DM or mention the Teams bot
  - Scoping replies to specific teams and channels
  - Looking up a Teams team or channel ID
title: "Microsoft Teams access control"
sidebarTitle: "Access control"
---

Who may talk to the Teams bot, which teams and channels it answers in, and where the IDs those rules use come from.

## Config writes

By default, Microsoft Teams can write config updates triggered by `/config set|unset` (requires `commands.config: true`).

Disable with:

```json5
{
  channels: { msteams: { configWrites: false } },
}
```

## Access control (DMs + groups)

Set shared policies under `channels.msteams`, or override them for one bot under
`channels.msteams.accounts.<id>`. Policy changes made through the selected
account stay scoped to that account; revoking a sender from one account does
not change a sibling account.

**DM access**

`channels.msteams.dmPolicy` (default `pairing`) and `channels.msteams.allowFrom` follow the shared [DM policies](/channels/pairing#dm-policies). Teams specifics:

- Override either key for one bot at `channels.msteams.accounts.<id>.dmPolicy` or `.allowFrom`.
- `allowFrom` should use stable AAD object IDs or static sender access groups such as `accessGroup:core-team`.
- For `dmPolicy: "open"`, setup preserves the `"*"` wildcard while adding or removing account-specific entries.
- UPN and display-name matching is off by default because they can change; opt in with `channels.msteams.dangerouslyAllowNameMatching: true`.
- The wizard can resolve names to IDs via Microsoft Graph when credentials allow.

**Group access**

- `channels.msteams.groupPolicy` follows the shared [group policy](/channels/groups#group-policy). Default `allowlist` (blocked unless you add `groupAllowFrom`). Override it at `channels.msteams.accounts.<id>.groupPolicy`; the root schema default takes precedence over `channels.defaults.groupPolicy`.
- `channels.msteams.groupAllowFrom` controls which senders, static sender access groups, or group/channel conversation IDs can trigger in group chats/channels (falls back to `channels.msteams.allowFrom`). Set it at the root to share it, or override it at `channels.msteams.accounts.<id>.groupAllowFrom`. Conversation IDs can use `19:...@thread.tacv2`, `19:...@thread.v2`, or `19:...@thread.skype`; preserve the exact ID casing. OpenClaw ignores `;messageid=...` suffixes. Conversation IDs never grant personal-DM access.

Example:

```json5
{
  channels: {
    msteams: {
      groupPolicy: "allowlist",
      groupAllowFrom: ["00000000-0000-0000-0000-000000000000", "accessGroup:core-team"],
    },
  },
}
```

**Team + channel allowlist**

- Scope group/channel replies for every account under `channels.msteams.teams`, or for one bot under `channels.msteams.accounts.<id>.teams`.
- Use stable Teams conversation IDs from Teams links as keys, not mutable display names (see [Team and Channel IDs](#team-and-channel-ids-common-gotcha)).
- When `groupPolicy="allowlist"` and a teams allowlist is present, only listed teams/channels are accepted (mention-gated).
- `groupAllowFrom` authorizes group senders, not delegated Graph reads of other channels. If an existing configuration only sets `groupAllowFrom`, keep the default `groupPolicy: "allowlist"` and configure the target under `channels.msteams.teams.<team>.channels`.
- Alternatively, deliberately set `groupPolicy: "open"` for broader delegated reads. This also admits **any group sender** (still mention-gated by default), so it is less restrictive than a scoped team/channel route.
- Direct-operator reads and reads in the current conversation do not require an additional team/channel route.
- The configure wizard accepts `Team/Channel` entries and stores them for you.
- On startup, when Graph permissions allow, OpenClaw resolves team/channel allowlist names to IDs (and user allowlist names when `channels.msteams.dangerouslyAllowNameMatching: true` is set) and logs the mapping. Names that do not resolve stay in your config but are not used for routing. Editing these allowlists restarts the Teams channel under the default [hot reload](/gateway/configuration/hot-reload#reload-modes) mode; with `gateway.reload.mode: "off"`, edits wait for a manual restart.

The `read`, `search`, `reactions`, `list-pins`, `member-info`, `channel-info`, and
`channel-list` actions follow these access rules. With compatible core and Teams
versions, reads from an installed plugin work for verified official npm and ClawHub
installations. Listing a team's channels requires
access to the whole team; access to one channel does not grant that permission.
[Member lookups](/channels/msteams/cards-and-actions#member-info-action) are limited
to standard channels and the current requester.

Example:

```json5
{
  channels: {
    msteams: {
      groupPolicy: "allowlist",
      groupAllowFrom: ["00000000-0000-0000-0000-000000000000"],
      teams: {
        "19:team-id@thread.tacv2": {
          channels: {
            "19:channel-id@thread.tacv2": { requireMention: true },
          },
        },
      },
    },
  },
}
```

### Mentions in bot-created threads

Set `requireMentionInBotThreads: false` to answer without an @mention in channel
threads whose root message was sent by this bot. Set it to `true` to require a
mention in those threads, including replies that would otherwise count as an
implicit mention. Omit it to retain the existing mention behavior.

The setting resolves from channel to team to `channels.msteams`, independently of
`requireMention`. Parent-channel posts and other people's threads retain their
usual mention rules. Group-chat quotes are not channel threads, and sender and
team/channel allowlists still apply.

```json5
{
  channels: {
    msteams: {
      requireMention: true,
      requireMentionInBotThreads: false,
    },
  },
}
```

A thread counts as bot-created when its top-level post came from the current bot,
including proactive messages, within the last 24 hours (the newest 1,000 posts,
kept across restarts). Older threads retain the ordinary mention rules. Teams must grant `ChannelMessage.Read.Group` in the app manifest to deliver
messages without an @mention; see [RSC permissions](/channels/msteams/manifest-and-permissions#current-teams-rsc-permissions-manifest).

### Follow-ups in threads the bot replied in

After the bot replies inside a channel thread, later messages in that same thread
count as an implicit mention, so people can keep talking to it without another
@mention. Other threads and parent-channel posts keep their usual mention rules.
Only threaded replies join a thread: with `replyStyle: "top-level"` the bot starts
a new post instead, so nothing is recorded.

Participation does not expire; the newest 5,000 threads are kept in memory and
the newest 1,000 survive restarts. Teams must grant `ChannelMessage.Read.Group`
to deliver messages without an @mention; see [RSC permissions](/channels/msteams/manifest-and-permissions#current-teams-rsc-permissions-manifest).

To keep requiring an @mention for every message, turn the shared flag off:

```json5
{
  channels: {
    defaults: {
      implicitMentions: { threadParticipation: false },
    },
  },
}
```

## Team and Channel IDs (Common Gotcha)

The `groupId` query parameter in Teams URLs is **NOT** the team ID used for configuration. Extract IDs from the URL path instead:

**Team URL:**

```text
https://teams.microsoft.com/l/team/19%3ABk4j...%40thread.tacv2/conversations?groupId=...
                                    └────────────────────────────┘
                                    Team conversation ID (URL-decode this)
```

**Channel URL:**

```text
https://teams.microsoft.com/l/channel/19%3A15bc...%40thread.tacv2/ChannelName?groupId=...
                                      └─────────────────────────┘
                                      Channel ID (URL-decode this)
```

**For config:**

- Team key = path segment after `/team/` (URL-decoded, e.g., `19:Bk4j...@thread.tacv2`; older tenants may show `@thread.skype`, which is also valid).
- Channel key = path segment after `/channel/` (URL-decoded).
- **Ignore** the `groupId` query parameter for OpenClaw routing. It is the Microsoft Entra group ID, not the Bot Framework conversation ID used in incoming Teams activities.

## Private channels

Bots have limited support in private channels:

| Feature                      | Standard channels | Private channels       |
| ---------------------------- | ----------------- | ---------------------- |
| Bot installation             | Yes               | Limited                |
| Real-time messages (webhook) | Yes               | May not work           |
| RSC permissions              | Yes               | May behave differently |
| @mentions                    | Yes               | If bot is accessible   |
| Graph API history            | Yes               | Yes (with permissions) |

**Workarounds if private channels do not work:**

1. Use standard channels for bot interactions.
2. Use DMs; users can always message the bot directly.
3. Use Graph API for historical access (requires `ChannelMessage.Read.All`).
