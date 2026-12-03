---
summary: "Manage durable user preferences and your Gateway profile identity"
title: "User model"
read_when:
  - You want stable preferences to guide future sessions
  - You need to update a preference without leaving contradictory history
  - You are deciding whether something belongs in USER.md or MEMORY.md
  - You want verified GitHub identity and optional commit credit on your Gateway profile
  - You want to connect a personal or shared GitHub account for publication
---

`USER.md` is the optional user-model artifact in an agent workspace. It stores stable preferences, communication style, relationships, and active-project context as directives that can guide future sessions.

OpenClaw loads `USER.md` beside `MEMORY.md` at session start. It has a separate small bootstrap budget, and edits are picked up on later turns in a long-lived session. If the file is absent, startup continues without it.

## One USER.md for several agents

Agents with separate workspaces each load their own `USER.md` by default. To
give several agents the same file, keep one `USER.md` in a directory you own
and opt each agent in with `sharedUserDir`:

```json5
{
  agents: {
    entries: {
      work: { workspace: "~/.openclaw/workspace-work", sharedUserDir: "~/openclaw-user" },
      home: { workspace: "~/.openclaw/workspace-home", sharedUserDir: "~/openclaw-user" },
    },
  },
}
```

An opted-in agent loads `~/openclaw-user/USER.md` in place of its workspace
`USER.md`, which it then ignores. Agents without `sharedUserDir` keep their own.
The file is read on every turn through the same guarded reader as a workspace
file, confined to that directory, and the `USER.md` cap and personal files below
still apply. The directory is not part of
any workspace, so workspace file tools and **Agents → Files** do not show or edit
it; edit it directly. If it is missing, the agent runs without a `USER.md` and
logs a warning.

## Personal USER files on a shared Gateway

Single-user Gateways use only the agent workspace's root `USER.md`, editable in
**Agents → Files**. They do not expose the personal instructions editor or chat
tool, accept personal-file API requests, or load a second per-profile `USER.md`.
An existing per-profile file is left on disk unchanged, not automatically merged
into the root file.

Personal files are available only when the Gateway has at least two distinct,
unmerged person profiles, using the existing multi-user identity policy. The
shared Owner profile does not count as a separate person. After the roster
changes, reconnect the Control UI to refresh its advertised capabilities; the
server rechecks the current policy on every read and write.

Open **Settings → Profile → Personal instructions**, choose an agent in the
Settings sidebar’s existing agent selector, and save your preferences. You can create or edit your own personal `USER.md` with an
authenticated profile and `operator.read` or `operator.sessions.read` (including
their implied write/admin scopes); broader Gateway read access, administrator
access, and general write access are not required. The editor always uses the signed-in person, not the owner of
the currently open chat. It cannot edit another person’s file or shared defaults.

You can also ask an agent in any authenticated Gateway chat session to update
your personal instructions, including sessions backed by a project worktree or
owned by someone else. The `personal_instructions` tool reads or updates the
**requesting person’s** file in the selected agent’s configured workspace; the
session owner, task directory, and model-supplied profile IDs never choose the
write target. It reads the current file before saving with its content hash.
Anonymous or autonomous runs without a live authenticated requester cannot use
this exception. Normal tool policies still apply; general filesystem access is
unchanged. On a multi-user Gateway, a token/password or device-token shared-owner login
edits that shared owner profile’s file; use individual sign-in to keep different
people’s files separate.

Saves check the version you loaded. If another editor changes the file, keep a
copy of your draft and reload before saving again. As with the shared workspace
editor, conflict detection against independent host-side editors is best effort;
avoid simultaneous UI and host-process edits to the same file. Personal instructions must fit
the 4,000-character bootstrap budget; lower configured budgets and existing
provenance checks still apply. Do not store secrets. The editor supports local
agent workspaces; remotely hosted agent workspaces report an explicit error
rather than writing a different Gateway-local file.

Keep workspace-root `USER.md` for shared defaults. Personal preferences live at
`users/<canonical-profile-id>/USER.md` in the **agent workspace**, not the task’s
Git worktree. For manual host-side editing, obtain the durable profile ID from the
Gateway's authenticated profile/People data; do not use a display name, GitHub
login, email, or a profile ID pasted into a message. This uses existing session
ownership and creation records; no schema or configuration change is needed.
Worktree sessions load that same saved personal file, not a copy committed in the
worktree. Shared bootstrap files still come from the session's selected workspace.

Each session selects **one personal `USER.md`**: the assigned human owner's file
first, otherwise the authenticated human creator's file. An agent or system
assignment does not prevent that creator fallback. For eligible external chat
turns, OpenClaw loads the shared file first and the selected personal file second.
The personal file supplements, rather than replaces, the shared file, overriding
conflicting shared user preferences, not project rules or security policy. The
workspace-root `USER.md` remains shared regardless of the workspace directory's name.

