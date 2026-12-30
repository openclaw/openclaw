---
summary: "Microsoft Teams DM and group policy, team and channel allowlists, and conversation IDs"
read_when:
  - Deciding who may DM or mention the Teams bot
  - Scoping replies to specific teams and channels
  - Looking up a Teams team or channel ID
title: "Microsoft Teams access control"
sidebarTitle: "Access control"
---

Decide who can talk to the Teams bot and where it answers, and find the IDs you need.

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
`channels.msteams.accounts.<id>`. Removing a sender from one account does not change
the other accounts.

**DM access**

`channels.msteams.dmPolicy` (default `pairing`) and `channels.msteams.allowFrom` follow the shared [DM policies](/channels/pairing#dm-policies). Teams specifics:

- Use stable AAD object IDs or access groups such as `accessGroup:core-team` in `allowFrom`. The wizard can look up IDs by name when it has Microsoft Graph access.
- UPNs and display names can change, so they match only with `channels.msteams.dangerouslyAllowNameMatching: true`.

**Group access**

- `channels.msteams.groupPolicy` follows the shared [group policy](/channels/groups#group-policy). The default is `allowlist`, even when `channels.defaults.groupPolicy` is set. It blocks everyone until you allow senders.
- `channels.msteams.groupAllowFrom` lists the senders, access groups, or conversation IDs that can trigger the bot in group chats and channels. It falls back to `channels.msteams.allowFrom`. Conversation IDs look like `19:...@thread.tacv2`, `19:...@thread.v2`, or `19:...@thread.skype`; keep the exact casing. They never grant DM access.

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

- List the teams and channels where the bot answers under `channels.msteams.teams`, or under `channels.msteams.accounts.<id>.teams` for one bot. With `groupPolicy: "allowlist"`, other teams and channels are then blocked.
- Use IDs from Teams links as keys (see [Team and Channel IDs](#team-and-channel-ids-common-gotcha)). At startup OpenClaw also tries to look up names through Graph. Names it cannot find are not used.

**Reading other channels**

The agent can always read the current conversation. To let it read, search, or look up another channel, add that channel under `channels.msteams.teams.<team>.channels`; `groupAllowFrom` alone is not enough. Listing a team's channels needs access to the whole team.

`groupPolicy: "open"` also allows these reads, but it lets **anyone in a group** trigger the bot with a mention.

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
mention in those threads. If you omit it, `requireMention` applies.

You can set it on a channel, a team, or `channels.msteams`; the most specific value
wins. Sender and team/channel allowlists still apply.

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

This covers threads from the last 24 hours, within the bot's newest 1,000 posts.
To receive messages without an @mention, the app manifest needs
`ChannelMessage.Read.Group`; see [RSC permissions](/channels/msteams/manifest-and-permissions#current-teams-rsc-permissions-manifest).

### Follow-ups in threads the bot replied in

By default, every channel message needs an @mention, even in a thread the bot
already answered. To let people keep talking to the bot there, opt in for Teams:

```json5
{
  channels: {
    msteams: {
      implicitMentions: { threadParticipation: true },
    },
  },
}
```

You can also set it per account. The shared
`channels.defaults.implicitMentions.threadParticipation` flag does not turn this on.

Once the bot posts a reply inside a channel thread, including through the message
tool, later messages in that thread count as mentions. Other threads and new posts
keep their usual mention rules, and so do private messages that only the bot and one
person can see. Those have their own history and session for each person, separate from
the public thread. Private replies do not start this, and neither do
`replyStyle: "top-level"` replies, which start a new post.

Where `requireMentionInBotThreads` is `true`, this setting has no effect. Messages
there follow the channel's other mention rules.

OpenClaw remembers these threads only while the setting is on. A thread the bot
answered earlier joins after the bot's next reply there.

Participation does not expire: the newest 5,000 threads stay in memory and the
newest 1,000 survive restarts. The app manifest needs `ChannelMessage.Read.Group`;
see [RSC permissions](/channels/msteams/manifest-and-permissions#current-teams-rsc-permissions-manifest).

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
