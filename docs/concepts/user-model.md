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

`USER.md` is an optional file in an agent workspace. It stores stable preferences, communication style, relationships, and active-project context as directives for future sessions. OpenClaw loads it beside `MEMORY.md` at session start and picks up edits on later turns.

## Write directives, not observations

Write one current imperative directive per entry. No metadata is required:

```md
- Prefer concise progress updates during implementation work.
```

- Begin with an imperative such as `Always`, `Never`, or `Prefer`.
- Keep one behavioral instruction per directive.
- Store only details that improve assistance. Do not turn the file into a dossier, and do not store secrets.

## Supersede in place

When a preference changes, replace the old directive in its existing section. Do not keep contradictory directives. If the history matters, record it in `memory/YYYY-MM-DD.md`.

## Choose the right file

| Information                                                                      | Store it in                                    |
| -------------------------------------------------------------------------------- | ---------------------------------------------- |
| Stable preference or communication style                                         | `USER.md`                                      |
| Relationship or active-project fact that changes how the user should be assisted | `USER.md`                                      |
| Durable non-profile fact, decision, or lesson                                    | `MEMORY.md`                                    |
| Detailed observation or running context                                          | `memory/YYYY-MM-DD.md`                         |
| Event-conditioned future action                                                  | [Standing intents](/concepts/standing-intents) |
| Exact-time or recurring action                                                   | [Scheduled task](/automation/cron-jobs)        |

`MEMORY.md` is loaded only in eligible private sessions; subagent, cron, group, and channel sessions omit it. Daily memory files are retrieved on demand.

## Keep it compact

`USER.md` has a fixed 4,000-character cap. `agents.defaults.bootstrapMaxChars` and `agents.entries.*.bootstrapMaxChars` can only lower it. Everything in the file counts, including HTML comments and superseded entries.

Over-budget shared files are truncated from the middle, so an active directive can be lost. Personal files are omitted entirely. `openclaw doctor` reports the limit that applies, including the total `bootstrapTotalMaxChars` budget.

To shorten the file, remove superseded directives and move other facts to the files listed above.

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

These agents load `~/openclaw-user/USER.md` instead of the workspace file. Edit it
directly: workspace file tools and **Agents → Files** do not show it. If it is missing,
the agent runs without a `USER.md` and logs a warning.

## Personal USER files on a shared Gateway

Personal files are available only when the Gateway has at least two distinct, unmerged
person profiles. The shared Owner profile does not count. Reconnect the Control UI
after the roster changes. Single-user Gateways use only the workspace-root `USER.md`,
editable in **Agents → Files**.

To edit your file, open **Settings → Profile → Personal instructions**, choose an agent,
and save. This requires an authenticated profile and `operator.read` or
`operator.sessions.read`. You can also ask an agent in an authenticated Gateway chat; the
`personal_instructions` tool always edits the **requesting person's** file. Shared-owner
logins edit the shared owner's file.

- The limit is 4,000 characters, or a lower configured budget. A larger file is omitted with a warning.
- If another editor changed the file, keep a copy of your draft and reload. Avoid editing the same file from the UI and the host at once.
- Remotely hosted agent workspaces report an error instead of saving.
- On disk, the file is `users/<canonical-profile-id>/USER.md` in the **agent workspace**, not the task's Git worktree. Symlinks are not accepted.

**Which file loads.** OpenClaw loads the shared `USER.md` first, then **one personal file**: the assigned human owner's, otherwise the authenticated human creator's. The personal file overrides conflicting shared preferences, not project rules or security policy. Messages from other participants do not change the selection. Reassigning the session changes it on the next new turn.

