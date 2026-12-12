---
summary: "DM policy, channel allowlists, mention gating, and action gates"
read_when:
  - Deciding who may DM the bot or talk to it in a channel
  - Debugging a channel where the bot stays silent
  - Bringing the app into a group DM
title: "Slack access control"
sidebarTitle: "Access control"
---

Who may reach OpenClaw through Slack, and which Slack actions it may take.

## Linked requester identity

Direct Socket Mode events and HTTP Request URLs that pass Slack signing-secret
verification carry verified native Slack user IDs, including the
`team:<team-id>:user:<user-id>` form. Relay events remain asserted because the
Gateway authenticates the relay peer rather than the Slack sender. Display names
never establish identity, and sender IDs derived from app-controlled message
metadata remain asserted.

For ordinary messages and app mentions from a verified Slack sender linked to an
active user profile, OpenClaw includes that profile's primary ID and current
display name in host-generated, per-turn conversation info. A linked profile with `operator.admin` authority can ask
"Assign this session to me"; the agent uses that profile ID with the `sessions`
tool's `assign_owner` action for sessions visible to that administrator, including
sessions the agent spawned. The turn carries the linked administrator's existing
operator authority and checks the original link, role, and channel lifecycle before
each privileged action. Unlinking, removing administrator access, or restarting the
channel invalidates that turn; send a new request after access is restored.

