---
summary: "Share one agent with other people: who owns a session, personal accounts, mentions, and drafts"
read_when:
  - You share one OpenClaw agent with other operators
  - You want to hand a session to another person or agent, or filter sessions by owner
  - You want to mention a person or find mentions addressed to you
  - You are deciding whether one shared agent provides enough isolation
title: "Multi-user mode"
---

Several people who trust each other can use the same OpenClaw agent. Each session shows who owns it, who took part, and who is there now.

## Trust boundary

<Warning>
Everyone who can operate an agent can make it do anything that agent can do. Session ownership, sidebar visibility, and presence are usability features, not security boundaries. If people must not access each other's sessions, tools, credentials, or files, give them separate agents or separate gateway/host trust boundaries.
</Warning>

A Control UI administrator (`operator.admin`) can [manage any automation](/automation/cron-jobs#conversational-management) on the Gateway, including other people's. An automation still [runs as its owner](/automation/cron-jobs/how-it-works#who-a-job-runs-as) after someone else edits it.

## World-readable session links

**Shared**, **Read-only**, **Suggest**, and **Draft** apply to signed-in people. They do not create a public link.

The session creator or a Gateway admin can turn on **Public access**. Then anyone with the thread URL can read the conversation, shared images, inline widgets, and tool-step summaries without signing in, including later messages. Tool results, reasoning, file downloads, and hidden messages are not shown.

When you turn it off, public reading stops, but copies that people saved remain. If you turn it on again, the same URL works again. See [Share a session publicly](/web/control-ui/sessions-and-sidebar#share-a-session-publicly).

## The three ownership layers

| Layer            | Meaning                                                                                                      |
| ---------------- | ------------------------------------------------------------------------------------------------------------ |
| **Creator**      | Who started the session. This never changes. Only the creator (or an admin) controls sharing and visibility. |
| **Owner**        | The person or agent responsible now. Starts as the creator. The sidebar avatar and owner filter follow it.   |
| **Participants** | People and agents who sent messages to the session, up to 32. People who only watch are not listed.          |

## Assigning an owner

The session context menu (kebab or right-click on a sidebar row, or the chat header) offers:

- **Assign to me**: take responsibility yourself.
- **Assign to…**: pick any registered person or configured agent, including offline people.

Agents can do this with the [`sessions` tool](/concepts/session-tool#managing-session-settings-and-groups): `action: "assign_owner"`, `ownerType` (`"human"` or `"agent"`), `ownerId`, and optionally `sessionKey`. The Gateway method is `sessions.assignOwner` (`operator.write`).

Assigning an owner does not change who has access. The new owner's [personal instructions](/concepts/user-model#personal-user-files-on-a-shared-gateway) apply to later turns, including other people's turns. Do not store secrets in them.

| Action                     | Who can do it                                                                                                                                  |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Archive or restore         | The creator (`operator.write`) or a Gateway admin (`operator.admin`). Assigned owners cannot.                                                  |
| Delete an archived session | Anyone with `operator.write` who can participate in the session; there is no creator check. Deleting an active session needs `operator.admin`. |
| Stop                       | People with `operator.write`, for sessions they created or own.                                                                                |
| Ask the agent to rename    | People with `operator.sessions.write`, for sessions they created. They cannot change other settings.                                           |

An administrator can manage the sharing of old automations that have no creator. Before you upgrade, see [Creator namespace migration](/reference/database-schemas#creator-namespace-migration).

## Per-person model accounts

Each person can add their own model accounts. New sessions that they start prefer that account over the Gateway default. This does not guarantee that every turn is billed to it.

Administrators, and code that runs as the Gateway's OS user, can still reach these accounts.

### Adding an account

Open **Settings → Profile → Saved accounts** and select **Add account**. Choose a provider and method, then select **Sign in**. You need to be signed in as yourself, with `operator.write`.

- **Anthropic** accepts an API key, not a Claude subscription token.
- **OpenAI** offers API key, Codex login (device code), and Sign in with ChatGPT.
- **Grok (xAI)** offers API key and device sign-in.

Keep the page open until it reports the result. If the connection drops, start again.

Your accounts are available on every device that uses your profile. To change your **New session default**, select another account. **Use shared default** clears the choice and keeps the saved accounts.

### Choosing an account for a chat

Open the model menu in **New session** or an existing chat and expand **Account**. The choice applies only to that chat.

For another person's account, you see only their name or **personal account**. The label does not prove who was billed, because shared backup accounts can still be used.

### CLI and Custodian

[`openclaw models accounts`](/cli/models#personal-model-accounts) uses the same accounts. Run `openclaw models accounts login`, or `login <provider> --method <id>`, and `list` to see them. The CLI does not know who is signed in to your browser.

In Custodian, enter `model accounts` to find these settings. Never paste credentials into the conversation.

### Where credentials are stored

Personal credentials are in `state/openclaw.sqlite` under the Gateway state directory. They are separate from shared accounts and are not used for other people's account rotation. If you downgrade, older versions cannot use them.

Administrators can create shared profiles (`openclaw models auth login --provider openai --profile-id openai:alice`, see [OAuth](/concepts/oauth)) and link them to people:

| Method                    | Access                                                                       |
| ------------------------- | ---------------------------------------------------------------------------- |
| `users.linkAuthProfile`   | Admin. A person's own credential cannot be linked to someone else's profile. |
| `users.unlinkAuthProfile` | Self or admin.                                                               |
| `users.listAuthLinks`     | Lists links without secrets.                                                 |

### Pin and default rules

- Your default is applied when you create a session (`operator.sessions.write`). It then stays with that session: other people use it there, forks inherit it, and it survives `/new` and `/reset`.
- Changing your default, removing it, or `users.unlinkAuthProfile` affects only future sessions. To stop existing sessions from using a credential, revoke it at the provider.
- `/model ...@profile -s` wins over the default. You can choose only your own personal accounts.
- `sessions_spawn` children do not inherit your default. See [Defaults](/tools/subagents/tool-reference#tool-sessions_spawn).
- If the chosen account fails, OpenClaw can use shared accounts of the same provider. Claude CLI uses only its selected account.
- If you take over or fork a chat, or change its provider, choose your account under **Account**.

## Finding sessions by owner

Use the **Owners** section in the sidebar's session filter:

- **All owners** shows everything (the default).
- A person or agent shows the sessions they own now.
- **Involving me** shows sessions that you own, wrote in, or were mentioned in. You must be signed in.

If you are the only signed-in user, the sidebar shows a plain **Sessions** title instead, even when channel chats have other participants. The menu stays while an agent owns a session, another signed-in person took part, a chat has 31 or more participants, or **Involving me** is still selected; choose **All owners** to clear it.

**Hide from Involving me** in the session menu hides a session only from your list. A new mention brings it back, and so does **Show in Involving me** under **All owners**.

**Recent sessions** on the New session page also lists only the sessions under **Involving me** when several people use the Gateway. A connection without a personal profile, such as a shared token, lists every session it can read.

**Group by Person** creates a section for each current owner. The **Owners** sort mode orders them by name.

## Reading the avatars

- A solid avatar shows the owner. It dims when the owner is not connected.
- A pair of avatars, or **+N**, shows that other people wrote in the session.
- Ringed or translucent avatars show people who are connected or watching now.
- Under **Group by Person**, a green dot shows that a person is connected.

When someone types in a session you are watching, you see their draft above the composer, labeled **Typing · not sent**. Drafts are not saved, and the model does not see them.

These controls are hidden until sessions have at least two owners or outside participants.

## People cards

Click a person in the sidebar's **Online** section to open their Activity page. Hover to see their card: connection time, app or device, time zone, last activity, and the sessions you can both see.

The card shows live connections, not a full history. **Not observed yet** does not mean the person is inactive. Everyone with `operator.read` can see other people's online times, activity times, and time zones. See [Who can see presence](/concepts/presence#who-can-see-presence).

## Reactions

In the Control UI, you can react to any saved message if you can send to the session or suggest in it. Everyone who can read the session sees the reactions and names.

- The agent sees each change on its next turn. Reactions do not wake the agent or send notifications.
- Reactions on messages that came from a chat app are copied there as the bot's reaction, where the app supports it. Telegram bots and WhatsApp show only the newest one. Reactions on the agent's replies are not copied.

See [Chat reactions](/web/control-ui/chat#reactions) for the palette and toggle controls.

## Mentioning people

In a normal Control UI chat, type `@`, search by name or verified GitHub handle, and select the person. You can mention up to ten people per message. Typing `@name` without selecting a person notifies nobody. The list shows people who can read the session, including people who are offline.

- **A message that starts with a person** is for them. The agent does not reply, and reads it on its next turn. To include the agent, use its name: `@Bob look at this. Robo, put them on one sheet.`
- **A mention elsewhere**, such as `Please make poster previews. cc @Bob`, notifies the person, and the agent runs as usual.
- Mentions do not work in incognito, Goal, catalog, suggestion-only, command-send, and terminal-launch modes. Remove them to send.
- If you see **People search rejected. Remove the @.**, delete the `@` that opened the search. For other access or profile errors, sign in, reconnect, or ask an admin.

### Mentions that grant membership

With some roles, the creator or an administrator can also mention people who are not in the session yet. Sending the mention adds them. This applies to roles with `sessions.others: "invited"`, or `"view"` and `"suggest"` roles with `sessions.maxInvitedAccess`. It does not give broader permissions. See [Named operator roles](/gateway/operator-scopes#named-operator-roles).

If you remove a member, or change their access from send to read, the work they started in that session stops. Its child agents and commands stop too, and partial replies are kept. The session shows, for example, "Stopped 1 run started by Carol: their access to this session changed." Making a session a draft does not stop a running reply.

If the notification fails, you are told that the message was posted. The person is still added.

### Invite someone new from a mention

When OpenClaw ID is on and you administer the claw, the `@` picker ends with
**Invite someone new…**:

1. Enter the person's email and a role that can join sessions, then choose **Create invite link**. Only an owner browser (one holding this claw's owner key) can create it.
2. Copy the link and send it privately.
3. Choose **Mention them** to put `@<email>` in the composer with **Can send** access, or the most access the role allows.

The picker shows the person as **Invited · pending**. When you approve their request on the Access page, they see the session and the mention. If the last open invite is denied, revoked, or expires, the pending person is removed.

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

Open **Notifications → Mentions** to see messages addressed to you across all agents you can access. **Open** opens the session and removes the entry. **Dismiss** removes it without opening. Neither deletes the message.

Entries are kept for **up to seven days**, with at most **100 per person** and **10,000 on the Gateway**. When a limit is reached, older entries go first. Sessions stay under **Involving me** after an entry is gone.

For alerts while you are away, turn on **Someone mentions me** in [Settings → Notifications](/web/notifications#receive-human-mention-alerts). It can also use [chat apps](/web/notifications#receive-notifications-in-chat-apps).

## Agent-spawned sessions

`sessions_spawn` runs for the person who asked for the current turn. Setting `user` chooses another signed-in participant. This does not change the model account or the ownership rules.

For visible children (`visible: true`), the agent is normally the creator. If you own the parent session, you become the owner of the child. Otherwise the agent does. In a chat channel, the agent posts the session link and `Owner: <label>`. See [Sub-agents](/tools/subagents).

<a id="identity-scoped-convenience-state" />

## Profiles on single-user Gateways

People who connect without their own sign-in share one owner profile. With `gateway.roles` configured, this applies only to token or password connections. To tell people apart, use per-person sign-in. See [Gateway profiles](/concepts/user-model#gateway-profile-and-github-credit).

## Drafts

Start a session as a draft to keep it out of other people's sidebars until you publish it. Admins always see drafts. This is not a security boundary.

New children of a draft are drafts too. Publishing the parent does not publish them.

If an administrator turns off draft creation, existing drafts still work, but they cannot start children. Continue in the existing conversation, or ask the administrator to turn it on.

## Turn attribution

The transcript shows who sent each message where it can. If someone adds input while the agent works, the parts may not be shown separately. Being named in a session does not give access to it.

- Only messages from a verified profile show a portrait and Activity link. Older messages can show "Message" when no sender was saved.
- An accepted suggestion runs with the access and name of the person who accepted it. The author is shown as "Suggested by".
- Resetting a session keeps its participants. Deleting it removes them.
- GitHub sign-in through Cloudflare Access or Tailscale Serve verifies a person's GitHub account. **Git co-author credit** adds a public `Co-authored-by` line and is on by default for verified accounts. See [User model](/concepts/user-model#gateway-profile-and-github-credit).

<a id="restarted-command-output-without-requester-custody" />

After an upgrade and restart, an unfinished command result with no known requester appears in the chat as a System message. It does not start a turn, and the model does not see it. If an automation started the chat for its current owner, the model sees the result with the next message, unless it was saved by an older version that didn't record this.

## Related

- [The main session](/concepts/main-session)
- [Session management](/concepts/session)
- [Session tools](/concepts/session-tool)
- [Presence](/concepts/presence)
- [Gateway security](/gateway/security)
