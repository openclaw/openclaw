---
summary: "DM policy, channel allowlists, mention gating, and action gates"
read_when:
  - Deciding who may DM the bot or talk to it in a channel
  - Debugging a channel where the bot stays silent
  - Bringing the app into a group DM
title: "Slack access control"
sidebarTitle: "Access control"
---

## Linked requester identity

When a Slack sender is linked to an OpenClaw user profile, the agent sees that profile's ID and
display name. A linked profile with `operator.admin` authority can ask "Assign this session to me",
and the agent uses the `sessions` tool's `assign_owner` action on sessions that administrator can see.

- The sender must be verified: Socket Mode events and signed HTTP requests qualify. Relay events and
  sender IDs taken from app-controlled message metadata do not.
- Linking an ordinary member identifies them but grants no assignment access.

See [Channel identity links](/concepts/user-model#channel-identity-links).

## Actions and gates

`channels.slack.actions.*` gates Slack actions by group. All groups are enabled by default except `channels`.

| Group         | Actions                                                                               |
| ------------- | ------------------------------------------------------------------------------------- |
| `channels`    | `channel-create` (disabled by default)                                                |
| `messages`    | `send`, `conversation-open`, `upload-file`, `download-file`, `read`, `edit`, `delete` |
| `reactions`   | `react`, `reactions`                                                                  |
| `pins`        | `pin`, `unpin`, `list-pins`                                                           |
| `memberInfo`  | `member-info`                                                                         |
| `emojiList`   | `emoji-list`                                                                          |
| `channelInfo` | `channel-list`                                                                        |

- **`channel-create`** creates a public channel. Set `channels.slack.actions.channels: true` (or the
  account equivalent). It needs the `channels:manage` scope, plus `channels:write.invites` to add the
  requester. Reinstall or reauthorize the app after adding scopes.
- **`download-file`** accepts file IDs from inbound file placeholders. It returns previews for images
  and local file metadata for other types.
- **`read`** bounds (`before`, `after`) accept Slack timestamps or ISO-8601 dates. Malformed bounds
  return an error.
- **`member-info`**, when delegated from a Slack conversation, reads only the current requester.

`emoji-list` finds workspace custom emoji and aliases. It needs the `emoji:read` scope. `limit`
defaults to and cannot exceed 100. Pass an entry's `identifier` to `react`.

```json
{ "action": "emoji-list", "channel": "slack", "limit": 25 }
```

### List channels

`channel-list` finds conversations to read. Pass an entry's `id` as `channelId` to `read`.

```json
{ "action": "channel-list", "channel": "slack", "limit": 200 }
```

With a bot token, results include only conversations the bot is a member of. With `userToken`, they
include every conversation that user can access, including public channels they have not joined
(`isMember: false`). Conversations that `read` would reject for this caller are left out.

| Parameter         | Meaning                                                                                                                |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `types`           | Any of `public_channel`, `private_channel`, `mpim`, `im`. Default: `["public_channel", "private_channel"]`             |
| `includeArchived` | `true` includes archived conversations                                                                                 |
| `limit`           | Slack page size. Default `200`, maximum `1000`                                                                         |
| `readAs`          | `"bot"` or `"user"`; see [Read token selection](#read-token-selection)                                                 |
| `pageToken`       | Pass the previous `nextPageToken` until it is absent. A page can hold fewer results than `limit`, or none              |
| `teamId`          | Workspace. Must match the token's workspace. Required in Enterprise Grid unless called from a Slack conversation there |

The result has `teamId`, `nextPageToken`, and `channels` entries with `id`, `name`, `type`,
`isMember`, `isArchived`, `topic`, and `purpose`, or `userId` for DMs. `teamId` plus `id` is a stable
conversation key.

Each requested type needs its scope: `channels:read`, `groups:read`, `mpim:read`, or `im:read`. The
default manifest includes all four. A missing scope returns Slack's `missing_scope` error.

### Read token selection

`read` and `channel-list` accept `readAs`:

- Omitted: `userToken` when configured, otherwise the bot token.
- `"bot"`: the bot token. Fails when none is configured.
- `"user"`: the user token. Fails when `userToken` is not configured.

Channel and DM policy apply the same way for every choice.

### Read author and mention names

`read` adds each author's names as `user_profile` (`display_name`, `real_name`, `name`) and the names
of mentioned users as a top-level `userProfiles` map by user ID. `user` stays the author's identity,
and message `text` is unchanged. This needs `users:read`, included in the default manifest. If a
lookup fails, the names are left out and the read still succeeds.

## Live policy changes

Access and mention changes apply to new messages. Changes to credentials, accounts, or channel entries
briefly reconnect Slack; the Gateway keeps running.

## Access control and routing

<Tabs>
  <Tab title="DM policy">
    `channels.slack.dmPolicy` (default `pairing`) and `channels.slack.allowFrom` follow the shared [DM policies](/channels/pairing#dm-policies). Approve pairing codes with `openclaw pairing approve slack <code>`.

    | Key                | Meaning                                                                     |
    | ------------------ | --------------------------------------------------------------------------- |
    | `dm.enabled`       | Default `true`                                                              |
    | `dm.groupEnabled`  | Group DMs, default `false`                                                  |
    | `dm.groupChannels` | Optional group DM allowlist                                                 |

    These cannot give the app access to a group DM it never joined. See [Group DMs (MPDMs) and bots](/channels/slack/access-control#group-dms-mpdms-and-bots).

    Multiple accounts follow the [shared account schema](/gateway/config-channels/shared-policies#multi-account-all-channels):

    - `channels.slack.accounts.default.allowFrom` applies only to the `default` account.
    - Named accounts inherit `channels.slack.allowFrom` when their own `allowFrom` is unset.
    - `userTokenReadOnly` inherits the channel setting when omitted; its default is `true`.

    Legacy `channels.slack.dm.policy` and `channels.slack.dm.allowFrom` still work. `openclaw doctor --fix` migrates them when it can do so without changing access.

  </Tab>

  <Tab title="Channel policy">
    `channels.slack.groupPolicy` is `open`, `allowlist`, or `disabled`; see [Group policy](/channels/groups#group-policy).

    List allowed channels under `channels.slack.channels`, keyed by stable channel ID. To find it, right-click the channel in Slack and choose **Copy link**; the ID (`C...`) ends the URL.

    ```json5
    {
      channels: {
        slack: {
          groupPolicy: "allowlist",
          channels: {
            C12345678: { enabled: true, requireMention: true },
          },
        },
      },
    }
    ```

    Enterprise Grid org installs require `team:<team-id>:channel:<channel-id>` keys.

    <Warning>
    Name keys (`#channel-name` or `channel-name`) work only when Slack lookup resolves them to an ID. Under `groupPolicy: "allowlist"`, unresolved names are denied. `channels.slack.dangerouslyAllowNameMatching: true` enables direct username and slug matching.
    </Warning>

    Resolved names bind to channel IDs, so a renamed channel does not inherit another channel's entry. When an ID entry and a name entry resolve to the same channel, the ID entry's fields win. The same rules cover per-channel tool settings and `message` tool channel actions.

    Editing the channel allowlist in `openclaw configure` keeps the saved rules for retained channels. Explicitly disabled entries are also kept, even if they are not shown in the list. To re-enable a disabled channel, change its `enabled` setting rather than adding it to the list again.
    Edits that only keep or remove existing entries do not need a channel lookup. For new names, IDs or workspace scopes, setup must identify the existing and selected channels before saving. If it cannot, it names the unresolved channels and leaves access unchanged.
    Setup carries a rule to a different key only when both identify the same channel in a verified workspace. Shared rules are checked in each account that inherits them. When changing workspaces, edit the saved channel rules separately; setup does not copy them to the new workspace. If shared rules make a bare ID ambiguous, use a workspace-qualified ID.
    New bare IDs are checked for every account that inherits the edited list. Enterprise Grid accounts need workspace-qualified channel IDs. Connection changes keep their existing shared or account-specific location, and saved secret references remain references. If a connection cannot be checked, reconnect that account and try again.
    For channel-name lookup during bot setup, working optional read access is preferred. If that lookup fails, setup tries the bot connection before refusing the edit.
    If several saved rules overlap a name or workspace change, edit the channel settings directly rather than combining them in setup.

    When invited into an allowed channel, OpenClaw posts one short introduction. Set `channels.slack.joinIntro: false`, or `channels.slack.accounts.<accountId>.joinIntro` per account, to disable it.

    Without a `channels.slack` block, `SLACK_*` environment variables do not start Slack. Passing `--ambient-channels` opts into env-only auto-configuration; it uses `groupPolicy="allowlist"` and logs a warning, even if `channels.defaults.groupPolicy` is set.

  </Tab>

  <Tab title="Mentions and channel users">
    Channel messages are mention-gated by default. In addition to the shared [mention gating](/channels/groups#mention-gating-default) rules, these count as mentions:

    - an app mention (`<@botId>`)
    - a user-group mention (`<!subteam^S...>`) when the bot user is in that group; requires `usergroups:read`
    - a reply to the bot's own message (`implicitMentions.replyToBot`)
    - a follow-up in a thread where the bot participated (`implicitMentions.threadParticipation`)

    Per-channel keys under `channels.slack.channels.<id>`:

    | Key                          | Meaning                                                                                                                                                  |
    | ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
    | `requireMention`             | Require a mention                                                                                                                                        |
    | `requireMentionInBotThreads` | Override for [threads the bot started](#bot-created-threads)                                                                                             |
    | `ignoreOtherMentions`        | Default `false`. Drops channel messages that mention someone else but not this bot. Has no effect if the bot user ID is unavailable or in DMs            |
    | `replyToMode`                | `off\|first\|all\|batched`; overrides account and chat-type modes                                                                                        |
    | `users`                      | Sender allowlist                                                                                                                                         |
    | `allowBots`                  | See [bot messages](#bot-messages)                                                                                                                        |
    | `skills`, `systemPrompt`     | Channel skills and prompt                                                                                                                                |
    | `tools`, `toolsBySender`     | Tool restrictions; key format in [Groups](/channels/groups)                                                                                              |

    <a id="bot-created-threads" />
    **Bot-created threads.** `requireMentionInBotThreads` applies only in threads whose root message this bot sent. `false` allows unmentioned replies there while the rest of the channel still requires a mention. `true` requires a mention even when implicit mentions are enabled.

    ```json5
    {
      channels: {
        slack: {
          channels: {
            C12345678: {
              enabled: true,
              requireMention: true,
              requireMentionInBotThreads: false,
            },
          },
        },
      },
    }
    ```

    It resolves from the channel entry, then the `"*"` entry, then the account, then `channels.slack.requireMentionInBotThreads`. Access rules and `ignoreOtherMentions` still apply. The app must be in the channel and subscribed to `message.channels` (public) or `message.groups` (private) with the matching history scope; `app_mention` alone cannot deliver unmentioned follow-ups. Both setup manifests include these; see [Manifest and scope checklist](/channels/slack/manifest-and-scopes#manifest-and-scope-checklist).

    <a id="bot-messages" />
    **Bot messages.** `allowBots` defaults to `true`: messages from other bots follow the same access and mention rules. Set `false` to ignore them, or `"mentions"` to always require a mention. Channel settings override account settings, which override `channels.slack.allowBots`.

    A bot's channel message also requires one of these, or it is dropped:

    - the sending bot is listed in that channel's `users`
    - an explicit Slack owner ID from `channels.slack.allowFrom` is a current channel member (wildcards and display names do not count). This check needs `channels:read` or `groups:read`.

    `allowBots` controls incoming turns only. Bot-authored history can still appear as context, subject to `contextVisibility` and sender allowlists. Shared [bot loop protection](/channels/bot-loop-protection) applies: set `channels.defaults.botLoopProtection`, then override with `channels.slack.botLoopProtection` or `channels.slack.channels.<id>.botLoopProtection`.

  </Tab>
</Tabs>

### Group DMs (MPDMs) and bots

Mentioning `@YourBot` in an existing group DM does not add the app or make the conversation visible to
it. OpenClaw can respond only if the app was included when the group DM was created, so that Slack
delivers `message.mpim` events. No OpenClaw setting changes this.

To bring the app into a group DM:

1. Convert the group DM to a private channel, then ask a current member to run `/invite @YourBot`.
2. Or have the app open a new group DM with the message tool's `conversation-open` action:

```json
{
  "action": "conversation-open",
  "channel": "slack",
  "userIds": ["U12345678", "U23456789"]
}
```

Provide 1-8 distinct member IDs, excluding the calling account. One recipient opens a 1:1 DM (bot
scope `im:write`); several open or reuse a group DM with that exact audience (`mpim:write`). The
result contains `channelId` and a `target`; send the message with `action: "send"` and that `target`.

Use `accountId` to select a Slack account and `teamId` for a workspace. On Enterprise
Grid, `teamId` is required outside a Slack conversation. The `messages` gate controls this action. Opening a conversation does not change DM
policy or grant history access.