The tool remains owner-only: linking an ordinary member identifies the requester
without granting assignment access. Unlinked or asserted senders receive no
requester profile or operator authority. Configured command owners without a linked
administrator profile keep their existing command access. See
[Channel identity links](/concepts/user-model#channel-identity-links).

## Actions and gates

Slack actions are controlled by `channels.slack.actions.*`.

Available action groups in current Slack tooling:

| Group       | Default  |
| ----------- | -------- |
| channels    | disabled |
| messages    | enabled  |
| reactions   | enabled  |
| pins        | enabled  |
| memberInfo  | enabled  |
| emojiList   | enabled  |
| channelInfo | enabled  |

Current Slack message actions include `send`, `channel-create`, `conversation-open`, `upload-file`, `download-file`, `read`, `edit`, `delete`, `pin`, `unpin`, `list-pins`, `member-info`, `emoji-list`, and `channel-list`. `channel-create` creates a public workspace channel with Slack's `conversations.create` API. It is disabled until `channels.slack.actions.channels: true` is set (or set on the selected account). It requires the `channels:manage` OAuth scope; adding the requester to the created channel requires `channels:write.invites`. Add these scopes to the Slack app and reinstall or reauthorize existing installations before using this action. `download-file` accepts Slack file IDs shown in inbound file placeholders and returns image previews for images or local file metadata for other file types.

Interactive message actions retain their caller authority through target and permission lookups and recheck it before each Slack request. If that authority closes, remaining requests stop while an already accepted mutation keeps its result.

Slack `read` bounds (`before` and `after`) accept Slack timestamps or ISO-8601 dates, either plain or wrapped in one pair of double quotes. Quoted empty strings and malformed bounds return an error before a history or thread request.

In a Slack conversation, delegated `member-info` reads only the current requester
on the same account; omitting `userId` selects that requester. `emoji-list` uses
the trusted current workspace. Both metadata actions work without a channel target
with the bundled plugin and verified official npm or ClawHub installations. Existing
action gates and Enterprise workspace requirements still apply.

Use `emoji-list` to discover workspace custom emoji and aliases:

```json
{ "action": "emoji-list", "channel": "slack", "limit": 25 }
```

Results are sorted by shortcode name. `limit` defaults to and cannot exceed 100:

```json
{
  "ok": true,
  "emojis": [
    { "name": "celebrate", "identifier": "celebrate", "aliasOf": "party" },
    { "name": "party", "identifier": "party" }
  ]
}
```

Use an entry's `identifier` directly as the `react` emoji; surrounding colons are optional. `channels.slack.actions.emojiList` controls discovery separately from the `reactions` gate, and the app needs the `emoji:read` scope.

Use `channel-list` to find conversations to read:

```json
{ "action": "channel-list", "channel": "slack", "limit": 200 }
```

It lists conversations the selected account's read token can see. With a bot token,
results include only conversations the bot is a member of. When `userToken` is
configured, reads use it and results include every conversation that user can
access, including public channels they have not joined (`isMember: false`).
Results stop at conversations that `read` would reject for this caller: explicitly
disabled channels, and for delegated calls, channels outside the group policy and
DMs that are not configured.

- `types`: any of `public_channel`, `private_channel`, `mpim`, and `im`. The default
  is `["public_channel", "private_channel"]`; DMs are listed only on request.
- `includeArchived`: archived conversations are excluded unless this is `true`.
- `limit`: Slack page size, default `200`, maximum `1000`.
- `readAs`: `"bot"` or `"user"`; see [Read token selection](#read-token-selection).
- `pageToken`: pass the previous `nextPageToken` until it is absent. Filtering runs
  after Slack returns a page, so a page can hold fewer results than `limit`, or none.

```json validate=false
{
  "ok": true,
  "teamId": "T0123456789",
  "channels": [
    {
      "id": "C0123456789",
      "name": "general",
      "type": "public_channel",
      "isMember": true,
      "isArchived": false,
      "topic": "Company news",
      "purpose": "Announcements"
    },
    {
      "id": "D0123456789",
      "type": "im",
      "isMember": true,
      "isArchived": false,
      "userId": "U0123456789"
    }
  ],
  "nextPageToken": "dGVhbTpDMDEyMzQ1Njc4OQ=="
}
```

`teamId` names the workspace the listed IDs belong to, so `teamId` plus `id` is a
stable conversation key. It is the requested or trusted current workspace, or the
workspace of the token used: the running Slack monitor's workspace when the token is
the one the monitor authenticated (the user token for `postAs: "user"`, otherwise the bot
token), otherwise Slack's `auth.test` answer. A requested `teamId` that differs from the
token's workspace fails instead of mislabeling results. Workspace-qualified channel
entries (`team:<team>:channel:<id>`) apply to listed conversations even when the
caller omits `teamId`; `read` resolves the token's workspace the same way when such
entries exist.

Pass an entry's `id` as `channelId` to `read`. `channels.slack.actions.channelInfo`
controls this action. Listing uses `conversations.list`, which needs `channels:read`,
`groups:read`, `mpim:read`, or `im:read` for each requested type; the default manifest
includes all four. A missing scope returns Slack's `missing_scope` error with the
needed scope. In Enterprise Grid, pass `teamId` or call from a Slack conversation in
the target workspace.

### Read token selection

`read` and `channel-list` accept `readAs` to choose the Slack token explicitly:

- Omitted: the account default. Reads use `userToken` when configured, otherwise the bot token.
- `"bot"`: the bot token, even when `userToken` is configured. Fails when no bot token is configured.
- `"user"`: the user token. Fails when `userToken` is not configured.

The selected token also performs the conversation lookups for the read-target check.
Channel and DM policy apply the same way for every choice.

### Read author and mention names

`read` adds each author's Slack profile names to their messages as
`user_profile` (`display_name`, `real_name`, `name`), and the names of users the
messages mention (`<@U…>` in text or a user element in blocks) as a top-level
`userProfiles` map by user ID. It uses one `users.info` call per distinct author
or mentioned user with the selected token. `user` stays the author's identity.
Names are cached per account, token, and workspace in the same bounded cache
inbound messages use, so later reads reuse them until the Slack monitor restarts.
This needs `users:read`, which the default manifest includes. When a lookup fails
(missing scope, deactivated user, rate limit), that author's messages keep only
`user`, a mentioned user is left out of `userProfiles`, and the read still
succeeds. Message `text` stays as Slack sent it, mentions included.

## Live policy changes

DM access, allowlists, group policy, mention rules, and existing channel policy fields
apply to new messages, commands, and system events without reconnecting Slack.
Root settings and account overrides keep their normal precedence. Each admitted turn
keeps one resolved policy snapshot; a change does not rewrite a reply already in progress.
Workspace name resolution runs once per new snapshot and never appends identities from
an older policy. Presence targets learned under an older config snapshot retire before
another background wake; fresh admitted activity creates new targets.

Transport credentials, account enablement, adding or removing accounts or channel entries,
name-matching mode, presence settings, and native command/approval registration still
restart the Slack monitor. The Gateway remains running.

## Access control and routing

<Tabs>
  <Tab title="DM policy">
    `channels.slack.dmPolicy` controls DM access. `channels.slack.allowFrom` is the DM allowlist.

    - `pairing` (default)
    - `allowlist`
    - `open` (requires `channels.slack.allowFrom` to include `"*"`)
    - `disabled`

    DM flags:

    - `dm.enabled` (default true)
    - `channels.slack.allowFrom`
    - `dm.allowFrom` (legacy)
    - `dm.groupEnabled` (group DMs default false)
    - `dm.groupChannels` (optional MPIM allowlist)

    <Note>
    `dm.groupEnabled` and `dm.groupChannels` only filter group DMs Slack already delivers to the app. They cannot make the app see a group DM it never joined. Convert the group DM to a private channel and invite the app, or have the app open a new MPDM with `conversations.open`. See [Group DMs (MPDMs) and bots](/channels/slack/access-control#group-dms-mpdms-and-bots).
    </Note>

    Multi-account precedence:

    - Omitted account `dmPolicy` and `groupPolicy` inherit the channel root. Explicit account policies win; with neither scope set, defaults remain `pairing` and `allowlist` respectively.
    - `userTokenReadOnly` also inherits the channel setting when omitted; its default remains `true`.
    - `channels.slack.accounts.default.allowFrom` applies only to the `default` account.
    - Named accounts inherit `channels.slack.allowFrom` when their own `allowFrom` is unset.
    - Named accounts do not inherit `channels.slack.accounts.default.allowFrom`.

    Legacy `channels.slack.dm.policy` and `channels.slack.dm.allowFrom` still read for compatibility. `openclaw doctor --fix` migrates them to `dmPolicy` and `allowFrom` when it can do so without changing access.

    Pairing in DMs uses `openclaw pairing approve slack <code>`.

  </Tab>

  <Tab title="Channel policy">
    `channels.slack.groupPolicy` controls channel handling:

    - `open`
    - `allowlist`
    - `disabled`

    Channel allowlist lives under `channels.slack.channels` and **must use stable Slack channel IDs** (for example `C12345678`) as config keys. Enterprise Grid org installs require `team:<team-id>:channel:<channel-id>` so policies cannot cross workspace boundaries.

    When invited into an allowed channel, OpenClaw posts one short introduction grounded in the channel name, purpose or topic, and available recent messages. Set `channels.slack.joinIntro: false` to disable these introductions; `channels.slack.accounts.<accountId>.joinIntro` overrides the channel-wide setting. Introductions are enabled by default and do not require a mention, but they never bypass channel access policy or run in direct messages.

    Without a `channels.slack` block, the Gateway does not auto-start Slack from `SLACK_*` environment variables. Once the block exists, those variables remain default-account credential fallbacks. Passing `--ambient-channels` opts into env-only auto-configuration; that path uses `groupPolicy="allowlist"` and logs a warning, even if `channels.defaults.groupPolicy` is set.

    Name/ID resolution:

    - channel allowlist entries and DM allowlist entries are resolved at startup and when a new policy snapshot is first used, when token access allows
    - unresolved channel-name entries are kept as configured but ignored for routing by default
    - inbound authorization and channel routing are ID-first by default; direct username/slug matching requires `channels.slack.dangerouslyAllowNameMatching: true`

    Per-channel `tools`/`toolsBySender`/`requireMention` and the `message` tool's channel actions (`read`, `reactions`, pins, `edit`, `delete`, file downloads) follow the same rule: resolved names bind to channel IDs, so a name-keyed entry such as `"#hr-private": { enabled: false }` applies exactly like the same entry keyed by ID, and a renamed channel never inherits another channel's name entry unless direct name matching is explicitly enabled. When an ID entry and a name entry resolve to the same channel, the ID entry's fields win.

    <Warning>
    Name-based keys (`#channel-name` or `channel-name`) depend on successful Slack lookup to resolve a stable channel ID. Under `groupPolicy: "allowlist"`, unresolved names are denied unless `dangerouslyAllowNameMatching` explicitly enables direct name matching.

    Prefer the Slack channel ID as the key to avoid that lookup dependency. To find it: right-click the channel in Slack → **Copy link** — the ID (`C...`) appears at the end of the URL.

    Recommended stable ID:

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

    Name-based input (requires successful lookup with the default matching policy):

    ```json5
    {
      channels: {
        slack: {
          groupPolicy: "allowlist",
          channels: {
            "#eng-my-channel": { enabled: true, requireMention: true },
          },
        },
      },
    }
    ```
    </Warning>

  </Tab>

  <Tab title="Mentions and channel users">
    Channel messages are mention-gated by default.

    Mention sources:

    - explicit app mention (`<@botId>`)
    - Slack user-group mention (`<!subteam^S...>`) when the bot user is a member of that user group; requires `usergroups:read`
    - mention regex patterns (`agents.entries.*.groupChat.mentionPatterns`, fallback `messages.groupChat.mentionPatterns`)
    - replies to the bot's own Slack message (`implicitMentions.replyToBot`)
    - follow-ups in threads where the bot participated (`implicitMentions.threadParticipation`)

    Per-channel controls (`channels.slack.channels.<id>`; names only via startup resolution or `dangerouslyAllowNameMatching`):

    - `requireMention`
    - `requireMentionInBotThreads`
    - `ignoreOtherMentions`
    - `replyToMode` (`off|first|all|batched`; overrides account/chat-type reply mode for this channel)
    - `users` (allowlist)
    - `allowBots`
    - `skills`
    - `systemPrompt`
    - `tools`, `toolsBySender`
    - `toolsBySender` key format: `id:`, `e164:`, `username:`, `name:`, or `"*"` wildcard
      (run `openclaw doctor --fix` to migrate retired unprefixed keys to `id:` entries; prefer
      `id:` keys when granting extra tools because `username:` and `name:` match mutable sender
      attributes)

    <a id="bot-created-threads" />
    `requireMentionInBotThreads` overrides mention gating only in threads whose root message was sent by this bot. Set it to `false` to allow unmentioned replies there while keeping `requireMention: true` for the rest of the channel. Set it to `true` to require a mention in those threads even when implicit reply or thread-participation mentions are enabled. Authorized text commands keep their existing bypass.

    Add the setting to an existing allowed channel entry:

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

    The setting resolves from the channel entry, then the `"*"` entry, then the account, then `channels.slack.requireMentionInBotThreads`. Omit it to preserve existing behavior, including `implicitMentions.replyToBot` and `implicitMentions.threadParticipation`. Slack's native parent author identifies the root; when that field is absent, OpenClaw uses accessible thread history. Unknown ownership retains the normal mention policy. Channel and sender access, bot-message restrictions, and `ignoreOtherMentions` still apply.

    Invite the app to the channel and subscribe to `message.channels` for public channels or `message.groups` for private channels, with the matching history scope. Subscribing only to `app_mention` cannot deliver unmentioned follow-ups. Both setup manifests include these subscriptions; see [Manifest and scope checklist](/channels/slack/manifest-and-scopes#manifest-and-scope-checklist). To verify, have the bot post a new top-level message, then reply in that message's thread without mentioning it. Replies to a human-created root keep their existing implicit-mention policy even if the bot participates later.

    `ignoreOtherMentions` (default `false`) drops channel messages that mention another user or user group but not this bot. DMs and group DMs (MPIMs) are unaffected. The filter requires a resolved bot user ID from `auth.test`; if that identity is unavailable (for example a user-token-only identity), the gate fails open and messages pass through unchanged.

    `allowBots` defaults to `true`. Bot-authored messages follow the same channel access and mention rules as other messages; messages from this bot are always ignored. Set `allowBots: false` to prevent other bots from triggering turns, or `allowBots: "mentions"` to require a mention even in rooms with `requireMention: false`. Room settings override account settings, which override `channels.slack.allowBots`. Existing explicit `false` values remain disabled after an update.

    Bot-authored room messages also require either the sending bot to be explicitly listed in that room's `users` allowlist, or at least one explicit Slack owner ID from `channels.slack.allowFrom` to be a current room member. Wildcards and display-name owner entries do not satisfy owner presence. Owner presence uses Slack `conversations.members`; make sure the app has the matching read scope for the room type (`channels:read` for public channels, `groups:read` for private channels). If the member lookup fails, OpenClaw drops the bot-authored room message.

    With `allowBots: "mentions"`, set `requireExplicitBotMention: true` to reject untagged bot messages even in threads this bot has joined or started. Native bot mentions, user-group mentions that include the bot, configured mention patterns, and authorized text-command bypasses still work. Human thread follow-ups and direct messages are unchanged. The setting resolves from the channel entry, then `"*"`, then the account, then `channels.slack.requireExplicitBotMention`. Omit it or set it to `false` to preserve existing implicit bot handoffs. It has no effect with `allowBots: true` or `false`.

    `allowBots` controls incoming turns, not context visibility. A human request can still include accessible bot-authored room history and thread context when `allowBots: false`; the configured `contextVisibility` and sender allowlist rules still apply.

    Accepted bot-authored Slack messages use shared [bot loop protection](/channels/bot-loop-protection). Configure `channels.defaults.botLoopProtection` for the default budget, then override with `channels.slack.botLoopProtection` or `channels.slack.channels.<id>.botLoopProtection` when a workspace or channel needs a different limit.

  </Tab>
</Tabs>

### Group DMs (MPDMs) and bots

Slack group DMs, also called multi-person direct messages or MPDMs, are not channels an app can join by being mentioned. Typing `@YourBot` in an existing group DM does not add the app or make the conversation visible to it.

- If the app was included when the group DM was created, Slack delivers `message.mpim` events and OpenClaw can respond when DM policy allows it.
- If the app is mentioned in an existing group DM where it is not a member, the bot token cannot see the conversation at all. Slack Web API calls such as `conversations.info`, `conversations.members`, and `conversations.history` fail with method- and context-dependent access or not-found errors, the MPDM does not appear in `conversations.list?types=mpim`, and no event is delivered to OpenClaw.
- OpenClaw wakes in MPDMs through delivered `message.mpim` events. `app_mention` events do not add the app to DM or MPDM contexts.
- `dm.groupEnabled` and `dm.groupChannels` only filter MPDMs Slack already delivers to the app. They cannot grant membership or visibility into a group DM the app was never part of. There is no OpenClaw config setting that makes the app see a group DM it never joined.

To bring the app into a group DM, use one of these Slack-supported paths:

1. Convert the group DM to a private channel, then ask a current member to invite the app with `/invite @YourBot`. An API-based invite must call `conversations.invite` with a token whose actor is already a member and allowed to invite the app.
2. Ask the app to use the message tool's `conversation-open` action with the human recipients in `userIds`. It calls `conversations.open` using the configured write identity; bot accounts need `mpim:write`. Slack includes the calling account automatically.

```json
{
  "action": "conversation-open",
  "channel": "slack",
  "userIds": ["U12345678", "U23456789"]
}
```

Provide 1-8 distinct member IDs, excluding the calling account. One recipient opens a 1:1 DM (requiring `im:write`); multiple recipients open or reuse a group DM with that exact audience. The result contains `channelId` and a routable `target`. Send the message with `action: "send"` and that exact `target`.

Use `accountId` to select a configured Slack account and `teamId` for an explicit workspace. The current workspace is inherited only for the same originating account; detached Enterprise operations require `teamId`. Opening is controlled by the `messages` action gate. It does not change DM/read policy, grant history access, or send a message by itself.
