---
summary: "X / Twitter mentions, allowlisted public replies, thread context, and event modes"
read_when:
  - Connecting an X bot account to an OpenClaw agent
  - Managing who can trigger public replies on X
  - Troubleshooting X activity streaming or mention polling
title: "X / Twitter"
---

The X plugin turns mentions of your bot account into agent conversations and
posts the agent's answer as a public reply. Only allowlisted authors can trigger
a reply by default. Unknown authors are silently dropped, with no pairing
prompt, unless you enable [guest mode](#guest-mode).

Each X conversation is a group thread identified by its `conversation_id`. The
agent receives the mention with available ancestors, conversation posts, and
quoted posts. Replies can include native images, GIFs, and MP4 videos. DMs,
original posts, likes, and follows are not supported.

## Setup

From the root of an OpenClaw checkout that includes `extensions/x`, install the bundled X plugin by ID:

```bash
pnpm openclaw plugins install x
```

Use an X confidential OAuth2 application and authorize the bot account with
`tweet.read tweet.write users.read offline.access media.write`. Connections
authorized without `media.write` cannot upload attachments. Keep the client ID,
client secret, and user-context refresh token. An optional app-only bearer token
enables the Activity API.

The plugin saves rotated refresh tokens in plugin state (`x.oauth`); changing
the configured refresh token starts over from the new value. This state is not
encrypted at rest, so protect the Gateway state directory and its backups as
credentials.

Set the bot's numeric user ID and username, then add at least one maintainer's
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
      groupPolicy: "allowlist",
      dmPolicy: "disabled",
      events: { mode: "auto", pollSeconds: 60 },
      threadContext: { maxPosts: 50 },
      costLimits: { dailyUsd: 100, monthlyUsd: 1000, cycleStartDay: 1 },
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

For multiple bots, put account-specific values under
`channels.x.accounts.<accountId>`. Root fields are shared defaults; the default
account ID is `default`.

## Requester identity and credit

An allowlist entry admits work; it does not identify a Gateway person. To
attribute a sender's turns to their profile, an administrator
[links the channel sender](/concepts/user-model#channel-identity-links) with
`users.linkChannelIdentity`, using `channelId: "x"`, the configured account ID,
and the sender's numeric X user ID. Handles and display names are not identity
evidence.

Linked turns carry the requester profile. New visible work sessions default to
that requester, and their work is eligible for the profile's verified GitHub
credit preference. Linking does not change past sessions, sharing, or operator
roles.

## Public work sessions

Set `channels.x.accounts.<accountId>.autoPublishWorkSessions: true` (or the
root default `channels.x.autoPublishWorkSessions`) to publish new visible work
sessions spawned directly by maintainer mentions. It is **off by default**.
Anonymous readers can then read that session at its `/chat` link. Enable it only
for an agent whose work is meant to be public.

Publication requires an app-only `bearerToken`. Every post in the thread context
must be verified as public through an app-only lookup; protected, withheld,
edited, unavailable, or unverifiable posts block publication, as does an
exhausted X API budget. Guest mentions, forks, private, draft, incognito, and
existing sessions are never published automatically. Changing the account
configuration or allowlist cancels pending publication. Automatic publication
needs the live in-process Gateway. Links to unpublished
sessions are labeled as requiring sign-in.

Manual publication uses the normal sharing controls. No X identity becomes a
Team profile or administrator.

## Work sessions and replies

Visible work sessions started by X mentions, and their visible descendants,
record the origin post URL, author handle, and sender tier. Their instructions
require your approval before replying on X.

When the session reaches a finding, fix, PR, or "can't reproduce" result, it
drafts a reply of at most 280 characters and asks whether to post it. Tell it
explicitly to post; it then uses the `message` tool with `action: "send"`,
`channel: "x"`, the origin post URL as `target`, the recorded `accountId`, and
the reply as `message`. Work sessions can only reply to their origin post or
another bot mention in the same conversation. Approval is enforced by the
session's instructions, not by a check at send time.

Maintainer turns in the original conversation include references (session key
and origin URL) to recent visible work sessions from that conversation. A
reference is not an access grant. The agent continues work only through
authorized session tools and must not claim to resume work it cannot reach.
Guest turns never receive these references.

## Reply outcomes and failures

The agent starts each reply with `[[x_success]]` or `[[x_failure]]`; the tag is
removed before posting. Only `[[x_success]]` replies are posted. Failure-tagged
replies, untagged replies, and host error replies are withheld; `NO_REPLY` and
empty replies are dropped. The same rule applies to replies from queued
mentions and helpers, which are also withheld if the author's access tier
changed; those are logged with `delivery=routed` and never send a failure-route
notice. Queue acknowledgments and steering refusal notices are posted without
a tag.

Without a failure route, withheld replies are logged as
`reply withheld post=<id> reason=<failure|error|unclassified> route=none`. With
`failureRoute`, OpenClaw sends a text-only notice to another channel with the
post URL, the author's handle, and a redacted summary of at most 500
characters. A failed notice is logged and never falls back to X.

```json5
{
  channels: {
    x: {
      failureRoute: { channel: "discord", to: "channel:<channelId>" },
    },
  },
}
```

Set `failureRoute.accountId` to choose an account on the route channel. The
route cannot target `x`. For message-tool posts from work sessions, a
`[[x_success]]` tag is removed and a draft tagged `[[x_failure]]` is refused.

## Native proof attachments

Use the `message` tool with `action: "send"`, `channel: "x"`, the reply text,
the target post URL, and `media` set to a local file or HTTPS URL. Work-session
approval and origin rules still apply; guest replies are text-only.

The plugin accepts up to four JPEG, PNG, or WebP images (5 MiB each), or one GIF
(15 MiB) or MP4 video (100 MiB); videos and GIFs cannot be mixed with other
attachments. Use H.264 video and AAC-LC audio; see
[X media requirements](https://docs.x.com/x-api/media/quickstart/best-practices).

Local files follow the host's media roots and file-reader policy. Attachments go
on the first post of a reply chain. A failed upload never falls back to a
text-only post. A 403 on upload usually means the bot's OAuth grant lacks
`media.write`; an app-only bearer token is not enough.

## Manage the allowlist

Open **X replies** in the Control UI as an administrator. The page shows config
`allowFrom` entries, users added on the page, and GitHub-derived users when
[GitHub verification](/channels/x#verify-github-collaborators) is configured.
Add a username to resolve it to a numeric X user ID (a paid lookup). Remove
page-added entries on the page; config and **From GitHub** entries are
read-only. Removing an entry does not revoke access granted by another source.

The page also shows estimated X API spend for today and the billing cycle;
select **Refresh** to update it. The same snapshot is in `x.allowlist.list`.
The page needs the Control UI over HTTPS or trusted loopback; see
[Custom plugin UI](/plugins/feature-plugins#enable-custom-plugin-ui).

The Gateway methods `x.allowlist.list`, `x.allowlist.add`, and
`x.allowlist.remove` require `operator.admin`. `allowFrom` takes numeric IDs,
either `987654321` or `x:987654321`, not handles.

`guests.enabled` controls admission outside the allowlist; `groupPolicy: "open"`
cannot bypass it. `groupPolicy: "disabled"` turns off all inbound turns.
`dmPolicy` accepts only `disabled`.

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

Accounts inherit these fields from `channels.x` and can override each one.
`repo` uses `owner/name` format. `minPermission` accepts `push` (write, maintain,
or admin), `maintain` (maintain or admin), or `admin`. `refreshMinutes` defaults
to 60, minimum 15.

`token` is required; `tools.github` is not used. It must list all repository
collaborators with their permissions and read public profiles and social
accounts. For a fine-grained token, grant that repository **Metadata: read**;
your organization may also require approval or SSO authorization. A token that
cannot list collaborators produces a sync error.

The plugin syncs on startup and every `refreshMinutes`. It reads each eligible
collaborator's `twitter_username` and Twitter/X social-account links (bare
handles, `@handles`, or profile URLs) and resolves handles to numeric X IDs at
**$0.01** per user, cached for unchanged handles. Unresolvable handles are
skipped and shown in status; to retry one, change or re-add the declaration.

A successful sync replaces the derived set, so lost permission or a removed
declaration drops that entry. A failed sync keeps the last good set and marks
it stale.

Channel status includes `verifiedFromGitHub` with `repo`, `entries`,
`unresolvedHandles`, `lastSyncAt`, and `stale`. **X replies → From GitHub**
shows each handle's GitHub login, permission, and last sync.

### Trust model

The collaborator already has write access and declares the X handle, so the
residual risk is someone declaring a handle they do not own. Administrators can
check the source GitHub login for every derived entry. The host authorizes only
the resolved numeric X ID, never a handle from a post or the model. The sender
line records the source, for example:

```text
This is from a verified user: @example (Example), X user id 123, GitHub @example-dev with write access to openclaw/openclaw.
```

### Enable yourself

1. Sign in to the GitHub account that has the required repository permission.
2. Open **Settings → Public profile**.
3. Add your X handle to the **Twitter username** field, or add your
   `https://x.com/your_handle` profile URL under **Social accounts**.
4. Save your profile and wait for the next sync (60 minutes by default).
5. Mention the X bot from that X account. An administrator can confirm your
   mapping in **X replies → From GitHub**.

Repository access alone does not map you to an X account. You can also ask an
administrator to add you manually. To remove the mapping, remove the
declaration or the repository permission.

## Guest mode

Guest mode lets people outside the maintainer allowlist ask repository questions.
It is off by default. After configuring the front-door agent below, use the
**Guest mode** switch on **X replies**, or run:

```bash
openclaw config set channels.x.guests.enabled true
openclaw config set channels.x.guests.enabled false
```

Changes apply without a Gateway restart. The switch (`x.guests.set`,
administrator-only) writes the account override for an explicitly configured
account, otherwise `channels.x.guests.enabled`. Other guest settings inherit
from the channel root.

Guests get the `read`, `ls`, `sessions_spawn`, `sessions_yield`, and
`subagents` tools, further limited by the agent's policy. They can start hidden
helpers of the same agent with the same restrictions, but not visible work
sessions. Guests cannot edit files, run commands, use the web, use memory, send
messages, or inspect other sessions. `guests.tools.allow` narrows the five
tools (an empty array disables all); `guests.tools.deny` wins. Neither can add
tools.

Each guest mention gets its own session with the quoted thread context; it does
not share a maintainer's history, permissions, root directory, or skills. Guest
replies may cite documentation URLs but never get a work-session link.
Supplemental thread posts must be explicitly public, which excludes protected
accounts the bot follows.

### Repository containment

Tool names alone do not confine filesystem reads. Point the X front-door agent's
`cwd` and `workspace` at the repository clone, enable the workspace-only file
guard, and disable skills and sandbox mode (both can expose files outside the
clone):

```json5 validate=false
{
  workspace: "/srv/openclaw",
  cwd: "/srv/openclaw",
  skills: [],
  sandbox: { mode: "off" },
  tools: { fs: { workspaceOnly: true } },
}
```

The effective setting is `agents.entries.<agentId>.tools.fs.workspaceOnly`,
falling back to `tools.fs.workspaceOnly`. If it is not true, skills are enabled,
or sandbox mode is active, guests are refused and channel status reports
`guestModeBlockedReason`; maintainers are unaffected.

Guest mode also needs a queue mode that cannot steer or interrupt a turn:

```json5
{
  messages: { queue: { byChannel: { x: "followup" } } },
}
```

`collect` also works. Without a channel override, `messages.queue.mode` must be
`followup` or `collect`; the default `steer` and `interrupt` block guests. The
**X replies** page shows this requirement.

Reads outside the session root fail with `Path escapes sandbox root`. Do not
grant guest sessions full permission, a wider root, or extra skills through
operator controls; use maintainer work sessions for that.

### Limits and identity

Each guest author gets **5 mentions per UTC day** per bot account
(`guests.maxMentionsPerAuthorPerDay`, 0 to 1000; 0 admits no guests).
Over-limit mentions are dropped silently. Guest thread context defaults to
**10 posts** (`guests.threadContextMaxPosts`). The UI and channel status show
`guests.enabled`, `admittedToday`, and `rateLimitedToday`; failed turns still
count.

Guest turns cost the same X API and model usage as other turns; a reply with a
citation URL uses X's higher URL price. The mention quota is not a dollar budget.

**Security:** the tier comes only from X's numeric `author_id` checked against
the configured, administrator-added, and GitHub-derived allowlist. Handles,
display names, post text, and model output never grant maintainer access. Each
turn starts with a host-generated sender line; thread posts below it are quoted
data. A maintainer removed from the allowlist becomes a guest when guest mode
is on.

## Event modes

| Mode     | Behavior                                                                                                                  |
| -------- | ------------------------------------------------------------------------------------------------------------------------- |
| `auto`   | Uses the Activity API when a bearer token is configured and subscriptions succeed; otherwise polls mentions.              |
| `stream` | Requests Activity API streaming with the app-only bearer token; falls back to polling when no bearer token is configured. |
| `poll`   | Polls the mentions endpoint using the user-context token.                                                                 |

The default is `auto`. Streaming uses the app-only `bearerToken` for
[X's Activity Stream API](https://docs.x.com/x-api/activity/activity-stream) and
creates `post.mention.create` and `post.reply.create` subscriptions with the
bot's user token, which needs `tweet.read`. Per
[X's event contract](https://docs.x.com/x-api/activity/introduction#post-events),
streams miss implicit reply mentions, replies to replies, and protected-account
posts, so the plugin also backfills mentions every `events.pollSeconds × 4`
(minimum 60 seconds, default 240 seconds). Every delivered `post.*` event counts
toward the budget. Dropped streams reconnect with backoff up to 60 seconds.
Connection timing logs report elapsed milliseconds for `backoff`,
`budget-preflight`, `budget-check`, `response-headers`, and `first-byte`.

After three consecutive unparseable events, channel status shows a warning with
the event type and keys, cleared by the next valid event.

In `auto` mode, subscription failures switch to polling. In `stream` mode, a
subscription `403` switches to polling and other setup errors stop the event
source. A stream `401` or `403` switches either mode to polling. The channel
status `message` names the endpoint, HTTP status, and X error, for example:

```text
X API /2/activity/subscriptions failed (HTTP 400): OauthAccessTokenRequired: OAuth user access token is required for this event type; polling
```

Polling defaults to 60 seconds; `events.pollSeconds` cannot be less than 15.
Each request fetches 10 mentions and pages through any backlog. Completed post
IDs are kept for up to 30 days (2,000 per account) to prevent duplicate turns
after reconnects and restarts.

## Thread context and replies

The agent sees thread posts oldest first as `@handle (time): text`, with the
mention marked: reply ancestors, the recent conversation, and quoted posts.
`threadContext.maxPosts` defaults to 50; at the limit the root and newest posts
are kept. Search covers the last seven days, and deleted posts are omitted. If
the budget runs out, the context is marked "thread context truncated by
budget."

Replies are split into a chain of posts of at most 280 weighted characters;
each URL counts as 23. The last post gets `replySignature` (default
`🤖 automated reply`; empty disables it).

When a maintainer turn starts a visible work session, the reply includes the
session URL. Links to unpublished sessions are labeled "Work session (sign-in
required)." Either way the reply uses X's URL price.

For direct replies through the message tool or CLI, target the post ID with an
`x:` prefix or its full X status URL:

```bash
openclaw message send --channel x --target x:1234567890123456789 --message "Reply text"
```

The target's author must have mentioned or quoted the bot account. Original
posts are not supported.

<a id="costs" />

## Costs and limits

The plugin defaults to **$100 per UTC day** and **$1,000 per billing cycle** for
each account. These limits cover X API calls only, not model tokens. Set
`costLimits.cycleStartDay` to the UTC day your X billing cycle starts, from 1 to
28; for example, `20` runs from the 20th at 00:00 UTC to the next month's 20th.
Accounts inherit these fields from `channels.x` and can override each one.

Both limits accept nonnegative dollar amounts; `0` blocks paid requests. There
is no unlimited setting. X's own per-cycle cap still applies.

Estimates use X's [published pay-per-use rates](https://docs.x.com/x-api/getting-started/pricing),
verified October 4, 2026:

| Operation                                                   | Estimated X API price                              |
| ----------------------------------------------------------- | -------------------------------------------------- |
| Post read                                                   | $0.005 per returned post, including expanded posts |
| User read                                                   | $0.01 per returned user, including expanded users  |
| Activity `post.*` event                                     | $0.005 per delivered event                         |
| Reply without a URL                                         | $0.015 per reply post                              |
| Reply containing a URL                                      | $0.20 per reply post                               |
| Empty resource response                                     | $0                                                 |
| Subscription management, token refresh, resource-free lists | $0                                                 |

Thread context, multi-post replies, and allowlist handle lookups all add cost.
Estimates are conservative: requests with an uncertain outcome count in full,
repeated reads count again, and expanded users and every delivered Activity
event (including `post.delete`) count. The estimate can exceed X's invoice.

Streaming stops when less than **$0.50** remains in either budget and switches
to polling until the budget resets. Events X already delivered can still push
spend slightly over the limit. When no paid poll fits, ingress pauses without
losing its place and resumes after reset. Channel status reports spend, limits,
cycle start, and resume time, for example
`X API daily budget of $100 reached; resumes at 2026-10-06T00:00Z`. A reply that
does not fit the budget fails with a non-retryable error; each post in a chain
is charged.

When an Activity event lacks mention details, the plugin pays to look up the
post (or the $0.01 user) to confirm it targets this bot before any agent turn.
Configured usernames alone cannot authorize a reply.

## Configuration reference

These fields work at `channels.x` and on individual account entries unless noted.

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
| `autoPublishWorkSessions`           | `false`                 | Publish fresh visible work sessions for verified-public maintainer mentions.      |
| `events.mode`                       | `auto`                  | `auto`, `stream`, or `poll`.                                                      |
| `events.pollSeconds`                | `60`                    | Mentions polling interval, minimum 15 seconds.                                    |
| `allowFrom`                         | `[]`                    | Numeric author IDs, optionally prefixed with `x:`.                                |
| `verifiedFromGitHub.repo`           | Unset (off)             | Repository whose collaborators can become verified, in `owner/name` form.         |
| `verifiedFromGitHub.minPermission`  | `push`                  | Minimum repository permission: `push`, `maintain`, or `admin`.                    |
| `verifiedFromGitHub.refreshMinutes` | `60`                    | Sync interval in minutes, minimum 15.                                             |
| `verifiedFromGitHub.token`          | Unset                   | GitHub read credential; supports SecretRef.                                       |
| `groupPolicy`                       | `allowlist`             | `allowlist`, `open`, or `disabled`.                                               |
| `dmPolicy`                          | `disabled`              | Only `disabled` is accepted.                                                      |
| `threadContext.maxPosts`            | `50`                    | Maximum posts included in agent thread context, from 2 to 100.                    |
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

**No reply:** check the account's status, numeric bot ID, and effective
allowlist. The dropped-mention counter and last dropped author explain
intentional silence. An empty allowlist blocks all authors by default.

**GitHub verification is stale:** inspect `verifiedFromGitHub` in channel status
and **X replies → From GitHub** for the last successful sync and error. Confirm
the token can list collaborators, its repository access is approved, and the
X API budget permits new handle lookups. The last good set remains active until
a successful sync. For an unresolved handle, check the collaborator's public
GitHub profile and that the X account exists.

**Streaming falls back:** check the status message for the Activity endpoint,
HTTP status, and X error. Verify the app bearer and the bot's OAuth2 grant,
including `tweet.read`. Without an app bearer, `auto` and `stream` poll.
Streaming also pauses when less than $0.50 remains in either budget.

**Budget paused:** check `spend` in channel status or the **X replies** page.
The status message gives the affected limit and reset time. Align
`costLimits.cycleStartDay` with your X billing cycle and increase the applicable
limit if needed. Changing limits does not erase recorded spend.

**Token refresh fails:** check the client ID, client secret, refresh token, and
granted OAuth2 scopes. Status reports refresh state without exposing secrets.

**Reply rejected:** confirm the source author mentioned or quoted the app
account and the app has `tweet.write`. OpenClaw does not resend a reply whose
outcome is uncertain; check X before retrying an uncertain or partially sent
reply chain.

## Related

- [Channel routing](/channels/channel-routing)
- [Configuration](/gateway/configuration)
- [Secrets](/gateway/secrets)
- [Manage plugins](/plugins/manage-plugins)