| Session or runtime                                                                                                    | Personal file                                                                                                                                         |
| --------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Local embedded, generic CLI, and native Codex                                                                         | Loaded                                                                                                                                                |
| Internal turns in the same session (subagent completions, `sessions_send`, goal continuation, cron and restart wakes) | The session's selection                                                                                                                               |
| Isolated cron sessions and subagent sessions                                                                          | Not loaded                                                                                                                                            |
| ACP agents, realtime sessions, and remote workers                                                                     | Not supported                                                                                                                                         |
| Codex connections without a managed inference relay                                                                   | Not loaded; see [Codex workspace bootstrap files](/plugins/codex-harness/workspace-bootstrap-files#skills-persona-and-memory-without-a-managed-relay) |

Bootstrap settings such as `contextInjection: "never"` still apply. After a profile merge, move your preferences to the surviving profile's directory yourself.

<Warning>
This is **prompt selection, not filesystem secrecy**. Workspace tools, trusted plugins, shared transcripts, and earlier responses can expose the content. Do not store secrets in these files.
</Warning>

## Gateway profile and GitHub credit

Your Gateway profile is separate from `USER.md`. Open **Settings → Profile → Identity** to set the display name and avatar other people see. Without an upload, OpenClaw uses your verified GitHub photo, then Gravatar. Without a saved name, it uses the verified GitHub login, otherwise **Person**.

You can edit your own display name, avatar, and credit preference with `operator.read` or `operator.sessions.read`.

<a id="member-and-administrator-controls" />

| Members control for themselves                                   | Administrator or verified-provider controls                                |
| ---------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Display name and avatar                                          | Editing another person's profile                                           |
| Git co-author credit consent and personal appearance preferences | Roles, permission ceilings, invitations, and server-wide settings          |
| Personal instructions, where available                           | Shared agent instructions and defaults                                     |
| Their own GitHub connection through verified sign-in             | Verified identity claims, email/channel identity links, and profile merges |

A display name or avatar is not proof of identity or authority. In authenticated Control UI chat, the agent receives the requester's verified GitHub login in `requester_profile.github`; it grants no permissions.

### The shared owner profile

A single-user Gateway gives unidentified operator connections one local owner profile, shared across devices and labeled **Shared owner**. It has no email, cannot be merged with a personal profile, and cannot be assigned an operator role. When `gateway.roles` is configured, only token or password connections receive it.

If an older build merged the owner profile into a person, connections stay unidentified and log a repair hint. Run `openclaw doctor --fix`, then reconnect. On macOS, the owner without an avatar uses the host account's picture; restart the Gateway after changing it.

### Verified GitHub identity

| Sign-in                                                      | How the GitHub account is verified                                                                                                                                                                                                                |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cloudflare Access                                            | Requires `trusted-proxy` authentication with the Access email and assertion headers. The account ID comes from the GitHub identity provider or a configured [trusted OIDC claim](/gateway/cloudflare-access#verified-github-credit-through-oidc). |
| Tailscale Serve                                              | The Gateway looks up the GitHub-backed Tailscale login.                                                                                                                                                                                           |
| GitHub Enterprise                                            | Set `gateway.github.host` to your enterprise hostname. It admits `github:<host>:<account-id>` principals from the trusted sign-in proxy (`x-factory-*` ingress headers). Enterprise accounts stay separate from github.com accounts.              |
| OIDC without a trusted GitHub claim                          | Email-only sign-in.                                                                                                                                                                                                                               |
| Other trusted proxies, token, password, or no authentication | Cannot claim a GitHub account.                                                                                                                                                                                                                    |

With [Enterprise browser delegation](/gateway/trusted-proxy-auth#enterprise-browser-delegation), each OCE Principal gets its own profile. Email linking and profile merges cannot combine them; attach sign-in methods to the same account in OCE.

Public GitHub lookups use `gateway.controlUi.github.token`, or `GH_TOKEN` / `GITHUB_TOKEN`, to avoid the anonymous API quota.

When [operator roles](/gateway/operator-scopes#named-operator-roles) are configured, verification completes before the connection is admitted. If it is unavailable, the connection returns a retryable profile-verification error. During a GitHub outage, existing verified profiles keep working; first-time users must wait. On rate limits, requests pause until GitHub's deadline; ask an administrator to check the service credential if the problem continues.

### Git co-author credit

**Git co-author credit** is one profile-wide preference, on by default for verified accounts. It adds your public GitHub noreply address as a `Co-authored-by` trailer to commits from sessions you have prompted. OpenClaw never requests or stores a private GitHub email for this.

- At most 32 contributors are credited, highest contribution first. Remote identities, agents, bots, and the primary Git author are excluded.
- Delegated tasks keep a snapshot of the originating session's contributors. People who join the source later are not added.
- The main session credits only the current verified requester. Use a task session to collect a shared contributor set.
- Incognito sessions never carry credit.
- The agent adds the trailers because its instructions tell it to; OpenClaw does not wrap `git` or install hooks. Gateway publication adds the same credit to its commits and pull requests, except when publishing directly from main.
- Turning credit off stops future attribution. Existing commits are not rewritten.

Other identities:

- **Keycloak or similar proxies:** an administrator can import a name/email pair through [trusted-proxy credit headers](/gateway/trusted-proxy-auth#organization-co-author-defaults). Profile shows it read-only. It is published only after you enable **Git co-author credit** explicitly.
- **Enterprise GitHub:** credit uses the commit address verified by the sign-in broker. A missing verified address withholds credit.

**Linked emails** are for sign-in and profile linking, not for credit.

## Optional OpenClaw pull request attribution

Enable **Add OpenClaw attribution to pull requests** in **Settings → Profile →
Identity** to mark new PRs requested from your profile. It is off by default and adds
this footer:

> 🦞 Made with [OpenClaw](https://openclaw.ai)

The Gateway publisher adds it only when it creates a PR. For PRs created through the
GitHub CLI or shell, it relies on the agent following instructions. To skip one PR, ask
the agent to omit it, or include `<!-- openclaw:attribution=off -->` in the PR
description. Incognito sessions do not add it.

## Merging duplicate profiles

Use [`openclaw users`](/cli/users) to list profile IDs and merge duplicate profiles of
the same person. Linking and merging require `operator.admin`. People are never merged
automatically.

```bash
openclaw users list
openclaw users merge <duplicate-profile-id> --into <surviving-profile-id>
```

`openclaw users link-email <email> --to <profile-id>` moves one email alias. It merges
the previous profile only when that profile loses its last email.

| Data                                              | After the merge                                                                         |
| ------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Role, display name, primary identity              | The survivor's. A target without a verified GitHub account inherits the source primary. |
| Email aliases, provider identities, channel links | Move to the survivor.                                                                   |
| Preferences, personal model accounts              | Transfer; the survivor's choices win.                                                   |
| GitHub connection, avatar                         | The survivor's, otherwise the source's.                                                 |
| Personal `USER.md` files                          | Not combined.                                                                           |

Both IDs must exist and differ, the target must be a current profile, and neither may be
the shared **Owner**. Repeating a merge succeeds without changes. Work bound to the
retired profile needs a fresh request, and affected connections may need to reconnect.

| Gateway method    | Access           | Parameters                                                                                                                                 |
| ----------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `users.list`      | `operator.read`  | Optional `githubAccountIds`, up to 500 unique positive integers. The response adds `githubProfiles` with the matching primary `profileId`. |
| `users.merge`     | `operator.admin` | `sourceProfileId`, `targetProfileId`                                                                                                       |
| `users.linkEmail` | `operator.admin` | Links an email to a profile.                                                                                                               |

<Warning>
**Downgrade risk:** older builds can discard secondary GitHub account links or split the person again, and re-upgrading does not restore them. Keep a backup before downgrading.
</Warning>

## Channel identity links

A channel identity link tells OpenClaw which person is behind a channel account. Display names, usernames, DM allowlists, and `session.identityLinks` never establish identity.

These methods require `operator.admin`:

| Method                        | Parameters              | Result                                                            |
| ----------------------------- | ----------------------- | ----------------------------------------------------------------- |
| `users.create`                | `displayName`           | New `profileId`, without signing the person in. Names can repeat. |
| `users.linkChannelIdentity`   | `profileId`, `identity` | The primary profile ID and saved identity                         |
| `users.listChannelIdentities` | `profileId`             | `links` for that profile                                          |
| `users.unlinkChannelIdentity` | `profileId`, `identity` | `removed`                                                         |

Administrators can also create links by:

- Approving a DM access request in **Settings → Channels → DM access requests**
  with **Link to person** set to **This is me** or another person. See
  [Approve from the Control UI](/channels/pairing#approve-from-the-control-ui).
- Choosing **Set up my operator account** during Control UI channel setup while
  signed in as an administrator. See
  [Set up an owner without DM pairing](/channels/pairing#set-up-an-owner-without-dm-pairing).

The `identity` object for a Discord user is:

```json
{
  "channelId": "discord",
  "accountId": "team-bot",
  "senderId": "100000000000000001"
}
```

Use the exact configured account ID and immutable sender ID. A link owned by another profile must be unlinked first. The shared **Owner** profile cannot receive links.

A linked person can:

- Receive Control UI notifications as [direct messages](/web/notifications#receive-notifications-in-chat-apps), if they opt in under **Settings → Notifications → Chat apps**.
- Steer their own active session from the Control UI and channels, even when collaborative steering is disabled. The active run keeps its original permissions. See [Steering scope](/concepts/queue-steering#scope).
- Act with their role's permissions.

<Warning>
Every linked sender whose effective role includes `operator.admin` automatically receives channel-owner authority. Without configured operator roles, a matching administrative `gateway.auth.identityScopes` grant has the same effect. Removing the link, demoting the person, or removing the role's admin scope revokes it. Explicit `commands.ownerAllowFrom` entries are independent. See [Operator scopes](/gateway/operator-scopes).
</Warning>

Channel policies and command allowlists still apply. Linking does not merge people, assign session ownership, or change session visibility. A managed update keeps the grant it started with; see [Restart handoff](/cli/update/how-updates-run#restart-handoff). Downgrading disables recognition of these links without deleting them.

### Connect your own channel account

A signed-in person can link their own account from **Profile → Channel accounts**, without an administrator.

1. Click **Connect** next to the channel account. The Gateway issues a single-use code, such as `ABCD-EFGH`.
2. In a direct message to the bot on that account, send `link ABCD-EFGH` as the whole message. The hyphen and letter case are optional.
3. The bot confirms the link.

Click **Remove** to delete your own link.

- Codes expire after 10 minutes, work once, and are invalidated by a Gateway restart. A new code for the same account replaces the previous one. Each profile can request five codes per 15 minutes.
- Only direct messages redeem a code. A code posted in a group or channel is spent without linking anything.
- The sender must already be admitted by the channel's access policy. With an open DM policy, anyone with the code can redeem it, so don't share it.
- The channel must verify the sender's immutable native ID. A sender already linked to a profile is refused.
- The shared **Owner** profile can't issue or redeem codes.

The `users.channelIdentity` method requires `operator.sessions.read` on your own profile and never accepts a target profile:

| `action`     | Parameters               | Result                                                                                                |
| ------------ | ------------------------ | ----------------------------------------------------------------------------------------------------- |
| `status`     | optional `channelId`     | `accounts` with `channelId`, `label`, `accountId` and your links, for one or every configured channel |
| `code`       | `channelId`, `accountId` | `status: "pending"`, `code`, `expiresAt` (epoch milliseconds)                                         |
| `disconnect` | `channelId`, `accountId` | Removes your links and any outstanding code on that account                                           |

Discord can also use its browser sign-in actions (`start`, `poll`, `cancel`) when configured.

### Assign to me from a channel

A linked person can ask, "Assign this session to me." The agent calls `sessions` with
`action: "assign_owner"`, `ownerType: "human"`, and that person's profile as `ownerId`.
Names, emails, and IDs pasted into messages do not establish the requester. Check the
stored owner with `sessions_list`. Ownership changes responsibility, not access.

| Channel | Identity                                                                                                                                                                                                                    |
| ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Slack   | `channelId: "slack"`, the configured account ID, and the native user ID (for example, `senderId: "U0123456789"`). Direct Socket Mode and signature-verified HTTP delivery authenticate the sender; relay delivery does not. |
| Discord | Verified native senders.                                                                                                                                                                                                    |
| X       | `channelId: "x"`, the configured account ID, and the immutable API `author_id`.                                                                                                                                             |

New visible sessions and automations belong to the verified person who requested them.
Without one, they stay agent-owned. An owner-authorized agent can look up a profile with
`sessions` `action: "owner_profiles"` and `githubAccountIds`.

## GitHub connections

Open **Settings → Profile → GitHub accounts** to connect **My GitHub** or manage the **Shared agent account**, which every agent without its own account uses. An agent's account serves its commands, dashboard data, and **Publish PR** unless you choose My GitHub. Connecting does not change your sign-in identity, co-author credit, or permissions.

My GitHub requires a durable Gateway profile and `operator.read`. Devices on the shared owner profile share its connection. Shared and per-agent connections require `operator.admin`. Changes apply to new replies.

1. Choose **Connect My GitHub** on its row.
2. Open the displayed `github.com/login/device` link and approve the one-time code.
3. Check the connected account before using it. Shared and per-agent connections also accept a PAT.

### Inspect publication readiness

When `github_publish` is available, use `action: "readiness"` (Gateway method
`sessions.github.readiness`). Optionally pass `publishingSessionKey` for a child of the
current conversation and `requestId` for an existing shared publication request. Account
discovery uses `sessions.github.options`.

The result reports read access, source state, GitHub target support, and shared request
status. It does not confirm write permission, credentials, CI, review, or merge
readiness. A missing receipt does not prove that publication never ran: inspect the
original request ID instead of submitting again.

### Publish with your account

Connect **My GitHub** once in **Settings → Profile → GitHub accounts**, then ask
the agent to publish a PR as you. The agent supplies the title and description
and calls `github_publish` with `publisher: "personal"`. By default, this prepares
the PR without pushing or publishing: use **Publish as me** to publish the saved
title and description. On **My GitHub**, enable **Allow conversational publishing**
to let an explicit chat request publish without the button. This per-person setting
is off by default. The Gateway uses the authenticated requesting person's connection,
not the session creator's. A missing personal connection asks you to connect it; it
never substitutes the shared account. Omitting `publisher`, or choosing `"shared"`,
retains shared publication behavior.

New publications create an open PR. Ask for a draft to use `draft: true` on `github_publish`; updates keep the PR's current state.

| Publication      | Requires                                                                                                                                      |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Shared (default) | A session-owned worktree or repository workspace with a supported GitHub origin. `operator.sessions.write` is enough for the session creator. |
| Personal         | `operator.write`, access to change the session, and an idle session with a reconciled worktree or accepted repository checkpoint.             |

The account arrow beside **Publish PR** appears when both accounts are available. With only My GitHub, **Publish as @account** publishes in one click. An existing `gh` login in the Gateway's environment also works; a login on your browser's computer does not. Agent `git` and `gh` commands are separate and keep their own credentials; see [`tools.github`](/gateway/config-tools#tools-github).

**Publish a local checkout.** Use `github_publish` with `workspacePath`. OpenClaw creates one publication task per conversation and checkout, and publishing again updates its branch and PR. The source checkout is never changed. The checkout must be inside an agent workspace, or, with `operator.write`, an unowned [managed worktree](/concepts/managed-worktrees) such as one made with `openclaw worktrees create`. Other Gateway paths require `operator.admin`. In a writable sandbox-backed conversation, select an existing PR with `prepare_pr`. For conversations from an earlier version, see [managed workspace recovery](/concepts/managed-worktrees#session-worktrees).

**Invited participants.** A **Participate** turn can use only the shared publisher, when its role allows `github_publish`, and only for the invited conversation or its own task source. The PR includes `Requested by <participant name> via OpenClaw`, and later edits must keep it. Participants cannot merge or close PRs. Losing the invitation stops queued publication; a started one may finish.

**Cloud workers.** OpenClaw cloud workers use the shared identity, which must be able to read the session and PR base repositories. Personal publication works while the worker is idle or after Stop. Remote sessions sourced from a Gateway worktree need **Stop cloud device…** first.

**When publication fails:**

- Expand **Publication attempt failed** for the account, error, and recovery actions.
- **Check status** reads the recorded outcome without publishing again. **Refresh publication** looks up the receipt; finding none does not prove the request never ran. **Retry publication** replays the same request without duplicating effects and does not switch accounts.
- If Git rejects a push, the receipt explains known reasons, such as a missing release note or a protected branch. A locked branch can cause a "reference already exists" rejection. Otherwise check the repository's push requirements.
- If the account, workspace, or access changed, publication stops with a recovery action. Fix it, then use **Choose a new publication**.
- After a Gateway restart, unfinished personal publication needs your confirmation. Unarchive an archived session to confirm. Older unfinished shared requests without a recorded requester need a new request; inspect their recorded effects first.
- Expired or revoked guest access stops further GitHub writes. A pending session deletion blocks publication.
- The page keeps up to 32 publication attempts per connection. Dismiss a completed row to start another.

### Disconnect and reconnect

Disconnecting My GitHub removes its local credentials and stops unfinished personal work from using it. Reconnecting creates a new connection; old requests do not use it. Disconnecting does not revoke the app grant; revoke it in GitHub's application settings.

Personal connections are not isolated from administrators or code with full access to the Gateway OS account. See [Operator scopes](/gateway/operator-scopes) and [Gateway security](/gateway/security).

## Profile appearance preferences

With an authenticated profile, theme, theme mode, and accent color follow you across devices. They override gateway-wide `ui.prefs`.

- Accent precedence: the profile's `ui.accent`, `ui.prefs.accent`, `ui.seamColor`, then the theme default. Selecting a theme stores `ui.accent: "theme"` and clears profile font overrides.
- Plugin themes use namespaced IDs such as `space-pack/xenovessel`. An unavailable one renders as Claw while the selection is kept.
- Legacy tweakcn imports stay in the browser that imported them. Language and chat preferences use gateway configuration.

## Personal navigation preferences

With an authenticated profile and write access, sidebar shortcuts (`ui.railShortcuts`) follow you across devices. Otherwise they stay in the browser. They grant no access to the referenced items. See [Navigation rail](/web/control-ui/sessions-and-sidebar#navigation-rail).

The Sessions owner filter is stored in the browser per Gateway and profile. It starts at **All owners**; guests start at **Involving me**.

## Related

- [Memory overview](/concepts/memory)
- [Memory architecture](/concepts/memory-architecture)
- [Standing intents](/concepts/standing-intents)
- [Agent workspace](/concepts/agent-workspace)
