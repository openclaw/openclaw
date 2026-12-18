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

OpenClaw loads `USER.md` beside `MEMORY.md` at session start. It has its own small bootstrap budget, and edits are picked up on later turns. If the file is absent, startup continues without it.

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

An opted-in agent loads `~/openclaw-user/USER.md` instead of its workspace
`USER.md`. Agents without `sharedUserDir` keep their own. The file is read on every
turn, confined to that directory, and the `USER.md` cap and personal files below
still apply. Workspace file tools and **Agents → Files** do not show the directory;
edit the file directly. If it is missing, the agent runs without a `USER.md` and
logs a warning.

## Personal USER files on a shared Gateway

Single-user Gateways use only the workspace-root `USER.md`, editable in
**Agents → Files**. They do not expose the personal instructions editor or tool.
An existing per-profile file is left on disk, not merged into the root file.

Personal files are available only when the Gateway has at least two distinct,
unmerged person profiles. The shared Owner profile does not count. After the
roster changes, reconnect the Control UI.

Open **Settings → Profile → Personal instructions**, choose an agent in the
Settings sidebar's agent selector, and save your preferences. This requires an
authenticated profile and `operator.read` or `operator.sessions.read` (or their
implied write/admin scopes). The editor always edits the signed-in person's file,
not the chat owner's, and cannot edit another person's file or shared defaults.

You can also ask an agent in any authenticated Gateway chat to update your
personal instructions. The `personal_instructions` tool reads or updates the
**requesting person's** file in the selected agent's workspace; the session
owner, task directory, and model-supplied profile IDs never choose the target.
Runs without a live authenticated requester cannot use it. On a multi-user
Gateway, a token/password or device-token shared-owner login edits the shared
owner profile's file; use individual sign-in to keep people's files separate.

Saves check the version you loaded. If another editor changed the file, keep a
copy of your draft and reload. Conflict detection against host-side editors is
best effort, so avoid editing the same file from the UI and a host process at
once. Personal instructions must fit the 4,000-character bootstrap budget (or a
lower configured budget). Do not store secrets. Remotely hosted agent workspaces
report an error instead of saving.

Keep the workspace-root `USER.md` for shared defaults. Personal preferences live
at `users/<canonical-profile-id>/USER.md` in the **agent workspace**, not the
task's Git worktree. For manual editing, get the profile ID from the Gateway's
authenticated profile/People data, not from a display name, GitHub login, email,
or pasted ID. Worktree sessions load the same personal file.

Each session selects **one personal `USER.md`**: the assigned human owner's file
first, otherwise the authenticated human creator's file. For eligible external
chat turns, OpenClaw loads the shared file first and the personal file second. The
personal file overrides conflicting shared user preferences, not project rules or
security policy.