Codex connections without a managed inference relay use shared workspace
preferences only: they omit the selected personal overlay because native thread
instructions can be inherited by child agents. Managed relay connections retain
parent-only personal-profile delivery. See [Codex workspace bootstrap files](/plugins/codex-harness-reference/workspace-bootstrap-files#skills-persona-and-memory-without-a-managed-relay).

Files are refreshed on later turns. Reassigning the session changes personal
context on the next new turn, not the running turn. Another participant's message waits for a separate turn under their own permissions without switching the session's personal-context selection.
Queued and collected messages from multiple people keep the session's selection;
the current sender does not select a different file. Profile merges select the
surviving primary ID; move the preferences to that directory yourself. OpenClaw
does not merge files or create a dossier.

Missing files or missing qualifying human identity use shared defaults only. A
human assignment without a profile ID does not fall back to the creator. Display
labels, channel sender IDs, unknown-source creator IDs, and agent owners cannot
select a personal file. Internal turns continuing the same session use that
session's selection, including subagent completions, `sessions_send`, goal
continuation, and cron and restart wakes in that session. Isolated cron sessions
keep shared defaults only. Subagent sessions still load only their allowed project
instructions, so delegated tasks never receive a personal `USER.md` file. A spawned session's prompt
series keys on its session's selection on every turn, including its hidden task, so
a later `sessions_send` turn does not rebuild the cached prompt. The shared
local owner profile represents all connections using that identity, not separate
people; use per-person sign-in on a team Gateway.

Personal files use the existing guarded reads and memory provenance checks.
Symlink aliases are not accepted. Each personal file must fit wholly within the
4,000-character USER budget (or a lower configured per-file/remaining total
budget); otherwise it is omitted with a warning rather than partially injected.
Shared files retain their existing limits. Existing harness-specific bootstrap
suppression still applies: for example, the embedded runner's
`contextInjection: "never"` and `continuation-skip` settings, and lightweight
bootstrap modes. Use the default `always` mode to refresh session-selected
personal instructions on later turns.
This selection is supported by the local embedded, generic CLI, and native Codex
bootstrap paths. ACP agents, realtime sessions, and remote worker execution do
not gain per-person selection from this feature.

This is **prompt selection, not filesystem secrecy**. Workspace tools, trusted
plugins, shared transcripts, and previously generated responses can expose other
context. Reassigning the session or changing participants does not erase
conversation history. Do not store secrets in these files.

## Gateway profile and GitHub credit

Your authenticated Gateway profile is separate from `USER.md`. Open **Settings → Profile → Identity** to set the display name and avatar shown to other people on the Gateway. A custom OpenClaw avatar remains authoritative when a GitHub account is verified. Without an upload, profile images use the verified GitHub photo, then the existing Gravatar fallback. The avatar route returns images, not linked email addresses, and browsers make no avatar-provider requests. Person identity displays use one rule across account cards, sidebar people, chat, mentions, sharing, and owner selectors: a saved display name, then the verified GitHub login, and otherwise a shortened “Person” label instead of a raw profile UUID. This is presentation only; editing a name still reads and writes the saved value. The Profile header follows your live user identity, including names cleared from another browser, even when several agents are configured. Unidentified connections retain the default-agent preview.

Authenticated users can read their own profile with `operator.read`, `operator.sessions.read`, or their implied write/admin scopes, even when the shared People roster is unavailable. Refresh and reconnect read the current authenticated profile. Those same grants allow members to edit their own display name, avatar, and Git co-author credit preference without general write or administrator access. Session-only users can load avatar images by exact profile ID, so people shown in shared sessions and owner filters do not require broader directory access. This does not grant the People roster, emails, roles, or account metadata. The server checks the authenticated profile on every edit; selecting another profile ID does not grant access. Server-wide upload restrictions still apply.

In authenticated Control UI chat, the agent receives the current requester’s
verified primary GitHub login and profile URL in `requester_profile.github` when
available, including the host for Enterprise accounts. This works for guests
without access to the People directory. The per-message context contains only
that requester’s public identity, not emails, credentials, roles, or other
people’s profiles. It does not grant GitHub or Gateway permissions; publication
still checks current authority separately. Unlinked or unverified requesters
receive no GitHub identity, and names or profile IDs pasted into a message cannot
establish one.

### Member and administrator controls

| Members control for themselves                                   | Administrator or verified-provider controls                                |
| ---------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Display name and avatar                                          | Editing another person’s profile                                           |
| Git co-author credit consent and personal appearance preferences | Roles, permission ceilings, invitations, and server-wide settings          |
| Personal instructions, where available                           | Shared agent instructions and defaults                                     |
| Their own GitHub connection through verified sign-in             | Verified identity claims, email/channel identity links, and profile merges |

A display name or avatar is presentation, not proof of identity or authority.
Verified GitHub identity remains read-only; changing a personal connection does
not change that identity or grant permissions. Personal model-account management
keeps its existing write requirements; this change does not expand access to
credentials, shared provider accounts, or billing.

A single-user Gateway gives unidentified operator connections one durable local owner profile, shared across devices and tabs, including device-token reconnects. The Gateway host account's full name fills an unset display name. A saved name is never overwritten. If no full name is available, the sidebar and Profile header show **Owner** until you set a name. Login names are not used. The owner profile has no email and does not change permissions or identity scopes. It cannot be merged with a personal profile or assigned an operator role. Sign in with a personal identity for those operations. If a build older than v2026.9.2 merged the owner profile into a person, connections stay unidentified and log a repair hint. Run `openclaw doctor --fix`, then reconnect to restore the owner identity. The person keeps their emails, role, and GitHub identities.

When `gateway.roles` is configured, unidentified operators receive the owner profile only with token or password authentication. Other connections need a profile-backed sign-in for personal identity. Authenticated ephemeral operator connections, including CLI clients, retain the same durable owner even when omitted from presence. Node and synthetic connections do not receive an owner profile.

The Gateway prepares its shared owner profile during startup, before accepting requests, when its authentication configuration permits owner attribution. Connections reuse the admitted profile and receive committed name changes without rereading storage. If profile preparation fails, startup logs a warning and connection admission retries it.

The Control UI shows the saved Profile name with a **Shared owner** qualifier in the People sidebar, activity card, session viewers, and person groups (for example, **Alex · Shared owner**). Without a saved name, it shows **Shared owner**. The card explains that it is not a personal sign-in. Its connection and activity details remain visible. Editing the name changes presentation, not authentication or permissions.

On macOS, an owner without a saved avatar uses the Gateway host account's user picture. Uploading an avatar in **Settings → Profile → Identity** overrides that default. The picture stays a local, process-cached default rather than a saved profile upload. Restart the Gateway after changing it in macOS. This applies only to the shared owner profile, not to people signed in with their own identities. Unavailable pictures fall back to initials.

GitHub-backed sign-in is supported through Cloudflare Access and Tailscale Serve. For Cloudflare Access, the Gateway accepts identity enrichment only after successful `trusted-proxy` authentication with the standard Access email header and a required Access assertion header. It calls the Access identity endpoint and requires the returned email to match the authenticated proxy principal. The account ID comes from the GitHub identity provider, or from an explicitly configured [trusted OIDC claim](/gateway/cloudflare-access#verified-github-credit-through-oidc). It then resolves the current verified GitHub login from that numeric account ID. For Tailscale Serve, the Gateway resolves the verified GitHub-backed Tailscale login through GitHub. Both paths record the immutable numeric account ID plus the current verified login.

OIDC without a trusted GitHub claim keeps email-only sign-in and any existing linked identity. Trusted OIDC enrichment preserves an existing email profile's role and saved co-author preference; conflicting identities require explicit administrator linking rather than an automatic merge or email reassignment.

[Enterprise browser delegation](/gateway/trusted-proxy-auth#enterprise-browser-delegation)
uses the OCE Principal instead of an email alias. Each Principal gets a durable
profile in this Gateway. Native email linking and profile merges cannot combine
these identities; attach sign-in methods to the same account in OCE. Reconnects
and restored permissions reuse the profile while Gateway storage is retained.
Native roles and session-sharing rules still apply, and separate profiles do not
isolate Agent execution, files, or credentials.

Enterprise GitHub sign-in uses `gateway.github.host` to admit `github:<host>:<account-id>` principals from the trusted sign-in proxy. The existing `x-factory-*` ingress header names remain unchanged. Set this to your enterprise hostname; the default `github.com` does not admit enterprise principals. Enterprise GitHub sign-in retains its verified enterprise account separately from github.com accounts, even when their numeric IDs match. The Profile page shows the enterprise account without disclosing its verified commit address. Enterprise logins do not match public-GitHub operator-role rules. Existing historical metadata does not establish a current identity; sign in again to refresh the authenticated binding.

For new profiles or an unset display name, OpenClaw prefers the public name from the verified GitHub account. When GitHub has none, it uses the sign-in provider's name. A saved name is upgraded only when it exactly matches the current verified GitHub login, including case. All other saved names remain unchanged, including custom names and previously adopted full names. This takes effect on the next successful identity sync through sign-in, reconnect, or a Profile refresh that retries the lookup. Existing profiles are not renamed in a background migration.

The **GitHub account** row is read-only. Generic trusted proxies, token, password, and unauthenticated connections cannot claim a GitHub account, and agent or tool GitHub credentials are never used for this identity. Public GitHub account lookups use the Gateway's configured `gateway.controlUi.github.token`, or its process `GH_TOKEN` / `GITHUB_TOKEN` when no credential is configured, to avoid the smaller anonymous API quota. That credential authenticates the API request only. The sign-in provider still determines the person's identity. The forwarded Cloudflare Access assertion is connection-scoped: OpenClaw does not persist, export, log, or expose it to the UI or model.

Cloudflare Access account lookups automatically share a bounded, in-memory GitHub metadata cache for 15 minutes, keyed by immutable account ID and API credential. Concurrent lookups share one GitHub request. Expired entries use ETags for conditional refresh when available. An authenticated `304 Not Modified` response does not consume GitHub's primary quota. Each new connection or authenticated HTTP request still checks Cloudflare Access, and local profile permissions use the current operator role. The cache does not store Access assertions or role decisions. Tailscale username lookups stay fresh because usernames can be renamed or reassigned.

When [operator roles](/gateway/operator-scopes#named-operator-roles) are configured, identity verification completes before the WebSocket connection is admitted. If verification is unavailable, the connection returns a retryable profile-verification error with recovery guidance. GitHub rate limits are identified explicitly. During a retryable GitHub outage, a verified Cloudflare email and immutable account ID can reuse their existing profile. A Tailscale GitHub login can reuse its existing profile only while that profile's verified GitHub account still has that exact login. First-time users must complete verification before receiving role-based access.

On GitHub rate limits, the Gateway shares a cooldown across requests using the affected credential and quota bucket. Exhausting search quota does not block profile lookups. Secondary limits can pause its other GitHub REST reads using that credential. Further API requests pause until GitHub's `Retry-After` deadline, or its primary reset deadline when remaining quota is zero. Secondary limits without `Retry-After` pause for 60 seconds. Control UI reconnects honor that delay and retain their normal backoff, so opening another tab does not restart GitHub requests against an exhausted bucket. If verification remains unavailable after the cooldown, ask an administrator to check the configured service credential and other workloads sharing its quota.

Without operator roles, identity lookup runs after WebSocket sign-in, so connection status and other identity-independent reads remain available. Profile and session work waits for the lookup. The same verified bindings keep working during a retryable GitHub outage. Otherwise, a Cloudflare or GitHub rate limit, or a network failure, returns retryable unavailability; a GitHub rate limit names its cause and carries GitHub's reset deadline. It does not expose a mutable alias or remove a previously verified account. A later request, connection, or Profile refresh retries the lookup. GitHub login renames are reconciled by numeric account id so profile history and preferences stay attached to one person.

An administrator can explicitly link profiles belonging to the same person through `users.linkEmail` or `users.merge`. A completed profile merge retains all verified GitHub accounts and their sign-in aliases. Either account resolves the same person, avatar, preferences, and mention Inbox. The target profile keeps its primary GitHub account for public identity and Git credit; an unverified target inherits the source primary. Signing in through a secondary account does not change that choice or its credit preference. People are never merged automatically by matching names.

The primary account uses a nullable field in the existing profile table without advancing the database schema version. **Downgrade risk:** no schema-version bump blocks older builds from using this state. Their single-account writers can discard secondary account links or split the person again. Re-upgrading does not reconstruct discarded links; an administrator must explicitly relink the profiles. Keep a backup before downgrading.

**Linked emails** are used for sign-in and profile linking, not as the source of Git co-author credit. The **Git co-author credit** control shows the selected organization-provided pair or verified public-GitHub noreply identity inline. Enterprise commit addresses remain undisclosed in Profile.

Public commit metadata is a separate choice. **Git co-author credit** is one profile-wide preference, editable even when no single GitHub account is available to display. It defaults on for verified accounts. It adds the verified account's public GitHub noreply address to commits created from shared sessions. OpenClaw never requests or stores a private GitHub email for this feature. An unrelated, unlinked GitHub account uses its own profile and credit preference, so reusing a sign-in email or username does not inherit another person's choice. Signing in through a linked secondary account preserves the primary profile's primary account and credit preference.

A shared Gateway behind Keycloak can identify separate users without establishing
a verified GitHub identity for any of them. Existing GitHub credit cannot infer
commit details from that sign-in alone.

An administrator can import a complete co-author name/email pair through
[trusted-proxy credit headers](/gateway/trusted-proxy-auth#organization-co-author-defaults).
For example, a Keycloak authentication proxy can supply the authenticated user's
name, email, and email-verification claim while keeping the existing immutable
subject as the sign-in principal. These are commit details, not a verified GitHub
account or an authorization input.

Profile displays the imported pair read-only and labels it as organization-supplied.
Enable **Git co-author credit** explicitly before the email becomes public in
commit history. There are no editable co-author name/email fields or per-user
identity overrides. While configured proxy details are selected, the default-on
preference for verified GitHub accounts alone does not publish them. The first
import resets an older saved-on choice; an earlier GitHub-only or ineffective
toggle does not authorize a new supplied address.

Later sign-ins refresh the imported pair. Missing or invalid configured claims
clear it at the next successful profile sign-in. Removing the mapping stops using
stored organization details, leaving the existing host-specific GitHub fallback.

Profile merges preserve the consent belonging to the selected supplied details,
while retaining an explicit target opt-out. Another profile's consent cannot
enable unconsented target details, and a previously ineffective target choice
does not enable unconsented details transferred from the source.

For Enterprise GitHub sessions, credit instead uses the commit address already verified by the sign-in broker, only for the configured enterprise GitHub host and while the existing credit preference permits it. The Profile page explains both public noreply and enterprise address credit because a merged profile's displayed primary account can differ from the account selected for publication. When a profile has current accounts on multiple enterprise hosts and no public primary, the read-only account row has no single identity to display; OpenClaw does not pick one arbitrarily. The co-author toggle still reads and updates the same saved preference for every host. The enterprise address is visible in commit history. No enterprise noreply address is synthesized, and a missing verified address withholds credit without changing the preference. The address stays out of profile responses and does not become a sign-in alias. Moving the principal alias invalidates its recorded identity until authenticated sign-in refreshes it. Explicit profile merges preserve a source enterprise account's saved credit preference when the survivor has no saved choice. Gateway publication selects contributors from its selected GitHub account's host; public-GitHub publication continues using public-GitHub contributors.

When your authenticated profile has prompted a session before an agent run, commits created from that run receive your exact `Co-authored-by` trailer. Commits and pull requests then visibly credit who worked on the session. Profile participants with an eligible organization or verified GitHub credit identity and Git co-author credit enabled are eligible. Remote identities, agents, bots, and the configured primary Git author are excluded. Contributors appear by recorded contribution aggregate, highest first. Ties use the earliest known profile input, with unknown historical times after known times, then immutable GitHub account id when available and normalized credit email. These best-effort aggregates are not exact lifetime prompt counts. Contributions from merged profiles remain attached to their surviving verified account. New participant admission and model-facing credit output are each capped at 32. Repair can retain larger histories.

Delegated tasks retain a separate snapshot of the originating session's human contributor profile IDs before the child starts. Nested delegations carry that snapshot forward, up to 32 unique profiles, retaining inherited contributors before adding direct source participants. This does not create child participation, increase prompt counts, or grant access. People who join the source later are not added to an existing child's snapshot. At use time, OpenClaw combines inherited credit with direct child contributions and checks current eligible credit identities and credit preferences. Each normalized credit email is credited once; direct contributors retain their usual ordering, followed by inherited contributors in snapshot order. Ordinary sidebar parent links do not transfer credit.

Credit follows session participation, including earlier work in the same task conversation. The canonical main session is an exception: it can route unrelated DMs, groups, and threads, so its lifetime participant roster is not a task contributor set. Main-session requests use only the current host-verified requester for automatic credit and child snapshots. A linked channel requester does not need an administrative role to receive credit. If no verified requester is available, OpenClaw withholds inferred main-roster credit rather than attributing unrelated people. Ordinary collaborative task sessions and nested delegations retain their existing contributor snapshots. Use a separate task session to accumulate a distinct collaborative contributor set.

The snapshot survives session resets and disappears with the child session. Incognito sessions do not retain it or publish credit. Existing delegated sessions without a snapshot are not automatically backfilled. This uses optional session metadata without a database-schema migration; older versions do not use it and can discard it when resetting a session.

When a task session has someone to credit, its system prompt lists the exact trailers once. It tells the agent to add them to commits it makes from the session. The Codex runtime receives the same block in its developer instructions. Main keeps stable, identity-free guidance instead; the current request’s verified trailers appear in per-turn runtime context and travel separately to child creation. Changing the requester does not rebuild main’s system or developer instructions. Nothing is added when there is nobody to credit, and incognito sessions never carry credit. For task sessions, the Gateway publication broker applies the same credit directly in its generated commits and pull requests. Direct publication from canonical main has no task contributor snapshot and adds no automatic human credit; publishing from the delegated task session preserves its verified contributor snapshot. When the Gateway exposes an external HTTPS session URL, pull requests end with a link to that exact team session. The trailers are not exported through the process or shell environment. Direct Git commands remain ordinary shell execution. OpenClaw does not replace `git` or install repository hooks. The agent following that system-prompt instruction is therefore the enforcement boundary.

Turning **Git co-author credit** off stops attribution for future runs. Gateway-managed publication also checks contributor identity and consent before each pending commit, push, or pull request write. If eligibility changes during publication, it stops before the next write and asks you to review recorded effects before requesting publication again. It does not rewrite commits that already contain the public trailer.

## Optional OpenClaw pull request attribution

Open **Settings → Profile → Identity** and enable **Add OpenClaw attribution to
pull requests** to mark new PRs requested from your profile. This preference is
off by default and is separate from **Git co-author credit**. It does not require
a verified GitHub account or change commit authorship.

When enabled, new pull request descriptions include this footer:

> 🦞 Made with [OpenClaw](https://openclaw.ai)

The Gateway publisher applies your preference when creating a PR. It does not
add branding when reviewing, editing, or publishing more changes to an existing
PR, and it does not restore a footer removed on GitHub. The preference does not
share a session or add a conversation link; session sharing remains separate.

For one PR without attribution, ask the agent to omit the marker. For managed
publication, include `<!-- openclaw:attribution=off -->` in that PR’s description.
Turning the profile preference off affects future PRs, not already published
ones. Incognito sessions do not automatically add attribution.

For PRs created through ordinary GitHub CLI or shell commands, the agent receives
attribution instructions only when the current verified requester has enabled
the preference. Default/off and incognito requests add no attribution prompt
block. Enabled instructions apply only to that request, not later requests or
other participants in the same conversation. A later request without an enabled
block must not inherit attribution from earlier instructions. This path remains
best-effort instruction following, not a Git hook or wrapper; the Gateway can
apply the footer directly only to its managed publication flow.

Upgrading does not rewrite instructions already retained in a conversation. If
an older session contains enabled attribution guidance from before request
scoping was introduced, start a new session to discard that guidance.

## Merging duplicate profiles

The Gateway directory method `users.list` requires `operator.read`. Its optional
`githubAccountIds` filter accepts up to 500 unique positive safe integers. The
response retains `profiles` and adds `githubProfiles` containing only requested
verified account IDs and their primary, non-merged `profileId` matches. Missing
IDs have no match; other linked accounts are not returned. Omitting the filter
preserves the ordinary directory response. This lookup reads existing identity
bindings; it does not link accounts or grant access.

Use [`openclaw users`](/cli/users) to list profile IDs and merge duplicate profiles
belonging to the same person. Both linking and merging require `operator.admin`.

```bash
openclaw users list
openclaw users merge <duplicate-profile-id> --into <surviving-profile-id>
```

Use `openclaw users link-email <email> --to <profile-id>` when you want to move one
email alias. It merges the previous profile only when that profile loses its last
email. Use `users merge` when you want to merge the entire duplicate, including a
profile with no email aliases. The Gateway method is `users.merge` with
`sourceProfileId` and `targetProfileId`.

The survivor keeps its role, display name, and primary identity; a target without
a verified primary GitHub account inherits the source primary. Email aliases,
provider identities, and channel links follow the survivor. Saved preference
keys on the survivor win; source-only keys transfer up to the existing profile
limit. Personal model accounts transfer while the survivor's existing provider
choices, including explicit disconnects, win. The survivor's saved GitHub
connection state also wins; if absent, it inherits the source connection. A saved
avatar transfers only when the survivor has none. Personal `USER.md` files are
not combined; move their contents to the surviving profile's directory yourself.

The retired profile remains an alias pointing directly to the survivor. Earlier
profiles merged into the duplicate also point directly to the survivor. Both
IDs must exist and differ, and the target must be a current, unmerged profile.
Neither profile may be the shared **Owner**. Repeating the same merge succeeds
without moving anything again. If the source now points to a different profile,
the request fails and identifies that current survivor.

Historical records retain their original profile IDs: transcripts, creators,
assigners, contributors, audit contexts, approval provenance, publication
receipts, and session participants are not rewritten. Readers that resolve
profile aliases can still show the surviving person. This does not transfer
previously captured authority: privileged work bound to the retired profile
is rejected and requires a fresh authorized request. Connected identity,
presence, and permissions refresh after the merge; affected connections may
need to reconnect.

## Channel identity links

An administrator can attest that a stable channel sender belongs to an existing Gateway profile. The link includes the channel, the configured channel account, and the sender's native ID. Display names, usernames, and `session.identityLinks` do not establish this association.

All three Gateway methods require `operator.admin`:

| Method                        | Parameters              | Result                                    |
| ----------------------------- | ----------------------- | ----------------------------------------- |
| `users.linkChannelIdentity`   | `profileId`, `identity` | The primary profile ID and saved identity |
| `users.listChannelIdentities` | `profileId`             | `links` for that profile                  |
| `users.unlinkChannelIdentity` | `profileId`, `identity` | `removed`                                 |

Administrators can also create these links without calling the methods directly:

- Approving a DM access request in **Settings → Channels → DM access requests**
  with **Link to person** set to **This is me** or another person. The sender
  proved control of the account by sending the DM. See
  [Approve from the Control UI](/channels/pairing#approve-from-the-control-ui).
- Choosing **Set up my operator account** during Control UI channel setup while
  signed in with an administrator profile, then confirming the link to that
  profile. See
  [Set up an owner without DM pairing](/channels/pairing#set-up-an-owner-without-dm-pairing).

DM allowlists never create links.

For example, the `identity` object for a Discord user is:

```json
{
  "channelId": "discord",
  "accountId": "team-bot",
  "senderId": "100000000000000001"
}
```

Use the exact configured account ID and immutable sender ID. An identical sender ID on another account is a different binding. Repeating the same link is safe. A link already owned by another profile must first be explicitly unlinked from that profile. Unlinking also checks the expected profile, so a stale request cannot remove someone else's binding. The shared **Owner** profile is not a person and cannot receive these links.

A linked person can opt in to receive Control UI notifications as direct messages on that account. Each account stays off until they turn it on under **Settings → Notifications → Chat apps**, and every message rechecks the link, the person's current role, and their session access first. See [chat app notifications](/web/notifications#receive-notifications-in-chat-apps).

Links follow explicit profile merges and the surviving profile's current role. Linking does not rename or merge people, rewrite transcript attribution, assign session ownership, or change session visibility. Permission resolution separately checks the trusted incoming sender and the linked person's current authority.

An authenticated personal requester can use a linked channel identity to steer
their exact active session across the Control UI and channels, even when the
channel has fewer permissions or collaborative steering is disabled. The active
execution retains its requester, prepared permissions, tool bindings, approval
destination, and reply routing. A new execution uses the submitting person's
current applicable policy. Normal channel admission and session access still
apply. The shared Owner profile cannot establish this cross-surface identity.
Shared-credential WebUI access instead supports a separate continuation rule
with channel participants in the exact same active session. When collaborative
steering is disabled, both sides need current owner authority: administrative
WebUI access and a configured channel owner or linked administrative person
with any required access grant. This neither links the accounts nor attributes
the shared credential to a particular human.
See [Steering scope](/concepts/queue-steering#scope).

Every linked sender whose current effective operator role includes `operator.admin` receives channel-owner authority automatically while any role-required person-access grant remains active. The role name does not matter, and no extra `gateway.auth.identityScopes` grant is needed. When operator roles are not configured, a matching administrative identity-scope grant supplies this authority instead. A configured nonadmin role prevents that fallback. Removing the link, demoting the person, or removing the role's administrative scope revokes inherited authority. Authority is rechecked before pending privileged actions take effect; already accepted operations finish their required cleanup. Explicit `commands.ownerAllowFrom` entries remain independent. See [Operator scopes](/gateway/operator-scopes).

Managed updates retain the original person-access grant through staging and a
required authorization check before parking the Gateway. Once parking is
accepted, the native updater owns completion or recovery of that update while
profile, role, and configuration checks remain current. A restarted policy service
or renewed invitation does not authorize a new request on the original grant.
See [Restart handoff](/cli/update/how-updates-run#restart-handoff).

Channel policies and explicit command allowlists still apply, including to native commands. Cosmetic profile changes do not cancel an authorized request; changing its identity link or role requires a fresh request.

### Connect your own channel account

A signed-in person can link their own channel account from **Profile → Channel accounts** in the Control UI, without an administrator. The list shows every configured channel account and any accounts already linked to you.

1. Click **Connect** next to the channel account. The Gateway issues a single-use code, such as `ABCD-EFGH`, bound to your profile and that exact channel account.
2. In a direct message to the bot on that account, send `link ABCD-EFGH` as the whole message. The hyphen and letter case are optional.
3. The bot confirms the link. The message does not start an agent turn, and the new link appears in your profile.

Click **Remove** to delete your own link on an account.

The proof is the sender's ability to send the code from the account itself:

- Codes expire after 10 minutes and work once. Issuing a new code for the same account replaces the previous one. Each profile can request five codes per 15 minutes.
- Codes live in Gateway memory. Restarting the Gateway invalidates every outstanding code.
- Only direct messages redeem a code. A code posted in a group or channel conversation is spent without linking anything; the message is handled normally.
- The code is accepted only from senders the channel's existing access policy already admits, such as `dmPolicy` allowlists or approved pairing. A sender the policy blocks never reaches the code check. With an open direct-message policy, anyone who obtains the code can redeem it, so don't share it.
- The channel must verify the sender's immutable native ID at ingress. Otherwise the bot replies that it can't verify the account and links nothing.
- The link uses the native sender ID on the account that received the message, never a display name or a pasted ID.
- A sender already linked to a profile is refused; the link is never moved. Remove the existing link first.
- The shared **Owner** profile can't issue or redeem codes.

A linked account acts with your permissions. If your role includes `operator.admin`, the linked account also receives channel-owner authority, as described above. The Control UI states this next to the list.

These operations use the `users.channelIdentity` method, which requires `operator.sessions.read` on your own authenticated profile and never accepts a target profile:

| `action`     | Parameters               | Result                                                           |
| ------------ | ------------------------ | ---------------------------------------------------------------- |
| `status`     | optional `channelId`     | `accounts` with `channelId`, `label`, `accountId` and your links |
| `code`       | `channelId`, `accountId` | `status: "pending"`, `code`, `expiresAt` (epoch milliseconds)    |
| `disconnect` | `channelId`, `accountId` | Removes your links and any outstanding code on that account      |

Without `channelId`, `status` covers every configured channel. Discord can also use its browser sign-in actions (`start`, `poll`, `cancel`) when that sign-in is configured.

These records use the existing shared-state identity table without changing its schema version. Older builds ignore the channel binding namespace; downgrading disables this recognition without converting the links into login accounts. Upgrading does not guess or backfill channel identities. Administrators can inspect and remove the links through the same methods after upgrading again.

### Assign to me from a channel

Link the sender to their existing profile with `users.linkChannelIdentity`. For
Slack, use `channelId: "slack"`, the configured account ID, and the exact
native user ID (for example, `senderId: "U0123456789"`). Direct Socket Mode and
signature-verified HTTP delivery authenticate that sender; relay delivery does
not. Discord's verified native senders use the same profile resolution. X uses
`channelId: "x"`, the configured account ID, and the immutable API `author_id`;
its authenticated polling and Activity streams establish the native sender, not
a matching handle or allowlist entry.

The next verified message turn includes the primary profile ID and current display
label as host-generated fields in the per-turn conversation info. The system
prompt stays stable across requesters. For example, a linked person
whose effective role includes `operator.admin` can ask, "Assign this session to
me." The agent can call `sessions` with `action: "assign_owner"`,
`ownerType: "human"`, and `ownerId` set to that trusted profile ID. Names, emails,
and IDs pasted into messages do not establish the requester.

A linked nonadmin sender also receives requester metadata. During a live admitted
agent turn, the `sessions` tool exposes `assign_owner` for these senders;
settings, reset/delete, and global group controls still require owner authority.
Operators with `operator.write` also retain the separate archive, restore, and
stop controls for sessions they created or are assigned to, subject to session access checks.
New visible sessions belong to the verified person who requested them, even in a
conversation owned by someone else. This does not reassign the parent session.
Without a trusted requester, visible sessions remain agent-owned. When an agent
creates an automation for a verified requester, that person is recorded as its
human owner. Existing jobs are not reassigned on upgrade. Scheduling, management,
and execution still require their existing permissions. The agent can assign an
existing session to the trusted requester profile and verify the stored owner
with `sessions_list`.
This changes responsibility, not creator attribution or access. Unlinked or
asserted senders receive no requester profile: link the verified sender first
rather than guessing from a name or pasted ID. An owner-authorized agent can use
`sessions` with `action: "owner_profiles"` and a verified `githubAccountIds` selection
to resolve an existing canonical profile without visitor-management access. This
lookup does not prove or create a Discord or Slack identity link. An unresolved
assignee is a responsibility-metadata issue, not a permission denial: report it
separately and continue independently authorized work in a prepared workspace.
Unlinking takes effect on subsequent turns without a restart.

## GitHub connections

Open **Settings → Profile → GitHub accounts** to connect **My GitHub** without changing the **Shared agent account**, which every agent without its own account uses. An agent's account, own or shared, serves its commands, its authenticated dashboard data, and **Publish PR** unless you choose My GitHub. The page lists My GitHub, the shared agent account, and every agent with the account it uses and whether that is the shared account or its own. Viewing these connections does not require selecting an agent or configuring a default agent. Connecting a credential does not change your verified GitHub sign-in identity, display name, avatar, Git co-author credit preference, or OpenClaw permissions.

My GitHub requires an authenticated, durable Gateway profile, including the local owner profile. An identified operator with `operator.read` can manage only their own connection, even without administrative or general write access. Shared-secret devices using the owner profile share that connection. Use per-person sign-in for a team. Shared and per-agent connection changes still require `operator.admin`; administrators give an agent its own account, change it, or return it to the shared account from that agent's row. Changes apply to new replies; active replies keep their current account.

1. Choose **Connect My GitHub** on its row. Setup opens beneath the account it changes; administrators change the shared agent account or an agent's own account from those rows instead.
2. Open the displayed `github.com/login/device` link yourself and approve the one-time code. The Gateway verifies the account and keeps the credentials out of browser responses and agent context.
3. Alternatively, choose **Use a token instead** and supply an existing GitHub token. This also works for My GitHub and changes only your connection, not your profile or publishing preference. The Gateway verifies the account before replacing a working credential. Supplied tokens are not refreshed through OpenClaw's OAuth app; replace them when they expire or are revoked. GitHub organization restrictions and SSO still apply.
4. Check the connected account and access to the intended repository before publishing. A successful account check alone does not prove repository access.

### Inspect publication readiness

When `github_publish` is available under the current tool policy, use
`action: "readiness"` to inspect the current publishing session. Optionally supply
`publishingSessionKey` for a child of the current conversation and `requestId` for
one existing shared publication request. This read accepts no workspace, repository,
account, or new-request selector. The corresponding Gateway method is
`sessions.github.readiness`.

The result separates current read admission, source custody, bounded GitHub target
support, and shared request observation. It does not establish write permission,
credentials, an exact remote destination, CI, review, or merge readiness. A cached
target is labeled as cached. An ordinary working directory is not a managed
publication binding; select an existing bound session or separately authorize a
supported binding operation.

Observation does not refresh credentials, adopt or stage source, create a request,
retry publication, or settle an existing effect. It preserves cold database files
and sidecars. An authorized exact terminal receipt can remain observable even when
the current source is unavailable. A missing or unavailable exact receipt does not
prove that publication never ran: keep the original request identity and inspect
it rather than submitting again. Personal receipts remain private, and revoked
session or connection access fails the read instead of returning an unknown result.
Account discovery through `sessions.github.options` is unchanged.

### Publish with your account

Connect **My GitHub** once in **Settings → Profile → GitHub accounts**, then ask
the agent to publish a PR as you. The agent supplies the title and description
and calls `github_publish` with `publisher: "personal"`. By default, this prepares
the PR without pushing or publishing: use **Publish as me** to publish the saved
title and description. On **My GitHub**, enable **Allow conversational publishing**
to let an explicit chat request publish without the button. This per-person setting
is off by default. The Gateway uses
the authenticated requesting person's connection, not the session creator's.
The tool waits for the current turn's workspace handoff before publishing.
Existing profiles, conversations, sign-in and co-author settings are unchanged.
A missing personal connection asks you to connect it; it never substitutes the
shared account. Omitting `publisher`, or choosing `"shared"`, retains shared
publication behavior.

New publications create an open PR by default. Ask the agent to publish a draft to use `draft: true` on `github_publish`; omitting `draft` or setting it to `false` creates an open PR. This choice applies only when creating a PR. Publishing more changes to an existing PR preserves its current draft or open state.

The account arrow beside **Publish PR** appears only when both shared and personal accounts are available. Its compact menu shows account names and the selected account; the effective shared account remains the default. With only a shared account, use **Publish PR** directly. With only **My GitHub**, the **Publish as @account** button explicitly selects that account and requests publication in one click; discovery alone never selects personal credentials. If the same account is connected through both routes, the menu labels them separately. On mobile, account rows show each account's GitHub avatar, or its initials when the image cannot load. Personal publication requires an idle session with a reconciled worktree or accepted repository checkpoint.

An existing `gh` login in the Gateway's runtime environment is supported; connecting **My GitHub** is optional and does not replace that login. A login on your browser's computer does not automatically authenticate a remote Gateway. When no publication account is selectable, the row distinguishes missing credentials, failed or rate-limited account verification, and an unsupported session workspace. Follow the displayed recovery guidance instead of reconnecting for a verification or workspace failure. Session-scoped shared publication requires a session-owned worktree or repository workspace with a supported GitHub origin; ordinary agent `git` and `gh` commands remain separate from this publication eligibility check.

A local chat can publish a committed task checkout with `github_publish` and `workspacePath`. If the conversation has no publication workspace and omits `workspacePath`, the error asks the agent to retry with the known checkout's absolute path. OpenClaw creates one linked publication task per conversation and checkout, with its own managed checkout, and resumes the requesting conversation at its original workspace. Publishing the same checkout again, for example after fixing CI, updates that task's branch and PR with the checkout's newest commit; a rebased or amended checkout updates it too, including a rebase that changes ancestry without changing file contents. Publishing the task's own managed checkout, where the PR branch is checked out, updates the same branch and PR as well, also after a rebase or amend there. An existing publication task from an earlier version is reused when there is one matching task. If several tasks already use that checkout, publication identifies them for inspection instead of choosing a PR or creating another one. The source checkout stays unchanged, including when publication fails. Later work in another repository does not inherit that publication checkout. Retries use the original task and accepted snapshot without synchronizing newer source changes; status, PR metadata actions, and completion receipts remain available from the requesting conversation, including after a Gateway restart. If that task is deleted, retry reports the missing source; use the original request ID to inspect its receipt. A deliberately prepared PR keeps its own default target.

The requesting turn retains its original permission ceiling and current-access checks; task creation grants no extra tool, host-path, or GitHub permissions. Selecting a new checkout uses the existing workspace-path permissions: a folder inside an agent workspace, or, for callers with `operator.write`, a [managed worktree](/concepts/managed-worktrees) of an agent workspace or registered project that no session owns, such as one made with `openclaw worktrees create`. Other Gateway paths require `operator.admin`, and the refusal lists these choices. Publishing a checkout already owned by the conversation does not require `operator.admin`, even outside the agent's default workspace. Omit `workspacePath` or use its managed checkout path for that flow. In a writable sandbox-backed conversation, explicitly select an existing PR with `prepare_pr`; this keeps deliberate PR-workspace selection separate from one publication's custody. For conversations adopted by an earlier version, see [managed workspace recovery](/concepts/managed-worktrees#session-worktrees).

The composer shows either unpublished branch changes or PR rows. New changes replace earlier PR history, including changes made after merging on the same branch. The account arrow appears only while publication is idle and the account selection is unlocked. Publication recovery stays inside an unpublished branch row. When PR rows are visible, recovery appears separately because a session publication attempt does not necessarily belong to any listed PR. Failed attempts use a collapsed **Publication attempt failed** disclosure; expand it to inspect the original account, error, and recovery actions. When OpenClaw verifies that a failed shared attempt’s accepted changes are already published in the matching PR, it stops offering that obsolete failure as recovery—even after reloading or starting later work. The historical receipt remains unchanged and can still be read explicitly. Unpublished or unverified changes retain their failure; refreshing a receipt never retries publication. Pending status and confirmation details remain expanded. Successful publication shows a compact PR link until GitHub metadata supplies the normal PR row; it does not add a separate publication card.

If the Gateway rejects the selected account before accepting the first publication request, choose **Refresh publication**, review the current account, then explicitly publish again. An unknown outcome keeps the original account and request locked. For shared publication, **Refresh publication** looks up the receipt using the original invocation key; finding no receipt does not prove that the request never ran. **Retry publication** replays that same request without duplicating its effects. It does not switch accounts or start a new publication.

When Git rejects a push and OpenClaw verifies that the remote branch stayed unchanged, the receipt explains recognized reasons, such as a missing release note or a protected branch. If a remote hook rejects a push for an unknown reason, the receipt directs you to the repository’s push requirements. OpenClaw does not copy Git output or hook messages into these receipts.

Publication state survives navigation between chats, including when an inactive chat pane is unloaded. Split panes showing the same chat share its publication progress and retry. The page retains up to 32 publication attempts within the current authenticated Gateway connection. At capacity, existing retries remain available. Dismiss a completed PR row, or select **Choose a new publication** after a failed attempt, before starting another. Read-only operators can dismiss an observed completed result without publishing or confirming anything.

Shared publication progress comes from Gateway-owned receipts. **Check status** reads the recorded outcome without executing publication again. Receipt changes refresh the UI through the existing session event stream, with bursts coalesced behind an active request; recovering that event subscription also refreshes any pending observation. Reloading or reconnecting discovers the latest applicable shared receipt for the current session and workspace, including a completion missed while offline. Dismissing the completed PR row or choosing a new publication after failure acknowledges that terminal receipt for the current presentation, so a refresh does not immediately restore it. Completed shared requests can be recovered from the Gateway instead of retaining an offscreen browser operation. Personal receipts and confirmation remain bound to their original authenticated owner.

Queued shared publication also retains the person who requested it, their original permission ceiling, and any access grant required when the request was accepted. Expired or revoked guest access prevents further GitHub writes, including after a restart. A new invitation or later staff role does not authorize the old guest request. Saved work, existing PRs, and separately authorized requests remain intact. The Gateway can still record a GitHub result accepted before access ended; an unavailable readback keeps that original outcome pending for reconciliation.

Restart recovery does not hold Gateway readiness while waiting for GitHub. Independent local worktrees recover with bounded concurrency; requests within each worktree remain ordered, and an unconfirmed request keeps later recovery requests for that worktree waiting. Completed receipts are read from durable state without confirming them again with GitHub.

For requests backed by an access grant, moving one of the person's original email aliases to another profile also ends publication authority. Restoring the alias does not revive the old request. Display changes and aliases added after the request, including their later removal, do not cancel it.

Older unfinished shared requests without this requester binding require a new authorized publication request. Inspect their recorded or unconfirmed GitHub effects first. Published receipts remain readable, and a plugin that is still starting defers recovery until its original grant can be checked.

Pending session deletion blocks publication actions without discarding the original request. A failed deletion restores its retry. Confirmed deletion retires the attempt. The page clears this memory on reload or connection changes. Profile, session access, and workspace changes also retire affected browser state; they never retarget an existing Gateway request.

Shared publication also supports `operator.sessions.write` for the session creator. When the Gateway identifies a supported GitHub target in an owned session's managed worktree or repository workspace, session-only callers can use **Publish PR** without access to the broader PR list. A plain conversation or project folder alone does not make publication available. The Gateway rechecks the workspace, unpublished work, current access, and workflow restrictions before publishing. Shared results remain visible after refresh or reconnect.

Ordinary personal publication and confirmation require `operator.write` and current access to change the session. Connecting your account alone does not grant either permission.

An invited **Participate** turn can publish through the shared publisher when its role allows `github_publish`. It does not need a personal GitHub account and never uses a personal connection. Without a configured shared publisher, publication is unavailable. It can publish only the invited conversation or its own retained task source, without gaining `operator.sessions.write` or `operator.write`. Shared PR creation includes `Requested by <participant name> via OpenClaw`, and later metadata edits must preserve that attribution. Accepted requests retain the original participant's permission ceiling, including through child turns and recovery. Losing the invitation or publication permission stops queued publication; recording an already-observed GitHub result does not grant new authority.

Participants cannot select another publishing session, inspect through the full-write action, merge, or close PRs. PR reads and edits use the participant's own verified authorship or original shared publication, not the creator's or publisher's authority. A participant's `workspacePath` must be the current conversation's exact permitted root; it cannot select another host folder.

Personal GitHub is a Gateway-brokered publication connection, not a session-wide shell identity. Ordinary agent `git`/`gh` commands and repository previews and discovery keep their existing credential behavior. Model-initiated publication uses the shared account unless you ask to publish as you; invited-participant turns remain shared-only. OpenClaw cloud workers use the shared execution identity, never your personal connection. For a repository-only session, personal publication waits for the accepted Git-normalized checkpoint and is available while the worker is idle or after Stop, without a Gateway checkout. Remote sessions sourced from a Gateway worktree still require **Stop cloud device…** before personal publication. See [`tools.github`](/gateway/config-tools#tools-github) for shared agent execution.

For repository-only publication, the normal worker GitHub execution identity must be available and able to read the session repository and the PR base repository. These are the same repository unless the session publishes from a fork to its upstream parent; this does not require two identities or tokens. The worker integrates the accepted checkpoint with the current base using that execution identity. Your selected personal account still owns the final Gateway API, branch and PR writes. If the execution identity is missing or cannot read either repository, publication stops and keeps the failed request and checkpoint; it never forwards your personal token or silently uses anonymous access. Verify the execution account and its repository access, then use **Choose a new publication** to explicitly publish again. This requirement does not change ordinary worker Git or GitHub CLI capabilities.

The Gateway binds personal publication to your authenticated profile, the selected account, and the accepted worktree snapshot or repository checkpoint. Another participant's message cannot switch that account or authorize later work using your connection. If the account becomes unavailable or the workspace changes, publication stops with a recovery action instead of falling back to System or native credentials.

After a Gateway restart, unfinished personal publication requires your explicit confirmation before it continues. Confirmation reuses the original request. It checks for an already-created commit, pushed branch, or pull request, so a lost response does not blindly repeat the action. A changed connection or incompatible workspace requires a new, explicitly selected action. For a repository-only session, confirmation retains the original checkpoint even if later turns have completed. It never silently publishes those later changes.

Archived sessions do not offer personal-publication confirmation. Unarchive the session to restore an otherwise valid pending confirmation; recorded publication results remain visible.

If confirmation cannot access its state store, the Gateway reports a retryable unavailable result with the storage cause. If the workspace exclusion is held, the response names its recorded holder and lease epoch. Caller cancellation is reported separately and does not trigger an automatic retry. Retry uses the original request and accepted checkpoint.

### Disconnect and reconnect

Disconnecting My GitHub removes its usable local credentials and prevents unfinished personal work from using that connection. Reconnecting creates a new selection, even for the same GitHub account. Old requests do not acquire the new authorization automatically. Disconnecting does not rewrite published commits or revoke the application grant on GitHub. Revoke that grant separately in GitHub's application settings when needed.

Personal connections share the Gateway's existing trusted-host boundary. They prevent another participant from using your connection through the personal GitHub API. They do not isolate credentials from administrators, or from code with unrestricted access to the Gateway OS account. See [Operator scopes](/gateway/operator-scopes) and [Gateway security](/gateway/security).

## Profile appearance preferences

When a Control UI connection is bound to an authenticated Gateway profile, OpenClaw stores its theme, theme mode, and accent color per profile. They live in the existing `user_preferences` table in the shared state database. Those choices follow that person across devices without changing appearance for other people on the same Gateway.

Profile theme and theme mode preferences override their gateway-wide `ui.prefs` settings and otherwise fall back to the active theme's defaults. Plugin themes use namespaced IDs such as `space-pack/xenovessel`. Personal theme definitions created through the agent are stored in the same profile preference store and follow the profile across browsers. The `theme` tool and Appearance share one catalog and selection owner. Plugin hot reload updates that catalog and connected browsers without a Gateway restart. An unavailable plugin theme temporarily renders as Claw while its saved selection is retained. Legacy tweakcn imports are the exception: their palettes stay in the browser that imported them, and are never uploaded automatically. Selecting that local import never follows the profile. Accent precedence is the profile's `ui.accent` preference, gateway-wide `ui.prefs.accent`, `ui.seamColor`, and finally the active theme's default accent. Selecting a different theme in Appearance clears the profile font overrides and stores `ui.accent: "theme"`, explicitly selecting the theme palette without inheriting gateway accent colors. Restoring a default clears only the profile preference. Owner-profile preferences follow the owner across devices. Connections without a profile keep gateway-wide appearance behavior. Language and chat preferences continue using gateway configuration. Personal navigation uses the profile preference store described below.

## Personal navigation preferences

For an authenticated profile with write access, the Control UI stores sidebar
shortcut references and their order under `ui.railShortcuts` in the existing
`user_preferences` table. These preferences follow that profile across devices without rearranging another
person's navigation. They are independent of a session's shared metadata and do
not grant access to a referenced session, dashboard, plugin, or person.

The browser retains device-specific geometry and transient presentation. A profile
without saved shortcuts starts with an empty rail. Reading preferences never
imports shared navigation or pinned sessions, and only a user edit writes the
shortcut preference. After upgrading, older sidebar order and pins are ignored
and the rail starts empty. Old values remain stored; shortcuts saved under the
new preference remain unchanged.
Navigation changes on read-only connections or connections without a durable
profile stay browser-local rather than writing shared server configuration. See [Navigation rail](/web/control-ui/sessions-and-sidebar#navigation-rail).

The Sessions owner filter is stored separately in the browser for each Gateway
and profile. Without a saved choice it starts with **All owners**, including for
unresolved identities and connections without a durable profile; guests start with
**Involving me**.
Choosing **Involving me**, **All owners**, or a person changes that owner filter
directly.

## Write directives, not observations

Write one current imperative directive per entry. No metadata is required:

```md
- Prefer concise progress updates during implementation work.
```

Use these rules:

- Begin with an imperative such as `Always`, `Never`, or `Prefer`.
- Keep only current preferences in this file.
- Keep one behavioral instruction per directive.
- Store only details that improve assistance. Do not turn the file into a dossier.

PrefEval found that preference following degrades sharply in longer conversations, even with retrieval and prompting ([arXiv:2502.09597](https://arxiv.org/abs/2502.09597)). Restating a stable preference as a directive makes the expected behavior explicit at the point where the agent uses it.

## Supersede in place

When a preference changes, replace the old directive in its existing section. Do not keep contradictory directives in the file.

Before:

```md
- Prefer detailed explanations for every code change.
```

After:

```md
- Prefer concise implementation summaries unless more detail is requested.
```

If the change history matters, record it with an observation date in `memory/YYYY-MM-DD.md`, explicitly noting which preference replaced the old one. Keep that history out of the always-injected `USER.md`. HorizonBench reports that systems often select an originally stated preference after the user has changed it ([arXiv:2604.17283](https://arxiv.org/abs/2604.17283)). Append-only contradictory history recreates that failure mode.

## Choose the right file

| Information                                                                      | Store it in                                    |
| -------------------------------------------------------------------------------- | ---------------------------------------------- |
| Stable preference or communication style                                         | `USER.md`                                      |
| Relationship or active-project fact that changes how the user should be assisted | `USER.md`                                      |
| Durable non-profile fact, decision, or lesson                                    | `MEMORY.md`                                    |
| Detailed observation or running context                                          | `memory/YYYY-MM-DD.md`                         |
| Event-conditioned future action                                                  | [Standing intents](/concepts/standing-intents) |
| Exact-time or recurring action                                                   | [Scheduled task](/automation/cron-jobs)        |

## Keep it compact

`USER.md` has a fixed 4,000-character bootstrap cap, smaller than the general per-file budget. The `agents.defaults.bootstrapMaxChars` and `agents.entries.*.bootstrapMaxChars` settings can only lower this cap for `USER.md`; they cannot raise it. Profile guidance is meant to stay directive-sized so it cannot crowd project rules or durable facts out of the shared prompt budget.

The loader treats this file as plain text: headings, whitespace, HTML comments, and superseded entries all count toward the cap. It does not parse `observed` dates or filter `status: superseded`. The older dated-comment format was bookkeeping for humans and the model, not a runtime freshness, priority, or expiration mechanism. Existing files still load, but remove that metadata when compacting them.

Over-budget shared files are truncated from the middle, so an active directive can be omitted. Personal files are omitted entirely when over budget, as described above. Increasing the general per-file limit cannot bypass the fixed USER cap.

When `USER.md` approaches the cap:

1. Remove metadata comments and superseded directives; preserve useful history in daily memory first.
2. Move durable facts and lessons that do not change how you should be assisted into `MEMORY.md`.
3. Move detailed observations and running project context into daily `memory/YYYY-MM-DD.md` files.
4. Use [standing intents](/concepts/standing-intents) for event-conditioned future actions, so the trigger stays injected without the full detail.

`MEMORY.md` is injected with the workspace bootstrap under the normal per-file budget in eligible private sessions — subagent, cron, group, and channel sessions omit root memory, and memory without trusted provenance is filtered out (see [Memory provenance](/concepts/memory-provenance)). Daily memory files are retrieved on demand, so detail moved to daily memory stays reachable without spending the always-injected `USER.md` budget. When the fixed cap limits `USER.md`, `openclaw doctor` names the cap and recommends compacting the file. If the shared total budget also limits injection, Doctor keeps the advice to reduce total bootstrap content or tune `bootstrapTotalMaxChars`.

## Related

- [Memory overview](/concepts/memory)
- [Memory architecture](/concepts/memory-architecture)
- [Standing intents](/concepts/standing-intents)
- [Agent workspace](/concepts/agent-workspace)
