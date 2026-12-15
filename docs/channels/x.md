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
a reply by default. Unknown authors are silently dropped unless you enable guest mode; they receive no
pairing prompt.

Each X conversation is a group thread identified by its `conversation_id`.
The agent receives the triggering mention together with available ancestors,
conversation posts, and quoted posts. The original mention remains the
user-visible message. A new X session takes its title from the first addressed request,
not the original post. Later mentions keep that title or any name you set.
Replies can include native images, GIFs, and MP4 videos.
DMs, original posts, likes, and follows are not supported.

## Setup

From the root of an OpenClaw checkout that includes `extensions/x`, install the bundled X plugin by ID:

```bash
pnpm openclaw plugins install x
```

Use an X confidential OAuth2 application and authorize the bot account with
`tweet.read tweet.write users.read offline.access media.write`. Existing text-only
connections must be reauthorized with `media.write` before uploading attachments. Keep its client ID, client
secret, and user-context refresh token. The plugin refreshes access tokens with
HTTP Basic client authentication. An optional, separate app-only bearer token
enables the Activity API.

X can rotate the refresh token when issuing an access token. The plugin saves
the latest token in private, worker-backed plugin state (`x.oauth`) so it
survives restarts. Changing the configured refresh-token seed starts a new
token lineage. This storage does not promise encryption at rest; protect the
Gateway's state directory and its backups as credentials.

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

Replace the example IDs and username. Make the referenced environment variables
available to the Gateway. Omit `bearerToken` to use polling without the Activity
API. All three secret fields also accept plaintext or supported
[SecretRef inputs](/gateway/secrets).

Run `openclaw config validate` and `openclaw channels status`. From an
allowlisted account, mention the bot in a post. A successful turn produces a
public reply beneath that post. Normal [channel bindings](/channels/channel-routing)
choose the agent and session; the plugin does not override session scope.

For multiple bots, put account-specific values under
`channels.x.accounts.<accountId>`. Root fields are shared defaults; the default
account ID is `default`.

## Requester identity and credit