Codex connections without a managed inference relay use shared workspace
preferences only, because native thread instructions can be inherited by child
agents. See [Codex workspace bootstrap files](/plugins/codex-harness-reference/workspace-bootstrap-files#skills-persona-and-memory-without-a-managed-relay).

Reassigning the session changes personal context on the next new turn. Messages
from other participants keep the session's selection. After a profile merge, move
the preferences to the surviving profile's directory yourself; OpenClaw does not
merge files.

Without a file or qualifying human identity, only shared defaults load. A human
assignment without a profile ID does not fall back to the creator. Display labels,
channel sender IDs, and agent owners cannot select a personal file. Internal turns
in the same session (subagent completions, `sessions_send`, goal continuation,
cron and restart wakes) use the session's selection. Isolated cron sessions use
shared defaults only, and subagent sessions never receive a personal `USER.md`.

Symlink aliases are not accepted. A personal file that does not fit the
4,000-character USER budget (or a lower configured per-file or total budget) is
omitted with a warning, not partially injected. Harness bootstrap settings still
apply, such as the embedded runner's `contextInjection: "never"` and lightweight
bootstrap modes; the `always` and `continuation-skip` modes both refresh personal
instructions on later turns. Per-person selection works in the local embedded,
generic CLI, and native Codex paths. ACP agents, realtime sessions, and remote
worker execution do not support it.

This is **prompt selection, not filesystem secrecy**. Workspace tools, trusted
plugins, shared transcripts, and earlier responses can expose other context. Do
not store secrets in these files.

## Gateway profile and GitHub credit

Your authenticated Gateway profile is separate from `USER.md`. Open **Settings → Profile → Identity** to set the display name and avatar shown to other people. A custom avatar wins over a verified GitHub photo; without an upload, the GitHub photo is used, then Gravatar. Person names display as the saved display name, then the verified GitHub login, otherwise **Person**.

Authenticated users can read and edit their own display name, avatar, and Git co-author credit preference with `operator.read`, `operator.sessions.read`, or their implied write/admin scopes. Session-only users can load avatars by exact profile ID. This does not grant the People roster, emails, roles, or account metadata.

In authenticated Control UI chat, the agent receives the requester's verified
primary GitHub login and profile URL in `requester_profile.github` when available,
including the host for Enterprise accounts. It contains only that requester's
public identity and grants no GitHub or Gateway permissions. Names or profile IDs
pasted into a message cannot establish an identity.

### Member and administrator controls

| Members control for themselves                                   | Administrator or verified-provider controls                                |
| ---------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Display name and avatar                                          | Editing another person’s profile                                           |
| Git co-author credit consent and personal appearance preferences | Roles, permission ceilings, invitations, and server-wide settings          |
| Personal instructions, where available                           | Shared agent instructions and defaults                                     |
| Their own GitHub connection through verified sign-in             | Verified identity claims, email/channel identity links, and profile merges |

A display name or avatar is presentation, not proof of identity or authority.
Verified GitHub identity is read-only.

A single-user Gateway gives unidentified operator connections one durable local owner profile, shared across devices and tabs. The host account's full name fills an unset display name; otherwise the UI shows **Owner** until you set one. The owner profile has no email, cannot be merged with a personal profile, and cannot be assigned an operator role. If an older build merged the owner profile into a person, connections stay unidentified and log a repair hint: run `openclaw doctor --fix`, then reconnect.

When `gateway.roles` is configured, unidentified operators receive the owner profile only with token or password authentication. Other connections need a profile-backed sign-in. Authenticated CLI clients keep the same owner. Node and synthetic connections get no owner profile.

The Control UI labels the owner profile **Shared owner** (for example, **Alex · Shared owner**) and explains that it is not a personal sign-in.

On macOS, an owner without a saved avatar uses the Gateway host account's user picture. Uploading an avatar overrides it. Restart the Gateway after changing the macOS picture.

GitHub-backed sign-in is supported through Cloudflare Access and Tailscale Serve. For Cloudflare Access, the Gateway accepts identity enrichment only after successful `trusted-proxy` authentication with the Access email header and a required Access assertion header, and requires the Access identity email to match the proxy principal. The account ID comes from the GitHub identity provider or a configured [trusted OIDC claim](/gateway/cloudflare-access#verified-github-credit-through-oidc). For Tailscale Serve, the Gateway resolves the GitHub-backed Tailscale login through GitHub. Both record the numeric account ID and current login.

OIDC without a trusted GitHub claim keeps email-only sign-in. Conflicting identities require explicit administrator linking.

[Enterprise browser delegation](/gateway/trusted-proxy-auth#enterprise-browser-delegation)
uses the OCE Principal instead of an email alias, and each Principal gets its own
profile. Email linking and profile merges cannot combine these identities; attach
sign-in methods to the same account in OCE. Separate profiles do not isolate Agent
execution, files, or credentials.

Enterprise GitHub sign-in uses `gateway.github.host` to admit `github:<host>:<account-id>` principals from the trusted sign-in proxy (with the `x-factory-*` ingress headers). Set it to your enterprise hostname; the default `github.com` does not admit enterprise principals. Enterprise accounts stay separate from github.com accounts, even with matching numeric IDs, and do not match public-GitHub operator-role rules.

For a new profile or an unset display name, OpenClaw uses the public name from the verified GitHub account, then the sign-in provider's name. A saved name is replaced only when it exactly matches the current GitHub login.

The **GitHub account** row is read-only. Generic trusted proxies, token, password, and unauthenticated connections cannot claim a GitHub account, and agent or tool GitHub credentials are never used for this identity. Public GitHub lookups use `gateway.controlUi.github.token`, or `GH_TOKEN` / `GITHUB_TOKEN` when none is configured, to avoid the anonymous API quota. The Cloudflare Access assertion is never persisted, logged, or exposed.

Cloudflare Access account lookups share a 15-minute in-memory GitHub metadata cache. Tailscale username lookups are not cached.

When [operator roles](/gateway/operator-scopes#named-operator-roles) are configured, identity verification completes before the connection is admitted. If verification is unavailable, the connection returns a retryable profile-verification error, and GitHub rate limits are named explicitly. During a GitHub outage, existing verified profiles keep working; first-time users must wait for verification.

On GitHub rate limits, requests using the same credential pause until GitHub's `Retry-After` deadline, or the primary reset when quota is exhausted (60 seconds for secondary limits without `Retry-After`). Control UI reconnects honor that delay. If verification stays unavailable, ask an administrator to check the configured service credential and other workloads sharing its quota.

Without operator roles, identity lookup runs after sign-in, so connection status stays available while profile and session work waits. Rate limits and network failures return retryable unavailability. GitHub login renames are matched by numeric account ID.

An administrator can link profiles belonging to the same person through `users.linkEmail` or `users.merge`. A merged profile keeps all verified GitHub accounts, and either account resolves to the same person. The target keeps its primary GitHub account for public identity and Git credit; an unverified target inherits the source primary. People are never merged automatically.

**Downgrade risk:** older builds can discard secondary account links or split the person again, and re-upgrading does not restore them. Keep a backup before downgrading.

**Linked emails** are for sign-in and profile linking, not Git co-author credit.

**Git co-author credit** is one profile-wide preference, on by default for verified accounts. It adds the verified account's public GitHub noreply address to commits created from shared sessions. OpenClaw never requests or stores a private GitHub email for this. An unlinked GitHub account has its own profile and preference.

A shared Gateway behind Keycloak can identify users without a verified GitHub
identity. An administrator can import a complete co-author name/email pair
through [trusted-proxy credit headers](/gateway/trusted-proxy-auth#organization-co-author-defaults),
for example from a Keycloak proxy's name, email, and email-verification claims.
These are commit details, not a verified GitHub account or an authorization input.

Profile shows the imported pair read-only as organization-supplied. Enable **Git
co-author credit** explicitly before the email becomes public in commit history;
the default-on preference does not publish proxy-supplied details. There are no
editable co-author fields. Later sign-ins refresh the pair; missing or invalid
claims clear it. Profile merges keep an explicit target opt-out.

For Enterprise GitHub sessions, credit uses the commit address verified by the sign-in broker, only for the configured enterprise host and while the credit preference allows it. The address appears in commit history but not in profile responses. No enterprise noreply address is synthesized; a missing verified address withholds credit. Publication selects contributors from the publishing account's host.

When your profile has prompted a session, commits from that session's runs get your `Co-authored-by` trailer if you have an eligible credit identity and credit enabled. Remote identities, agents, bots, and the configured primary Git author are excluded. Contributors are ordered by contribution, highest first. At most 32 contributors are credited.

Delegated tasks keep a snapshot of the originating session's human contributors (up to 32), carried through nested delegations. People who join the source later are not added. Each credit email is credited once. Sidebar parent links do not transfer credit.

The main session can route unrelated DMs, groups, and threads, so it credits only the current verified requester. If none is available, it adds no credit. Use a separate task session to collect a shared contributor set.

The snapshot survives session resets and is deleted with the child session. Incognito sessions never carry credit.

When a task session has someone to credit, its system prompt lists the exact trailers and tells the agent to add them to commits. The Codex runtime receives the same block. Main uses per-turn runtime context for the current requester instead. For task sessions, the Gateway publication broker adds the same credit to its commits and pull requests, and pull requests end with a link to the session when the Gateway has an external HTTPS session URL. Publishing directly from main adds no automatic human credit. OpenClaw does not wrap `git` or install hooks, so direct Git commands rely on the agent following the instruction.

Turning **Git co-author credit** off stops attribution for future runs. Gateway-managed publication checks consent before each commit, push, or pull request write and stops if eligibility changes. Existing commits are not rewritten.

## Optional OpenClaw pull request attribution

Open **Settings → Profile → Identity** and enable **Add OpenClaw attribution to
pull requests** to mark new PRs requested from your profile. It is off by default,
separate from **Git co-author credit**, and needs no verified GitHub account.

When enabled, new pull request descriptions include this footer:

> 🦞 Made with [OpenClaw](https://openclaw.ai)

The footer is added only when the Gateway publisher creates a PR, not when it
edits or updates an existing PR. It does not share the session.

For one PR without attribution, ask the agent to omit the marker. For managed
publication, include `<!-- openclaw:attribution=off -->` in that PR's description.
Incognito sessions do not add attribution.

For PRs created through the GitHub CLI or shell, the agent receives attribution
instructions only for requests from a requester who enabled the preference. This
relies on the agent following instructions. If an older session still carries
attribution guidance you no longer want, start a new session.

## Merging duplicate profiles

The Gateway directory method `users.list` requires `operator.read`. Its optional
`githubAccountIds` filter accepts up to 500 unique positive safe integers. The
response adds `githubProfiles` with the requested verified account IDs and their
primary `profileId` matches. Missing IDs have no match.

Use [`openclaw users`](/cli/users) to list profile IDs and merge duplicate profiles
belonging to the same person. Both linking and merging require `operator.admin`.

```bash
openclaw users list
openclaw users merge <duplicate-profile-id> --into <surviving-profile-id>
```

Use `openclaw users link-email <email> --to <profile-id>` to move one email alias.
It merges the previous profile only when that profile loses its last email. Use
`users merge` to merge the entire duplicate. The Gateway method is `users.merge`
with `sourceProfileId` and `targetProfileId`.

The survivor keeps its role, display name, and primary identity; a target without
a verified primary GitHub account inherits the source primary. Email aliases,
provider identities, and channel links move to the survivor. Survivor preferences
win; source-only preferences transfer. Personal model accounts transfer, with the
survivor's choices winning. The survivor's GitHub connection wins, otherwise it
inherits the source connection. An avatar transfers only when the survivor has
none. Personal `USER.md` files are not combined.

The retired profile becomes an alias of the survivor. Both IDs must exist and
differ, the target must be a current unmerged profile, and neither may be the
shared **Owner**. Repeating a merge succeeds without changes. If the source already
points to a different profile, the request fails and names that survivor.

Historical records keep their original profile IDs. Privileged work bound to the
retired profile is rejected and needs a fresh request. Affected connections may
need to reconnect.

## Channel identity links

With token or password access, create a person without signing them in or linking a channel. Names can repeat. Use the returned `profileId` with `users.linkChannelIdentity`. Display names, usernames, and `session.identityLinks` never establish identity.

These methods require `operator.admin`:

| Method                        | Parameters              | Result                                    |
| ----------------------------- | ----------------------- | ----------------------------------------- |
| `users.create`                | `displayName`           | New `profileId`                           |
| `users.linkChannelIdentity`   | `profileId`, `identity` | The primary profile ID and saved identity |
| `users.listChannelIdentities` | `profileId`             | `links` for that profile                  |
| `users.unlinkChannelIdentity` | `profileId`, `identity` | `removed`                                 |

Administrators can also create links by:

- Approving a DM access request in **Settings → Channels → DM access requests**
  with **Link to person** set to **This is me** or another person. See
  [Approve from the Control UI](/channels/pairing#approve-from-the-control-ui).
- Choosing **Set up my operator account** during Control UI channel setup while
  signed in as an administrator. See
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

Use the exact configured account ID and immutable sender ID. The same sender ID on another account is a different binding. Repeating a link is safe. A link owned by another profile must be unlinked from that profile first. The shared **Owner** profile cannot receive links.

A linked person can opt in to receive Control UI notifications as direct messages on that account under **Settings → Notifications → Chat apps**. See [chat app notifications](/web/notifications#receive-notifications-in-chat-apps).

Links follow profile merges. Linking does not rename or merge people, rewrite transcript attribution, assign session ownership, or change session visibility.

A linked person can steer their own active session from both the Control UI and
channels, even when the channel has fewer permissions or collaborative steering
is disabled. The active run keeps its original requester and permissions; a new
run uses the submitting person's current policy. The shared Owner profile cannot
do this. Shared-credential WebUI access has a separate rule: with collaborative
steering disabled, both sides need current owner authority. See
[Steering scope](/concepts/queue-steering#scope).

Every linked sender whose effective operator role includes `operator.admin` receives channel-owner authority automatically, with no extra `gateway.auth.identityScopes` grant. Without configured operator roles, a matching administrative identity-scope grant supplies this instead; a configured nonadmin role prevents that fallback. Removing the link, demoting the person, or removing the role's admin scope revokes it. Explicit `commands.ownerAllowFrom` entries remain independent. See [Operator scopes](/gateway/operator-scopes).

A managed update started under a person-access grant keeps that grant through
the update. See [Restart handoff](/cli/update/how-updates-run#restart-handoff).

Channel policies and command allowlists still apply, including to native commands. Changing an identity link or role requires a fresh request.

### Connect your own channel account

A signed-in person can link their own channel account from **Profile → Channel accounts** in the Control UI, without an administrator.

1. Click **Connect** next to the channel account. The Gateway issues a single-use code, such as `ABCD-EFGH`, bound to your profile and that channel account.
2. In a direct message to the bot on that account, send `link ABCD-EFGH` as the whole message. The hyphen and letter case are optional.
3. The bot confirms the link. The message does not start an agent turn.

Click **Remove** to delete your own link on an account.

- Codes expire after 10 minutes and work once. A new code for the same account replaces the previous one. Each profile can request five codes per 15 minutes.
- Restarting the Gateway invalidates every outstanding code.
- Only direct messages redeem a code. A code posted in a group or channel is spent without linking anything.
- The code is accepted only from senders the channel's access policy already admits, such as `dmPolicy` allowlists or approved pairing. With an open DM policy, anyone with the code can redeem it, so don't share it.
- The channel must verify the sender's immutable native ID. Otherwise the bot replies that it can't verify the account.
- A sender already linked to a profile is refused. Remove the existing link first.
- The shared **Owner** profile can't issue or redeem codes.

A linked account acts with your permissions. If your role includes `operator.admin`, the linked account also receives channel-owner authority.

These operations use the `users.channelIdentity` method, which requires `operator.sessions.read` on your own profile and never accepts a target profile:

| `action`     | Parameters               | Result                                                           |
| ------------ | ------------------------ | ---------------------------------------------------------------- |
| `status`     | optional `channelId`     | `accounts` with `channelId`, `label`, `accountId` and your links |
| `code`       | `channelId`, `accountId` | `status: "pending"`, `code`, `expiresAt` (epoch milliseconds)    |
| `disconnect` | `channelId`, `accountId` | Removes your links and any outstanding code on that account      |

Without `channelId`, `status` covers every configured channel. Discord can also use its browser sign-in actions (`start`, `poll`, `cancel`) when configured.

Downgrading disables recognition of these links without deleting them.

### Assign to me from a channel

Link the sender to their profile with `users.linkChannelIdentity`. For Slack, use
`channelId: "slack"`, the configured account ID, and the native user ID (for
example, `senderId: "U0123456789"`). Direct Socket Mode and signature-verified
HTTP delivery authenticate the sender; relay delivery does not. Discord's verified
native senders work the same way. X uses `channelId: "x"`, the configured account
ID, and the immutable API `author_id`.

The next verified message turn includes the primary profile ID and display label
in the per-turn conversation info. For example, a linked person whose role
includes `operator.admin` can ask, "Assign this session to me." The agent calls
`sessions` with `action: "assign_owner"`, `ownerType: "human"`, and `ownerId` set
to that profile ID. Names, emails, and IDs pasted into messages do not establish
the requester.

A linked nonadmin sender can also use `assign_owner`; settings, reset/delete, and
global group controls still need owner authority. New visible sessions belong to
the verified person who requested them. Without a trusted requester, they stay
agent-owned. Automations an agent creates for a verified requester record that
person as owner. Check the stored owner with `sessions_list`. Ownership changes
responsibility, not access.

Unlinked senders get no requester profile; link them first. An owner-authorized
agent can resolve a profile with `sessions` `action: "owner_profiles"` and
`githubAccountIds`. Unlinking takes effect on the next turn.

## GitHub connections

Open **Settings → Profile → GitHub accounts** to connect **My GitHub** without changing the **Shared agent account**, which every agent without its own account uses. An agent's account serves its commands, its dashboard data, and **Publish PR** unless you choose My GitHub. The page lists My GitHub, the shared agent account, and every agent's account. Connecting does not change your sign-in identity, Git co-author credit, or permissions.

My GitHub requires an authenticated, durable Gateway profile, including the local owner profile. An operator with `operator.read` can manage their own connection. Shared-secret devices using the owner profile share that connection, so use per-person sign-in for a team. Shared and per-agent connection changes require `operator.admin`. Changes apply to new replies.

1. Choose **Connect My GitHub** on its row. Administrators change the shared agent account or an agent's own account from those rows.
2. Open the displayed `github.com/login/device` link and approve the one-time code. Credentials stay out of browser responses and agent context.
3. Check the connected account before using it. Personal connections use device authorization. Shared and per-agent connections also accept a PAT.

### Inspect publication readiness

When `github_publish` is available, use `action: "readiness"` to inspect the
current publishing session. Optionally pass `publishingSessionKey` for a child of
the current conversation and `requestId` for an existing shared publication
request. The Gateway method is `sessions.github.readiness`.

The result reports read access, source state, GitHub target support, and shared
request status. It does not confirm write permission, credentials, CI, review, or
merge readiness. A cached target is labeled as cached. An ordinary working
directory is not a publication binding.

Readiness never creates, retries, or settles a publication. A missing receipt does
not prove publication never ran: keep the original request ID and inspect it
instead of submitting again. Account discovery uses `sessions.github.options`.

### Publish with your account

New publications create an open PR by default. Ask for a draft to use `draft: true` on `github_publish`. This applies only when creating a PR; updates keep the PR's current state.

The account arrow beside **Publish PR** appears only when both shared and personal accounts are available; the shared account is the default. With only **My GitHub**, **Publish as @account** selects that account and publishes in one click. Personal publication requires an idle session with a reconciled worktree or accepted repository checkpoint.

An existing `gh` login in the Gateway's environment is supported; **My GitHub** is optional. A login on your browser's computer does not authenticate a remote Gateway. When no account is selectable, the row says whether credentials are missing, verification failed or was rate-limited, or the workspace is unsupported. Shared publication requires a session-owned worktree or repository workspace with a supported GitHub origin. Ordinary agent `git` and `gh` commands are separate.

A local chat can publish a committed checkout with `github_publish` and `workspacePath`. If the conversation has no publication workspace and omits `workspacePath`, the error asks for the checkout's absolute path. OpenClaw creates one publication task per conversation and checkout, with its own managed checkout. Publishing the same checkout again, for example after fixing CI or a rebase, updates that task's branch and PR. If several tasks already use the checkout, publication lists them instead of choosing. The source checkout is never changed. Retries reuse the original snapshot. If the task is deleted, use the original request ID to inspect its receipt.

The requesting turn keeps its permissions; publication grants no extra tool, host-path, or GitHub access. A new checkout must be inside an agent workspace, or, with `operator.write`, an unowned [managed worktree](/concepts/managed-worktrees) such as one made with `openclaw worktrees create`. Other Gateway paths require `operator.admin`. Publishing a checkout the conversation already owns does not. In a writable sandbox-backed conversation, select an existing PR with `prepare_pr`. For conversations adopted by an earlier version, see [managed workspace recovery](/concepts/managed-worktrees#session-worktrees).

The composer shows either unpublished branch changes or PR rows. Failed attempts appear under **Publication attempt failed**; expand it for the account, error, and recovery actions. A failed attempt whose changes are already in the matching PR is no longer offered for recovery.

If the Gateway rejects the selected account before accepting the request, choose **Refresh publication**, review the account, and publish again. An unknown outcome keeps the original account and request locked. **Refresh publication** looks up the receipt; finding none does not prove the request never ran. **Retry publication** replays the same request without duplicating effects and does not switch accounts.

When Git rejects a push and the remote branch is unchanged, the receipt explains known reasons such as a missing release note, a protected branch, or a failed branch update. A locked branch can cause Git's "reference already exists" rejection even for a fast-forward. For an unknown hook rejection, check the repository's push requirements. Raw Git output is not copied into receipts.

Publication state survives navigation between chats. The page keeps up to 32 publication attempts per connection. At capacity, dismiss a completed PR row or select **Choose a new publication** before starting another.

**Check status** reads the recorded outcome without publishing again. Reloading shows the latest shared result for the session, including one completed while you were offline. Personal receipts and confirmation stay bound to their owner.

Queued shared publication keeps the requester's original permissions. Expired or revoked guest access stops further GitHub writes, and a new invitation does not revive the old request. Moving one of the requester's original email aliases to another profile also ends it. Older unfinished requests without a recorded requester need a new authorized request; inspect their recorded effects first.

Pending session deletion blocks publication actions.

Shared publication also works with `operator.sessions.write` for the session creator, when the Gateway finds a supported GitHub target in an owned session's managed worktree or repository workspace. A plain project folder is not enough.

Personal publication and confirmation require `operator.write` and access to change the session.

An invited **Participate** turn can publish through the shared publisher when its role allows `github_publish`, never through a personal connection. Without a shared publisher, publication is unavailable. It can publish only the invited conversation or its own task source. Shared PR creation includes `Requested by <participant name> via OpenClaw`, and later edits must keep it. Losing the invitation stops queued publication; a started publication may finish. Participants cannot select another publishing session, merge, or close PRs, and their `workspacePath` must be the conversation's exact permitted root.

Personal GitHub is a Gateway-brokered publication connection, not a shell identity. Agent `git`/`gh` commands and model-initiated publication keep their existing credentials. OpenClaw cloud workers use the shared execution identity. For a repository-only session, wait for the turn's accepted checkpoint; personal publication then works while the worker is idle or after Stop. Remote sessions sourced from a Gateway worktree need **Stop cloud device…** first. See [`tools.github`](/gateway/config-tools#tools-github) for shared agent execution.

For repository-only publication, the worker's GitHub execution identity must be able to read the session repository and the PR base repository. Your personal account still performs the final branch and PR writes. If the execution identity is missing or lacks access, publication stops and keeps the request; it never forwards your token. Fix access, then use **Choose a new publication**.

Personal publication is bound to your profile, the selected account, and the accepted snapshot. Another participant cannot switch the account. If the account becomes unavailable or the workspace changes, publication stops with a recovery action.

After a Gateway restart, unfinished personal publication needs your confirmation. Confirmation reuses the original request and checks for an existing commit, branch, or PR, and keeps the original checkpoint. A changed connection or workspace requires a new action. Archived sessions do not offer confirmation; unarchive to restore it.

If confirmation cannot reach its state store, the Gateway reports a retryable error with the cause, or names the current holder if the workspace is locked.

### Disconnect and reconnect

Disconnecting My GitHub removes its local credentials and stops unfinished personal work from using it. Reconnecting creates a new connection, even for the same account; old requests do not use it. Disconnecting does not rewrite commits or revoke the app grant on GitHub; revoke it in GitHub's application settings.

Personal connections keep other participants from using your connection, but do not isolate credentials from administrators or code with full access to the Gateway OS account. See [Operator scopes](/gateway/operator-scopes) and [Gateway security](/gateway/security).

## Profile appearance preferences

When a Control UI connection has an authenticated profile, OpenClaw stores its theme, theme mode, and accent color per profile in the `user_preferences` table, so they follow that person across devices.

Profile theme settings override gateway-wide `ui.prefs` and otherwise use the active theme's defaults. Plugin themes use namespaced IDs such as `space-pack/xenovessel`. Personal themes created through the agent follow the profile. The `theme` tool and Appearance share one catalog. An unavailable plugin theme renders as Claw while the selection is kept. Legacy tweakcn imports stay in the browser that imported them. Accent precedence is the profile's `ui.accent`, then `ui.prefs.accent`, then `ui.seamColor`, then the theme default. Selecting a theme in Appearance clears profile font overrides and stores `ui.accent: "theme"`. Connections without a profile use gateway-wide appearance. Language and chat preferences use gateway configuration.

## Personal navigation preferences

For an authenticated profile with write access, the Control UI stores sidebar
shortcuts and their order under `ui.railShortcuts` in `user_preferences`. They
follow the profile across devices and grant no access to referenced items.

A profile without saved shortcuts starts with an empty rail. Read-only connections
and connections without a durable profile keep navigation changes in the browser.
See [Navigation rail](/web/control-ui/sessions-and-sidebar#navigation-rail).

The Sessions owner filter is stored in the browser per Gateway and profile. It
starts at **All owners**; guests start at **Involving me**.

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

If the change history matters, record it with an observation date in `memory/YYYY-MM-DD.md`, noting which preference replaced the old one. Keep that history out of `USER.md`. HorizonBench reports that systems often select an originally stated preference after the user has changed it ([arXiv:2604.17283](https://arxiv.org/abs/2604.17283)).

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

`USER.md` has a fixed 4,000-character bootstrap cap, smaller than the general per-file budget. `agents.defaults.bootstrapMaxChars` and `agents.entries.*.bootstrapMaxChars` can only lower this cap for `USER.md`, not raise it.

The loader treats the file as plain text: headings, whitespace, HTML comments, and superseded entries all count toward the cap. It does not parse `observed` dates or `status: superseded` metadata; remove that metadata when compacting.

Over-budget shared files are truncated from the middle, so an active directive can be lost. Personal files are omitted entirely when over budget.

When `USER.md` approaches the cap:

1. Remove metadata comments and superseded directives; preserve useful history in daily memory first.
2. Move durable facts and lessons that do not change how you should be assisted into `MEMORY.md`.
3. Move detailed observations and running project context into daily `memory/YYYY-MM-DD.md` files.
4. Use [standing intents](/concepts/standing-intents) for event-conditioned future actions, so the trigger stays injected without the full detail.

`MEMORY.md` is injected under the normal per-file budget in eligible private sessions; subagent, cron, group, and channel sessions omit it. Daily memory files are retrieved on demand. When the cap limits `USER.md`, `openclaw doctor` names the cap and recommends compacting the file. If the shared total budget also limits injection, Doctor suggests reducing total bootstrap content or tuning `bootstrapTotalMaxChars`.

## Related

- [Memory overview](/concepts/memory)
- [Memory architecture](/concepts/memory-architecture)
- [Standing intents](/concepts/standing-intents)
- [Agent workspace](/concepts/agent-workspace)
