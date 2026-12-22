---
summary: "X / Twitter mentions, allowlisted public replies, thread context, and event modes"
read_when:
  - Connecting an X bot account to an OpenClaw agent
  - Managing who can trigger public replies on X
  - Troubleshooting X activity streaming or mention polling
title: "X / Twitter"
---

The X plugin turns mentions of your bot account into agent conversations and
posts the answer as a public reply. Only allowlisted authors can trigger a reply
by default. Other authors are silently dropped, with no pairing prompt, unless
you enable [guest mode](#guest-mode).

Each X conversation is a group thread identified by its `conversation_id`. DMs,
original posts, likes, and follows are not supported.

## Setup

From the root of an OpenClaw checkout that includes `extensions/x`, install the
bundled X plugin by ID:

```bash
pnpm openclaw plugins install x
```

Create an X confidential OAuth2 application and authorize the bot account with
`tweet.read tweet.write users.read offline.access media.write`. Without
`media.write`, attachments cannot be uploaded. Keep the client ID, client
secret, and user-context refresh token. An optional app-only bearer token
enables the Activity API.

Rotated refresh tokens are saved in plugin state (`x.oauth`), which is not
encrypted at rest. Protect the Gateway state directory and its backups as
credentials. Changing the configured refresh token starts over from the new
value.

Set the bot's numeric user ID and username, and add at least one maintainer's
numeric X user ID to `allowFrom`:

```json5
{
  channels: {
    x: {
      enabled: true,
      userId: "123456789",
      username: "example_bot",
      clientId: "example-x-client-id",
      clientSecret: { source: "env", provider: "default", id: "X_CLIENT_SECRET" },
      refreshToken: { source: "env", provider: "default", id: "X_REFRESH_TOKEN" },
      bearerToken: { source: "env", provider: "default", id: "X_BEARER_TOKEN" },
      allowFrom: ["987654321"],
    },
  },
  bindings: [{ agentId: "main", match: { channel: "x" } }],
}
```

Make the referenced environment variables available to the Gateway. Omit
`bearerToken` to poll without the Activity API. The secret fields also
accept plaintext or other [SecretRef inputs](/gateway/secrets).

Run `openclaw config validate` and `openclaw channels status`, then mention the
bot from an allowlisted account. [Channel bindings](/channels/channel-routing)
choose the agent and session.

For multiple bots, put account values under `channels.x.accounts.<accountId>`.
Root fields are shared defaults; the default account ID is `default`.

## Requester identity and credit

An allowlist entry does not identify a Gateway person. To attribute a sender's
turns to their profile, an administrator
[links the channel sender](/concepts/user-model#channel-identity-links) with
`users.linkChannelIdentity`, using `channelId: "x"`, the configured account ID,
and the sender's numeric X user ID.

New visible work sessions then default to that requester and are eligible for
the profile's verified GitHub credit preference. Linking does not change past
sessions, sharing, or operator roles.

## Public work sessions

Set `autoPublishWorkSessions: true` on `channels.x` or
`channels.x.accounts.<accountId>` to publish new visible work sessions spawned
directly by maintainer mentions. It is **off by default**. Anonymous readers can
then read the session at its `/chat` link, so enable it only for an agent whose
work is meant to be public.

Publication requires an app-only `bearerToken` to verify that every post in the
thread context is public. Protected, withheld, edited, unavailable, or
unverifiable posts block it, as does an exhausted X API budget or a change to
the account configuration or allowlist while publication is pending. Guest
mentions and forked, private, draft, incognito, and existing sessions are never
published automatically. You can still publish with the normal sharing controls.

## Work sessions and replies

Visible work sessions started by X mentions, and their visible descendants, are
instructed to ask for your approval before replying on X. The session's
instructions enforce this, not a check at send time.

When the session reaches a finding, fix, PR, or "can't reproduce" result, it
drafts a reply of at most 280 characters. Tell it explicitly to post. It can
reply only to its origin post or another bot mention in the same conversation.

Later maintainer mentions in the same conversation can refer to its recent
visible work sessions. Guest turns never see them.

## Reply outcomes and failures

The agent starts each reply with `[[x_success]]` or `[[x_failure]]`; the tag is
removed before posting. Only `[[x_success]]` replies are posted. Failure-tagged,
untagged, and host error replies are withheld; `NO_REPLY` and empty replies are
dropped. Queued and helper replies are also withheld if the author's access tier
changed; these are logged with `delivery=routed` and never send a notice. Queue
acknowledgments and steering refusal notices post without a tag. A message-tool
draft tagged `[[x_failure]]` is refused.

Withheld replies are logged as
`reply withheld post=<id> reason=<failure|error|unclassified> route=none`. Set
`failureRoute` to also send a text-only notice to another channel with the post
URL, the author's handle, and a redacted summary of at most 500 characters:

```json5
{
  channels: {
    x: {
      failureRoute: { channel: "discord", to: "channel:<channelId>" },
    },
  },
}
```

`failureRoute.accountId` selects an account on that channel. The route cannot
target `x`. A failed notice is logged and never falls back to X.

## Native proof attachments

Use the `message` tool with `action: "send"`, `channel: "x"`, the reply text,
the target post URL, and `media` set to a local file or HTTPS URL. Work-session
approval and origin rules still apply; guest replies are text-only.

Attach up to four JPEG, PNG, or WebP images (5 MiB each), or one GIF (15 MiB) or
MP4 video (100 MiB). Use H.264 video and AAC-LC audio; see
[X media requirements](https://docs.x.com/x-api/media/quickstart/best-practices).

Local files follow the host's media roots and file-reader policy. Attachments go
on the first post of a reply chain. A failed upload never falls back to a
text-only post. A 403 on upload usually means the bot's OAuth grant lacks
`media.write`.

## Manage the allowlist

Open **X replies** in the Control UI as an administrator. The page lists config
`allowFrom` entries, users added on the page, and
[GitHub-derived users](/channels/x#verify-github-collaborators). Add a username
to resolve it to a numeric X user ID (a paid lookup). Only page-added entries can
be removed there, and removing one does not revoke access granted by another
source.

The page also shows estimated X API spend for today and the billing cycle. It
needs the Control UI over HTTPS or trusted loopback; see
[Custom plugin UI](/plugins/feature-plugins#enable-custom-plugin-ui).

The Gateway methods `x.allowlist.list` (which includes the spend snapshot),
`x.allowlist.add`, and `x.allowlist.remove` require `operator.admin`.

`groupPolicy: "open"` does not admit authors outside the allowlist; only
`guests.enabled` does. `groupPolicy: "disabled"` turns off all inbound turns.

## Verify GitHub collaborators

Set `verifiedFromGitHub.repo` to grant the maintainer tier to people with write
access to a GitHub repository who declare an X account on their GitHub profile.
This is **off by default**.

```json5
{
  channels: {
    x: {
      verifiedFromGitHub: {
        repo: "openclaw/openclaw",
        minPermission: "push",
        refreshMinutes: 60,
        token: { source: "env", provider: "default", id: "X_GITHUB_TOKEN" },
      },
    },
  },
}
```

`token` is required; `tools.github` is not used. It must be able to list all
repository collaborators with their permissions and read public profiles and
social accounts. For a fine-grained token, grant that repository
**Metadata: read**; your organization may also require approval or SSO
authorization.

The plugin syncs on startup and every `refreshMinutes`. It resolves handles from
each collaborator's `twitter_username` and Twitter/X social links at **$0.01**
per user, cached while the handle is unchanged. To retry an unresolvable handle,
change or re-add the declaration. Losing the permission or removing the
declaration drops the entry at the next successful sync. A failed sync keeps the
last good set and marks it stale.

**X replies → From GitHub** shows each handle's GitHub login, permission, and last
sync. Channel status reports the same source as `verifiedFromGitHub`, with
`unresolvedHandles`, `lastSyncAt`, and `stale`.

### Trust model

A collaborator can declare an X handle they do not own. Administrators can check
the source GitHub login of every entry on **X replies**. Access is granted only
to the resolved numeric X ID.

### Enable yourself

1. Sign in to the GitHub account that has the required repository permission.
2. Open **Settings → Public profile**.
3. Add your X handle to the **Twitter username** field, or add your
   `https://x.com/your_handle` profile URL under **Social accounts**.
4. Save your profile and wait for the next sync (60 minutes by default).
5. Mention the X bot from that X account. An administrator can confirm your
   mapping in **X replies → From GitHub** or add you manually.

## Guest mode

Guest mode lets people outside the allowlist ask repository questions. It is off
by default. First configure the agent as described in
[Repository containment](#repository-containment), then use the **Guest mode**
switch on **X replies** (`x.guests.set`, administrator-only) or run:

```bash
openclaw config set channels.x.guests.enabled true
```

Changes apply without a Gateway restart. The switch writes the account override
for an explicitly configured account, otherwise `channels.x.guests.enabled`.

Guests get the `read`, `ls`, `sessions_spawn`, `sessions_yield`, and
`subagents` tools, further limited by the agent's policy. They can start hidden
helpers with the same restrictions, but cannot start visible work sessions, edit
files, run commands, use the web or memory, send messages, or inspect other
sessions. `guests.tools.allow` and `guests.tools.deny` can narrow these tools but
never add any.

Each guest mention gets its own session and does not share a maintainer's
history, permissions, root directory, or skills. Guest replies may cite
documentation URLs but never get a work-session link. Guest thread context
includes only explicitly public posts.

### Repository containment

Tool names alone do not confine filesystem reads. Point the X agent's `cwd` and
`workspace` at the repository clone, enable the workspace-only file guard, and
disable skills and sandbox mode (both can expose files outside the clone):

```json5 validate=false
{
  workspace: "/srv/openclaw",
  cwd: "/srv/openclaw",
  skills: [],
  sandbox: { mode: "off" },
  tools: { fs: { workspaceOnly: true } },
}
```

Guest mode also needs a queue mode that cannot steer or interrupt a turn. Use
`followup` or `collect`, for X or in `messages.queue.mode`:

```json5
{
  messages: { queue: { byChannel: { x: "followup" } } },
}
```

The effective file guard is `agents.entries.<agentId>.tools.fs.workspaceOnly`,
falling back to `tools.fs.workspaceOnly`. If it is not true, skills are enabled,
or sandbox mode is active, guests are refused and channel status reports
`guestModeBlockedReason`; maintainers are unaffected. The default `steer` queue
mode and `interrupt` also block guests.

Reads outside the session root fail with `Path escapes sandbox root`. Do not
grant guest sessions full permission, a wider root, or extra skills; use
maintainer work sessions for that.

### Limits and identity

Each guest author gets **5 mentions per UTC day** per bot account
(`guests.maxMentionsPerAuthorPerDay`; `0` admits no guests). Over-limit mentions
are dropped silently and failed turns still count. The UI and channel status show
`guests.enabled`, `admittedToday`, and `rateLimitedToday`. This quota is not a
dollar budget: guest turns cost the same X API and model usage as other turns.

**Security:** the tier comes only from X's numeric `author_id` checked against
the allowlist sources. Handles, display names, post text, and model output never
grant maintainer access. A maintainer removed from the allowlist becomes a guest
when guest mode is on.

## Event modes

| Mode             | Behavior                                                                              |
| ---------------- | ------------------------------------------------------------------------------------- |
| `auto` (default) | Streams when a bearer token is configured and subscriptions succeed; otherwise polls. |
| `stream`         | Streams with the app-only bearer token; polls when none is configured.                |
| `poll`           | Polls the mentions endpoint with the user-context token.                              |

Streaming uses [X's Activity Stream API](https://docs.x.com/x-api/activity/activity-stream)
and needs the bot's `tweet.read` scope.
[X streams omit](https://docs.x.com/x-api/activity/introduction#post-events)
implicit reply mentions, replies to replies, and protected-account posts, so the
plugin also polls every `events.pollSeconds × 4` (minimum 60
seconds, default 240 seconds). Every delivered `post.*` event counts toward the
budget.

In `auto` mode, subscription failures switch to polling. In `stream` mode, a
subscription `403` switches to polling and other setup errors stop the event
source. A stream `401` or `403` switches either mode to polling. The channel
status `message` names the endpoint, HTTP status, and X error.

Completed post IDs are kept for up to 30 days (2,000 per account) to prevent
duplicate turns.

## Thread context and replies

Search covers the last seven days. OpenClaw can fetch older thread roots,
reply ancestors, and quoted posts by ID. The agent sees posts oldest first,
with the mention marked and deleted posts omitted. At `threadContext.maxPosts`,
OpenClaw keeps the root and newest posts. Exceeding the budget adds
"thread context truncated by budget."

Replies are split into a chain of posts of at most 280 weighted characters;
each URL counts as 23. The last post gets `replySignature`.

When a maintainer turn starts a visible work session, the reply includes the
session URL, labeled "Work session (sign-in required)" when unpublished. This
uses X's higher URL price.

For direct replies through the message tool or CLI, target the post ID with an
`x:` prefix or its full X status URL:

```bash
openclaw message send --channel x --target x:1234567890123456789 --message "Reply text"
```

The target's author must have mentioned or quoted the bot account.

<a id="costs" />

## Costs and limits

Each account defaults to **$100 per UTC day** and **$1,000 per billing cycle**.
These limits cover X API calls only, not model tokens. Set
`costLimits.cycleStartDay` to the UTC day your X billing cycle starts. There is
no unlimited setting, and X's own per-cycle cap still applies.

Estimates use X's [published pay-per-use rates](https://docs.x.com/x-api/getting-started/pricing),
verified October 4, 2026:

| Operation                                                                   | Estimated X API price                              |
| --------------------------------------------------------------------------- | -------------------------------------------------- |
| Post read                                                                   | $0.005 per returned post, including expanded posts |
| User read                                                                   | $0.01 per returned user, including expanded users  |
| Activity `post.*` event                                                     | $0.005 per delivered event                         |
| Reply without a URL                                                         | $0.015 per reply post                              |
| Reply containing a URL                                                      | $0.20 per reply post                               |
| Empty response, subscription management, token refresh, resource-free lists | $0                                                 |

Each post in a reply chain is charged. Requests with an uncertain outcome count
in full and repeated reads count again, so the estimate can exceed X's invoice.

Streaming switches to polling when less than **$0.50** remains in either budget,
until the budget resets. Events X already delivered can push spend slightly over
the limit. When no paid poll fits, mentions wait and resume after reset. Channel
status reports spend, limits, cycle start, and resume time, for example
`X API daily budget of $100 reached; resumes at 2026-10-06T00:00Z`. A reply that
does not fit the budget fails with a non-retryable error.

## Configuration reference

These fields work at `channels.x` and on individual account entries unless noted.
Accounts inherit root fields and can override each one.

| Field                               | Default                 | Purpose                                                                           |
| ----------------------------------- | ----------------------- | --------------------------------------------------------------------------------- |
| `enabled`                           | `true`                  | Enables the channel or account.                                                   |
| `name`                              | Unset                   | Optional account display name.                                                    |
| `userId`                            | Required                | Numeric user ID of the bot account.                                               |
| `username`                          | Required                | Bot username without `@`.                                                         |
| `clientId`                          | Required                | OAuth2 confidential application client ID.                                        |
| `clientSecret`                      | Required                | Application secret; supports SecretRef.                                           |
| `refreshToken`                      | Required                | Bot's user-context OAuth2 refresh token; supports SecretRef.                      |
| `bearerToken`                       | Unset                   | App-only bearer for Activity and public-context verification; supports SecretRef. |
| `autoPublishWorkSessions`           | `false`                 | Publish new visible work sessions for verified-public maintainer mentions.        |
| `events.mode`                       | `auto`                  | `auto`, `stream`, or `poll`.                                                      |
| `events.pollSeconds`                | `60`                    | Mentions polling interval, minimum 15 seconds.                                    |
| `allowFrom`                         | `[]`                    | Numeric author IDs, optionally prefixed with `x:`. Handles are not accepted.      |
| `verifiedFromGitHub.repo`           | Unset (off)             | Repository in `owner/name` form.                                                  |
| `verifiedFromGitHub.minPermission`  | `push`                  | Lowest accepted permission: `push`, `maintain`, or `admin`.                       |
| `verifiedFromGitHub.refreshMinutes` | `60`                    | Sync interval in minutes, minimum 15.                                             |
| `verifiedFromGitHub.token`          | Unset                   | GitHub read credential; supports SecretRef.                                       |
| `groupPolicy`                       | `allowlist`             | `allowlist`, `open`, or `disabled`.                                               |
| `dmPolicy`                          | `disabled`              | Only `disabled` is accepted.                                                      |
| `threadContext.maxPosts`            | `50`                    | Maximum posts in agent thread context, from 2 to 100.                             |
| `guests.enabled`                    | `false`                 | Enables repository-only answers for non-allowlisted authors.                      |
| `guests.maxMentionsPerAuthorPerDay` | `5`                     | Per-author, per-account UTC-day limit, from 0 to 1000.                            |
| `guests.threadContextMaxPosts`      | `10`                    | Guest thread context cap, from 2 to 100 posts.                                    |
| `guests.tools.allow`                | Host-supported defaults | Narrows the default guest tools; an empty array disables all tools.               |
| `guests.tools.deny`                 | `[]`                    | Further denies guest tools; deny wins.                                            |
| `costLimits.dailyUsd`               | `100`                   | Maximum estimated X API spend per UTC day; `0` blocks paid calls.                 |
| `costLimits.monthlyUsd`             | `1000`                  | Maximum estimated X API spend per billing cycle; `0` blocks paid calls.           |
| `costLimits.cycleStartDay`          | `1`                     | UTC billing-cycle start day of the month, from 1 to 28.                           |
| `replySignature`                    | `🤖 automated reply`    | Added to the last reply chunk; up to 140 characters, empty disables it.           |
| `failureRoute`                      | Unset (discard)         | `{ channel, to, accountId? }` notice target for replies withheld from X.          |
| `accounts`                          | Unset                   | Named account overrides; channel root only.                                       |
| `defaultAccount`                    | `default`               | Account selected when none is specified; channel root only.                       |

## Troubleshooting

- **No reply:** check the account's status, numeric bot ID, and effective
  allowlist. Channel status shows a dropped-mention counter and the last dropped
  author.
- **GitHub verification is stale:** check the last successful sync and error in
  **X replies → From GitHub**. Confirm the token can list collaborators, its
  repository access is approved, and the X API budget permits handle lookups.
- **Streaming falls back:** check the status message, the app bearer token, and
  the bot's OAuth2 grant, including `tweet.read`.
- **Budget paused:** check `spend` in channel status. Align
  `costLimits.cycleStartDay` with your X billing cycle and raise the limit if
  needed. Changing limits does not erase recorded spend.
- **Token refresh fails:** check the client ID, client secret, refresh token, and
  granted OAuth2 scopes.
- **Reply rejected:** confirm the author mentioned or quoted the bot account and
  the app has `tweet.write`. OpenClaw does not resend a reply whose outcome is
  uncertain; check X before retrying.

## Related

- [Channel routing](/channels/channel-routing)
- [Configuration](/gateway/configuration)
- [Secrets](/gateway/secrets)
- [Manage plugins](/plugins/manage-plugins)