X polling and Activity streams obtain immutable `author_id` values from the
authenticated X API. An allowlist entry admits work; it does not identify a
Gateway person. An administrator must [link the channel sender](/concepts/user-model#channel-identity-links)
to their existing profile with `users.linkChannelIdentity`, using `channelId: "x"`,
the exact configured account ID, and that immutable sender ID. Handles and
display names are not identity evidence.

After linking, subsequent turns carry the host-verified requester profile. New
visible work sessions default to that requester when the source has no different
human owner. Their contribution is eligible for the profile's existing verified
GitHub credit preference, including delegated work. Linking does not rewrite
historical creators, reassign existing sessions, change sharing, or grant an
operator role. Unlinked senders remain channel identities, not Gateway profiles.

## Public work sessions

Set `channels.x.accounts.<accountId>.autoPublishWorkSessions: true` (or the
shared root default `channels.x.autoPublishWorkSessions`) to publish fresh,
isolated visible work sessions spawned directly by admitted maintainer mentions.
Guest mentions remain limited to hidden helpers and cannot publish work sessions.
This is **off by default**. It exposes that child's conversation to anonymous readers
at the same `/chat` link; it does not change Team collaboration rights.
Only enable it for an agent whose work is intended to be public.

Publication requires a configured **app-only** `bearerToken`. Before admission,
the plugin looks up every post included in the supplied thread context using
application-only authentication and requires explicit `protected: false`
author metadata. Missing, edited, protected, withheld, or unavailable posts and
failed lookups deny automatic publication. A permalink or successful
user-context lookup is not proof of a public audience. Verification reads share
the account's X API budget; insufficient budget denies publication without
bypassing the cost limits.

The permission belongs only to that incoming invocation: it is not stored on
the X conversation, inherited by grandchildren, or accepted in model-authored
spawn arguments. Forks, private/draft sessions, incognito sessions, and existing
sessions cannot be automatically published. Changing the account configuration
or allowlist retires in-flight publication authority. The creation owner commits
the public grant with the child before its first turn, and the spawn receipt
reports `publicRead` only for the committed grant. Links without that receipt
are labeled as requiring sign-in. This lane requires the live in-process Gateway;
it does not downgrade to a transport that loses the invocation's authority.

Manual publication remains governed by the existing creator/administrator
sharing controls. No X identity is promoted to a Team profile or administrator.

### RoboClaw link previews

For a RoboClaw account, set `channels.x.accounts.<accountId>.roboClawWorkOrders: true`
alongside `autoPublishWorkSessions` to brand new public work-session links. This
setting does not publish sessions on its own or change existing shares. Leave it
off for the standard OpenClaw preview.

The public preview credits the triggering post's public `@handle` and shows the
last six digits of its ID as a short reference, not a unique or sequential ticket
number. Until revocation, the share stores the handle, post ID and up to 100
characters from the verified public mention. The excerpt replaces a missing or
generic title such as `Work session`. Missing or invalid attribution falls back
to the standard preview. The status reflects the
session or recorded pull request when the image was rendered. X may cache it;
open the session for current progress.

## Work sessions and replies

Visible work sessions started by verified X mentions retain the triggering post's
URL, author handle, and sender tier. The session's system instructions include
that origin and require manual approval before replying to X. This applies
whether or not automatic public sharing is enabled.

Visible descendants retain the same origin and approval instructions, including
when the work is delegated through a hidden helper. They cannot widen the X reply
target beyond the original conversation.

When the session has a finding, fix, PR, or a clear "can't reproduce" result, it
drafts a reply of at most 280 characters and asks whether to post it. Tell the
session explicitly to post the draft; after approval, the visible session uses
tool `message` with `action: "send"`,
`channel: "x"`, the origin post URL as `target`, the recorded `accountId`, and
the approved reply as `message`. Without an answer, it reminds you once in
its final summary. The send adapter restricts work sessions to their origin post
or another bot mention in the same X conversation. The host does not yet expose
user-turn provenance to this adapter, so the approval rule is enforced through
the session's instructions rather than a user-turn check at send time.

The X front-door agent continues to receive incoming mentions in the original
conversation session. Maintainer turns include bounded references to recent
visible work sessions previously started by that front door for the same X
account and conversation. References contain only a native session key and the
origin post URL, not work-session titles or transcripts. Deleted, archived,
incognito, draft, and inaccessible sessions are omitted. Guest turns never
receive these references.

Before starting new work, the agent should distinguish a continuation from an
unrelated task in the same thread. Continuations use available, authorized
session tools; a reference is not a message delivery or an access grant. If the
current tool policy does not provide a continuation tool, the agent must not
claim it resumed work or start a duplicate as a workaround. Normal failure
reporting applies. This context does not automatically route follow-ups, change
session visibility, or waive manual approval for X replies.

## Reply outcomes and failures

Model replies to mentions are posted only when the agent declares success.
The channel's delivery rules ask the agent to start each reply with
`[[x_success]]` or `[[x_failure]]`; the tag is removed before posting. Model replies
tagged `[[x_failure]]`, untagged model replies, and host error replies are withheld
from X. `NO_REPLY` and empty replies are dropped. If a model omits the tag on a
successful answer, that answer is withheld rather than posted.

Runtime queue acknowledgments and steering refusal notices are posted without a
model success tag. These notices report the actual admission decision; they do
not declare that the agent's work succeeded.

Replies delivered after a queued mention or helper completion use the same
success-tag requirement. They are withheld if the author's access tier has
changed. Withheld replies on these delivery paths are logged with
`delivery=routed`; they do not send a failure-route notice.

Without a failure route, withheld replies are discarded and logged as
`reply withheld post=<id> reason=<failure|error|unclassified> route=none`. With
`failureRoute`, OpenClaw sends a notice through the target channel's normal
outbound delivery: the mention's post URL, the author's handle, and a redacted
summary of at most 500 characters. The summary is text only. Mentions, attachment
directives, reply tags, Markdown images, and local file links in it are not acted on. Delivery is
best-effort; a failed notice is logged with its result and never falls back to X.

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
route cannot target `x`. Message-tool posts from work sessions stay manual: a
`[[x_success]]` tag is removed and a draft tagged `[[x_failure]]` is refused.

## Native proof attachments

Use the shared `message` tool with `action: "send"`, `channel: "x"`, the approved
reply text, the target post URL, and `media` set to an inspected local file or HTTPS
media URL. Native attachments are preferable to sign-in-only proof links when the
image or video helps explain the result. Work-session approval and origin restrictions
still apply; guest replies remain text-only.

The X plugin accepts up to four JPEG, PNG, or WebP images (5 MiB each), or one GIF
(15 MiB) or MP4 video (100 MiB). It does not mix videos/GIFs with other attachments.
The video cap bounds Gateway buffering; it is not X's account upload ceiling.
Use H.264 video and AAC-LC audio; X validates the remaining encoding and account
limits. See [X media requirements](https://docs.x.com/x-api/media/quickstart/best-practices).

Local files use the host's approved media roots and file-reader policy; remote
URLs use the shared guarded downloader. The plugin uploads in chunks and waits
for X processing before creating the reply. Attachments go on the first post if a
long caption is split into a thread. A failed upload never falls back to a text-only
post or a local-file link. A 403 on upload may require reconnecting the bot's OAuth
account with `media.write`; an app-only bearer token is not sufficient.

## Manage the allowlist

Open **X replies** in the Control UI as an administrator. The page shows the
effective union of config `allowFrom` entries, users added through the page, and
GitHub-derived users when [GitHub verification](/channels/x#verify-github-collaborators)
is configured.
Add a username to resolve it to a stable numeric X user ID. Stored entries retain
the resolved username, display name, adding operator, and timestamp. Remove a
stored entry from the page; config entries are read-only and must be removed
from config. The **From GitHub** section is also read-only and shows each X
handle, its source GitHub login, repository permission, and last sync time.
Removing a stored entry does not revoke access granted by another source.

The page also shows this account's estimated X API spend for today and the
current billing cycle against its limits. Select **Refresh** to update the
read-only totals. The same spend snapshot is included in `x.allowlist.list`.

A locally linked installation can use native UI by default once the plugin is
enabled. Open the Control UI served by the Gateway over HTTPS or trusted
loopback. An existing advanced native UI opt-out still applies to separately
installed plugins; see [Custom plugin UI](/plugins/feature-plugins#enable-custom-plugin-ui).

The Gateway methods `x.allowlist.list`, `x.allowlist.add`, and
`x.allowlist.remove` require `operator.admin`. Authorize senders by numeric ID,
either `987654321` or `x:987654321`; handles belong in the add-by-handle UI, not
in `allowFrom`.

`guests.enabled` controls admission outside the maintainer allowlist. The legacy
`groupPolicy: "open"` setting is unnecessary and cannot bypass the guest switch.
`groupPolicy: "disabled"` turns off all inbound turns. `dmPolicy` accepts only
`disabled`.

## Verify GitHub collaborators

Set `verifiedFromGitHub.repo` to grant the verified maintainer tier to people
with write access to a GitHub repository who declare an X account on their
GitHub profile. This is **off by default**. Derived numeric X user IDs join
config `allowFrom` and administrator-managed entries; they receive the same
maintainer sessions, tools, and reply behavior.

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

These settings inherit from `channels.x` into each account, with per-field
account overrides. `repo` uses `owner/name` format. `minPermission` accepts
`push` (write, maintain, or admin), `maintain` (maintain or admin), or `admin`.
The refresh interval defaults to 60 minutes and cannot be shorter than 15.

The X plugin uses its configured GitHub token for read-only REST calls to
`api.github.com`. The existing GitHub tools identity does not expose a shared
authenticated REST client, so configuring `tools.github` alone does not provide
this credential. Set `token` to a [SecretRef](/gateway/secrets) available to the
Gateway. The credential must be able to list all collaborators on the selected
repository, including their permissions, and read public user profiles and
social accounts. For a fine-grained token, grant access to that repository and
**Metadata: read**; organization policies may also require approval or SSO
authorization. A credential that cannot list collaborators produces a visible
sync error instead of silently treating the repository as empty.

A plugin service syncs on startup and at the configured interval. It paginates
all collaborators, filters by repository permission, and reads each eligible
GitHub profile's `twitter_username` and Twitter/X social-account links. Multiple
valid declarations are combined and duplicate handles are removed. Bare handles,
`@handles`, and X/Twitter profile URLs are accepted. It resolves declared handles
to numeric X IDs in batches of up to 100
using the account's existing X API client and budget. Each returned user costs
**$0.01**. Handle-to-ID caching avoids repeated paid lookups for unchanged
handles. Unresolvable handles are skipped, cached, and shown in status. To retry
an unchanged unresolved declaration, remove it for a sync and then add it back,
or change the declaration. GitHub profile caching uses ETags where available
and lasts for the running service's lifetime.

Derived entries and the handle-resolution cache live in worker-backed plugin keyed state under
`x.verified-github`. A successful sync replaces the derived set. Losing the
required repository permission or removing the declared handle removes that
entry at the next successful sync. Removals use the existing allowlist
revocation fence, invalidating in-flight authorization. Other allowlist sources
still apply. A failed sync keeps the last good set, marks it stale, and logs
once per failure streak; it does not revoke everyone during a GitHub outage.
Successful paid lookup batches are cached even if a later batch fails, so the
next sync can finish without paying again for those users. Unchanged refreshes
and stale-status updates preserve in-flight authorization.

Channel status includes `verifiedFromGitHub` with `repo`, `entries`,
`unresolvedHandles`, `lastSyncAt`, and `stale`. The **From GitHub** section on
**X replies** shows the same source attribution and freshness. Page **Refresh**
reloads the current snapshot; the plugin service owns synchronization.

### Trust model

The GitHub account owner declares the X handle and already has write access
to the repository. Mapping that account to the verified tier adds no meaningful
power within this trust model. The residual risk is a collaborator declaring
an X handle they do not own. Administrators can inspect the source GitHub login
for every derived entry on **X replies**. Revoking the collaborator's repository
access or removing the profile declaration removes the derived entry on the
next successful sync, subject to the last-good-set behavior during failures.

The host authorizes the resolved numeric X ID, never a handle supplied in a
post or by the model. The sender line records the source, for example:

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

Without a declared, resolvable X handle, repository access alone cannot map
you to an X account. You can also ask an administrator to add your X account
manually. To remove the derived mapping, remove the declaration from your
GitHub profile or have your repository permission revoked.

## Guest mode

Guest mode lets people outside the maintainer allowlist ask repository questions.
It defaults to off. After configuring the front-door agent below, use the
**Guest mode** switch on **X replies**, or run:

```bash
openclaw config set channels.x.guests.enabled true
openclaw config set channels.x.guests.enabled false
```

The config watcher reloads the X channel without restarting the Gateway. The UI
uses the administrator-only `x.guests.set` method and persists the same config.
For an explicitly configured account, the switch writes that account's override;
otherwise it writes `channels.x.guests.enabled`. Account overrides inherit the
other guest settings from the channel root.

Guests receive the core `read`, `ls`, `sessions_spawn`, `sessions_yield`, and
`subagents` tools, further restricted by the agent's normal policy. They can
start hidden helpers of the same agent. Helpers inherit the guest's restricted
tools and repository root; they cannot become visible work sessions or target
another agent. `sessions_yield` waits for helper completion, and `subagents`
lists, waits for, or cancels helpers.

Guests cannot edit files, run commands, browse or fetch the web, use memory,
send messages, or inspect unrelated sessions. The optional `guests.tools.allow`
can narrow the five default tools; an empty array disables all tools.
`guests.tools.deny` takes precedence. Neither setting can add stronger tools.

The bundled X plugin uses the current host's enforcement of these restrictions.
Core authorizes hidden helpers and preserves the guest's restricted tool surface
and repository root.

Each guest mention gets a separate channel session and the quoted X thread
context. It does not reuse a maintainer's conversation history, permission mode,
root directory, or selected skills. Maintainers keep their existing sessions,
tools, and work-session replies. Guest replies may cite documentation URLs, but
OpenClaw never appends a work-session link to a guest reply.

Guest thread context keeps the triggering mention. Supplemental posts must have
explicitly public author metadata and must not be withheld. This excludes
supplemental posts from protected accounts the bot follows.

### Repository containment

Tool names alone do not confine filesystem reads. Configure the X front-door
agent's `cwd` and `workspace` to the OpenClaw clone and enable the core's
workspace-only file guard. The supported guest setup also disables selected
skills and Docker/remote sandbox mode: skill directories and sandbox mounts are
explicit read exceptions in core and can expose files outside that clone.
For example, add these fields to the agent selected by your X binding:

```json5 validate=false
{
  workspace: "/srv/openclaw",
  cwd: "/srv/openclaw",
  skills: [],
  sandbox: { mode: "off" },
  tools: { fs: { workspaceOnly: true } },
}
```

The effective filesystem setting is
`agents.entries.<agentId>.tools.fs.workspaceOnly`, falling back to
`tools.fs.workspaceOnly`. The X plugin refuses guests before thread expansion
when that setting is absent or false, skills are enabled, or sandbox mode is
active. Channel status reports the required correction as
`guestModeBlockedReason`; maintainer mentions continue normally.

Guest mode also requires a queue mode that cannot steer or interrupt an active
turn. Set the channel override before enabling guests:

```json5
{
  messages: { queue: { byChannel: { x: "followup" } } },
}
```

`collect` is also supported. Without a channel override, `messages.queue.mode`
must be `followup` or `collect`; the default `steer` and explicit `interrupt`
block guest admission before thread expansion. The **X replies** page shows
the required setting in its existing guest-readiness message. Changing the
queue mode back to either unsafe value blocks subsequent guest mentions.

Core owns path and symlink containment and rejects reads outside the session
root with `Path escapes sandbox root`. Keep guest channel sessions in their
initial permissions: do not grant full permission, widen their session root,
or attach external skills or skill-library pins through operator controls.
Those operator actions deliberately change core's filesystem authority. Guest
turns have no tools that can make those changes. Put maintainer work in their
normal work sessions when it needs a broader filesystem or skills.

### Limits and identity

The default limit is **5 mentions per guest author per UTC day**, independently
for each bot account. Set `guests.maxMentionsPerAuthorPerDay` from 0 to 1000;
0 admits no guests. Over-limit mentions are dropped silently before thread
expansion. Guest thread context defaults to **10 posts**, controlled by
`guests.threadContextMaxPosts`; maintainers retain `threadContext.maxPosts`.
The UI and channel status expose `guests.enabled`, `admittedToday`, and
`rateLimitedToday`. Admitted counts include reserved turns even when a later
thread lookup or model run fails; retries reuse their reservation.

Usage lives in bounded, worker-backed plugin state (`x.guest-usage`) for two
days. Capacity exhaustion pauses new guest admissions rather than evicting a
current author's quota. Recent rejected post IDs are retained to avoid counting
normal retries twice; unusually late retries after that bounded history can
increment the rate-limited statistic again. The ingress queue separately
suppresses completed event replay.

Guest turns incur the same X API and model costs as other turns. Thread reads
and each reply post are billed normally; a guest citation URL receives X's
higher URL-containing reply price. The author quota is not a dollar budget.

**Security:** the host determines the tier only from X's numeric `author_id`
against the effective union of configured, administrator-managed, and
GitHub-derived allowlist entries. Handles, display names, post text, and model output never grant
maintainer access. Every agent-facing turn starts with a host-generated sender
line; all thread posts below it are quoted data. Removing a maintainer from the
allowlist makes subsequent mentions guests when guest mode is on.

## Event modes

| Mode     | Behavior                                                                                                                  |
| -------- | ------------------------------------------------------------------------------------------------------------------------- |
| `auto`   | Uses the Activity API when a bearer token is configured and subscriptions succeed; otherwise polls mentions.              |
| `stream` | Requests Activity API streaming with the app-only bearer token; falls back to polling when no bearer token is configured. |
| `poll`   | Polls the mentions endpoint using the user-context token.                                                                 |

The default is `auto`. Streaming lists existing subscriptions with the app-only
`bearerToken`, then creates missing `post.mention.create` and `post.reply.create`
subscriptions for the bot with its OAuth2 user access token (refreshed from
`refreshToken`). Both subscriptions require the user to grant `tweet.read`. The
persistent `GET /2/activity/stream` connection uses the app-only bearer token, as specified
by [X's Activity Stream API](https://docs.x.com/x-api/activity/activity-stream).

Streaming reads mention and direct-reply events from X's `data.payload` envelope,
checks that the post addresses the bot, and ignores blank keep-alives.
[X's event contract](https://docs.x.com/x-api/activity/introduction#post-events)
excludes implicit reply mentions from `post.mention.create`; `post.reply.create`
covers direct replies to the bot's posts, not replies to replies. Protected-account
posts are not delivered by the Activity API. The mentions backfill remains necessary.
Other event types do not create inbound turns; delivered `post.*` events still count
toward the budget. It reconnects with backoff after a stalled or disconnected
stream. Reconnect delays start at one second and double up to 60 seconds for
consecutive failed connections; a successful connection resets the delay. The
25-second idle check lets buffered reads run after a local event-loop stall
before disconnecting the stream.
Each connection runs a mentions backfill with the user token from the saved
cursor, then repeats it every `events.pollSeconds × 4`
(minimum 60 seconds, default 240 seconds) while streaming. This safety backfill
recovers mentions missed by the stream. Only completed backfill pages advance
the cursor, so newer stream events cannot hide older missed mentions. Post IDs
deduplicate stream and polling events.

Connection timing logs separate `backoff`, `budget-preflight`, `budget-check`,
`response-headers`, and `first-byte`, with elapsed milliseconds for each step.
The first two budget steps run before opening the stream. Connected status means
response headers and a readable body are available; it does not wait for the first
byte or catch-up poll. The first-byte duration starts after the headers arrive.

After three consecutive unparseable mention/reply events or malformed lines, the
plugin logs one warning and shows it in the channel status `message`. Blank
keep-alives and intentionally ignored event types do not count toward this
warning. It includes the event type and top-level keys, without post content.
The next parseable mention/reply event clears the warning.

Stopping or reloading an account cancels subscription setup and event reception
cleanly, without reporting caller cancellation as a transport failure.

In `auto` mode, subscription setup failures switch to polling. In `stream`
mode, subscription HTTP `403` switches to polling; other setup errors stop the
event source. A stream HTTP `401` or `403` switches either mode to polling. The
channel status `message` includes the failed endpoint, HTTP status, and first X
error message when available, with credentials redacted. For example:

```text
X API /2/activity/subscriptions failed (HTTP 400): OauthAccessTokenRequired: OAuth user access token is required for this event type; polling
```

This message explains why Activity could not start; polling remains active.
Unreadable error bodies still report the HTTP status. Network and token-refresh
failures report their client error without provider response details.

Polling defaults to 60 seconds; `events.pollSeconds` cannot be less than 15.
Each request asks for 10 mentions, X's minimum page size, and follows pagination
when a backlog remains. This keeps each request's reservation small while still
catching up on all available mentions.
Inbound posts are durably queued before the cursor advances. Completed event
IDs are retained for up to 30 days with a limit of 2,000 completed entries per
account, preventing duplicate turns after reconnects and restarts while those
entries remain retained.

## Thread context and replies

The plugin renders available thread posts oldest first as `@handle (time): text`
and marks the triggering mention. It follows reply ancestors, reads the recent
conversation, and includes quoted posts. `threadContext.maxPosts` defaults to
50; the root and newest posts are kept when the limit is reached. Recent-search
coverage is limited to seven days, and unavailable or deleted posts cannot be
included.

Conversation searches request between 10 and 100 posts, bounded by the remaining
context allowance; X requires a minimum of 10. Pagination stops when the context
limit is reached. If the budget cannot cover more context, the agent receives
the mention and any context already fetched, marked "thread context truncated
by budget."

Replies are split into a self-reply chain with at most 280 weighted characters
per post; each URL counts as 23 characters. The last chunk receives
`replySignature`, whose default is `🤖 automated reply`. Set it to an
empty string to disable the signature.

When a maintainer turn starts a visible work session, its first session URL is appended
to the reply unless the text already contains that URL. The session link is
publicly readable only when the creation receipt confirms publication; otherwise
it is labeled "Work session (sign-in required)." Both use X's URL-containing
reply price.

For direct replies through the message tool or CLI, target the post ID with an
`x:` prefix or its full X status URL:

```bash
openclaw message send --channel x --target x:1234567890123456789 --message "Reply text"
```

The target must satisfy X's reply eligibility: its author mentioned or quoted
the app account. Creating an original post is unsupported.

<a id="costs" />

## Costs and limits

The plugin defaults to **$100 per UTC day** and **$1,000 per billing cycle** for
each account. These limits cover X API calls only; model tokens are separate.
Set `costLimits.cycleStartDay` to the UTC day of the month on which your X
billing cycle starts, from 1 to 28. For example, `20` makes a cycle run from the
20th at 00:00 UTC until the next month's 20th. Account entries inherit these
fields from `channels.x` and can override them individually.

Both limits accept nonnegative dollar amounts. `0` blocks paid requests. There
is no unlimited setting; use large limits if you want a higher ceiling. X's own
per-cycle cap still applies and can reject requests independently.

The estimates use X's [published pay-per-use rates](https://docs.x.com/x-api/getting-started/pricing),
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

Thread expansion reads additional posts. A long answer creates multiple billed
reply posts. Adding a handle in the allowlist UI performs a paid username
lookup. These are X API costs, separate from the agent's model usage.

Spend is stored in the plugin's worker-backed state as integer micro-dollars,
with separate daily and billing-cycle buckets per account. The plugin reserves
the worst-case cost before each paid request and settles against returned
resources, releasing any unused reservation. Concurrent requests share the
same account budget. A lost response, HTTP 5xx, or unparseable success retains
the full reservation because dispatch may have succeeded; only proven
non-dispatch or an explicit HTTP 4xx rejection releases it without resources.
Displayed spend includes pending reservations. A request spanning UTC midnight
counts conservatively toward both days, but only once toward a shared billing
cycle. Crossing the billing-cycle boundary counts toward both cycles.
Interrupted requests retain their full reservation after a restart.

Accounting deliberately ignores X's resource deduplication within a UTC day,
so repeated reads count again. Whether X bills expanded users is not confirmed;
the plugin includes them to avoid underestimating spend, including expansions
returned with Activity events. All delivered
`post.*` Activity events count, even if they do not produce an agent turn. The
estimate can therefore exceed X's invoice.
X's Activity and pricing pages disagree about whether `post.delete` is billed;
the plugin conservatively counts it at the same rate as other post events.

Activity streaming uses a fixed **$0.50 headroom**. If either remaining budget
falls below it, the plugin closes the stream and uses gated mention polling
until the affected budget resets. Events X already delivers before the stream
closes are still charged and admitted; they can push recorded spend over a
limit. The headroom reduces that risk, but it is not a strict bound on a burst
already delivered by X. Polling requests continue only when their full
reservation fits.

When no paid poll fits, ingress pauses until reset without advancing its
`since_id` cursor. Already fetched mentions are durably admitted, and their
next-page token is saved beside the cursor so backfill can continue through
older pages after reset or restart. If X rejects a saved token, the plugin
restarts that backfill from `since_id`; the ingress queue deduplicates mentions
already admitted. Channel status reports the current
spend, limits, cycle start, and resume time, with a reason such as
`X API daily budget of $100 reached; resumes at 2026-10-06T00:00Z`.
The plugin logs once when a limit is reached and once when it resets. A reply
that cannot be afforded is refused with a non-retryable error; a reply chain
is charged per chunk.

When an Activity event omits mention entities, the plugin looks up the post to
verify that it targets this bot. If the budget cannot cover verification, the
mention is durably queued and verified after reset before any agent turn.
Unverified events and events for another bot do not advance this account's
cursor. If a mention entity provides only a username,
the plugin performs a $0.01 user lookup to verify the numeric recipient ID;
configured usernames alone cannot authorize a reply.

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
| `roboClawWorkOrders`                | `false`                 | Show the RoboClaw preview on new automatically published links.                   |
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

**No reply:** check the account's status, numeric bot ID, and effective allowlist.
The dropped-mention counter and last dropped author explain intentional silence.
There is no pairing flow. An empty allowlist blocks all authors under the
default policy.

**GitHub verification is stale:** inspect `verifiedFromGitHub` in channel status
and **X replies → From GitHub** for the last successful sync and error. Confirm
the token can list collaborators, its repository access is approved, and the
X API budget permits new handle lookups. The last good set remains active until
a successful sync. For an unresolved handle, check the collaborator's public
GitHub profile and that the X account exists.

**Streaming falls back:** check the status message for the Activity endpoint,
HTTP status, and X error detail. Verify the app bearer and the bot's OAuth2
grant, including `tweet.read`. Without an app bearer, `auto` and `stream` use
polling. Check the reported event mode, stream connection/backoff, last event,
and cursor.
Streaming also switches to polling when less than $0.50 remains in either
budget, and resumes after that budget resets.

**Budget paused:** check `spend` in channel status or the **X replies** page.
The status message gives the affected limit and reset time. Align
`costLimits.cycleStartDay` with your X billing cycle and increase the applicable
limit if needed. Changing limits does not erase recorded spend.

**Token refresh fails:** check the client ID, client secret, refresh token, and
granted OAuth2 scopes. Status reports refresh state without exposing secrets.

**Reply rejected:** confirm the source author mentioned or quoted the app
account and the app has `tweet.write`. Inspect the error before retrying a
partially sent reply chain.

Failures before a reply POST can retry safely. If a POST's outcome is uncertain,
OpenClaw keeps that uncertainty instead of automatically sending the reply again.
Check X before manually retrying an uncertain or partially sent reply.

## Related

- [Channel routing](/channels/channel-routing)
- [Configuration](/gateway/configuration)
- [Secrets](/gateway/secrets)
- [Manage plugins](/plugins/manage-plugins)
