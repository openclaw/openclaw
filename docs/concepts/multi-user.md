---
summary: "How session ownership, presence, and human mentions work when several people operate one agent"
read_when:
  - You share one OpenClaw agent with other operators
  - You want to hand a session to another person or agent, or filter sessions by owner
  - You want to mention a person or find mentions addressed to you
  - You are deciding whether one shared agent provides enough isolation
title: "Multi-user mode"
---

Multi-user mode lets several trusted people operate the same OpenClaw agent. It adds session ownership, participant history, live presence, and owner filtering.

## Trust boundary

<Warning>
Everyone who can operate an agent can make it do anything that agent can do. Session ownership, sidebar visibility, and presence are usability features, not security boundaries. If people must not access each other's sessions, tools, credentials, or files, give them separate agents or separate gateway/host trust boundaries.
</Warning>

A Control UI administrator with `operator.admin` can [manage any automation conversationally](/automation/cron-jobs#conversational-management) on that Gateway, including jobs created by another person. This does not change the job's creator or execution policy.

## World-readable session links

**Shared**, **Read-only**, **Suggest**, and **Draft** control access for signed-in people. None of them creates a public link.

The session creator or a Gateway admin can enable **Public access**. Anyone with the
normal thread URL can then read existing and future conversation text, shared images,
saved inline widgets, and tool-step summaries without signing in. Tool-result text,
reasoning, file downloads, hidden messages, and internal metadata stay excluded.

Disabling public access stops anonymous reads, but downloaded copies cannot be
recalled. Enabling it again makes the same URL readable. Assigning a different owner
does not transfer publication authority. See
[Share a session publicly](/web/control-ui/sessions-and-sidebar#share-a-session-publicly)
and [Public session transcripts](/web/urls#public-session-transcripts).

## The three ownership layers

| Layer                      | Meaning                                                                                                                                                                                                                                                    |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Creator** (immutable)    | Who caused the session, when the creation path can prove it. Sharing and visibility authority stays with the creator, even after the owner changes. Only a verified Gateway profile gets creator access; a matching channel, agent, or system ID does not. |
| **Owner** (assignable)     | The person or agent responsible now. Defaults to the creator. The sidebar avatar, owner filter, and People sorting follow it.                                                                                                                              |
| **Participants** (history) | Authenticated people, channel senders, and requesting agents whose accepted input targets the session. The session's own agent and passive viewers are not recorded. New identities stop at 32 per session.                                                |

Sessions an agent creates with [`sessions_create`](/concepts/session-tool#creating-an-independent-session) follow the same rules as a visible `sessions_spawn`; see [Agent-spawned sessions](#agent-spawned-sessions).

## Assigning an owner

The session context menu (kebab or right-click on a sidebar row, or the chat header) offers:

- **Assign to me**: take responsibility yourself.
- **Assign to…**: pick any registered person or configured agent, including offline people.

Agents can use the [`sessions` tool](/concepts/session-tool#managing-session-settings-and-groups) when tool policy permits it, with `action: "assign_owner"`, `ownerType` (`"human"` or `"agent"`), and `ownerId`. It targets the current session, or another visible one via `sessionKey`.

Both call the Gateway method `sessions.assignOwner` (`operator.write`). The caller must be an authenticated Gateway profile or a trusted agent identity that can see the session. Agent owner ids must name a configured agent.

Assignment does not grant or remove access or transfer sharing authority. An assigned human also selects the session's [personal instructions](/concepts/user-model#personal-user-files-on-a-shared-gateway) on later turns, including turns from other participants. Do not store secrets in them.

| Action                  | Who can do it                                                                                                                                           |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Archive or restore      | The creator (`operator.write`) or a Gateway admin (`operator.admin`). Assigned owners cannot. An admin handles sessions with no usable creator.         |
| Stop                    | An operator with `operator.write`, for sessions they created or are assigned to, subject to session access checks.                                      |
| Ask the agent to rename | An operator with `operator.sessions.write`, for sessions they created. Other session settings, reset/delete, and global group controls stay restricted. |

In the default sandbox, operators with only `operator.sessions.write` get label-only renaming and `sessions_create`, within their role's agent, workspace, and session limits. Explicit sandbox allowlists and denials still apply.

Historical automations that lost their creator keep their content, but no profile gets creator access. An administrator can manage their sharing. See [Creator namespace migration](/reference/database-schemas#creator-namespace-migration) before upgrading.

## Per-person model accounts

Each person can sign in to a model account for their Gateway profile. New sessions they start prefer that account instead of the Gateway default, but not every turn is guaranteed to bill it. System/agent credentials are separate and are managed with `models auth` on the Gateway machine.

This is convenience inside one trust domain, not isolation from administrators or code running as the Gateway OS user.

### Account concepts

| Piece            | What it means                                                                                         |
| ---------------- | ----------------------------------------------------------------------------------------------------- |
| Saved account    | A credential owned by your Gateway profile. You can keep several accounts for a provider.             |
| New-chat default | The saved account your new chats prefer for that provider. Changing it does not repin existing chats. |
| Chat selection   | The account already selected for one chat. Other people and forks keep that selection.                |
| Sign-in attempt  | A temporary, cancellable operation. No account is saved until sign-in succeeds.                       |

### Adding an account

Open **Settings → Profile → Saved accounts** and select **Add account**. Check the **Gateway**, **Person**, and **Scope: Personal** rows, choose a provider and method, then select **Sign in**. This needs an identified connection with `operator.write`.

- **Anthropic** accepts an API key, not a Claude subscription token.
- **OpenAI** offers API key, Codex login (device code), and Sign in with ChatGPT.
- **Grok (xAI)** offers API key and device sign-in.

The chooser shows only methods enabled for personal accounts on that Gateway. Keep the page open until it reports the result. Disconnecting, losing permission, or a Gateway restart ends an unfinished sign-in; start a new one after reconnecting. A saved credential is not yet a verified model request.

Every device that uses a profile shares its accounts, including the **Owner** profile on single-user connections. If no profile is assigned, the page links to **Connection settings**. On a shared server, use the Gateway's identity-bearing endpoint.

Select another saved account to change the new-chat default. **Use Gateway defaults for new chats** clears the default and keeps the saved accounts.

### Choosing an account for a chat

Open the model menu in **New session** or an existing chat and expand **Account**. The choice applies to that chat and can also be used for [draft-title preparation](/web/control-ui/sessions-and-sidebar#new-session-names) before you press Start. It does not change your new-chat default. **Manage saved accounts…** opens your Profile.

For someone else's personal account, the control and status show only a person-level label or **personal account**, never the private email, provider label, or account id. The label is not a billing receipt: configured shared failover accounts can still be used.

### CLI and Custodian

[`openclaw models accounts`](/cli/models#personal-model-accounts) uses the same accounts. Run `openclaw models accounts login`, or `login <provider> --method <id>` directly, and `list` to inspect. Commands target the verified person, not `--agent` or the operating-system username. Browser identity does not transfer to the CLI.

Custodian requires administrator access and a working inference route. Enter `model accounts` to get to **Settings → Profile → Connected accounts** or the CLI commands. Complete sign-in in the protected controls or hidden terminal prompt, never in the conversation. Delegated agent requests cannot complete the human sign-in.

### Where credentials are stored

Personal credentials are stored in identity-scoped records in the shared state database (`state/openclaw.sqlite` under the Gateway state directory). They are not added to shared or agent-local auth stores, or to automatic account rotation. Reconnecting replaces only a credential owned by that person and never an administrator-linked shared account. After a downgrade, older builds cannot use personal accounts until a supporting version is restored.

Administrators can create shared profiles (`openclaw models auth login --provider openai --profile-id openai:alice`, see [OAuth](/concepts/oauth)) and link them:

| Method                    | Access                                                                     |
| ------------------------- | -------------------------------------------------------------------------- |
| `users.linkAuthProfile`   | Admin. A personal credential cannot be linked to another person's profile. |
| `users.unlinkAuthProfile` | Self or admin.                                                             |
| `users.listAuthLinks`     | Returns link metadata without secrets.                                     |

### Pin and default rules

- Creating your own session with `operator.sessions.write` applies your saved default when available. Choosing an account explicitly or changing your default needs an authenticated human with `operator.write`.
- The default is captured when the session is created and has the same strength as a `/model ...@profile` pin. It is **session-sticky**: other people steering that session use it, forks inherit it, and it survives `/new`, `/reset`, and daily or idle resets.
- An explicit `/model ...@profile -s` pin outranks the default. You can select only your own personal accounts.
- `sessions_spawn` children do not inherit it; see [Defaults](/tools/subagents/tool-reference#tool-sessions_spawn). `sessions_create` inherits the requesting run's model and permissions instead of your default.
- If the pinned account fails, shared profiles for the same provider remain failover candidates on runtimes that use OpenClaw's auth fallback. Claude CLI requires its selected account and never substitutes another.
- **Use Gateway defaults for new chats**, CLI `clear-default`, and `users.unlinkAuthProfile` affect future sessions only. They neither delete the saved credential nor revoke a provider token. Revoke it with the provider if existing sessions must stop using it.
- Adopting or forking a chat, or changing its provider, does not apply your personal account. Choose it under **Account** in the model menu.
- Links and session credentials follow verified profile merges.

## Finding sessions by owner

The sidebar's session filter menu shows an **Owners** section when ownership is visible:

- **All owners** shows everything (the default).
- A specific person or agent shows the sessions they currently own.
- **Involving me** shows sessions you own, have prompted, or have been mentioned in. It requires a signed-in Gateway profile and matches only that profile, never channel sender ids.

**Hide from Involving me** in the session menu hides a session only from your own list, across browsers. A new explicit mention brings it back, and so does **Show in Involving me** under **All owners**.

**Recent sessions** on the New session page also lists only the sessions under **Involving me** when several people use the Gateway. A connection without a personal profile, such as a shared token, lists every session it can read.

**Group by Person** creates a section for each current owner. The **Owners** sort mode orders them by name.

## Reading the avatars

- A solid avatar on a session row shows the current owner. It dims while the owner is not connected.
- A **pair-stack** means others have prompted the session: the other participant, or a **+N** count. The chat header shows the owner chip plus up to four participants.
- Ringed or translucent avatars show people who are connected or watching now.
- Under **Group by Person**, a green dot shows that a person is connected. It fades after a couple of idle minutes.

When someone types in a session you are watching, you see their draft above the composer, labeled **Typing · not sent**. Drafts are never saved and never enter the transcript or the model's context.

OpenClaw hides ownership controls when the loaded sessions have fewer than two owners and no outside participants.

## People cards

Click a person in the sidebar's **Online** section to open their Activity page. Hover or focus the row for their card, with connection time, reported app/device and time zone, last observed activity, and visible sessions. Under **Group by Person**, the name in a section header opens the same card. Viewers without a profile have only a card.

- **Connection details** lists connections, not physical devices. Host, platform, and time zone are reported by the client, not verified.
- Opening a session, typing, and sending count as activity. Heartbeats and agent responses do not. **Not observed yet** does not mean the person is inactive. These facts reset after the last connection closes or the Gateway restarts.
- **Viewing now** and **Recent sessions** show only active sessions that you can access. They are not a complete history.

Everyone with read access (`operator.read`, also implied by `operator.write` or `operator.admin`) can see other people's online timing, activity timing, and time zone. See [Who can see presence](/concepts/presence#who-can-see-presence).

## Reactions

In the Control UI, you can react to any saved prompt or assistant reply if you can
send to the session or suggest in it. Everyone who can read the session sees the
chips, counts, and names.

- The agent receives each added or removed reaction as a separate `System:` line on its next turn. Reactions never wake the agent or create notifications.
- Permanently removing a message removes its reactions. Resetting a session starts without the previous reactions.
- Reactions on channel-origin prompts are mirrored to the channel as the bot's reaction when the channel supports them. Where the bot holds one reaction per message, such as Telegram bots and WhatsApp, the channel shows the newest emoji. Reactions on assistant replies are not mirrored.

See [Chat reactions](/web/control-ui/chat#reactions) for the palette and toggle controls.

## Mentioning people

In a normal Control UI chat, type `@`, search by display name or linked verified
GitHub handle, and select the person. Use Up/Down, Home/End, Enter or Tab to choose,
and Escape to close. You can select up to ten mentions per message. Typing or pasting
`@name` without selecting a person notifies nobody.

The picker lists Gateway profiles that can read the session, including offline
people. You need a durable Gateway profile to mention people. Access is checked again
when the mention is created and displayed. Select a mention in the transcript to open
the person's [card](#people-cards).

- **A message that starts with a person** is addressed to them, not to the agent. The agent does not reply and reads it as context on its next turn. To involve the agent too, name it by its identity name (or a configured `mentionPatterns` entry): `@Bob look at this. Robo, put them on one sheet.`
- **A mention elsewhere**, such as `Please make poster previews. cc @Bob`, notifies the person and the agent runs as usual.
- Mentions work for ordinary, queued, and steered messages and the first message of a new session. They are unavailable in incognito, Goal, catalog, suggestion-only, command-send, and terminal-launch modes. The composer blocks the send until you remove them or return to a normal chat.
- If the picker says **People search rejected. Remove the @.**, delete the `@` that opened that search. For other access or profile errors, sign in, reconnect, or ask an admin.

### Mentions that grant membership

For roles with `sessions.others: "invited"`, or `"view"` and `"suggest"` roles with
`sessions.maxInvitedAccess`, the creator or an administrator can also select people
who are not yet session members. Sending that mention grants membership. Plain text,
assistant output, mentions removed by approval, and mentions from other participants
do not. Draft and incognito restrictions stay in force. Membership does not grant
broader operator scopes. See
[Named operator roles](/gateway/operator-scopes#named-operator-roles).

Removing a member, or lowering their access from send to read, stops their work in
that session unless their device can still send. Child agents and commands end, and a
stopped reply keeps its partial text. The session shows "Stopped 1 run started by
Carol: their access to this session changed." Making a session a draft does not stop a
running reply.

If the mention notification fails, the sender is told that the message was posted
but notifications failed; the membership remains.

When profiles merge, session memberships and mentions move to the surviving profile,
and the highest access level applies.

### Invite someone new from a mention

When OpenClaw ID is on and you administer the claw, the `@` picker ends with
**Invite someone new…**:

1. Enter the person's email and a role that can join sessions, then choose **Create invite link**. Only an owner browser (one holding this claw's owner key) can create it.
2. Copy the link and send it privately.
3. Choose **Mention them** to put `@<email>` in the composer with **Can send** access, or the most access the role allows.

The picker shows the person as **Invited · pending**. Nobody can sign in as this
placeholder. When you approve their request on the Access page, their account becomes
that profile, or merges into the profile they already have, and they see the session
and the mention.

When the last open invite is denied, revoked, or expires, the placeholder is deleted
and its access is unusable. Gateway clients receive the pending label only if they
advertise the `invite-pending-profiles` capability.

## Lowering someone's role

Lowering a person's role with `users.setRole` or in **Settings → Team → Roles** stops the work that is running with their access, once, at that moment:

- Replies to their messages, in every session.
- Worker sessions and chats that run as them, including ones an agent messaged or an event woke.
- Their child agents and background commands.
- Their running automations, including ones that do not use the access they lost. The run history says why. A repeating automation stays scheduled, and each later run uses the new role. Start a stopped one-time automation again yourself.

These keep running:

- Other people's work.
- An automation with no person recorded behind it, such as some older ones.
- Child agents of an automation created from a chat app, and of some older automations.
- Background commands started by a script automation, or left over from an automation run that has already finished.
- Everything, when the new role only changes other limits, such as requiring a sandbox or allowing different models. That applies from the next message or run.
- Everything, when you change the configuration or a role definition instead. That applies from the next message or run.

Messages still waiting for their turn, and automations still waiting for a free slot or a busy chat, are checked against the new role when they start.

<a id="temporary-mentions-inbox" />

<a id="mentions-inbox" />

## Mentions tab

Open **Notifications → Mentions** to see messages addressed to your profile across accessible agents. **Open** opens the session and dismisses the entry. **Dismiss** removes it without opening. Dismissals follow your profile across browsers and do not delete chat messages.

Entries survive Gateway restarts and upgrades. They are kept for **up to seven days**, with at most **100 entries per profile** and **10,000 across the Gateway**; capacity limits can evict older entries earlier. Dismissal or expiry does not remove a session from **Involving me**. Deleting a session does, and forks do not inherit it. See [mention storage and retention](/reference/database-schemas#mentions-inbox).

Gateway features can also add an agent message that mentions someone on behalf of a signed-in profile. The same access rules apply, and the notification names that profile as the sender.

The tab works without browser notification permission. For alerts while you are away, enable **Someone mentions me** in [Settings → Notifications](/web/notifications#receive-human-mention-alerts), which can also use [chat apps](/web/notifications#receive-notifications-in-chat-apps). See [WebChat](/web/webchat#human-mention-delivery) for the send and retry contract.

## Agent-spawned sessions

`sessions_spawn` runs for the person who requested the current turn. An explicit
`user` selects another authenticated participant whose authority is still current. It
does not change the parent run, the model account, or the ownership rules.

For visible children (`visible: true`):

- The requesting agent is normally the creator. A required sandbox keeps the parent's creator instead.
- If the human requester is the requesting session's verified owner, the child is assigned to that person. Otherwise it is assigned to the requesting agent.

The accepted spawn result includes the child session key, the run id, a Control UI `sessionUrl` (omitted when the Control UI is disabled), and an `owner` record. In a chat channel, the agent posts the session URL and `Owner: <label>`. See [Sub-agents](/tools/subagents).

## Identity-scoped convenience state

With a durable Gateway profile, new-session preferences and picker recents follow the person across browsers. Otherwise they stay in the browser.

Single-user Gateways give unidentified operators one shared owner profile, including device-token reconnects. With `gateway.roles` configured, this applies only to token/password connections. Use per-person sign-in to distinguish people. See [Gateway profiles](/concepts/user-model#gateway-profile-and-github-credit).

## Drafts

Start a session as a draft to keep work in progress out of other people's sidebars until you publish it. Admins always see drafts, with a ghost marker. This is a coordination feature, not a security boundary.

New children of a Draft session also start as Draft. Publishing the parent does not publish its children.

Disabling Draft creation leaves existing drafts usable, but they can no longer spawn children: the request fails. Continue in the existing conversation or ask an administrator to enable Draft creation.

## Turn attribution

Sender attribution is best-effort. Steering can merge input into an active turn, so the transcript cannot always show each person's contribution separately. Attribution and participation never grant session access.

- A Gateway profile, an agent, and a channel sender remain distinct even when their IDs match. Only messages from a verified profile show a portrait and an Activity link. Older or unverified messages keep their saved sender label, or show "Message" when none was recorded.
- An accepted suggestion is the accepting operator's turn: it runs with their access and under their name. The author is credited by a "Suggested by" label.
- Resetting a session keeps its participants. Deleting it removes them, even when transcript archives are retained.
- The schema-18 migration, which first ships in v2026.8.1, keeps historical participants, but ambiguous first and last input times become unknown. See [Database schemas](/reference/database-schemas#participant-identity-migration).
- GitHub-backed sign-in through Cloudflare Access or Tailscale Serve verifies the person's GitHub account. Public `Co-authored-by` credit is a separate **Git co-author credit** toggle, on by default for verified accounts. See [User model](/concepts/user-model#gateway-profile-and-github-credit).

### Restarted command output without requester custody

A queued command result from an older version may have no recorded requester. On
restart, OpenClaw retires it as `restart-unrecoverable` and saves its output as a
display-only System message in the original conversation. The output starts no turn and
is excluded from model context.

## Related

- [The main session](/concepts/main-session)
- [Session management](/concepts/session)
- [Session tools](/concepts/session-tool)
- [Presence](/concepts/presence)
- [Gateway security](/gateway/security)
