---
summary: "How session ownership, presence, and human mentions work when several people operate one agent"
read_when:
  - You share one OpenClaw agent with other operators
  - You want to hand a session to another person or agent, or filter sessions by owner
  - You want to mention a person or find mentions addressed to you
  - You are deciding whether one shared agent provides enough isolation
title: "Multi-user mode"
---

Multi-user mode lets several trusted people operate the same OpenClaw agent. It adds session ownership, participant history, live presence, and owner filtering. A team can then tell who started work, who is responsible for it now, and who has been involved.

## Trust boundary

Everyone who can operate an agent can make it do anything that agent can do. Session ownership, visibility in the sidebar, and presence indicators are usability features, not security boundaries.

If people must not access each other's sessions, tools, credentials, or files, give them separate agents or separate gateway/host trust boundaries. Do not rely on owner avatars or filters for isolation.

An authenticated Control UI administrator with `operator.admin` can [manage any automation conversationally](/automation/cron-jobs#conversational-management) on that Gateway, including jobs created from another channel or by another person. This authority comes from the admitted administrator turn, without matching channel identities to Gateway profiles. It does not transfer the job's creator attribution or scheduled execution policy.

## World-readable session links

Visibility to authenticated people and public transcript access are separate.
Changing a session between **Shared**, **Read-only**, **Suggest**, and **Draft**
controls signed-in people. None of those settings creates a public link.

The session creator or a Gateway admin can explicitly enable **Public access**.
Anyone with the normal thread URL can then read existing and future conversation
text, shared images, saved inline widgets, and tool-step summaries without signing
in, while tool-result text, reasoning, file downloads, hidden messages, and internal
metadata remain excluded. **Log in** returns to that same
thread with the person's existing permissions. Assigning a different owner does
not transfer publication authority. Disabling public access stops anonymous
reads; enabling it again makes the same normal URL readable. Previously revoked
token links remain invalid, and downloaded copies cannot be recalled. See
[Share a session publicly](/web/control-ui/sessions-and-sidebar#share-a-session-publicly)
for the user flow and [Public session transcripts](/web/urls#public-session-transcripts)
for the security and deployment contract.

## The three ownership layers

Every session carries up to three layers of attribution:

- **Creator** (immutable): new sessions record a write-once `createdActor` when the creation path can prove who caused it. Human creators retain their source: a verified Gateway profile, a channel sender, or unknown historical attribution. Only a profile creator can receive implicit creator access, including through a verified profile merge. Matching channel, agent, or system IDs do not identify that person. Sharing and visibility authority stays anchored on the creator, even after the owner changes.
- **Owner** (assignable): the person or agent currently responsible for the session, in the style of a GitHub issue assignee. It defaults to the creator and can be reassigned at any time. The assignment records who reassigned it and when. The sidebar avatar, the owner filter, and People sorting all follow the current owner.
- **Participants** (history): authenticated people, channel senders, and requesting agents whose accepted input targets the session. The session's own agent and passive viewers are never recorded. New-identity admission is bounded at 32 records per session. Repair can preserve larger existing histories. Participation is recorded best-effort in the background, so it never delays a turn.

Gateway profile display names and avatars are resolved from the current profile when session rows are returned. Agent actors resolve from the configured agent identity. Participant aggregates do not store display labels, so renaming a profile or agent updates the ownership UI without rewriting participant history.

Sessions an agent creates with [`sessions_create`](/concepts/session-tool#creating-an-independent-session)
use the same creator and owner attribution as a visible `sessions_spawn`, described
below. The opening message identifies the agent as its author. A new
agent-initiated execution records the agent invoker separately from the represented
person.

## Assigning an owner

In the Control UI, the session context menu (kebab or right-click on a sidebar row, and the same menu on the chat header) offers:

- **Assign to me**: take responsibility for the session yourself.
- **Assign to…**: pick any registered person or configured agent, including offline people and people who have not owned a session. Choices refresh when you open the menu and do not depend on session filters or archive status.

Agents can reassign ownership with the [`sessions` tool](/concepts/session-tool#managing-session-settings-and-groups), including non-owner agent turns when tool policy permits it. Those turns receive the assignment action. An admitted operator with `operator.sessions.write` can also ask the agent to rename a session they created through a label-only patch; other session settings, reset/delete, and global group controls remain restricted. The default sandbox exposes label-only renaming and the separate `sessions_create` tool for these non-owner writers. Creation retains their role's agent, workspace, and session-access limits; it does not grant access to other people's sessions. Explicit sandbox allowlists and denials still apply; explicitly permitting `sessions` retains the actions allowed by the caller’s authority. Operators with `operator.write` can archive or restore only sessions they created. They can stop sessions they created or are assigned to, subject to session access checks. Use `action: "assign_owner"` with `ownerType` (`"human"` or `"agent"`) and `ownerId`. It targets the current session by default, or another visible session via `sessionKey`.

Archive and restore require the creator or a Gateway admin (`operator.admin`), including for existing sessions after an upgrade. Assigned owners who are not the creator no longer receive these permissions. If the creator is unavailable, or the session has no usable profile creator, an admin can archive or restore it from the session menu. Reassigning an owner does not change archive authority.

Both paths call the Gateway method `sessions.assignOwner` (`operator.write`). Assignment requires an identified caller — an authenticated Gateway profile or a trusted agent identity — and is authorized by session visibility. Agent owner ids must name a configured agent. After assignment the avatar tooltip switches from "Created by" to "Owned by".

Reassigning the owner changes responsibility and display. An assigned human also selects the session’s [personal instructions](/concepts/user-model#personal-user-files-on-a-shared-gateway) on later eligible turns, including turns from other participants. This is prompt selection, not impersonation: it does not replace the requesting person’s identity or privileges, transfer sharing authority (which stays with the creator), or grant or remove access. Personal instructions are not a secrecy boundary; do not store secrets in them.

Creator source follows scheduled jobs and inherited creation policies. A required sandbox is a restriction, not evidence of profile identity. Historical automations that lost their creator source retain their attribution and content, but do not receive a guessed profile grant. An administrator can manage their sharing or create a new, explicitly attributed session. Assigning an owner does not repair creator authority. See [Creator namespace migration](/reference/database-schemas#creator-namespace-migration) before upgrading.

## Per-person model accounts

Each person can sign in to a model account for their Gateway profile. New sessions they start prefer that account instead of the Gateway default. Available providers and sign-in methods come from the Gateway's provider plugins. Selecting an account does not guarantee that every turn bills that account.

There are two sign-ins: the Gateway identifies **you**, then the provider authorizes **your model account**. CLI and web UI use the same personal account store on the selected Gateway. A shared server does not turn personal sign-in into shared credentials. System/agent credentials are a separate scope, managed through `models auth` on the machine running that OpenClaw installation.

### Account concepts

There are four separate pieces:

| Piece            | What it means                                                                                         |
| ---------------- | ----------------------------------------------------------------------------------------------------- |
| Saved account    | A credential owned by your Gateway profile. You can keep several accounts for a provider.             |
| New-chat default | The saved account your new chats prefer for that provider. Changing it does not repin existing chats. |
| Chat selection   | The account already selected for one chat. Other people and forks keep that selection.                |
| Sign-in attempt  | A temporary, cancellable operation. No account is saved until sign-in succeeds.                       |

### Adding an account

Open **Settings → Profile → Saved accounts** and select **Add account**. When the list has just one provider with sign-in methods, that provider is already selected. If it has only one method, that is selected too. Choose among any remaining options, then select **Sign in**. Adding an account needs an identified connection with `operator.write`.

- **Anthropic** accepts an API key for personal setup, not a Claude subscription token.
- **OpenAI** offers API key, Codex login (device code), and Sign in with ChatGPT.
- **Grok (xAI)** offers API key and device sign-in.

The chooser shows only provider methods enabled for personal accounts on that Gateway. Follow its instructions and use the protected input for credentials or authorization codes. A browser callback can finish while an input is open. Keep the Profile connection open until it reports the result. Saving credentials is separate from verifying a successful model request.

Before adding an account, check the **Gateway**, **Person**, and **Scope: Personal** rows. Account ownership follows the Gateway-assigned profile, not an unsaved display-name edit. Single-user connections can use the durable **Owner** profile. Every device using that profile shares its accounts. To distinguish people on a shared server, use the Gateway's identity-bearing endpoint. If no profile is assigned, the section explains what is missing and links to **Connection settings** instead of showing credential inputs. Browser identity does not transfer to the CLI. See [personal-account CLI setup](/cli/models#personal-model-accounts).

The page lists saved accounts with friendly labels and marks the new-chat default. Select another saved account to change that default without signing in again. **Load more** continues through larger account lists. **Use Gateway defaults for new chats** clears the personal default. The saved accounts stay available.

The page reports the exact sign-in operation as pending, connected, cancelled, expired, or failed. **Cancel** asks the Gateway to retire that operation, including an exchange already in flight. Disconnecting, losing permission, or restarting the Gateway prevents an unfinished sign-in from starting another provider request or saving credentials. Start a new sign-in after reconnecting. Refreshing profile identity does not interrupt account controls.

### Choosing an account for a chat

Open the model menu in **New session** or an existing chat. Expand the **Account** category to choose one of your saved accounts for the selected provider. The account picker remains available when **Automatic** has no eligible models. In New session, choosing an account previews eligible models before your first message. The selection applies to the session you create and can also be used for [draft-title preparation](/web/control-ui/sessions-and-sidebar#new-session-names) before you press Start. It does not change your new-chat default or saved model preference. Changing accounts discards the old title suggestion. In an existing chat, it changes that chat's selection.

Choose **Manage saved accounts…** in the same menu to open **Saved accounts** on your Profile. Opening it does not change the chat’s account or start sign-in.

The account control shows a person-level label for someone else's personal account, not its private email, provider account label, or account id. The label describes the selection, not a billing receipt: configured shared failover accounts can still be used.

Chat status and model listings identify a selected personal credential as **personal account**, without exposing its private label, email, or account id.

### CLI and Custodian

The CLI uses the same Gateway operations through [`openclaw models accounts`](/cli/models#personal-model-accounts). Run `openclaw models accounts login` to choose a provider and method, or supply `login <provider> --method <id>` directly. Use `list` to inspect saved accounts. Each command shows the selected Gateway, verified person, and Personal scope. It targets that person, not `--agent` or the operating-system username.

Ask OpenClaw (Custodian) requires administrator access and a working configured inference route. Ask it to manage your personal model accounts, or enter `model accounts`. In the Control UI it opens **Settings → Profile → Connected accounts**. In a terminal it gives the CLI commands. If Custodian is unavailable, open **Connected accounts** or use the CLI directly. The handoff makes no change by itself. Complete sign-in in the protected controls or hidden terminal prompt, never in the conversation. Delegated agent requests cannot open or complete the human sign-in flow.

### Where credentials are stored

Credentials and the selected link are saved together in private, identity-scoped records in the shared state database (`state/openclaw.sqlite` under the Gateway state directory). There is no second account database or JSON sidecar. Pending sign-in operations live only in Gateway memory. Credentials are not added to the shared or agent-local auth stores, copied into global runtime snapshots, or included in automatic account rotation. Reconnecting replaces only a credential owned by that person. For ChatGPT, matching a workspace alone is not enough: the provider must also identify the same user. An administrator-linked shared account is never overwritten by a personal reconnect.

Administrators can still create shared profiles through the CLI (`openclaw models auth login --provider openai --profile-id openai:alice`, see [OAuth](/concepts/oauth)) and link them with `users.linkAuthProfile`. Attaching an existing shared credential is an admin decision. `users.unlinkAuthProfile` remains self-or-admin, and `users.listAuthLinks` returns link metadata without secrets. A personal credential cannot be linked to another person's profile.

### Pin and default rules

Creating your own session with `operator.sessions.write` applies your saved new-chat default when available, or uses the Gateway's configured selection otherwise. Explicit personal account selection and changes to your new-chat default still require an authenticated human with `operator.write`. Creation retains the applicable live caller, profile, and role checks.

When a linked person creates a session, OpenClaw captures their default as that session's auth selection. The selection has the same strength as a `/model ...@profile` pin. This happens before an initial message is dispatched, including when creation and the first message are separate requests. Sessions first created by turn admission capture the default at that admission. The pin is **session-sticky**: other people steering into that session use its selected account, forks inherit it, and it survives `/new`, `/reset`, and daily or idle resets. `sessions_spawn` children do not inherit it; see [Defaults](/tools/subagents/tool-reference#tool-sessions_spawn). An explicit `/model ...@profile -s` pin outranks the link. A fresh personal selection must belong to the authenticated human making it. Knowing another person's account id is not permission to select it. Agent- and channel-originated turns do not create personal links. `sessions_create` uses the visible-spawn selection path: it inherits the requesting run's model and permission context rather than applying the person's saved new-chat default. It does not create or change that default. For runtimes using OpenClaw's auth fallback planner, the ordered shared profiles for the same provider remain failover candidates if the pinned account fails. This matches the behavior of an explicit pin. Claude CLI requires its selected account and does not substitute shared profiles or its native login when that account cannot be used.

**Use Gateway defaults for new chats**, CLI `clear-default`, and API `users.unlinkAuthProfile` affect future sessions only. Changing a default does not repin existing chats, including unpinned chats using shared credentials. Adopting or forking an existing chat does not apply the current participant's default, and changing providers does not silently select their personal account. Expand the **Account** category in the model menu to make that explicit choice. Clearing a default neither deletes the saved credential nor revokes a provider token. Revoke it with the provider if existing sessions must stop using it. Links and existing session credentials follow verified profile merges, but an explicit unlink on the surviving profile is not reversed by a merge.

This is account-selection convenience inside one trust domain, not isolation from administrators or code running as the Gateway OS user. On a compatible downgrade, older builds do not discover personal credentials as shared defaults. Personal account selection is unavailable until a supporting version is restored.

## Finding sessions by owner

The sidebar's session filter menu gains an **Owners** section when ownership is visible:

- **All owners** shows everything (the default).
- A specific person or agent shows the sessions they currently own.
- **Involving me** shows sessions you own, have prompted, or have been explicitly mentioned in. A sent mention adds the session immediately, including when you are offline; dismissing a mention or letting it expire does not remove it. This filter is evaluated by the Gateway against the full participant history. It matches only your authenticated profile identity. Channel-native sender ids are display-only and never match, so a numeric channel id cannot collide with your profile.

Use **Hide from Involving me** in the session menu to hide a session only from your own filtered list. Ordinary activity does not bring it back, but a new explicit mention does. The session remains discoverable under **All owners**, where **Show in Involving me** restores it. These choices follow your signed-in profile across browsers and Gateway restarts; they do not archive the session or change anyone else’s list.

**Involving me** requires a signed-in Gateway profile. When the loaded sessions have multiple owners, **Group by Person** creates a section for each current owner. The **Owners** sort mode orders those owner groups by name.

## Reading the avatars

The Control UI keeps ownership and presence visually distinct:

- A solid owner avatar on a session row is permanent for the lifetime of that session and always shows the current owner. It dims slightly while the owner is not connected.
- When other people or agents have prompted the session, the row avatar becomes a **pair-stack**. The owner stays in front. Either the single other participant peeks out behind, or a **+N** count summarizes several. The chat header shows the owner chip plus a participant facepile of up to four avatars. The owner is excluded from the participant display.
- Ringed or translucent presence avatars show people who are currently connected or watching. They come from live presence, not ownership, and disappear when those viewers leave. A person already shown by an owner or participant avatar is not repeated in that surface's live viewers. Participants summarized by a **+N** count can still appear individually as live viewers.
- Under **Group by Person**, the owner avatar in a section header shows a small green dot while that person is connected. It fades once they have been idle for a couple of minutes and disappears when they leave. Your own section never shows one.

When several people watch the same session, the transcript also shows a live typing indicator above the composer. Someone typing in the Control UI streams their draft text into a softer version of their sent-message bubble, with the same sender identity, a caret that follows the writer’s editing position, and a **Typing · not sent** label. The bounded preview keeps spaces and line breaks and follows the caret when the writer edits a longer draft. Other typists show a three-dot bubble with the same unsent label. Drafts are ephemeral presence. They are never persisted. They never enter the session transcript or the model's context. They fade a moment after the typist pauses or sends.

When the loaded session list contains fewer than two distinct owner identities and no session has recorded outside participants, OpenClaw hides all ownership and owner-filter chrome. A single-user gateway therefore looks unchanged.

## People cards

Click or tap a person in the sidebar's **Online** section to open their Activity page. Hover or focus the row to open their information card. **View activity** in the card opens the same page. Unqualified viewers have no profile Activity page, so clicking or tapping their row opens only the card, with connection details and visible watched sessions.

The Activity page shows each distinct app/platform description once, so several matching browser tabs do not repeat the same device metadata. Expand **Connection details** below **Viewing now** for grouped connection counts, reported host/platform, IP address, time zone, and available location or input-recency details. Counts describe connections, not physical devices. Separate tabs keep their own watched-session presence; consolidating the display does not merge those connections.

Under **Group by Person**, the avatar and name in another person's section header open the same card. The chevron still collapses the section. An owner who is not connected gets a card marked **Offline** with only their recent sessions and the Activity link.

The card shows how long the person has been continuously connected, their reported app/device context and time zone, and their last observed activity during that online period. Opening a different session, typing, and sending a new message count as activity. Connection heartbeats and agent responses do not. **Not observed yet** means no qualifying activity has been recorded, not that the person is inactive. These timing facts are ephemeral and reset after the person's final connection closes or the Gateway restarts.

People presence is shared with operators who have read access (`operator.read`, also implied by `operator.write` or `operator.admin`). Those readers may see other people's online and activity timing and reported time zone whether or not the person is watching a session. Node and pairing-only connections receive neither the presence inventory nor its activity-driven events. This does not change cross-reader IP visibility or provide isolation for all Gateway metadata. See [Who can see presence](/concepts/presence#who-can-see-presence).

**Viewing now** and **Recent sessions** use a bounded, access-scoped session list independent of the sidebar's owner, **Involving me**, and status filters. Opening a card refreshes that list across configured agents. It includes only active sessions and omits system sessions, including helpers that publish pull requests to GitHub. Recent sessions require the same recorded profile identity on both the viewer and the owner or creator. Matching raw IDs are not enough. They are not a complete history of the person's contributions. Session update times describe the session, not when that person last acted. Connection descriptions and time zones are client-reported hints, not verified physical locations.

The card shows **No recent visible sessions** only after the list loads successfully. If the first read fails, the card shows that recent sessions are unavailable; reopen it to try again.

The Gateway also filters watched-session references for each recipient using `sessions.list` visibility rules, across connect snapshots, presence RPC responses, and events. Hidden or missing references are omitted without counts or placeholders. Opening someone's card never borrows that person's session access.

## Reactions

In the Control UI, you can react to any saved prompt or assistant reply, including
your own prompts and other people's prompts. Reacting requires an identified
author with permission to send to the session or suggest in it. Operators whose
session role permits viewing only cannot react. Everyone who can read the
session sees its reaction chips, counts, and reactor names, with live updates
while the session is open.

The agent receives each committed addition and removal as a separate `System:`
line on its next turn, using the same event mechanism as channel reactions.
Adding, removing, and adding the same reaction queues three notices in order;
repeating an action that changes nothing queues no notice. Reactions never wake
the agent or create notifications. They are stored separately from the transcript,
so reacting does not rewrite messages. Permanently removing a message also
removes its reactions and frees their space in the session's reaction limit.
Resetting a session starts a new transcript instance without the previous
instance's reactions.

Reactions on channel-origin prompts are also mirrored to that channel as the
bot's reaction when the channel supports them. A skipped or failed channel
mirror does not remove the Control UI reaction. On channels where the bot holds
one reaction per message, such as Telegram bots and WhatsApp, the channel shows
the most recently mirrored emoji. Removing an emoji keeps the newest remaining
Control UI emoji on the channel; removing the last emoji clears the channel
reaction. Reactions on assistant replies are not mirrored because the transcript
does not retain their delivered channel message IDs. See
[Chat reactions](/web/control-ui/chat#reactions) for the palette and toggle controls.

## Mentioning people

In the transcript, selected mentions show a small inline avatar beside the original name. Missing photos use initials. The badge omits the visible `@`, while copied text keeps it.

In a normal Control UI chat, type `@` and search by a person's display name (including spaces) or any linked verified GitHub handle, then select the person from the picker. The picker lists people who have sent messages in the current chat first, newest sender first, followed by members who have not sent a message. Other eligible people use the stable online-first, alphabetical order. Search still filters by display name or verified GitHub handle; message recency from other chats does not affect this chat’s ranking. People without a display name appear under a linked verified GitHub handle when available; otherwise, they keep a neutral person label rather than exposing an email address. Selected recipients appear as inline person references; queued messages show **Notify or invite**. You can select up to ten mentions per message. Typing or pasting `@name` without selecting a person sends ordinary text and does not notify anyone. Deleting an inline mention removes that recipient selection; queued-message editing also offers **Remove mention** without removing the message text.

Use Up/Down to move through people, Home/End to jump to the first or last result,
and Enter or Tab to insert the selected mention. Escape closes the picker. Typing a
space immediately after `@` also closes it, so a standalone `@` and the prose after it
stay ordinary text. Moving the cursor outside the active mention also closes the picker.
Spaces within a typed name still search for that full name. Filtering
keeps the selected person when they still match. The picker reuses recent results
for the same search in the same composer, including after closing it or starting
another mention. After five minutes, it refreshes cached results in the background
without hiding the people you can already select. Switching sessions, profiles,
or connections clears that cache. Results older than 30 minutes are discarded.
The picker shows placeholders for uncached searches, an empty message when nobody
matches, and **Retry** if a search without usable cached results fails temporarily.
Permission and profile-verification rejections clear cached people and show
guidance instead of **Retry**. If you don’t have access, sign in or ask an admin.
If OpenClaw can’t verify your profile, reconnect or ask an admin. If the
conversation mode doesn’t support human mentions, use a supported Control UI chat.

If the picker says **People search rejected. Remove the @.**, delete only the
`@` that opened that search, not an earlier `@` or a selected mention. This
closes the picker and leaves the rest of the draft intact. It doesn’t restore
search.

**Notify or invite** reuses the selected person's photo, with initials while it loads or
when the photo is unavailable.

Selected mentions render as distinct person references in the transcript. Hover, focus, or tap a reference to open the same information card used in the sidebar: current name and avatar, observed presence and connection details, visible watched and recent sessions, and the Activity link. The original message label and copied text stay unchanged. Cards follow explicit profile merges; ordinary unselected `@name` text does not become a person reference.

The picker includes known Gateway profiles eligible to read the session, including people who are offline. Its online indicator is only a connection hint, not an eligibility requirement. Sign in with a durable Gateway profile to use human mentions. Guests with session-only permissions can select eligible people in existing conversations they are allowed to write in. A mention adds personal discovery involvement, not authored participation or Git contributor credit. The Gateway rechecks the recipient's current access when creating and displaying it.

For roles with `sessions.others: "invited"`, or `"view"` and `"suggest"` roles
with `sessions.maxInvitedAccess`, the creator or an administrator can also
select people who are not yet session members. Sending that selected
@mention grants membership when the original human message is committed.
Plain text, assistant output, and mentions removed by approval do not grant access.
Other participants cannot invite new members. Draft and incognito restrictions
remain in force, and mentions never change the session's visibility.

Removing a member or lowering their access from send to read stops their work in that
session unless their device can still send. Already admitted history reads and
streams retain their original request lifetime. For example, if an invitee starts a reply
in a shared session, making the session a draft does not stop that reply. Removing the
invitee afterward does. A stopped reply keeps its partial text, and its child agents and
commands end. Lowering a person's role with `users.setRole` stops their work in every
session. The session shows "Stopped 1 run started by Carol: their access to this session
changed." Their next message is checked against the new access. Configuration reloads and role
definition edits apply to the next message only. An old message retry cannot restore
access, even after a restart. A new selected mention from the
creator or an administrator can invite them again. Access is committed with the message. If the later mention notification fails,
the sender receives a notice that the message was posted but notifications failed.
Membership does not grant broader operator scopes. See
[Named operator roles](/gateway/operator-scopes#named-operator-roles).

Session membership follows profile merges. When a profile is merged into another one, for example an invite placeholder folded into an existing account, its session memberships and their access apply to the surviving profile. If several merged profiles held access, the highest level applies. The sharing roster lists the person once under the surviving profile, and changing that person's access or removing them updates every membership they hold through a merged profile. Mentions addressed to the merged profile reach the surviving profile in **Notifications → Mentions**. Stored memberships keep their original profile IDs; no session data is rewritten.

A message that starts with a selected person is addressed to them, not to the agent. The Gateway posts it to the transcript and notifies the recipients, but the agent does not reply, steer its current run, or queue a turn; it reads the message as context on its next turn. To involve the agent in the same message, name it in the text using its identity name (or a configured `mentionPatterns` entry), for example `@Bob look at this. Robo, put them on one sheet.` A selected person's own token is never treated as naming the agent. Mentions elsewhere in a request, such as `Please make poster previews. cc @Bob`, notify the person without suppressing the agent turn.

Mentions work for ordinary messages, queued or steered input, and the first message of a new session, including a remotely placed session. They are unavailable in incognito, Goal, catalog, suggestion-only, command-send, or terminal-launch modes. If selected mentions remain after switching to an unsupported mode, the composer blocks the send. It asks you to remove them, or to return to a normal chat. It does not silently discard selected recipients.

### Invite someone new from a mention

When OpenClaw ID is on and you administer the claw, the `@` picker ends with
**Invite someone new…**. It opens a dialog: enter the person's email and a role
that can join sessions, then choose **Create invite link**. Only an owner browser
(one holding this claw's owner key) can create the link. Copy the link and send it
privately. Choose **Mention them** to put `@<email>` in the composer as a real
mention with **Can send** access, or the most access the role allows.
The dialog keeps **Mention them** for pending and approved recipients. If the
person is no longer available after denial or expiry, it offers **Close** instead.
The dialog removes the link and copying instructions once the invitation is used,
denied or expired. An unused link shows its expiry date.

The Gateway binds the invite to a placeholder profile named by that email, so the
mention, session access and Inbox entry exist before the person joins. The picker
labels the placeholder **Invited · pending**. Nobody can sign in as a placeholder,
and its email, channel and merge links are refused until you approve the invite.
When you approve their request on the Access page, their account becomes that
profile, and they open OpenClaw to the session and the mention in their Inbox. If
their OpenClaw ID account already belongs to a person here, the placeholder merges
into that person instead.

A placeholder is deleted after its last open invite is denied, revoked or swept
after expiry. Its earlier mentions then show as plain `@email` text, and the
access it was given stays unusable. Another invite to the same email while one is
still open reuses its placeholder. The Gateway sends the **Invited · pending** label
only to clients that advertise the `invite-pending-profiles` capability.

<a id="temporary-mentions-inbox" />

<a id="mentions-inbox" />

## Mentions tab

Open **Notifications → Mentions** to see messages addressed to your signed-in profile across accessible agents. Select **Open** on a mention to open its session and dismiss that entry. Expanding the preview leaves the notification in place. Select **Dismiss** to remove it without opening the session. Dismissals follow the same profile across connected browsers and don't delete chat messages.

Mentions and dismissals survive Gateway restarts and upgrades. Entries keep their original identifiers and expiry times: **up to seven days**, with at most **100 entries per profile** and **10,000 across the Gateway**. Older entries can be evicted earlier by capacity limits. Refreshing or reconnecting reloads retained mentions without resending old browser alerts. Old transcript messages are not scanned to rebuild missing entries.

Gateway features can also add an agent message that mentions someone on behalf of a signed-in profile, without a model run. The mention appears as a person chip in the agent's message, and the notification names that profile as the sender. The same rules apply as for a typed mention: the recipient must be able to read the session, nobody can mention themselves, and incognito sessions never carry mentions. A retried insert reuses the same message and mention entry. Clients cannot request these messages.

Personal involvement and hide/show choices live in private metadata on the logical session node, independently of mention retention. Hiding or showing a session changes your personal discovery list; ongoing authorized work and saved workspace files remain available to its participants. Reset and session relocation preserve them; deleting the session removes them, and forks do not inherit them. Existing transcript messages are not scanned to backfill involvement. The last committed mention position prevents replay of an old message from undoing a later hide choice, even after the mention expires.

Mention entries and their replay bookkeeping use the shared database's existing machine-state records, with no SQLite schema change. Mention annotations stay in the existing message JSON, and notification preferences use existing preference records. See [mention storage and retention](/reference/database-schemas#mentions-inbox).

The **Mentions** tab works without browser notification permission. For optional alerts while away from the Control UI, enable **Someone mentions me** in [Settings → Notifications](/web/notifications#receive-human-mention-alerts). The same alerts can also reach your linked chat accounts as direct messages; see [chat app notifications](/web/notifications#receive-notifications-in-chat-apps). See [WebChat](/web/webchat#human-mention-delivery) for the send and retry contract.

## Agent-spawned sessions

`sessions_spawn` defaults to the active execution's requester, including after
collaborative steering. An explicit `user` selects an authenticated participant
whose source authority remains current; the child carries that person's requester
facts and resolves current destination policy at admission. Selection leaves the
parent execution unchanged and does not change the session's model account or the
creator and owner rules below.

Sessions an agent creates with `sessions_spawn` (`visible: true`) normally retain the requesting agent as their immutable creator. A required sandbox instead preserves the parent's creator provenance as an isolation policy. If the active human requester matches the requesting session's verified human owner, a new visible child assigns that person as its initial owner. A different owner, an unlinked requester, or a system-triggered spawn explicitly assigns the requesting agent as owner, even when sandbox policy retained human creator provenance. The sidebar shows the current owner's profile or configured agent identity rather than an internal session key. The assignment follows the same [owner and personal-context rules](/concepts/multi-user#assigning-an-owner); sharing and visibility authority remains anchored on the creator.

The accepted spawn result doubles as a receipt. It includes the child session key, the run id, a direct Control UI `sessionUrl`, and an `owner` record naming the stored owner. The `sessionUrl` is omitted when the Control UI is disabled. When an agent acknowledges the spawn in a chat channel, it puts the session URL on the first line and `Owner: <label>` on the second. You can then open the session and see who is responsible at a glance. Use **Assign to me** or the `sessions` tool only when responsibility should move again. See [Sub-agents](/tools/subagents) for the spawn lifecycle.

## Identity-scoped convenience state

When a connection has a durable Gateway profile, new-session preferences and picker recents follow that person across browsers. Preferences remain per agent, while recents are derived only from sessions that person created. Connections without a durable identity keep browser-local preferences and derive recents from the loaded session roster.

Single-user Gateways give unidentified operators one shared owner profile, including device-token reconnects. With `gateway.roles` configured, this applies only to token/password connections. Devices using that profile share its identity and preferences. Use per-person sign-in to distinguish people. See [Gateway profiles](/concepts/user-model#gateway-profile-and-github-credit).

This state improves continuity. It is not an authorization or isolation boundary. Operator scopes still control actions, and a shared Gateway remains one trust domain for sessions, tools, credentials, and files.

## Drafts

Start a session as a draft to keep work in progress out of other people's sidebars until you publish it. Drafts are never hidden from admins, who see other people's drafts with a faded ghost marker. This is a coordination feature, not a security boundary.

When Draft sessions are enabled, newly spawned children of a Draft session also start as Draft, including hidden helpers and visible sessions. Publishing the parent later does not publish its children; each session keeps its own audience until you change it.

Disabling Draft creation leaves existing Draft conversations usable, but prevents them from spawning new Draft children. The request fails without sharing the child instead. Continue in the existing conversation or ask an administrator to enable Draft creation.

Catalog listings and progress updates recheck current session visibility for each recipient. Cached provider results do not preserve access to a session that has become draft or incognito. An adopted thread remains bound to its original session instance and plugin ownership. Deleting and recreating a session key does not transfer the old thread to the new creator. Catalog reads and mutations also recheck the stored session after provider enumeration.

## Turn attribution

Turn sender attribution is best-effort. Steering can merge input into an active turn, so the transcript cannot always represent each person's contribution as a separate turn. Participant history records that an actor prompted the session, not which words were theirs.

Participant identity is separate from a display name and from authorization. An authenticated Gateway profile, an OpenClaw agent, and a remote sender remain distinct even when their IDs match. Channel plugins supply the remote identity domain and identifier kind when they can prove them. Otherwise, OpenClaw retains an unresolved observation. It does not guess a profile from a sender ID, local account label, or UUID shape. Profile merges resolve through the existing profile aliases. An accepted input updates an already retained current profile row, or a retained alias when no current row exists, even at the 32-record admission bound. Historical rows keep their raw IDs. This does not rewrite transcripts or other agent databases.

Profile participation records accepted externally authored input, including accepted steering into an active turn and session-targeted interactive input. Synthetic runs, internal messages, and bot or ambient work do not establish personal profile activity. A participant record is an aggregate, not an exact replay-safe lifetime input count. Reset preserves the logical session's participants. Deleting the session removes them, even when transcript archives are retained.

The normal admission limit is 32 identities per logical session. Existing identities can continue to contribute at that limit. Repair preserves already-retained larger histories instead of discarding them. The four-avatar header is only a preview: the Gateway evaluates person filters before pagination and preview truncation. Activity reports associated sessions, including verified creation or assigned responsibility, rather than claiming that session recency is a person's last input. Limited history and truncated results are identified as incomplete.

The schema-18 migration, which first ships in v2026.8.1, preserves historical membership and recorded contribution aggregates. Earlier writers could merge profile and channel timestamps, so ambiguous first and last input times become unknown. A later accepted input establishes a new recorded last time, but cannot recover a first-ever input time. No transcript, display-name, or UUID-based backfill runs. See [Database schemas](/reference/database-schemas#participant-identity-migration).

New transcript messages keep qualified sender identity separate from display names. Qualified profile senders get profile portraits, person Activity links, and recognition as the signed-in person. An explicitly linked human channel sender also gets profile presentation when the current attested channel/account/native-ID link agrees with the message's recorded canonical requester. Its original channel identity and source indicator remain separate. Unlinking removes that presentation on subsequent reads, including older rows; reassigning the link does not relabel the previous person's messages. Rows without historical requester evidence remain channel senders. Only qualified profile identities clear that profile's typing indicator; display associations never change participant grouping, ownership, or authorization. A matching channel sender ID is not enough. Write hooks can redact sender identity, but cannot replace it with another trusted identity. An accepted suggestion is the accepting operator's turn: it runs with their access, shows their name and portrait, and reaches the agent as their message. The suggestion's author is credited only by a "Suggested by" label under the message.

Older or otherwise unqualified messages retain their saved text and sender labels, with initials instead of inferred profile portraits and no person Activity link. When neither a sender nor a source label was recorded, chat and reply previews use the label “Message,” with no avatar rather than the current viewer’s name or portrait. Markdown exports likewise never assume an unattributed input was written by the viewer. This applies to existing history without changing its stored messages. OpenClaw does not rewrite those messages or reconstruct their authors from UUIDs, profile lookups, or participant history. This can remove profile presentation from an older message that really was profile-authored, because it did not record enough evidence to establish that fact. Transcript attribution, participant aggregates, and creator-based access decisions remain separate contracts. Attribution and participation never grant session access.

GitHub-backed sign-in through Cloudflare Access or Tailscale Serve automatically verifies the person's GitHub account under **Settings → Profile → Identity**. Public `Co-authored-by` credit remains a separate **Git co-author credit** toggle, on by default for verified accounts. Attribution uses that preference plus durable profile participation and the contributor snapshot captured when work is delegated. Inherited credit does not establish child participation, personal activity, ownership, or access. Display names and the four-person facepile projection are not identity evidence. See [User model](/concepts/user-model#gateway-profile-and-github-credit) for privacy, eligibility, bounds, account changes, and disabling future credit.

## Related

- [The main session](/concepts/main-session)
- [Session management](/concepts/session)
- [Session tools](/concepts/session-tool)
- [Presence](/concepts/presence)
- [Gateway security](/gateway/security)

### Restarted command output without requester custody

A legacy queued command result may predate recorded requester authority. On
restart, OpenClaw retires that exact input as `restart-unrecoverable` and saves
its output as a display-only System message in the original conversation. The
report and retirement commit together. Replaying recovery does not duplicate
the report, and the output is excluded from model context. It starts no model,
tool, or automation turn and cannot borrow the session creator's permissions.
