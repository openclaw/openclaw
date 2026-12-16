---
doc-schema-version: 1
summary: "Sidebar zones, session menus, and the New session page"
read_when:
  - Finding, grouping, or renaming sessions
  - Sharing a session with teammates or through a public read-only link
  - Starting a session on a device, worktree, or cloud profile
  - Starting a native Codex or Claude Code terminal
title: "Sessions and sidebar"
sidebarTitle: "Sessions and sidebar"
---

The sidebar separates navigation into **Pages**, **Sessions**, and **Users**.
The New session page starts new conversations.

Session-list failures appear in the sidebar while that list is active and clear
when it recovers or you change filters. A failed session action, such as a
rename, keeps its error with that action instead of adding a list error.

In a mobile browser, swipe right from the left half of the screen to open the
sidebar, or tap **Expand sidebar** in the header. You can start away from the
edge to avoid the browser or system Back gesture. In the wider swipe area,
links, code blocks, tables, media, and horizontally scrollable content keep
their own gestures.

A steady swipe opens the sidebar while your finger is still down. A shorter,
quick flick opens it when you lift your finger. Small movements, slow short drags,
and vertical scrolling leave it closed. In the mobile browser, opening
**Automations**, **Customize**, **Systems**, or **Workboard** from the rail or
**Pages** keeps the drawer open so you can use that section's list. Tap outside
the drawer to close it and see the page underneath.

To work directly in a folder on a paired device, select that specific device,
then choose **Existing folder on** _device_ in the workspace picker. Browse to
the folder, or enter its absolute path if browsing is unavailable, then select
**Use this folder**. The picker shows the folder name; reopen it to change the
folder. Only admins can browse device folders. The option appears only when the
connected session host advertises support; **Auto** cannot select an existing
device folder.
The session stays bound to that device and displays its folder path. Files stay
on the device rather than being copied to or reconciled with the Gateway. See
[session hosting](/nodes/session-hosting#work-in-an-existing-device-folder).
If the Gateway refuses the first message, the session keeps its device folder
and the message shows **Not sent · Retry · Discard**. **Discard** deletes only
the unsent local copy, so you can write a corrected message and send it in the
same session. Refer to files already in the folder by path.

## Navigation rail

The icon rail stays separate from the selected navigation list. **Pages** opens
available built-in pages, dashboards, and plugin destinations, **Sessions** opens conversations,
and **Users** opens the people list. Its header selects **Online** (the default)
or **All users**, including offline profiles from the authorized user directory.
The header is a filter, not a collapse control. Right-click a person, or focus their
row and press Shift+F10, to open their actions. The **⋯** button appears beside
their name on hover or keyboard focus and stays visible on touch screens. Use
**Pin to sidebar** or **Unpin from sidebar** to manage your personal shortcut,
**View activity** to open their feed, or copy/open their activity link in a new tab.
Pages always hides dashboards from
archived sessions and has no archive toggle. To find archived sessions in the
sidebar, use the **Sessions** filter instead. Hover or focus an icon for its name.
The active agent's avatar sits at the top of the rail and only opens the agent menu,
from any page and with the list open or collapsed; in team mode it opens the workspace
menu. **Sessions** sits directly below the avatar and opens the session list; its icon
fills while that list is open. **New session** (**+**) sits in the Sessions list header,
beside **Filter & sort**, and opens New session for the selected agent; in team mode,
choose an agent from its menu first. Command-palette search sits below the three view buttons.
Search failures show **Couldn’t search sessions. Try again.**, rather than an empty result.
Choose a message excerpt in **Search chats** or the command palette to open its original message, even outside the current chat window. If the match is in a hidden progress update, chat temporarily shows that update without changing **Keep commentary**. A match that spans two updates can reveal both. If search can identify only the message, chat shows the whole entry instead of guessing which update matched. Choosing a chat by title still opens its preferred view.

If earlier history temporarily fails to load, choose **Retry earlier messages** to return to the selected match.

If the chat shows only a shortened copy of a long message, selecting its search result opens the original in **Review**. Messages sent before you cleared the chat also open in **Review** without being added back to the conversation.
If message search is unavailable, the palette still shows matching session titles and details.
Message matches in the command palette and in **Sessions** show the chat's name
when available. Without a name, the command palette uses its usual chat label.
**Sessions** shows the session key when no name is available or when more than
one matching chat has the same name.
Middle-click a search result, or use Cmd+click on Mac or Ctrl+click on Windows and Linux, to open its destination in a new browser tab without closing the palette.
Use the list's collapse button to hide it, or press ⌘B on
Mac or Ctrl+B on Windows/Linux. Clicks use the normal sidebar animation; the
keyboard shortcut opens or closes navigation immediately. Reduced-motion preferences
also keep clicks immediate. While the list is hidden, none of the three view
buttons is selected; click any view to open its list. Selecting a different view
while the list is open switches directly to that view. Clicking Sessions or Users again
keeps its list open.
Home, Notifications, and your account controls stay together at the bottom of the rail.
When gateway switching is available, the account menu shows one current-gateway row.
Open it to switch gateways or open **Gateway settings**; **Set as primary** appears
when the current gateway supports it. In the Mac app, Command-click or Control-click
a gateway to open a new window. **Get the apps** remains available in the browser,
but is omitted in the Mac app.
Open your account menu and choose **Updates** to go directly to **Settings → Updates**.
This opens the update settings page without starting an update. For the `stable` and
`beta` update channels, an **Available** badge appears beside **Updates** when a new
release is ready. **Notifications** also shows an update notice; dismissing it does not hide
the account-menu badge. The `dev` channel never shows new-update notifications.
Home toggles the Home panel. The button shows an activity ring while Home or a child session it tracks is running. Otherwise, it shows an unread dot if Home is unread. Queued work, drafts, and unsent-message warnings do not appear on this button.
Home navigation and agent switching remain available before a Home session has loaded.
For roles with `sessions.others: "none"`, opening Home first checks whether the
Gateway can resolve that conversation. An unavailable Home offers **New session**
without repeatedly requesting its transcript or sidebar ancestry. Home sessions
that the caller can access still open normally; session visibility does not change.
Home stays a navigation root regardless of its stored session ancestry.
On desktop, opening Home or a rail shortcut for a session, page, plugin, or person collapses
the list while leaving the rail available. The mobile drawer keeps its normal
navigation behavior.

The rail starts without personal shortcuts, including after an upgrade from the
older sidebar. Older sidebar order and pins are not carried over. Drag a page, dashboard, session, or
person into its empty space to add one; a drop target appears while you drag.
Drag shortcuts directly to reorder them. Right-click or touch and hold a shortcut, or focus it and
press the Context Menu key or Shift+F10, to move or unpin it without dragging. Unpinning removes the shortcut, not the session, dashboard,
or person. Pinning a session does not change its owner, sharing, archive state,
or another person's sidebar.

**Pin session** keeps a full session row in the **Pinned** section at the top of
Sessions, in saved pin order. Existing personal session pins appear there too.
Drag a row above or below another pin to change that order. Personal pinning,
reordering, and rail shortcuts do not require shared-group write access.
To add an icon to the rail, drag the session onto the rail explicitly. Sidebar
pins and rail shortcuts are independent: removing one leaves the other intact.
Archived pins leave Pinned until restored. On the **Sessions** page, select the
**Pinned** heading to collapse or reopen the list without changing your pins.

A person shortcut opens that person's accessible work. Going offline does not
remove a saved shortcut. A pin does not grant access: destinations still apply
their normal permissions, and temporarily unavailable resources keep their saved
position rather than being deleted from your preferences. Unloaded session shortcuts
resolve in the background and appear with their session name and icon. Pending,
missing, or unavailable shortcuts stay hidden while their saved references remain.
Resolved names and icons may be slightly stale until the session loads in the list
or the connection changes.
Session shortcuts show their own emoji or image, or title initials when no icon
is set. Only a running ring and unread dot decorate these shortcuts.

### Session owner filter

Each view has one header row. In Sessions, the title is the owner-filter chip:
**My sessions**, **Involving me**, **All owners**, or the selected person's name.
Open the chip to choose whose sessions appear. **Involving me** also includes
participation and mentions. External catalog entries appear in **Involving me**
only when their adopted OpenClaw conversation is in the Gateway-filtered list.
Shared or imported catalog access alone does not establish involvement; use
**All owners** to browse those sources. **Hide from Involving me** removes the row
from your personal list immediately. If the change fails, the row returns. The session
remains in **All owners**, where **Advanced → Show in Involving me** reverses the choice.
The separate filter button controls the
remaining session filters. On mobile chat, open navigation and choose **Sessions**
to reach **New session** in the list header. The conversation header keeps its
two right-hand controls for **Session actions** and **Panels**. Other mobile pages
also offer **New session** (**+**) in the page topbar while the drawer is closed.
In team mode, **New session** first opens an agent picker. Native apps keep their
native creation controls.

**My sessions** and named owner filters apply to **Pinned** too. Pins that don't
match are hidden, not removed. The section disappears when none match, and
clearing the owner filter restores their saved order within the selected agent.
Rail shortcuts remain available regardless of the owner filter.

The agent picker sets the sidebar's agent scope. **My sessions**, a named owner,
**Involving me**, and **All owners** stay within the selected agent; changing the
owner never expands the list to other agents. Sidebar pins
also follow that agent scope without removing their saved references. Choose
**Show all** in the agent picker to browse across agents. Explicit rail shortcuts
remain available across agent selections.

Session activity and unread indicators stay in the leading column across owner
filters, grouping modes, pinned sessions, and child rows. Idle rows reserve the
same column so titles stay aligned when status changes or hover and keyboard
focus reveal row actions. Shared-owner activity traces around the avatar pair;
team mode keeps its compact status layout.

A ring around a session's leading icon means its turn is running or hidden
subagents are working. When only hidden subagents are running, the ring is
labeled **Subagents working**. Background processes left running after a turn
ends do not count as sidebar activity; they appear in the chat under
**Details → Processes** and in the **Processes** panel. Collapsed sections and
child toggles summarize hidden persistent rows on the right.

The owner filter is the only control for this selection. Its saved value belongs
to the current Gateway and your profile in this browser. A signed-in profile
without a saved choice starts with **All owners**, except guests: a role that can
only view other people's sessions and has no general read access (the role
[Visitor Access](/start/multiplayer#invite-guests) requires) starts with **Involving me**.
A saved choice stays selected across reconnects and permission changes. The owner
picker lists owners from sessions you can read, not everyone in Users or Online.
Selecting an owner only narrows those readable sessions; it never grants access
to that person's other conversations or private profile. People with no readable
owned sessions do not appear as owner choices. If a selected owner no longer has
matching sessions, the list stays empty instead of switching to **All owners**.
On a multi-user Gateway, Sessions never switches to **All owners** just because
your profile is still loading. While it loads, Sessions uses the profile saved with
this browser's startup cache for the Gateway, if that cache belongs to the same
account, and applies that profile's saved choice or role default. Otherwise, for
example when another account signed in since or the Control UI is embedded or
relayed, Sessions shows **My sessions** with no rows until your profile loads,
including while the connection reconnects.
A temporary profile lookup failure is retried. A choice you make while waiting
applies to this connection without changing your saved filter. If the profile
identifies a different person, that person's saved choice replaces the remembered
one. A confirmed profileless connection shows **All owners**.
During reconnection, a known profile's title and filter stay in place until identity
resolves or the connection changes.
The filtered session list loads before custom group metadata, so a slow group
catalog does not hold up session rows. Group names and ordering update when that catalog arrives.
On a single-user installation without ownership filters, the header is a plain
**Sessions** title and the list includes sessions without owner metadata.

### Personal navigation storage

For authenticated profiles with write access, pin references and their order
use the existing Gateway user-preference store and
follow the profile across devices. Navigation is not a shared server setting.
A profile without saved shortcuts starts empty. Reading its preferences does not
import shared navigation or pinned sessions, and writes nothing until you edit
your pins or the rail. Both use the existing `ui.railShortcuts` preference; older
`ui.sidebarEntries` values remain stored but are ignored. Shortcuts saved under
the new preference, including an empty list, remain unchanged.
Concurrent saves use conflict checks and preserve unrelated pin edits. Older native apps and direct RPC
integrations that do not advertise `personal-session-pins` keep their shared pin list;
they never receive the profile's private pin list to write back to shared configuration.
After upgrading, pin the chats you want on your own sidebar. Historical shared pins
have no recorded pinner and are not copied into anyone's profile. Calls without a
verified person can still list visible sessions without a pin filter; sign in to
filter by pins or change them. Admitted session tools always use their requester’s pins. Direct integrations
opt in on their connection and verify Gateway support before writing a personal pin.
Updated macOS clients show legacy pins read-only when an older Gateway does not
advertise `personal-session-pins`; update the Gateway to edit personal pins. A Mac
undoing an archive on an older Gateway can restore the legacy pin that the same
archive just cleared.

The Control UI ships with its Gateway. For a writable signed-in profile, the
Sessions table and sidebar use each list response's Gateway time to decide when
a snoozed pin returns. Editing pin order takes effect immediately. On read-only
connections or without a durable profile, the browser keeps its own layout and
uses device time. The Gateway selects those windows in ordinary session order:
a pin saved on another device cannot displace a newer session. The browser orders
its own pins among the loaded rows and does not upload them. Sidebar width and
scroll position also stay on the device.

While New session loads agent defaults, restores saved choices, or checks the
workspace, **Start session** stays disabled. Trying Enter or pressing the disabled
button shows the current reason below the composer until preparation finishes.
Your draft stays editable; press Enter or **Start session** again when it is ready.

New session previews the first prompt immediately while the Gateway accepts it.
A temporary selected row appears at the top of the sidebar session list
immediately, clearing the previous chat’s highlight without changing the saved
session until creation is accepted. The agent roster (**Show all**) lists agents
rather than sessions, so it shows no temporary row.
The temporary row has no session actions; a failed creation restores the draft.
Sessions created by another client or an agent appear through the sidebar's batched
refresh, normally within five seconds. A busy Gateway can extend the refresh interval
to fifteen seconds after the previous refresh finishes. Creating a conversation here
still updates its list immediately when accepted.
As soon as creation is accepted, the submitted prompt and attachments are cleared
from the New session composer, without waiting for its chat preview to load. The
submitted browser draft is retired before the confirmed conversation URL is
committed, so closing the tab does not restore a sent prompt. A failed creation or
a newer unsent draft stays available. Saved worktree-name preferences can finish
clearing alongside navigation.

## Move an existing session

Right-click one session in the sidebar or Sessions page, or open its chat-header
actions. **Move to cloud…** appears for a local session only when you have a configured cloud profile you can use. It opens the destination picker;
**Move session…** does the same for an active cloud or device session. Choose a
configured cloud profile or eligible paired device. Active remote sessions can
also move back to the **Gateway**. The conversation keeps its session identity.

Moving requires a session-owned worktree or repository workspace. Local sessions
with an active turn must finish that turn first; a busy refusal does not interrupt
it or start provisioning. Moving an active remote session warns before interrupting
its turn and does not replay it. Continuing from an offline device requires an
explicit confirmation because unsynced files and in-flight work may be lost.

If an accepted move fails with a draining source,
**Retry move** resumes its saved destination and original source. It does not
open another destination picker or replay the interrupted turn. The same retry
is available from the **Move failed** chip and the failure banner above the composer. The composer stays blocked until the move recovers; a failed move shows its error rather than an ongoing progress indicator. An offline-device abandonment retry
requires the destructive confirmation again. Wait for that move to finish before
choosing a different destination.

Device moves require write access; configured cloud profiles require administrator
access. Unavailable or runtime-incompatible destinations remain disabled. A
[deployment-required worker profile](/gateway/cloud-workers/placement-and-machine-selection#a-deployment-required-openclaw-destination)
cannot be overridden by this menu: only that profile without operating-system or
machine-class overrides is selectable. If placement or the connection changes while
the picker is open, reopen the action rather than applying a stale selection.

## New session names

In **New session**, pausing typing for one second prepares a session name in the
background using only the selected agent's utility model. Preparation sends unsent
draft text to that provider before submission. It starts after at least 12 characters
and sends at most the first 1,000 characters; it does not send attachments.

Preparation is disabled in incognito and for slash commands. Edits replace stale
prepared names, and only one request runs at a time. A missing or failed utility model
does not fall back to the primary model or prevent you from starting the session.

An explicit personal account selection waits for account confirmation before
preparing a title. A utility model on the same provider uses that account unless
the utility model specifies its own auth profile. Changing the model or account
discards the old suggestion; neither action changes your saved account default.
With **Automatic**, title preparation uses the agent's utility-model auth, which
can differ from the personal default selected when the actual chat starts.

**Start session** uses a matching prepared name if it is ready. Otherwise, normal
initial naming runs after submission; Start never waits for the speculative call.
The sidebar adds no placeholder row while a session is being created: the row
appears once the Gateway lists the session and fades in. While the initial name
is pending, the chat header shows a subtle loading bar instead of "New session",
and the sidebar shows a short, still bar in the title slot. The title fades in
when it is ready. Reduced-motion preferences skip the fades and keep the header
placeholder still.
Explicit worktree names are preserved, and typing never creates a worktree or
runs setup.

If automatic naming fails, no title is saved. The sidebar and chat header show a
shortened version of the first message. If it has no text, they show the worktree
checkout or "New session" instead. That fallback stays visible while the next
message triggers another attempt. Once a title is saved or you set a custom name,
later messages do not regenerate it. Sending a message updates the **Last
updated** order; automatic naming does not.

New worktree branches use the saved session title when available, or a two-word
crustacean-themed name if naming fails or has not finished. They never use the
first message as a branch name. A title that arrives later updates the session
without renaming an existing branch.

## New-session preferences and recents

Changing agents or handing a draft to its new session closes the draft's open
menus. In the command palette's session settings, Escape closes the nested agent
menu first and returns focus to its trigger.

In **Project → Browse**, keyboard focus moves to the folder path. Escape returns
focus to **Browse**. Loading and folder errors are announced without moving focus
away from the path field.
Enter opens the typed path; use Up or Down first to open a highlighted folder.
Tab completes a folder name. If the starting workspace does not exist yet, Browse
opens the home folder. Errors for paths you enter remain visible.

For connections with a durable user profile, the Gateway stores each agent's latest folder, worktree, model, thinking, and fast-mode choices. New sessions restore the last fast-mode choice, including an explicit off choice, for supported providers. The new-session picker also shows up to five recent places, including the agent workspace, derived only from sessions created by that profile. Helper sessions that an agent spawns are left out, so their task checkouts do not appear as recents. These conveniences follow the person across browsers; they do not grant access to a project or path.

For a selected project, **Checkout** uses the Gateway's availability decision for
the chosen agent. If Current checkout is unavailable and a managed checkout is
allowed, New session selects **New worktree** before submission. **Current checkout**
stays visible but disabled with an explanation. Allowed saved choices stay selected;
an unavailable saved choice is corrected without clearing your prompt, model, or
effort. The Gateway checks access again when the session is created.

When failed Git discovery blocks a selected or restored **New worktree** choice,
New session keeps that choice. A permission denial names the required access when
the Gateway provides it and directs you to the person who manages OpenClaw;
retrying alone cannot grant it. Other discovery failures retain the retry guidance.
Your unsent draft stays available.

Guests with session access can save these choices in their own profile without
broader Gateway write permission. This does not allow changing another person's
preferences or private background resources.

A custom worktree **Name** applies to the submitted session. Once its start is
accepted, New session clears that name while remembering the repository, checkout
mode, and base branch. Background starts do the same. Failed admission leaves the
name available to retry; an accepted placement keeps its original session and
worktree request for recovery, even if workspace preparation later fails. If
clearing the saved name cannot be confirmed, the UI warns you to check Name
before starting another worktree; the accepted session continues. Cleanup preserves
newer checkout choices saved by another draft or browser, and keeps concurrent
model changes. A restored start whose original base choice cannot be distinguished
from a later edit also leaves the saved name unchanged and shows that warning.
If saving a new draft choice cannot be confirmed, a separate warning asks you to
check the choices before starting; session creation is never retried by preference cleanup.

On the first identified connection, the Control UI uploads existing browser-local new-session preferences only when the Gateway has no such preferences yet. Concurrent first connections preserve choices already saved by another browser, including a cleared worktree name. Later changes write to the Gateway first and then update the browser mirror. Connections without a durable identity continue using browser-local preferences and the loaded session roster for recents.

When a remote project session starts before its repository finishes cloning, chat shows workspace preparation progress. If preparation fails, opening or reloading chat restores the session's failure summary. Correct the reported problem, then send a new message in the same session to retry preparation.

An unrecognized Git clone or refresh failure includes a **Diagnostic ID**. Give
that ID to the Gateway operator to find the matching `projects/clone` file-log
entry, which retains Git's exit status and process output. Raw Git output stays
out of the shared conversation; the diagnostic ID does not grant log access.
Refresh preparation and branch-update failures ask you to retry first by sending
your message again; if they persist, give the diagnostic ID to the Gateway operator.

Accepted browser messages, including initial prompts waiting for workspace
preparation and follow-ups during a run, remain visible as normal message bubbles
until their own turn starts, without an additional receipt notice. Inputs accepted through `sessions_send` or the
Gateway `agent` method use the same display. They are stored separately from the active model transcript. If
cancellation or a Gateway restart interrupts that wait,
the message stays readable with its recorded disposition and is never resent
automatically. Stopped messages stay at their original time in the conversation,
before messages sent later; only inputs still waiting to run stay at the live edge.
Copy a stopped message into the composer to start a new attempt. When there are
more of these messages than fit on one page, **Show earlier unsent messages**
appears at the top of the conversation once all earlier history has loaded; it
pages through messages that are still waiting or were stopped before processing,
and **Show latest unsent messages** returns to the newest page. Incoming activity
refreshes the page you are reading without changing your selection. A long message
uses the normal full-message reader without becoming a transcript reply, fork,
or rewind target.

The composer stays available while a new chat starts. You can keep typing and
queue follow-up messages; they wait behind the initial prompt and keep their order.
Before the Gateway confirms the new session, these follow-ups stay in the current
tab, so keep it open. If creation fails, the original prompt, queued follow-ups,
and unfinished follow-up draft remain available for retry. Once creation succeeds,
follow-ups use the confirmed conversation’s normal outbox. A failed initial prompt
keeps its follow-ups paused for review rather than sending them ahead of it.

Browser drafts and unsent messages remain in the local queue. Once the Gateway
accepts an ordinary browser message, it owns the approved input in durable
custody. Collect mode consumes the accepted sources with their combined
transcript entry. Acceptance does not imply that a transcript row already
exists; the accepted input replaces its local pending copy and later becomes
one saved message, including its attachments.
Messages keep their queue position through submission, acceptance, reconnects, and
storage recovery. Changing delivery status does not reorder them; explicit queue
reordering and steering retain their normal behavior.

## Systems workspace

Open **Pages → Systems**, or visit `/systems`, to inspect this computer, cloud
devices, and paired devices available to your connection. Use the pin button
beside Systems in Pages, or drag it into the rail, to keep a personal shortcut.

While Systems is open, select **Sessions** in the rail to show its contextual
device list in place of conversations. Pages and Users remain separate views.
The middle list scrolls independently of the rail; the sidebar header and the
rail’s bottom controls stay fixed. Returning to conversations restores their
sidebar scroll position. Navigation changes this context; background device or
session activity does not switch your workspace.

Use **Filter & sort devices** beside the search field to sort machines online
first (the default; offline machines collapse into their own group), offline
first (the offline group opens at the top), or alphabetically (one list with
each machine's status). Choose **All**,
**Online**, or **Offline** to filter by reported status; search narrows that
selection further. Starting, stopping, and error states remain visible under
**All**. Filtering does not change the device open in the workspace. These
choices stay in place when you leave Systems and return on the same connection.

The device list excludes cloud workers whose teardown is complete, including
retained records from archived sessions and failed starts with no allocated
device. Workers awaiting cleanup remain visible. Archiving stops running cloud
workers through the normal workspace-reconciliation flow; failed placements keep
their existing cleanup retries and recovery history.

Systems opens on the **Command center**: totals across online machines (cores,
how busy they are, memory and disk), fleet load over the selected range, one
card per online machine, sessions by machine, and offline machines with when
they were last seen. Choose **15m**, **1h**, or **6h** in the header to change
the chart range. Select a card or a sidebar entry to open that machine.

A machine page shows its chip, cores, memory, disk, platform and uptime, then
charts for load (1 and 5 minute), memory used, free disk (one chart per volume
when several are mounted), and network throughput. Hover a chart to read every
chart at that moment. The Gateway keeps six hours of these readings in memory,
so charts are filled as soon as you open Systems; if earlier readings can't be
loaded, a notice offers **Retry** while live readings continue.

Choose **View screen** on a desktop-capable machine to open the existing Desktop
viewer above its charts; **Hide screen** closes it. It uses the same connection,
control, sizing, and fullscreen behavior as the Desktop panel. The action only
appears when you can view that screen. Pairing, desktop enablement, and access
permissions still apply; opening Systems does not grant additional access.

The device list loads independently of host measurements. You can select a
device while telemetry is pending. Missing measurements show a loading state or
their read error. A connected machine that stops reporting keeps its last
readings with a stale notice. Refreshing the device list clears previous
measurements from a source that fails to refresh, while keeping the device list
and healthy readings available.

Machine details use reported facts. A connected device is not necessarily the
device running a session, and unavailable measurements show "—", not zero.
**Related sessions** links use the same names as the session list, including
reclaimed and failed placements. A worker's attached session shows as a link
when exactly one current session in the loaded list matches it; otherwise the
list shows the recorded session ID. Long lists offer **Show all**.
Backup health lives in **Settings → Agent Defaults → Session**; see
[backups](/install/backups).
See [Cloud Worker Desktop](/gateway/cloud-workers/desktop) for worker desktop
enablement and sizing.

Each machine shows history graphs for one-minute load average (next to its
logical core count; not a CPU percentage), used memory, and available disk
space. The Gateway reports each mounted volume as a separate graph labeled by
mount path; connected nodes report only their home volume. History holds up to
120 reports per machine while Systems is open and resets after a reporting gap
or Gateway reconnect. Offline or stale readings are muted and labeled with their
last report time.

## Sidebar navigation

The **Filter & sort** popover keeps **Filters** and **Display** in one panel.
**Filters** controls status, automation, and system sessions. **Display**
controls grouping, sorting, message previews, and empty groups. Choices take
effect immediately. The filter button names the current **Status**, including the
default **Active**. Choose **All** under **Status** to include archived and snoozed
conversations without clearing the current owner or agent selection. The button
also shows a dot when Status differs from Active. **Reset** appears at the right of the Filters header
whenever any visible Filters or Display setting differs from its default. It restores
all visible panel settings: Active status, automation and system sessions off,
Custom groups, Last updated sort, When filtering for empty groups, and message previews off.
When **Group by** is set to **Project**, turn on **Nest custom groups** under
**Display** to show collapsible custom group headings inside each project. A
custom group can appear in several projects; each heading shows only that
project’s chats. Chats without a custom group stay directly under their project.
This browser remembers the choice (off by default). It does not move chats or
change the standalone **Custom groups** view.

Last updated is also the initial sort when no valid saved choice exists; an explicit
saved Created, Last updated, or Owners sort is preserved.
Reset preserves the owner choice in the title. Display choices never add a filter dot. Tab moves between rows; Left and Right choose within a segmented
status control. The title chip opens a picker with owner avatars and a search field;
type to filter owners by name, and Escape clears the search before closing.
The selected owner keeps its known display name when a status filter leaves no sessions.
**Group by**, **Sort by**, and **Hide empty groups** show their current choices
and open submenus on hover or click. Right opens a submenu and Left closes it (reversed in RTL);
Up and Down move between choices, and Enter selects. Automation, system sessions,
and message previews use consistent on/off toggles. Escape closes an open picker first, then the popover and returns
focus to the filter button. **Session sources** opens its Settings destination. In **Show all agents**
mode, Display omits grouping and empty-group controls because the sidebar always
groups by agent. Reset leaves those hidden preferences unchanged. Person grouping
stays available with one owner or an empty list and remains selected while owner data refreshes.

In **Show all agents**, compact agent rows show a muted preview of the agent's
most recent available agent reply across its visible, non-archived sessions.
A newer user message does not replace that preview. Agents without an available
agent reply keep a name-only row. The top-level roster does not show the
session list's empty-filter hint.

Choose **Pin** in an agent's options menu to move it into the icon section above
the roster. Hover or focus its avatar to read the full name and a short preview
of its latest agent reply. Select the avatar to open its main session, or use
**Sessions** in its options menu to browse its sessions. The menu also
offers **Settings** and a confirmed **Delete** action when permitted. Create a
new session from the Sessions page. **Unpin** returns
the agent to the roster. Agent pins are saved in this browser profile.

Switching to the all-agents roster or another navigation view, or closing
navigation releases background sidebar activity streams. Open conversation panes
keep their live messages. The active agent's session list retains critical observer
headlines even when ambient message previews are off.

On phone-width layouts the panel opens as a bottom sheet, like the issues sheet:
swipe its grabber down, tap the backdrop, or press Escape to close it. The sheet has no hover or flyouts:
tapping **Group by**, **Sort by**, or **Hide empty groups** opens its
choices as a page inside the sheet, with **Back** and the current choice checked.
Choosing applies it and returns to the main page. The title chip opens a separate
owner sheet with search above the scrolling owner list. Status and the toggles
stay on the filter panel’s main page.

The chat header links to an accessible parent session even when it is outside the current session list, including Incognito parents.

The agent switcher and workspace button in the rail preview their menu when you
move the pointer over them and pause. Click the button to keep the menu open. Returning
from Settings leaves menus closed under a stationary pointer.

Drag rail shortcuts, including plugin-provided destinations, to reorder them
together. The personal order survives reloads. A temporarily unavailable plugin
keeps its saved position for when it returns. Home, Notifications, and the account controls
stay fixed at the bottom; unpinning a destination does not remove it from Pages.

When you reload a conversation, saved pin labels remain visible while the selected
chat loads. Pins outside the loaded session list refresh in the background afterward.

To reorder a rail shortcut without dragging, right-click it, touch and hold it for
half a second, or focus it and
press Shift+F10 or the Context Menu key. Choose **Move up**, **Move down**, or
**Unpin**. Stored session-section headers retain their **Reorder** grip menu.
Keyboard focus stays with the moved item, and the order uses the same saved
preferences or Gateway group order as dragging. Home and sections derived from
people, projects, or agents keep their existing fixed order.

Use each destination’s pin button in **Pages** to add or remove its rail shortcut.
The rail’s shortcut menu also offers **Unpin**. Pages is a resource catalog,
not a second ordered list of favorites.

To inspect Home’s subagents, open **Home** and select **Subagents**. The side panel lists ordinary child runs and opens their view-only transcripts without replacing Home. Swarm members remain in the parallel-tasks view. You can also use `/subagents list`, `/subagents info <id|#>`, or `/subagents log <id|#>`. See [Sub-agent slash command](/tools/subagents/slash-command).

Follow-up turns in an existing subagent session keep the parent’s activity ring running, even after the original task has finished. Opening the parent refreshes its hidden subagent activity without adding subagent rows to the sidebar. The ring clears when no work remains active.

Child failures and attention requests stay in **Subagents**, where you can open the child’s details. They do not add banners above the parent composer. The parent’s own errors, approvals, and input requests remain in the parent chat. Opening the parent or sending another prompt does not acknowledge a child’s failure or active attention request.

Hover a session to see its project and branch. Repository details and the working directory stay in the hovercard and tooltip, leaving sidebar rows clear for session titles and activity indicators. Associated pull requests appear in the same hovercard, with titles, repository references, state, available diff totals, and CI status. Open and draft PRs appear before merged and closed history. The sidebar also counts pull requests published by the session and its accessible descendants, including delegated work on other branches. The hovercard combines those recorded publications with up to three PRs for the current branch, deduplicates links, and identifies each task branch. Recorded links remain available after a checkout changes or the Gateway restarts; unavailable GitHub metadata is labeled **Status unavailable**, never guessed from a publication receipt. The preview shows up to 20 recorded publications and indicates when more exist. Merely mentioning a PR in chat does not associate it with the task. Keyboard users can focus the session row and Tab into its PR links. A warning identifies retained GitHub data that could not be refreshed. An open hovercard refreshes its channel avatar after the Gateway reconnects, without requiring you to close and reopen it.

Hover a session with an enabled automation to inspect its attached jobs without leaving the conversation. The clock row shows the automation name for one job or a count for multiple jobs. Hover or focus that row to open a read-only flyout; clicking keeps it open. The flyout lists attached jobs, including paused jobs, and shows the selected job’s schedule, next run, current state, last outcome, and instructions. Expand **Full instructions** to read long prompts, commands, or scripts. Loading, empty, and unavailable states are explicit; a failed read offers **Retry**. **Open automation** opens the selected job in the existing editor, with the usual permissions for settings, history, and changes. Escape dismisses the flyout before the session hovercard. Cmd/Ctrl-click retains normal new-tab navigation. **Show all automations** on the Automations page clears the session filter.

Inside the **Sessions** view, the default chip mode organizes conversations around the active agent. The identity at the top of the rail is that agent. Pages and Users have their own navigation views instead of appearing above the conversation list. The session list splits into zones: **Other** for the agent's ungrouped chat sessions (the main session is represented by Home rather than an ordinary session row, including when it is pinned or has subagents; independent conversations it spawned appear here as top-level threads, and named threads show without a type prefix), **Groups** for group and room conversations, and **Coding** for sessions bound to a managed worktree or exec node (rows show a `repo · branch` line plus the node host), ACP-backed harness sessions, and external CLI catalogs. The **Other** heading is omitted when it is the only section. Coding starts collapsed on first run and remembers your choice; its collapsed header keeps the true count and shows a running indicator while contained sessions work. Custom groups (the session `category`) sit above Other, while personal pins live in Pinned, and assigning an independent session to a custom group wins over the automatic zone classification. The single session toolbar shows the owner-filter title, **Filter & sort**, and the **+** that opens the New session page. On mobile web, a second **+** above Home in the side rail opens the same page for the selected agent. Inside **Filter & sort**, **Display** contains sorting (Created, Updated, or Owners when the loaded session roster contains multiple owners) and **Group by** — **Custom groups** (the default zone layout above), **Project** to bucket sessions by their repo or workspace checkout (sessions without one keep their zones), **Person** to bucket readable sessions by their stable owner identity, or **None** for a single flat list with no zone headers. **Filters** contains the persisted **Status** filter for Active, Snoozed, Archived, or All. The Updated sort mode orders sessions by their latest conversation activity, such as a message you send or an agent reply or run result, so renaming, pinning, archiving, snoozing, changing chat settings, or marking a session read or unread keeps its position; sessions without recorded activity fall back to their last metadata change. The Owners sort mode orders owner groups by name and keeps Created order within each group. On multi-user gateways the title chip selects **All owners**, one specific person or agent, or **Involving me** — sessions you own, have prompted, or have been explicitly mentioned in, excluding sessions you personally hid with **Hide from Involving me**. A new explicit mention brings a hidden session back. **Show in Involving me** restores it from **All owners**. The personal Hide/Show menu entry appears only when the Gateway has more than one identity. These personal choices do not archive sessions or alter access, and the Gateway evaluates the filter before pagination (see [Multi-user mode](/concepts/multi-user#finding-sessions-by-owner)). Archived rows stay inline, dimmed with an archive glyph; they do not contribute unread or attention state and stay outside lineage promotion. Opening a session moves the selection highlight without reordering rows. Parents with nested persistent sessions or forks keep a disclosure and child count visible on the right so you can collapse or reopen the group without leaving the sidebar. Background changes update the child count without opening a collapsed parent. Nested chats look like ordinary session rows, indented under their parent. With **Group by** set to **Custom groups**, a child assigned to a custom group appears in that group instead. With **Project**, **Person**, or **None**, it stays indented under its visible parent. Nested chats use the same owner, unread, and activity indicators, without a separate completion check or elapsed timer. Nested sessions follow the selected sort within their parent, so with Updated the most recently active children lead the list. Selecting a nested session opens its chat and reveals its ancestor path. If a persistent session has subagent runs between it and its nearest loaded non-subagent ancestor, it nests under that ancestor. If no such ancestor is loaded, it keeps its normal top-level placement. Nested rows stay outside root pinning, multi-select, and pagination until promoted. Drag a child onto **Move to top level**, the session list or a custom group, or choose **Move to top level** from its menu. Promotion preserves the conversation URL, transcript, workspace, origin link, and active execution relationships; the conversation then supports ordinary root organization. Moving it to a group also keeps it independent if that group is later removed; collapsed zones do not consume the visible page budget. Personal pinning remains separate: promote a child first, then pin it in the sidebar or drag it into the rail. Subagent runs never appear as sidebar rows, even when selected or assigned a custom group, and do not add a disclosure to a parent with no nested persistent sessions. Inspect them through their session transcripts. Sessions with new activity since they were last read show an unread dot, and opening one marks it read. Accepted work immediately shows an activity ring around the row’s own icon for sessions, child sessions, and catalog rows; a row without an icon shows a compact ring in the icon slot. Subagent runs still contribute to their ancestors’ running and queued counts, unread activity, and actionable attention. Terminal child failures stay in the child transcript instead of adding failure warnings to ancestors; a conversation’s own failures remain visible. Opening that ancestor, or choosing **Mark as read** on it, also acknowledges the unread subagent runs it summarizes, even when the ancestor itself was already read. Failed runs, manual unread marks on a run, and run activity after the read stay unread; nested persistent sessions keep their own unread state. A session’s ring stays active while its subagents work. When only delegated work is executing, the ring is labeled **Subagents working**. Collapsed groups and collapsed child toggles summarize hidden running rows on the right. It spins during startup and execution, pauses with **Queued** only during a scheduler-confirmed concurrency-slot wait, and resumes when a slot is granted. With reduced motion enabled, the ring stays still. A session holding composer text you typed but never sent shows a pencil badge until the draft is sent or cleared; the active session hides it because its composer is already in view. An agent can also publish a short expiring status line and optionally request attention with a curated amber icon; that declaration clears when you open the session, send the next message, clear it explicitly, or its TTL expires. Cloud-worker lifecycle states use a globe badge; local and reclaimed sessions omit a placement badge because local execution is the default. Each session row offers a direct **Archive** button alongside **Pin**; archived rows offer **Restore**. Archive affects that conversation only. Unarchived persistent children remain available at the top level while their parent is archived. **Archive session and children…** in the session menu collects the accessible nested conversations, including collapsed descendants, and confirms the affected count. Promoted or separately grouped conversations and already archived branches are excluded. Running work is called out before confirmation. Concurrent promotion, grouping, or archival rejects that target instead of archiving a newly independent conversation; partial failures are reported, and **Undo** restores only successful targets from the action. Right-click a row, or focus its link and press **Shift+F10** or the **Menu** key, to open the full [session menu](#session-menu). Touch layouts keep Pin, Archive, and a separate menu button visible so every action remains available without right-click. The chat header also provides the session menu. The chat header composes the same single-session management actions with its pane-specific **View** actions; panel and split controls live in the header's **Layout** menu on desktop. Mobile chat uses the rightmost **Panels** icon instead, including **Details** for progress and session information; the adjacent ellipsis retains session management actions. Cmd/Ctrl-click opens a session in a new browser tab. Alt/Option-click toggles root rows into a multi-select and Shift-click extends it across the visible order; opening the menu on a selected row then offers batch actions (Mark N as unread/read, Move N to group, Archive N, Delete N) that apply to every selected session, with a single confirmation for batch delete. Click outside the selected rows or press Escape to clear the selection. Right-click an unselected row to open its individual menu. Drag a root session into the rail to add a personal shortcut, or onto a custom group to move it. Custom group headers can be collapsed, expanded, or dragged to reorder them; group names, order, and New Session defaults live in the gateway (`sessions.groups.*`), so they follow you across browsers, while collapsed state stays in the browser profile. Each custom group header has a **+** that opens the normal New Session page and assigns the created session to that group. When the **Other** header is visible, its **+** opens an ungrouped draft without inheriting the current named group. **New session defaults** in the group menu sets its working directory and Local or Worktree preference; the page prefills those values but leaves them editable. Leaving the directory empty uses the selected agent's workspace. A Git repository without an initial commit can use Current checkout; creating a Worktree requires an initial commit. The menu also has Rename group, New group, and Delete group; renaming or deleting a group updates every member session server-side, including archived ones, and deleting a group keeps its sessions and moves them back to Other.

A confirmed group rename keeps the new name and its current New Session defaults
when an earlier catalog refresh finishes late. Overlapping background refreshes
finish loading the latest group catalog without requiring a reconnect.

Persistent child conversations and forks stay nested after their turns finish,
including after a reload or Gateway restart. Archiving hides them from the
**Active** list; restoring them brings them back under their parent.

GitHub publication keeps internal records for its checkout, retries, and recovery.
These stay out of the conversation tree and child counts by default, including
records created before an update. Enable **Show system sessions** to inspect them.
Publication results and pull requests remain attached to the original conversation;
this display filter does not change permissions or publication authority.

Choose **Show all** in the agent switcher to open the Sessions sidebar without leaving the current page. Session rows are grouped by agent, with sessions that list another agent as a participant in **Multi-agent**. This clears the agent scope, even when **Show all** is already selected. The browser remembers this mode. The full **Sessions** page is still available separately.

Session-row owner avatars appear automatically when the signed-in user and session roster identify more than one human. With only one human, owner avatars stay hidden even when agents own or participate in sessions. Agent participants and undisplayed participant counts do not enable attribution. Session icons, channel avatars, and activity indicators keep their usual behavior.

Observer assessments such as **stuck** or **waiting on user** stay with their session instead of opening a global toast over another conversation. This does not change explicit questions, approval requests, action feedback such as **Archive → Undo**, or completion notices for sessions you explicitly start in the background.

Pending questions and approvals show their specific request when you tap, hover, or keyboard-focus the attention icon. Tapping the icon keeps the sidebar open; tap again or press Escape to dismiss the preview. The tooltip includes the oldest question, compact command, or approval title, plus a count of additional questions or approvals. This works in the regular session list and Home, including collapsed parents. Questions and approvals take priority over agent attention notes and failed runs; requests at the same priority show the oldest first. Answering, approving, cancelling, or expiry clears that request and reveals the next one. Previews wrap and truncate without adding another line to session rows. Secret questions show only the question text, never entered answers.

The top rail button becomes a neutral workspace identity with the configured Gateway display name, or **OpenClaw**, in its accessible label, and a small static OpenClaw mark in place of the agent avatar. Both modes use the same menu. The **Show all** tile groups the configured agents’ own avatars and appears only with multiple agents. Each compact agent row has a settings gear that opens its settings without selecting it. The menu starts with **Create new agent**, followed by **Show all** and the agent rows. **Create new agent** opens a dialog to name the agent and choose or generate its avatar. Submitting immediately opens the named agent’s chat and selects its row at the top of the list. OpenClaw verifies inference before saving the agent and its greeting (“Hi, I’m Scout. Happy to help.”) or enabling replies; a failed check explains the problem without creating an agent. The agent then asks you to choose one of four roles and, after your selection, asks for more detail about what you want to achieve. Messages remain in that chat when you leave and return, and the latest created agent stays first after a reload. Help stays in the account menu. Choose an agent row to leave team mode with that agent selected. The session header keeps the owner-filter title, **Filter & sort**, and one **+** control; search and the view buttons stay in the rail.

Agent avatars use the same precedence throughout the dashboard: an identity image (a data or same-origin URL), then the identity emoji, then a generated face. The face is stable for the agent ID, including after a rename, and uses crisp vector artwork in the sidebar, switcher, New session menu, identity chips, and chat. Configured workspace images also appear beside assistant replies after authenticated loading. A missing or failed image reveals the emoji or generated face. System agents always use the OpenClaw product mark, including in onboarding and custodian conversations; they never use a generated face. People keep their own profile images and initials.

In both sidebar modes, **Home** stays at the bottom of the rail, not in Pages. Click a group header's avatar or name to open that agent's main chat; its separate expand/collapse control folds the group without navigating. The top **+**, labeled **New session**, opens a small agent menu with each agent's avatar and name, in the same order as the groups. Choosing an agent opens `/new?agent=<id>`. Each group's **+** opens that link directly. It appears when the header is hovered or contains keyboard focus, and stays available on touch devices. Turning team mode off restores chip mode and its direct **New session** button; Home remains in the rail.

Choosing **Show all** defaults the shared page scope to **All agents**. Choosing a named agent tile leaves team mode and scopes pages to that agent. This sets a default once when the mode changes: you can select an individual agent afterward, and page navigation preserves your choice. Automations, Dashboards, Sessions, and Usage support all-agent views. Mixed-agent lists identify the agent on each row with an avatar and name where needed. Each identity chip includes the agent ID in its tooltip and screen-reader label, such as `Molty (agent:main)`, so agents with the same display name remain distinguishable. If no name is available, the label uses `agent:<id>`. In Settings, the agent selector below the sidebar title keeps the same target across Agents, Models, Memory, and Skills; global settings remain global. Skill Workshop uses the agent selected through chat. Open an agent's main chat from its group header to select it for Skill Workshop. Chat actions still target the conversation's agent.

Personal session pins stay in the Pinned section in both sidebar modes. Explicit
rail shortcuts stay mixed with page, dashboard, and person shortcuts in your saved order. Agent pins are
separate, larger avatar tiles above the agent roster; pinning an agent does not
move or duplicate its conversations. In **Show all**, each populated agent group
can be collapsed without leaving the page. The agent's latest available assistant
reply appears beneath its name, and an activity ring surrounds the avatar while
the agent or one of its sessions is working. Select an agent to open its main
chat. The agent menu offers **Pin/Unpin**, **Sessions**,
**Settings**, and a confirmed **Delete** action when permitted. **Sessions**
opens the Sessions page filtered to that agent, where you can browse and create
conversations. Select the separate **Users** view in the rail to see who is
online. Category, person, and project grouping controls remain in chip mode;
team mode keeps empty agent rows visible.

The sidebar uses a window of at most 300 sessions across agents for activity and previews. For a writable signed-in profile, eligible saved pins take priority before the Gateway cuts the page. Browser-local pins do not reserve a place in that window. The window does not limit saved rail shortcuts, and the open conversation can remain visible outside it. **Involving me** loads the same bounded window filtered by the Gateway; the other filters apply to the loaded sessions.

With **Group by → None**, scrolling to the end of the flat list reveals more of
the sessions already loaded. **Collapse** returns to the first page without
revealing more rows. Scroll to the end again or select **Show more** to continue.

In a grouped sidebar, **Show more** in a group reveals conversations that are
already loaded in that group. **Load more sessions** at the end of the sidebar
fetches older conversations for the entire filtered list.

A saved session shortcut whose title has not loaded is labeled **Open session**. Selecting it looks up that session on demand. A missing session shows **Session not found**; a failed lookup asks you to try again.

The active session list applies Gateway lifecycle row snapshots to existing members without reloading the whole list. Membership changes, missing or incomplete row snapshots, and Gateway-owned filters still require an authoritative list read. Automatic roster refreshes collect events in a randomized four-to-five-second window that later events cannot postpone, spreading reads across browsers. After an automatic refresh completes, the next waits three times its duration, bounded between five and 15 seconds. Explicit refreshes, filter or agent changes, reconnects, and foreground replacements bypass that delay.

Activity refreshes pause while the browser tab is hidden and catch up once when you return, respecting the automatic refresh delay. Changes that arrive during a roster read share one follow-up refresh; switching filters never combines pages from different filters.

The **Users** list opens a person's activity card with their reported device,
platform, and connection type: **Web**, **App**, **Terminal** for the TUI, or
**Command line**. Renaming a device does not change its connection type. Duplicate
device and platform labels are combined. Architecture labels such as **ARM** appear only
when explicitly reported; a browser's `MacIntel` value does not identify an Intel
CPU because Apple silicon Macs and desktop-mode iPads also report it.
Guests have a **Guest** badge next to their name on this card, but not in the list.

Toggle the sidebar with **⌘B** on Mac or **Ctrl+B** on Windows/Linux. Open the command palette with **⌘K**, **⌘P**, or **⌘Shift+P** on Mac, or **Ctrl+K**, **Ctrl+P**, or **Ctrl+Shift+P** on Windows/Linux. These shortcuts also work while typing and inside embedded widgets; the P shortcuts open the palette instead of browser printing. Mac **Ctrl+B** and **Ctrl+K** remain available for native text editing.

The search field updates immediately, while command filtering and session searches wait until you pause typing for 200 ms. Previous results stay in place during that pause but cannot be selected until the new query applies. Press Enter to apply a pending query immediately and select an available matching result. Clearing the field restores the default commands immediately.

Session metadata filtering and command-palette metadata matches are case-insensitive,
including the Greek sigma forms **Σ**, **σ**, and **ς**. Title matching also treats
equivalent Unicode spellings and punctuation-separated words alike. Literal fields,
such as session keys and model references, retain their punctuation. These rules do
not change transcript search or which conversations you can access.

During text composition, the command palette pauses searches and leaves Enter, Escape, and arrow keys to the input method.

After token or device-token authentication, the sidebar can show its cached session roster on reload only when the browser will present the Gateway token that authenticated the previous connection, or the paired device token retained from that connection. The cached roster has no live run state and is replaced by the live list after connecting. Other authentication methods wait for the connection; see [Warm reload](/web/control-ui/offline-and-reconnect#warm-reload).

Switching agents refreshes the session list even while other conversations are active. A session action finishing for another agent keeps the selected agent’s filtered sidebar and pagination active. Confirmed permission changes remain visible if their follow-up list refresh fails. Read acknowledgments for known sessions update unread and attention state from their committed receipt without reloading the roster. Older responses cannot undo confirmed read state; newer activity or a later manual unread mark still takes effect.

In chip mode with **Active** and **All owners** selected, the agent picker shows a dot for each other agent with unread, unarchived conversations you can access, even outside the current sidebar page. Reading one chat clears the dot only when no other eligible chat for that agent is unread. With an owner filter, **Involving me**, or another status selected, the dot uses the conversations already loaded for that agent.

A session becomes unread when something you can see is added to it: a run ends with a new visible reply, a channel message arrives, or a background or scheduled result is delivered into it. A run that adds no visible reply does not mark it unread, for example one that ends in `NO_REPLY`, a quiet heartbeat, an internal wake, or a parent answering its child's `sessions_send` message.

Reading a parent acknowledges its hidden subagent runs in sequential batches of up to 100. Failed and timed-out hidden runs keep their failure on the child card and do not count toward the parent's unread state. Each run keeps its conditional unread guard, so a manual reminder added during acknowledgement survives. Pending reads clear optimistically and settle from acknowledgement outcomes and admitted Gateway row events. Failed implicit hidden-run reads stay silent; an explicit **Mark as read** action reports its hidden-run failures together.

**Load more sessions** stays disabled while the sidebar list is refreshing or loading another page. It becomes available again when the read finishes and more sessions remain.

An older list response preserves newer session names and run status already loaded in another open session list.

Loaded persistent child-session rows stay visible while an expanded or selected parent fetches updated child data after a session-list refresh. Child loads preserve newer names and run status already observed in other session lists. A selected child also adopts its refreshed name and run status as soon as its details arrive, including while its ancestors are still loading. Its ancestor path refreshes when the session is replaced or its parent changes, including in filtered lists. Collapsed, unselected parents drop stale child snapshots on refresh and reload when reopened; the selected session's ancestry stays available. While children load, the disclosure reports that it is busy without inserting a temporary row. Child-load errors remain visible until you choose **Retry** or collapse and reopen the parent. In **Active**, archived children stop contributing to the parent’s child count. A completed child load also removes links to absent children after a reload; unloaded or failed child reads keep their discovery controls.

**Archived** hides active sessions even when their conversation remains open. In **Active**, a directly opened archived session can retain its selected row. Archiving a visible session hides its row immediately while keeping its conversation open, and offers **Undo** while the notification stays open; hovering or focusing the notification pauses it. The archive is sent only when that window closes: the notification times out, is dismissed, or is replaced by the next archive, or you leave the page. Until then nothing has changed on the Gateway and any active work keeps running, so **Undo** brings the row back instantly. An open conversation shows as archived right away and keeps its unsent draft; its **Unarchive** button cancels the pending archive the same way, and shows progress once the archive is already being sent. The window continues when you leave the Sessions page or navigate away from the archived chat. A Gateway reconnect during the window drops the pending archive and the row returns; archive it again. Repeated archive actions stay disabled while the Gateway confirms the request. If the request fails, the row returns with an error explaining what prevented archiving. Confirmed archive and restore changes remain applied to loaded rows if the follow-up refresh fails. The refresh error is shown separately; it does not undo a successful archive or restore. Refresh the session list to recover missing rows.

Archiving a session with live nested sessions opens **Also archive nested sessions?** from the sidebar, chat header, or Sessions page. The red primary action, **Archive all (N)**, archives the whole eligible tree with Undo; the count includes the parent. Choose the secondary **Archive only this session** to archive only the parent: its directly nested sessions move to the top level, while deeper sessions stay beneath those children. Sessions already moved to the top level or a separate group are not included. On mobile, the archive choices stay together when they fit, with **Cancel** below; desktop keeps its existing layout. Cancel remains initially focused. The dialog warns when the selection contains active work; sessions without nested sessions keep their existing active-work confirmation.

**Snooze** hides an eligible session from the **Active** sidebar until its wake time,
until you send it a message, or until an agent run completes on it. The session
stays active: snoozing does not stop a run, block messages or agent tools, disable
automations, or change its worktree. System events and runs that preserve the
session's visible state do not wake it. Snooze is saved by the Gateway, so
connected clients share the same wake time.

Choose **Snoozed** in the Status filter to find snoozed sessions, or **All** to see
them alongside awake and archived sessions. Snoozed root rows show **Wakes** and
the local wake time. The row menu's **Wake session**
item also shows the scheduled time; choose it to bring the session back early.
The sidebar updates as soon as you choose **Snooze** or **Wake session**. If the
Gateway rejects the change, the row returns to its previous state and an error
appears. After the Gateway confirms a snooze, the confirmation offers **Undo**.
Snoozing a session keeps its personal
rail shortcut. Adding or removing that shortcut does not wake the session or
change its snooze time. Archiving clears its snooze.

Session previews are hidden by default for compact, single-line rows. Enable **Show message preview** in the **Sessions** filter menu to restore routine status text and message previews. The browser remembers your choice. Errors and requests for attention remain visible with previews off. Team mode keeps all session rows on one line. Three compact slots on the right show the child count, unread state (a dot for one, a count for more), and activity or attention. Requests for input and errors take priority over activity in the state slot; expand a parent or group to inspect each conversation. Collapsed agent groups use the same slots. Nested expand controls are persistent carets on the right, beside the existing indicators.

**Hide empty groups** in the same menu shows your current choice and opens three options:

- **When filtering** (default): hide native session sections with no matching sessions while **Active**, **Snoozed**, or **Archived** status, a specific owner, or **Involving me** is selected.
- **Always**: also hide empty native sections in the unfiltered view.
- **Never**: keep empty groups available while filtering. Sessions still obey the active filters.

This is a personal display preference, stored in this browser separately for each signed-in user and Gateway. It does not change another person’s view, group membership, order, or session access, and it is not synced across devices. Connections without an identified user keep a separate browser-only choice. An existing on/off browser choice is adopted once by the first resolved viewer: on becomes **Always**, while off becomes **When filtering**. Later viewers do not inherit that migrated choice.

Changing or clearing an owner or status filter never changes the saved preference.
**Reset** in the popover restores **When filtering** when the empty-group control is visible. Groups awaiting their initial session list stay visible. Populated groups stay visible even when collapsed, and hidden custom groups remain available in **Move to group**. Choose **Never** to recover their headers as drag targets. Catalog sections and empty agent groups in team mode retain their existing behavior. On phone-width layouts, the choices open as a page inside the filter sheet, with **Back**. Escape returns focus to the setting without closing the filter panel.

Native CLI catalogs appear when they contain sessions matching the current owner filter. Healthy empty catalogs stay hidden, including when the CLI can start new sessions. A genuine discovery failure can show an empty catalog with an error indicator; healthy pending discovery is not an error. Catalogs whose sessions are excluded by the owner filter stay hidden. Catalogs load on connection, then refresh every two minutes while the tab is visible. Returning to a hidden tab refreshes its catalog after a short coalescing delay; explicit refreshes and catalog actions do not wait for the periodic refresh. If more pages remain, discovery follows their cursors until a matching session appears, the catalog is exhausted, or a host reports an error, without repeating the first-page request. Discovery preserves its progress and pauses while the browser tab is hidden. A later refresh checks the first page for new sessions and restarts completed empty scans so older sessions that become visible are still discovered. Expanded catalogs preserve their loaded pages across refreshes. Populated catalogs remain visible when another host fails, with discovery details in their status indicator. Hidden catalogs do not keep the **Other** heading visible when it is the only remaining section. Native CLI starts remain available from **New session**.

**Mark as unread** creates a reminder that remains unread while the current chat stays open, including while a run streams or completes. Marking a session read or unread is not session activity, so the row keeps its **Last updated** position. Leave and reopen the session, or choose **Mark as read**, to clear it.

New activity arriving during a pending read is acknowledged after that read succeeds. Automatic reads wait until the chat is visible and its history is ready, including after reconnecting or returning to a hidden tab.

Opening a session as a viewer leaves its unread marker intact, including shared sessions. Draft sessions acknowledge reads automatically only for their owner or an administrator. If the Gateway rejects an automatic read acknowledgement because of invalid session state or missing access, the UI reports the error once for that unread episode and waits for a new episode or for you to reopen the session. Temporary failures can retry on a later session update. Manual unread reminders still remain until you reopen the session or choose **Mark as read**.

**Delete** removes the confirmed selection from loaded session lists immediately and leaves any deleted conversation that is open. The Gateway finishes deletion in the background, safely stopping and reclaiming an attached cloud worker first. If deletion fails, the affected session can reappear with an error; other successful deletions and any navigation you made in the meantime are preserved. Browser drafts are retired only after deletion is confirmed, not while the request is pending. In-memory draft handoffs are retired immediately on confirmation. Switching Gateways during storage cleanup preserves the other Gateway's drafts and queued messages. If the connection or signed-in owner changes before storage cleanup starts, or recovery readiness takes more than ten seconds, stored drafts remain untouched and the UI reports the cleanup failure.

Deleting a nested session keeps the remaining child list usable while the request
is pending. A session hidden by pending deletion does not make an otherwise complete
child list incomplete. If the Gateway cannot return a complete child list after
bounded retries, the sidebar still shows the list error and offers **Retry**.

On the Sessions page, a row shows the person who created the session, with the agent in a smaller badge. If no creator is recorded, the row uses the human owner when available. Without an identified person, it shows just the agent.

Expand a conversation on the Sessions page to open its loaded subagents. Subagents never appear as separate conversations, even when a search, filter, or page leaves out their parent. **Select all** selects conversations only.

On the Sessions page, checkbox selections survive paging through the loaded list.
When the list refreshes, sessions that have disappeared, left the current filter,
or been replaced are deselected. A replacement never inherits the old session's
selection. Bulk deletion remains bound to the sessions you selected, including
while its confirmation dialog is open.
If you select a replacement while the earlier deletion is still finishing, its
late confirmation keeps your new selection and the replacement's details open.
It does not switch the current conversation away from the replacement.
Likewise, a delayed rename, archive, or restore confirmation clears only the
original session's checkbox, preserving a replacement you selected meanwhile.

**Rename** in the sidebar, chat header, and Sessions page starts with your custom name, the generated dashboard title, or the first-message excerpt after a failed attempt. While the initial name is pending, the field starts blank. You can still click the title area in the header or use **Rename** in the sidebar or on the Sessions page. Edit the text, then save or press Enter. Saving without changes leaves automatic naming intact. Clearing a custom name restores the generated title or fallback. Channel and account decorations stay outside the editable name. Rename targets the session you started editing. If that session is deleted and recreated at the same key before you save, the edit is rejected instead of renaming the replacement. Reopen Rename on the current session to try again. Resetting the conversation keeps the same session identity and does not invalidate the edit.

While you edit a title inline, existing rows in that sidebar section keep their order. Status changes still appear, removed sessions leave the list, and new sessions appear after the existing rows. The selected sort resumes when you save or cancel.

Automatic titles follow the language of the first message, including short instructions with quoted literals. Titles are capped at 60 characters and unmatched quotation marks are removed after truncation. If the model returns empty or quote-only output, no title is saved and the session shows a shortened version of the first message when it has text.

**New group** from the sidebar, chat header, or Sessions page keeps the original session selection while the dialog is open and the group is being saved. A deleted or replaced session is not moved; an error is shown and the new group remains available. For a sidebar multi-selection, sessions that still exist can move even if another target fails. Paging a selected session out of the visible list does not cancel its move.

Your saved custom name always takes precedence over an automatic title, even if
it resembles an Android device label such as `OpenClaw App · Phone · abc123`.
Older device labels saved as custom names keep that precedence until you clear
or replace them explicitly. New Android device labels are stored separately, so
a generated conversation title can replace the device label without changing
your custom name.

In team mode, the chat header shows the conversation's agent avatar and name.
Select the agent to open its session and workspace context: rename the session,
open its parent conversation, or use the workspace actions. **Details** also
keeps workspace information available. The regular session view and external
CLI catalog headers keep their workspace/session breadcrumbs.
An ordinary **New Session** chat starts without a parent. When you explicitly
create a child session or fork a conversation, the header links to its parent.

On the **Sessions** page, expand a row to open **Session details**. On phones,
tap a shortened value such as the session key, model, or provider to read it in
full. With a keyboard, focus the value to reveal the full text.

### Session menu

Root sessions and ordinary Home-linked dashboard sessions can be pinned. Restore an archived chat before pinning it with the sidebar button, session menu, or a drop into **Pinned**. Spawned and nested-child sessions reject pin requests, including when they appear as top-level threads. Subagent runs also reject pin requests and remain outside sidebar navigation.

An ordinary conversation's **Actions** menu also offers **Move to group**.
Existing ordinary chats that still link to Home remain top-level sessions.

Pinning a session in **Pinned** is personal. With **Group by** set to **Custom groups**, drag an uncategorized chat from **Pinned** back onto its **Other** header (or **Groups** for a group chat) to unpin it, even with read-only access. This changes only your pin, not the shared conversation. When you drag the last ordinary chat out of **Pinned**, **Other** appears as a drop target, even with empty groups hidden. With **Hide empty groups** set to **Never**, **Groups** remains visible when its only group chat is pinned. Home has its own navigation entry, so dropping a personal Home pin onto Other does not unpin it for a read-only viewer. With a writable signed-in profile, the `sessions_list` tool reads that same list in sidebar order, and a `sessions` pin or unpin updates it for the requester only. Read-only tools can still list the requester's saved pins; they do not read a browser's device-local layout. Dragging a session to the rail creates a separate shortcut; removing either does not remove the other. A parent dragged to the rail is a single shortcut. Its indented child tree and expand/collapse controls remain in the Sessions list, subject to the current filters.

The root menu keeps everyday actions together: **Pin/Unpin**, **Rename**, **Mark as unread/read**, **Copy link**, **Open in**, **Assign to…**, **Move to group**, and **Archive/Restore**. Assignment appears only when the eligible directory contains more than one person or agent, including yourself; online presence does not determine eligibility. The sidebar also offers **Snooze/Wake session** beside Archive. A session with children has one **Archive session** submenu with **Session only** and **Archive session and children…**; the latter still confirms the affected conversations.

**Advanced** contains **Icon & color**, **Fork session**, **Copy details**, the **Send messages** and **Receive messages** preferences, and **Delete** at the bottom. Personal **Hide/Show in Involving me** is prominent only when opening the menu from an **Involving me** list; elsewhere it stays in Advanced, subject to the same multi-user availability. On phones, submenus replace the current menu page and **Back** returns to their parent. From **Open in**, **Back** returns to the root menu.

- In the sidebar session menu, **Snooze** offers **In 1 hour**, **In 3 hours**, **This evening** (18:00 local, when more than one hour away), **Tomorrow** (09:00 local), and **Next week** (next Monday at 09:00 local). On Sundays, Next week is omitted because it matches Tomorrow. Each preset shows its wake time in your locale. You can snooze a child session without moving it to the top level or snoozing its parent. Archived sessions and protected main and sentinel sessions cannot be snoozed. A snoozed session offers **Wake session** instead.
- **Icon & color** opens one picker with color swatches, an icon grid, and **Reset to default**. It stays open while you change both; the sidebar reflects your changes.
- **Move to group** includes **New group** and **Remove from group**. **Assign to** stays on the root menu when more than one eligible owner is available ([session ownership](/concepts/multi-user#assigning-an-owner)).
  **Search groups** matches canonically equivalent accented names without
  changing the stored group name; an unaccented query remains distinct.
- **Fork session** creates a separate session; while the agent is replying, it forks from the last completed message. With the built-in OpenClaw API runner, you can fork a conversation that is longer than the model window. Older messages remain searchable in the fork even when they do not fit in the next model request. Forks of local folder and project sessions keep that workspace, so existing file references continue to open. **Fork from here** keeps the same local workspace as well.
- **Copy link** copies the session link in one step. **Advanced → Copy details** offers the preview link, conversation text as Markdown, and the session ID, without duplicating the common session link. The link requires normal Gateway authentication and session access; copying it does not grant access. Markdown loads the available conversation history, not just the messages currently visible. Both copied Markdown and `/export` downloads retain the conversation's sender labels, so messages from different participants remain distinguishable. Records without exportable text, such as tool calls without text output, are omitted.
- In the Control UI, `/export` and `/export-session` load the available conversation history before downloading Markdown through your browser, even when older messages have not been scrolled into view. If history cannot be read completely or the conversation changes while paging, the export fails instead of downloading a partial file; retry the command. These commands take no file path. An argument leaves the draft intact and shows how to retry. The server-side HTML export available through other clients keeps its separate workspace-path behavior.
- The chat header's **Session sharing** control manages authenticated teammate visibility and membership. For a saved, non-incognito session, its creator or a Gateway admin can also enable world-readable, read-only public access.
- The root **Open in** submenu offers **New tab** and **New window**, preserving your current conversation and draft, plus **Split right** and **Split below** when split view is available. When the same conversation is open in multiple splits, each pane restores its transcript after a page reload and catches up independently when another pane is further ahead. After an upgrade, older cached transcripts are refreshed from the Gateway before incremental updates resume. Eligible local workspaces expose native editor destinations, and the chat header includes **Continue in terminal** in this submenu.

If an owner assignment fails on the Sessions page, the page keeps the session and
shows the Gateway's error. Resolve the reported problem, then reopen **Assign to**
to retry. A late failure from a previous connection does not replace the current page's state.
The **Assign to** menu marks the session's current owner and disables that choice,
including while the team directory is loading or unavailable. Once its submenu is open,
typing filters people and agents without first clicking the search field. Escape clears
the search; Arrow Down and Enter let you select a matching owner.

### Share a session publicly

1. Open the saved session and select **Session sharing** in the chat header. In the compact header menu, select **Session sharing** there instead.
2. Under **Link sharing**, enable **Anyone with the link**, review **Make this session public?**, then select **Make public**.
3. Select **Copy public link** to copy the normal thread URL, or scan the QR code in the sharing menu to open that same URL on another device. The sharing menu and mobile sharing page show the claw QR automatically. If the panel is too narrow or the artwork can’t load, a plain QR appears instead. The **Public** badge in the chat header remains visible while the transcript is published and updates when another window changes public access.
4. Open that same URL in a signed-out browser to verify the read-only conversation and **Log in** button. Signing in returns to the thread with your existing permissions. New user and assistant text, including progress updates, becomes visible to public readers automatically.
5. Return to **Session sharing** and select **Disable public access** to stop anonymous reads. The same URL then returns an unavailable page to signed-out readers. Enabling access again makes that URL public again; disabling access cannot recall saved copies.

Alongside visible conversation text, the public page can show eligible shared
images (including tool-result images), saved inline widgets, and collapsed
tool-step summaries.
Other attachments appear as filename chips without download links. Raw tool-result
text, reasoning, hidden messages, internal metadata, and pinned dashboard widgets
remain excluded. Included text is not secret-masked, so review the conversation
for credentials and other sensitive content before publishing. Public access does
not let visitors send messages or grant authenticated Control UI permissions. For
image and widget checks, content limits, link lifecycle, pagination, backup behavior,
and login-proxy configuration, see
[Public session transcripts](/web/urls#public-session-transcripts).

### Session placement

Hover a cloud session in the sidebar to see its provider and profile. When known, a compact line below them shows the operating system, machine class, vCPU count, and memory in GB. The placement badge tooltip includes the same machine details; unavailable fields are omitted.

A selected session running on a worker shows a quiet **Runs on Cloud** chip in the **Chat** header. Connections with `operator.write` can choose **Move session…** to continue on the Gateway or an eligible paired device, and can use **Stop cloud device…** through the write-scoped `sessions.reclaim` lifecycle. Moving to a configured cloud profile requires `operator.admin`. Cloud rows are filtered against all execution modes advertised by each profile: the same bundled Crabbox profile is selectable for OpenClaw `worker-turn` and Codex `remote-exec`, while a genuinely single-mode profile stays disabled for the other runtime. Profiles with multiple device classes show a device picker. Leaving the Move session picker untouched omits a size override; explicitly selecting a class, including the displayed default, sends that class. Choosing a different class on the current profile resizes the session. The confirmation explains that an active turn is interrupted and never replayed; OpenClaw reconciles the workspace before activating the destination. While the durable operation is in progress, the chip shows **Moving to…**. If recovery is blocked, the chip exposes the bounded error after reconnect so the action never fails silently.

You can send a message while an existing worker session is provisioning or preparing its workspace. The accepted message shows **Received · setting up device** and starts automatically once that worker is ready. Stop, Move, and Restart keep their own admission controls; cancelled or interrupted input is not silently started on a different destination. The unsent draft in the New Session flow remains separate from accepted input.

During the initial handoff, the placement menu on **Chat** and stop confirmation use the selected destination: **Stop device worker…** for explicit or automatic paired-device placement, **Stop cloud device…** for a cloud profile, or neutral **Stop worker…** when the target is unknown; all use `sessions.reclaim`. A destination retained for retry after a failed startup does not label a later restart.

### Session icons

Choose **Advanced → Icon & color** from a single session's context menu to give its sidebar row a persistent emoji, monochrome icon, or custom SVG. The picker includes common emoji and six named icons: `braces`, `book`, `monitor`, `bot`, `kanban`, and `coins`. Choose **Custom icon…** to enter a single emoji, paste SVG markup, or paste an SVG data URL (percent encoded or base64). SVGs must be self-contained and at most 16 KiB decoded; scripts, embedded documents, and external references are rejected. Include `xmlns="http://www.w3.org/2000/svg"` and a `viewBox`. Custom SVGs render as images, preserving their own colors. For emoji, press Control-Command-Space on macOS or Windows-period on Windows to open the system picker. The `sessions` agent tool can set the same `icon` field. An empty value removes it. This decoration replaces the owner avatar in the leading glyph slot, but temporary attention state always takes precedence so an operator request cannot be hidden.

With **Person** grouping, open the owner-filter title to show one owner, including yourself. Choose **All owners** to clear only the owner filter. The title shows the current owner or **Involving me** selection; **Filter & sort** keeps the status filter and **Reset** action for restoring all visible panel settings without changing the owner.

## Session colors

Choose **Advanced → Icon & color** from a session menu and select a color swatch to add a soft full-row tint, a narrow color stripe, and a matching dot beside the chat title. Sidebar titles and metadata stay neutral and readable in light and dark mode. Pinned rows use the same tint; the open conversation keeps a distinct neutral fill and stronger title, while multi-selected rows use the selection fill instead of the session tint. Pick one of eight colors, or choose **Default** to clear only the color. **Reset to default** clears both the icon and color. The colors match Claude Code’s `/color` names, so imported Claude Code sessions keep the same color. Imported catalog rows show their color without offering color editing. Changing only the icon or color is not session activity, so the row keeps its **Last updated** position.

## Direct session shortcuts

- In desktop apps, **⌘N** on Mac or **Ctrl+N** on Windows/Linux opens **New Session**.
  Web browsers keep **⌘⇧O** on Mac or **Ctrl+Shift+O** on Windows/Linux.
  The shortcut opens **New Session**
  and focuses its composer. It opens a draft, without creating an empty session
  or sending a message. In web browsers, **⌘N / Ctrl+N** remains **New Window**.
- **⌘⇧A** on Mac or **Ctrl+Shift+A** on Windows/Linux requests **Archive**
  for the current chat pane only, not other sessions selected in the sidebar.
  It uses the same permissions, protected-session checks, archive lifecycle, and
  **Undo** as the chat header menu. The archived conversation stays open; this
  is not a separate stop or delete action.

Both shortcuts work from the chat composer, ignore key repeat and text
composition, and leave open modal dialogs in control. The keyboard-shortcuts help
dialog is the exception for New Session: the shortcut closes help before opening
and focusing the draft. Press **⌘/** or **Ctrl+/** again to close help without
navigating. Archive remains blocked while help is open. New Session preserves the
existing conversation's draft through normal navigation. Archive does not clear
that draft or navigate to another conversation.

Browser shortcut handling can vary by browser version and configuration. If your
browser handles a chord itself, use the corresponding New Session control or
**Archive** in the current chat's header menu. The menu's **A** shortcut still
works while that menu is open.

In the macOS app, these additional shortcuts apply while the Dashboard web view
has keyboard focus. A separate native reading pane does not forward Archive to
the Dashboard or another window. **⌘N** opens **New Thread** in the selected
experience. **File → New Gateway Window…** has no keyboard shortcut.

These direct shortcuts do not change the command palette's **⌘K / Ctrl+K**, then
**⌘Enter / Ctrl+Enter** workflow for starting a task in the background.

## Command palette

The command palette can start an independent task without leaving your current
conversation or settings page. Search sessions, settings, and commands as usual,
or write a prompt in the same field. Multiline text or a prompt of 60 or more
characters pauses palette searches and gently hides the search tabs, results, and
hints. The input stays anchored in place. Search returns when the text is
single-line and shortened to 50 characters or fewer, or cleared. Between 51 and
59 characters, the palette keeps its current mode to avoid flickering while you
edit. Counts exclude leading and trailing whitespace. Session-creation errors and
recovery actions remain visible in either mode.

The palette leaves your text as typed: it turns off automatic corrections,
capitalization, and writing suggestions. Compose still marks possible spelling
mistakes when the browser supports it; Search does not.

Pasted images appear as small, removable thumbnails below the text. Pasting or
removing them leaves the input, **New session** action, and settings control in
place; the palette grows downward. Images can start a session on their own or
accompany text. There is no attachment picker in the palette.

Type **@** to search eligible people by name or verified GitHub handle, just as
in the chat composer. Use **↑/↓** or **Home/End**, then **Enter** or **Tab** to
select a person; **Escape** dismisses the people picker before the palette.
The compact **Notify or invite** row shows selected people once each, with **+N**
when space is tight. You can select up to ten mention references. Editing or
deleting a selected name removes that reference; **Remove mention** clears all
recipient selections without deleting the text. Pasted names and email addresses
remain ordinary text. The picker replaces search results while open, and selected
mentions keep the palette in composer mode. Mentions travel with the first message
of the new session. For roles with `sessions.others: "invited"`, a selected
mention from the creator or an admin grants membership when that message commits.
It does not change session visibility or the recipient's operator scopes.

- **Enter** selects a person while the people picker is open; otherwise it opens
  or runs the selected search result. With no result, Enter does not send.
- **Shift+Enter** adds a line. The field grows downward to three lines, then scrolls
  without moving the palette or its top-right controls.
- **Command+Enter** on macOS or **Ctrl+Enter** on Windows/Linux starts a new session
  in the background. You can also choose **New session** beside the input.

Selecting an installed plugin search result opens that plugin's overview, including
disabled plugins. An uninstalled plugin with a catalog entry opens its catalog
page directly. Search results show the plugin artwork when available. The
**Plugins** navigation command opens the catalog hub.

Open the project field beside **New session settings** to choose a workspace and
machine or turn on **New worktree**. These controls follow the same placement rules
as the full New session page. Choose the agent in Settings and the model beside Send.

The palette starts with your usual defaults. Turn on **Remember settings** to
reuse different choices for Cmd/Ctrl+K without changing those defaults. Clearing
the checkbox restores your usual choices immediately and leaves the prompt
intact. One-off choices are not remembered for the next palette session.

Accepted creation closes the palette and offers **Open session** without changing
the foreground view or its draft. Creation and completion notices can open a session
only while the original Gateway and account remain selected; reconnecting to the
same account keeps the action available. A failed submission retains the prompt, selected mentions, images, and
choices with an error. These settings do not affect sessions opened from search,
and the existing conversation composer keeps its own send and steer/queue
shortcuts. Long prompts remain intact for session creation and are never sent as
search queries.

<a id="command-palette-file-attachments" />

### Search and Compose modes

The palette has **Search** and **Compose** modes. Switch with the bar along its
bottom edge or **Tab** from the main input; text is kept. Long or multiline
text, or a file, moves the palette to Compose; emptying that draft returns it to
Search. Choosing Search again keeps it for the current draft. An empty palette
reopens in the mode you last chose, remembered in this browser.

Drop images or files onto the palette, or paste images into its input, to
prepare a new background session. Dropping a file does not start the session.
A rejected file shows an error toast and only that file is removed. File
admission and size limits match the chat composer. If the palette can't load
skills or plugins, it names the affected source and keeps other results; change
your search to retry. Closing the palette keeps unsent Compose text and
attachments in memory for the same Gateway and account; a reload discards them.

## New session page

New session **+** controls are links: click to open the draft in the current browser tab, Command-click (macOS) or Ctrl-click (Windows/Linux) to open another tab, or right-click for the browser's **Open Link in New Tab/Window** menu. Middle-click works too. The smaller plus controls on group and catalog sections preserve their target in the new tab; your current conversation stays open.

The **+** in the sidebar's **Sessions** toolbar opens a full-page draft at `/new`: nothing is created until you send the first message. Separate destination and project controls choose where the session runs and which project or folder it uses. Connections with `operator.write` can choose **Local** (the Gateway host), **Auto** (least-busy device), or any paired device returned by `environments.list`; administrators additionally see configured cloud profiles and, when no devices are connected, **Connect a device**. A cloud profile is selectable when its advertised execution modes include the selected runtime, so one Crabbox profile row in the **Cloud** section supports both OpenClaw and Codex. For runtimes that consume worker slots, automatic selection first prefers eligible hosts with less admitted work relative to worker capacity, then compares free slots after accounting for pending dispatches, and breaks remaining ties by device ID. Runtimes that do not consume worker slots use device ID order. Device eligibility remains authoritative to the environment catalog and the selected runtime: OpenClaw `worker-turn` requires an available current session host with valid worker capacity and at least one free slot; Codex `remote-exec` requires its currently invocable, explicitly authorized exec-server command and consumes no worker slot. When that command is unavailable, the picker distinguishes a node that did not declare it, a declaration that awaits pairing approval, and a declaration blocked by Gateway command policy. Offline known hosts, connected non-hosts, incompatible or saturated hosts, hosts missing required capabilities, outdated hosts, and unavailable hosts remain visible with a reason and next step.

The destination picker opens with **Search environments** focused. Its compact, single-line results are grouped under **Local**, **Your devices**, and **Cloud**. Only the environment list scrolls. Local uses the Gateway's name when available, with a house icon; it means the Gateway host, not necessarily the computer running your browser. Connected Macs named MacBook, Mac mini, or Mac Studio use the matching hardware outline; unknown devices use a monitor. The macOS app shell supplies native SF Symbols for those three shapes; other clients keep the web outlines. This is a display-name hint, not hardware detection, and never changes placement eligibility. Search matches destination names, types, IDs, and device facts, including capabilities and unavailable reasons. Usable devices appear before unavailable devices. Hover or keyboard focus reveals device details and available capacity; blocked devices explain their reason and next step, while offline devices remain muted without a details card.

Paired devices load independently of cloud options. You can restore, select, and start a ready device while cloud discovery is loading or unavailable. Device selection still checks hosting, permissions, and any session-slot requirements.

**Auto** is the first selectable row under **Your devices**, shown when more than one device is known. Its information icon explains how the device is chosen. Selecting Local, a device, or a cloud profile turns Auto off. When no devices are known, administrators see **Connect a device** in that section instead. Closing and reopening the picker clears its search.

Hover a configurable cloud profile or focus its row to open its operating-system and machine options. Unavailable operating systems are omitted. Before selecting a profile, dashed outlines identify the defaults; choosing any option selects that profile and activates the defaults for the other setting. The selected profile shows its operating system and machine as muted text beside its name in the menu. The closed selector keeps only the profile name. Options use equal-width tiles, up to four columns, with long catalogs scrollable.

**Hosted workspaces** lists provider-managed environments advertised by the
Gateway’s model catalog, including **OpenAI (Agents API)** when configured.
Choosing one selects its eligible model and runtime together; the model picker
and environment picker show the same selection. Hosted workspaces do not mount
or clone local folders, projects, or worktrees. Those controls are hidden while
hosted execution is selected, and their draft choices remain available when
switching back. Use chat attachments for files. Unavailable choices explain
their setup requirements; Agents API requires an OpenAI API key, not a ChatGPT
subscription. See [Agents API setup](/plugins/agentsapi).

The folder defaults to the agent workspace. Write-scoped connections can browse, restore recent Gateway folders, and start sessions anywhere inside a configured agent workspace; another absolute Gateway path requires `operator.admin` but can run directly without being a Git checkout. Local placement keeps the optional **Worktree** control with a base-branch picker backed by `worktrees.branches` (no fetch) and an optional worktree name (the branch becomes `openclaw/<name>`). Choosing a device or cloud profile with a Gateway folder selected uses a managed worktree. With a GitHub repository selected, **Remote checkout** sends its URL and optional ref directly to the runner without creating a Gateway checkout.

Leave **From** empty to fetch `origin` when creating the worktree and use its default branch. The placeholder is a suggestion, not a saved branch selection. Explicitly selected or saved branches and commits are used as entered without fetching; selecting local `main` uses that local branch, which can lag behind `origin/main`. If fetching or resolving the remote default fails, the Gateway falls back to the source checkout's `HEAD`.

### Start a native coding CLI

The actions beside **Codex** and **Claude Code** appear on hover or keyboard
focus, and stay visible on touch screens. The main **Filter & sort** button
stays visible independently of these catalog actions.

The **+** beside **Codex** or **Claude Code** opens a native CLI draft, not an
OpenClaw Chat. Choose the machine and folder, optionally enter a first prompt,
and press **Start in terminal** or Enter (or your configured submit shortcut).
The terminal opens with keyboard focus. The CLI uses that
machine's native account, model, and configuration; OpenClaw does not translate
model or authentication settings or automatically adopt the native session.
Native draft text is not sent to OpenClaw for automatic title preparation.
Ordinary **New Chat** and explicit catalog continuation remain separate flows.

Native starts require `operator.admin`, `gateway.cliAgents.enabled`,
an enabled catalog plugin, and its installed CLI. Terminals are on by default;
`gateway.terminal.enabled: false` blocks native starts.
No matching OpenClaw model route is required. Each machine has one launch
destination. The **Where** picker appears only when there is a choice or the
previously selected machine is unavailable. It lists the Gateway's native CLI
and connected nodes with the exact fresh-start command currently invocable;
resume-only nodes are not eligible. Availability updates after Gateway reconnects
and node connection or capability changes. After installing a CLI, reconnect to
the Gateway; after approving a node capability change, reconnect that node.

New Gateway-local Codex sessions use the primary native Codex profile configured
for its catalog, normally the Gateway user's `CODEX_HOME` or `~/.codex`. Selecting
a folder lets Codex load that project's trusted configuration; it does not select
another account or Codex home. Additional Codex homes remain available for browsing
and resuming existing sessions with their original profile. An OpenClaw agent's
temporary app-server login is separate from a native CLI login.

On the Gateway, the folder/worktree controls still provision the selected managed
worktree before launching. On a node, enter an existing absolute directory on
that node; create a worktree there first if needed. Native starts do not use
OpenClaw worker placement, cloud/Auto selection, attachment submission, model
controls, or Incognito. Add files and change native CLI settings in the terminal.
A missing directory, disabled capability, or disconnected host produces an error;
OpenClaw never starts a Chat or substitutes another host or home directory.
If the CLI exits during startup, the terminal retains its output and exit status.
If startup is rejected, the draft remains available to correct and retry.

### OpenClaw Chat workspace startup

On an OpenClaw Chat send, the submitted text and attachments appear immediately with a **Starting** indicator while the Gateway creates or adopts the session. This is a pending submission, not a Gateway acknowledgment. If creation is rejected, your prompt and attachments remain available to correct and retry. Once creation succeeds, the UI opens the session's chat. If navigation fails, the submitted message stays visible with an **Open session** action that retries navigation without creating or sending again. A background start leaves the normal New session screen in place. The composer keeps its prompt until creation is accepted, then clears and regains focus for the next prompt. The same Session started notice as the command palette links to the created session; failures keep their existing recovery action instead of adding a transcript to New session.

On desktop, press **⌘Enter** on Mac or **Ctrl+Enter** on Windows/Linux in the New session composer to start in the background, the same chord the command palette uses. New session stays open for your next prompt, and the started session appears in the sidebar. With the **Cmd/Ctrl+Enter** send shortcut selected, that chord remains the normal start; add **Shift** to start in the background. **Draft** sessions and native coding CLI starts always open the session they create.

If the model catalog is still loading, session creation stops waiting after a shared 20-second catalog deadline and reports that the session was not created. Retry shortly; your draft remains available. Closing the requesting connection or losing its authority also ends a pending catalog wait.

Skill Workshop revisions carry their submitted instructions into chat while history loads.

Attributed submissions show your avatar immediately, in the same position as the chat transcript. Opening the created session focuses the composer quietly; the attention cue is reserved for navigation that prefills a draft.

The project picker refreshes after sign-in, reconnects, and Gateway configuration changes. Remote repository choices stay in the signed-in person's Gateway-scoped preferences and are excluded from shared browser fallback/migration. A saved remote repository from a previous GitHub host is discarded; New Session uses the current configured repository or the agent workspace instead. Gateway reconnects and Git verification retries preserve your edited base branch and worktree name. Choosing another folder or project clears those repository-specific details.

For local worktree sessions, sending the first message opens the admitted session before naming, checkout, and setup finish. The chat shows the submitted message and preparation stages. A generated title is saved as soon as naming completes, independently of checkout and setup. Setup failures remain visible in that session; send a retry there after correcting the problem. The retry reuses the saved title. If naming itself fails, another attempt uses the original first prompt, including text attachments. Stopping during setup cancels preparation without starting the agent. Steering an active run keeps its progress visible, and delayed history cannot replace a newer startup stage or restore startup labels after activity begins.

For device and cloud sessions, the submitted prompt also starts background naming as soon as the session is created. The sidebar can show its topic while the worker is still provisioning; the first task turn waits until placement is ready. A prepared title or custom session name keeps precedence. Incognito sessions skip this early naming step.

For a remote target, the Control UI creates the repository or managed-worktree session with an empty initial message and no `execNode`, dispatches it by exact `deviceId`, `autoDevice: true`, or `profileId` (plus an optional cloud machine class), waits for active placement, and then sends the first message and attachments with the same request key used by recovery to prevent duplicate sends. Explicit and automatic device dispatch require `operator.write`; cloud profile dispatch requires `operator.admin`. The composer footer chooses the new session's model and reasoning level.

Model and **Effort** are separate adjacent composer controls in chat and New session, on desktop and mobile. The model picker never contains Effort or Speed controls. Long model labels ellipsize to leave room for the other controls; the full name remains in the open picker and accessible label. Narrow composers, including split panes in wider windows, use compact controls so each picker stays independently clickable. The Effort control and its menu show the effective level without a default badge. While the chat inherits that level, the control's accessible name reads, for example, "Effort: Default (High)". Effort uses a gauge in these layouts whose needle reflects the current level, with a lightning badge when Fast or Ultrafast speed is active. In chat, **Speed** stays in the Effort menu, or appears as the adjacent control when reasoning is unavailable. Models with neither available control omit it.

The model picker initially opens with the selected model’s provider section expanded and other provider sections collapsed. Closing and reopening the same picker preserves your provider expansion choices and clears the search. Reloading the page initializes provider sections from the selected model again. The model menu is wider on desktop and stays within the screen on phones; row text keeps its original inline spacing and alignment. Token counts round to whole thousands; when the active context limit is lower than the maximum, both limits remain visible. Search the model picker by model name, model ID, provider, runtime, or provider/model reference. Your search stays applied as the model catalog refreshes. Press **Escape** to clear a nonempty search while keeping the picker open; press it again to close the picker and return focus to its trigger.

When you switch sessions, the composer keeps the session's known model name visible while refreshing the model options available for that session. If the model is not yet known, the control shows a loading placeholder. Locked chats also show the selected model, or **Session model** when it is not known. The lock prevents model selection changes; it does not indicate that a native runtime owns the model.

When Draft sessions are available, the **Draft** toggle sits beside **Incognito** in the new-session page's top-right control rail (in the header on phones); it keeps the new session to yourself until you publish it. The attachment (**+**) menu offers the same choice. If you select **Draft** and an administrator disables new Draft creation while the form is open, your selection, message, and attachments stay in place. The form explains that Draft creation is disabled. Turn off **Draft** only if you want to create a Shared session, or ask an administrator to enable Draft creation. Existing Draft conversations remain usable.

Once the session is created, chat opens immediately. Remote startup uses the same transcript progress indicator and elapsed timer as GitHub workspace preparation, showing provisioning, workspace preparation, startup, and first-message delivery as they happen. The composer remains editable, and ordinary follow-up messages can enter the local queue while the first message is unresolved. Their delivery waits until the initial message is resolved. Normal startup is not an error. Startup failures remain visible in the session, with **Retry** when recovery is available.

If startup recovery cannot load after a page reload, the session keeps the loading error and **Retry** available across session switches. Switching sessions does not restart recovery or reset its elapsed time. The saved first message continues blocking delivery of queued follow-ups until recovery loads and confirms its delivery state. While this page is responsive and unsaved starts await the recovery code, automatic in-app reloads are blocked and **Retry** is replaced by a warning. This includes Incognito starts and paused starts whose recovery could not be saved. Reload controls elsewhere in the app explain the same restriction. Choose **Discard unsaved starts and reload** to resume saved starts and discard the unsaved starts. The same action is available in the warning shown by other blocked Reload controls. This protection is limited to the open, responsive page; closing it or browser-managed navigation can still discard unsaved input. Incognito input is never saved to browser storage.

If remote startup fails before the first message is sent, chat retains the submitted text, attachments, selected destination, and a bounded error in the same browser tab and Gateway credential scope. Reloading shows the paused submission without provisioning another worker. **Retry** retains the repository URL/ref or Gateway worktree choice and uses the already-created session and the original profile and machine class, device, or Auto selection; it waits for active placement before sending. The session keeps its model and reasoning settings, including any later changes you make in that session. This tab-local startup recovery uses the tab's existing session-storage lifetime, separately from the ordinary browser draft limits below. Incognito startup recovery remains in memory only. An ordinary reconnect keeps the already-submitted prompt visible with **Reconnecting** and automatically resends an attempted first message with its original submission key after the same account and recovery scope are accepted. **Retry** waits for a ready connection. Changing the Gateway, credentials, or authenticated owner clears private presentation. While disconnected, ordinary follow-up messages can enter the local queue. During the brief account-recovery check after reconnect, submitted input stays in the composer. Once that check finishes, queue admission resumes, but delivery still waits until the initial message is resolved.

If the Gateway explicitly rejects the first send, the message shows **Not sent** and offers **Retry** on that same session and destination. A missing acknowledgment instead keeps the message pending for automatic resend; it does not provision another worker or create another session. The Gateway's recorded submission check prevents a duplicate turn or transcript append, including after a restart. An acknowledgment or duplicate response clears the browser startup hold without implying that the run has finished. The prompt stays visible until chat receives the corresponding Gateway-owned input or transcript message, then switches to that authoritative copy without duplication. Retained inputs keep their Gateway-owned status, including interrupted or cancelled inputs. You can continue drafting or queuing ordinary messages while waiting. See [Offline and reconnect](/web/control-ui/offline-and-reconnect) for delivery and discard behavior. If browser storage rejects a recovery update, keep the current page open to preserve its in-memory input.

When an interrupted remote-placement draft needs deletion, cleanup reclaims the placement by session key, archives it with its expected session identity, then uses the write-scoped archived-only delete contract. Cleanup errors remain visible. If an interrupted Incognito startup is successfully cleaned up, the current pane keeps a read-only copy of its prompt and an interruption notice. It does not recreate the session or resend the message; the copy lasts only in the current browser tab and credential scope. Restoring paused or pending recovery does not itself request deletion.

Unsent text and staged attachments can be recovered only in the same browser profile and Gateway credential scope; they are never stored on the Gateway or synced across devices. The browser keeps the 20 most recently edited draft scopes per Gateway credential scope for up to seven days, with at most 25 MiB of attachment data per draft, but it can evict browser storage sooner. A successful send or New Session creation, explicit attachment removal, or confirmed session deletion retires the corresponding browser draft. If cleanup fails after deletion, clear site data for the Control UI origin to remove it. Clearing site data also removes every other browser draft. If a draft's attachments exceed the cap, the current tab keeps them and shows the existing storage warning, but only the text is restart-recoverable. OpenClaw **Incognito** drafts are never durable. Turning Incognito off resumes browser autosave for the current text and attachments, without requiring another edit. Switching New Session destinations, or leaving an existing Incognito chat for Settings and returning with Back, keeps unsent text and attachments in the current tab. Reloading or closing the tab discards that unsent input. Automatic UI updates pause while an unsent Incognito draft remains in a chat pane, New Session, or its navigation handoff. If an update requires a fresh page, sending remains unavailable; choose **Refresh** and **Review private draft** to copy the text or download staged files, keep the tab open, or explicitly discard that draft and retry the refresh. Other unsaved-work guards still apply. This protection requires a document running the updated UI; a server update cannot retrofit it into an already-open older page. A manual browser reload or closing the tab still discards the memory-only draft. Submitted Incognito messages in the tab-only inline outbox retain their separate reload behavior. In a private browser window, IndexedDB availability and lifetime are controlled by the browser and stored data is normally cleared when the private session ends. The **Incognito** toggle in the new-session page's top-right control rail retires that browser draft and creates a web-only thread whose session entry, transcript, and compaction state stay in memory for 24 hours after creation or until the Gateway restarts, whichever comes first; OpenClaw also skips its automatic memory flush. The agent keeps its normal tools, so an explicit save request or tool-driven file write can still persist data. The model provider still processes messages, and content-free audit metadata is still recorded. Remote-placement starts persist their model and reasoning choices before dispatching the session to its worker.

An explicit execution permission choice on New Session is saved with that unsent
browser draft and restored after a reload. **Default** remains the agent's current
configured default, rather than a saved permission override. Successful creation
clears the draft's choice; it does not become a default for unrelated new tasks.
Restoring a choice does not grant access: creation still checks the current user's
permissions, including the admin requirement for an explicit **Full access** choice.

<a id="register-an-existing-repository" />

**Projects.** The Place picker lists configured agent workspaces and repositories recorded with `projects.register`. Read-only connections receive project names and IDs; checkout paths and origin URLs are included only at `operator.write`. An admin can browse to a Git checkout and choose **Register as project**; write-only operators see a hint directing them to that flow. Choosing a project sends its ID through `sessions.create`, so it can run directly or supply the source for optional Worktree isolation without submitting a raw path. Connections without `operator.write` see public GitHub projects plus projects their role grants; a project reached only through a [role grant](/gateway/operator-scopes#project-grants) always opens in a new Worktree. If an agent workspace was moved or removed, update that agent's configured workspace path. If a recorded checkout was moved or removed, re-register it before starting another session there.

<a id="projects-tab" />

**Projects tab.** The Sessions page's **Projects** tab, between **Sessions** and **Worktrees**, lists every project the connection can see, with its type, checkout location (at `operator.write`), and the named roles it is shared with. Admins register projects from **Register project**: **Browse folders on this computer** registers a Git checkout on the Gateway host, and **Clone from GitHub** clones a repository URL into the Gateway-managed projects area. Select a project to see its source, rename it, or remove it; removing a Gateway-managed clone can also delete its checkout, which the Gateway refuses while a session or managed worktree still references it. **Shared with roles** shows one switch per role in `gateway.roles.definitions`. Admin roles and roles with `operator.write` can use every project and stay on; roles that cannot start sessions stay off; a role whose `projects` is `"*"` uses all projects. Other switches add or remove the project ID in that role's [`projects` grant](/gateway/operator-scopes#project-grants) through the same configuration write as Settings, so they are disabled when the Gateway configuration is read-only; turning off a role's last project removes its `projects` field. The switches show explicit shares only: roles without `operator.write` can also use public GitHub repositories, and a project they can use only through a share always opens in a new Worktree. Agent workspaces follow each role's `agents` list instead. Writers see the tab read-only, and the New Session project picker offers admins **Manage projects** to open it. When a restricted role has no shared projects, the picker says so; connections without `operator.write` do not see **Browse folders**, because browsing Gateway folders requires that scope.

If you open **Projects** while the Gateway is disconnected and the list has not loaded, the tab waits for the connection instead of reporting an empty list. Projects load automatically when the Gateway reconnects.

Projects shows a brief notification when a rename, removal, or access change cannot be confirmed. Check the current project or access before trying again. A failed first load still shows **Retry**, and a Gateway configuration problem that blocks writes keeps its recovery instructions visible.

You can also register an existing checkout through the
[Gateway CLI](/cli/gateway/query#gateway-call-%3Cmethod%3E). Registration requires
`operator.admin`; listing requires `operator.read`.

```bash
openclaw gateway call projects.register \
  --params '{"path":"/srv/projects/example","name":"example"}' --json
openclaw gateway call projects.list --json
```

Use an absolute path on the machine running the Gateway, even when the CLI runs
on another machine. The Gateway service account must be able to access the Git
checkout, and its `HEAD` must resolve to a commit. Registration records the
existing checkout without cloning it. `name` is optional and defaults to the
checkout directory's name.

Registering the same resolved repository root again returns its existing project ID and
display name. Passing a different `name` does not rename an existing project; an
administrator can rename it with `projects.rename`, which keeps its project ID:

```bash
openclaw gateway call projects.rename \
  --params '{"projectId":"example","name":"Example"}' --json
```

`projects.list` reads committed registry rows through a read-only worker without
checking Git or joining unrelated state writes. Registration initializes the
registry when needed; listing an empty registry does not create it. Recent projects
and folders do not wait for session display details to refresh. Operators with
`operator.write` can request `{"includeObserved":true}` to discover additional
checkouts from visible sessions and managed worktrees. Listings return the last
Git discovery snapshot immediately while one bounded background pass refreshes
the same checkout set. A cold set initially includes only recorded worktree facts;
session-only checkouts appear after discovery completes. External remote changes
and moved or removed checkouts refresh in the background on the first listing
after the snapshot is one minute old. A changed checkout set starts new discovery,
and Gateway shutdown cancels pending refreshes and clears snapshots.
Listings retain a session snapshot during discovery and recheck the contributing
sessions before replying. Unrelated session creation and activity do not invalidate
an in-flight listing; changed access to a contributing session still requires a retry.

Host-session discovery uses the session's explicit task working directory.
Repeated sessions in one checkout retain only its newest representative before
the candidate limit, so they do not crowd out other visible checkouts.

**Projects from GitHub.** Search the same picker or paste a GitHub HTTPS or `git@github.com` repository URL. For a remote destination, creation records that source and the runner fetches it during dispatch; no Gateway project clone is required. For Gateway execution, the picker clones into the Gateway-managed projects area. Recent repository sources retain their URL without inventing a local path. Public repository search and cloning work anonymously. Private remote checkout uses the effective shared `tools.github` identity; the discovery credential below only grants picker access. For affiliated and private repositories, prefer the explicit `gateway.controlUi.github.token` SecretRef so this service access has a clear runtime owner. Set `gateway.controlUi.github.host` to the selected Enterprise host; an omitted credential host means `github.com`. The shipped `GH_TOKEN` then `GITHUB_TOKEN` fallback applies only to `github.com`. A trusted host that sets `gateway.projects.nativeGitHubSearch: true` instead prepares the current native system GitHub identity for each search; this is intended for a protected `gh` wrapper or host login and retains the native identity's 60-second cache and rotation fences. Ambient `GH_ENTERPRISE_TOKEN` or `GITHUB_ENTERPRISE_TOKEN` requires `GH_HOST` to match the selected Enterprise host; host-specific native login remains supported. When a Control UI SecretRef is explicit, its exact environment or store name is excluded from agent execution without clearing unrelated native GitHub CLI variables. Search caches GitHub response pages for 60 seconds, sharing affiliated repositories across queries for the same credential. Expired pages return with `stale: true` while one bounded background refresh per page runs, using ETags when GitHub supplies them. Every response rechecks the requesting connection and current GitHub identity; revocation or cancellation stops delivery. Each outbound request also rechecks the initiating requester’s authority. Refreshes belong to the Gateway and stop with its lifetime. Search requires `operator.read`, cloning requires `operator.write`, and deleting a Gateway-managed cloned checkout requires `operator.admin`. Clone deletion refuses while a live session or managed worktree still references the checkout. SecretRef ownership is not an OS-user security boundary; use a sandbox, dedicated host, or dedicated OS user when same-account processes are not trusted.

For a GitHub Enterprise deployment, configure `gateway.github.host` and `gateway.github.apiBaseUrl`. GitHub Enterprise Server uses `https://HOSTNAME/api/v3`; its GraphQL requests use `/api/graphql`. To preselect a repository on New Session, set `gateway.projects.defaultRepository.url` and optionally its `ref`. OpenClaw derives the repository identity from the URL and selects a worker profile through the existing `cloudWorkers.projectProfiles` mapping. The profile can use any configured provider, including Azure through the Crabbox plugin. The default is returned only to clients authorized for `sessions.create`, and applies only while the user has no saved project choice; selecting a folder or another project overrides it.

```json5
{
  gateway: {
    github: { host: "ghe.example.test", apiBaseUrl: "https://ghe.example.test/api/v3" },
    controlUi: {
      github: {
        host: "ghe.example.test",
        token: { source: "store", provider: "default", id: "example-enterprise-service-token" },
      },
    },
    projects: {
      defaultRepository: { url: "https://ghe.example.test/acme/private-repo.git", ref: "main" },
    },
  },
  cloudWorkers: {
    projectProfiles: { "ghe.example.test/acme/private-repo": "example-worker" },
  },
}
```

Use the Effort menu to choose a **Speed** before creating a session. New Session persists that choice before the first local or remote turn starts.

Refreshing sessions after an initial `/think` command finishes updates chat's Effort setting.

For agent GitHub CLI identity and Git author setup, see [`tools.github`](/gateway/config-tools#tools-github).

An expired Incognito link shows an expiration notice instead of an ordinary new conversation. **New Incognito session** opens a fresh private conversation and carries over unsent composer text and attachments within the current tab; it does not send them automatically. Previously submitted messages that were not sent remain on the expired conversation for copying or discarding, without a retry action.

On multi-user gateways, only admin-scope connections can create or view incognito threads, and other sessions cannot reach them through agent session tools or transcript search. Incognito protects against storage and other gateway-mediated users, not against the gateway owner or process operator, who can always observe live sessions.

**Browse folders** opens the Place picker's inline Gateway directory browser through `fs.listDir`. Typing in the path field filters the current folder's subfolders as you type (exact and prefix matches first, and hidden folders match only when the text starts with a dot); typing a new directory prefix lists that directory. Up/Down highlight a folder, Enter opens it, and Tab completes its name. After you select a local project, **Browse folders** opens its checkout if you can browse that location. Otherwise it opens the current folder or agent workspace. Write-scope browsing stays inside the configured agent workspace; realpath checks also reject symlinks that escape the workspace. Admin connections can browse arbitrary Gateway paths. Recent places restore only Gateway folders the current connection can submit; New Session does not browse or remember node filesystem paths. Local submission can call `sessions.create` with the first message in the same round-trip. Remote submission uses the create, dispatch, then send sequence described above. If the Gateway creates the session but rejects that first send, the chat preserves the prompt and error across reloads; **Retry** sends it through the already-created session instead of creating another one.

### GitHub read freshness

GitHub hover previews, repository search, and account display facts reuse the last
successful result while a bounded background request refreshes expired metadata.
Their RPC responses mark that result with `stale: true`. Cold reads and explicit
preview refreshes still wait for GitHub. Failed refreshes discard the old result;
the next request reports the failure or retries.

Every request still checks current access, identity selection, and token rotation.
Publishing obtains its own verified credentials. Detailed PR reads retain their
live public-repository and exact-head checks before showing content or job data.

## Choose a session workspace

Open **Workspace** on New session to choose a saved project, a recent folder, or
a repository URL. **Local projects** filters saved projects as you type. With
GitHub search access, type at least two characters and pause to see matching
repositories; GitHub results appear separately from local matches. Use the arrow
keys and **Enter** to select a result, or paste a Git URL and press **Enter**.
Saved repositories show their `org/repo` identity when the Gateway provides it,
and search matches both that identity and the project name. Entries with the
same name are distinguished by checkout path or project ID.

For a new worktree, type part of a branch name in **From** to filter branches.
The default and current branches come first, then the most recently committed
ones, up to eight matches. You can enter a custom branch, tag, or commit, or
leave it blank for the Gateway default.

Without `operator.write` (for example the `guest` and `contributor` roles), the
picker lists only agent workspaces and saved projects backed by public GitHub
repositories, and hides GitHub search and repository URL entry. A saved
selection the Gateway no longer lists falls back to the agent workspace. See
[Operator scopes](/gateway/operator-scopes).

## Create, name, and rename sessions

Right-click a session in the sidebar and choose **New child session** to open an
empty, persistent child beneath it. This does not copy the parent conversation
or start a run; use **Advanced → Fork session** for a child with copied history.
Both require write access to the parent.

New Dashboard conversations get a title from their opening task. Only an
explicit rename by you or the agent through `sessions.patch` changes it later.

To rename, double-click a session name in the sidebar or select the title in the
chat header. **Enter** or moving focus away saves; **Escape** cancels. While an
input method is composing text, finish composing first. Read-only sessions
cannot be renamed. The sidebar menu's **Rename…** still opens a dialog.

Imported conversations, such as Beam imports, can stay grouped under their
original source and use the normal session controls after conversion.

## Sidebar behavior

- **Snooze → Choose another time** picks a future date and time in your
  browser's time zone. For one hour afterward, **Custom** offers that time in
  other session menus. Snoozed sessions, including pinned ones, leave the Active
  sidebar until they wake; find them with the **Snoozed** or **All** filter.
  Snoozing does not stop runs. A session wakes at its time, on a new user
  message, or after a completed agent run; **Wake session** wakes it early.
- Choose **Archive all** from a shared group's options to archive its
  unarchived sessions, including nested ones. **Undo** cancels before the
  archive is saved.
- Dragging a session between shared groups saves its placement. If a
  connection failure leaves the save unconfirmed, refresh and check the group
  before retrying. Moving a conversation from **Pinned** to a named group
  removes your personal pin once the move is confirmed.
- Personal sidebar sections are retired; their conversations still exist. Find
  one in **Sessions** and use **Pin session** to keep it in view.
- Unread child failures stay visible on their ancestors and name the failed
  child. Select the warning to open that child and acknowledge it.
- Opening a nested session from a **Waiting on** link, a URL, or history
  expands its sidebar group and ancestors.
- The **Unsent draft** pencil marks saved text, attachments, replies, and goals,
  including drafts from another tab. Incognito conversations never show it.
- If this browser has saved drafts or messages that could not be restored, a
  **saved drafts** or **saved messages to review** notice lists them. **Review
  in this session** restores the saved copy without sending it, in a
  non-Incognito session with an empty message box. Messages with unconfirmed
  delivery stay paused; check the original chat before retrying. **Delete saved
  copy** removes only the saved copy.
- With sidebar previews enabled, running sessions show a tool icon beside their
  progress text. Tool progress uses only public progress text from the Gateway.
- In **Notifications**, select an approval's session title to open that chat;
  the approval stays pending.

### Online list

The **Online** list shows people with presence indicators: solid green is
active, amber is idle, and a hollow green ring is connected with activity
unavailable. Each row shows a running count (spinner) and an open count
(message icon); zero counts are omitted. Open counts each person's owned,
unarchived conversations you can access, excluding hidden subagents,
automation, system, and global sessions. Running counts each conversation once
while its turn or delegated subagents are active. Counts ignore your session-list
filters.

Hover or focus the **Online** block to reveal **Filter & sort**: choose **All**
or **Running**, and sort by **Active people first**, **Running sessions**,
**Total sessions**, or **Name**. **Reset to defaults** appears after a change.
These controls do not change session-list queries.

## Agent selector and team mode

The agent selector starts with **Create new agent**, then **Show all** when
several agents exist, then agent rows. Each row's settings gear opens that
agent's settings without selecting it; per-agent settings live at
`/settings/agents/<id>`.

**Create new agent** opens a name-and-avatar dialog; choose or generate a
Blobster avatar. The agent's chat opens immediately while OpenClaw checks that
inference works. If the check fails, OpenClaw explains the problem and does not
create the agent. Otherwise it saves the agent, greets you by its name, and asks
you to choose a role.

**Show all** turns on **team mode**, a browser preference that is off by
default. The top row becomes a workspace header with the Gateway display name
(or **OpenClaw**). Pinned sessions stay in **Pages**; other sessions appear under
collapsible agent headers in configured roster order. Click an agent header's
avatar or name to open its main chat. The rail **+** (**New session**) opens the
composer with your last-selected agent; each group's **+** opens a composer for
that agent. Choose a named agent tile in the workspace menu to leave team mode.

Show all sets the page scope to **All agents**, saved per Gateway in this
browser. Automations, Dashboards, Sessions, and Usage support all-agent views.
In Settings, choose an agent below the sidebar title to keep the same target
across Agents, Models, Memory, and Skills. Choose **All sessions** from an agent
group's options to open Sessions filtered to that agent. The team-mode sidebar
reads at most 300 sessions across agents, pinned sessions first; the open
conversation always stays visible.

## Sessions page

The Sessions page (`/sessions`, with **Projects** and **Worktrees** tabs) lists
configured-agent sessions and uses `sessions.list` and `sessions.patch`:

- Pin, rename, archive, restore, and apply per-session
  model/thinking/fast/verbose/trace/reasoning overrides.
- Lifecycle views are **Active / Archived / All**. Archived sessions keep their
  transcripts until unarchived or deleted. Sessions archived automatically at
  the active-session cap can be deleted automatically when the session store
  exceeds its disk budget; manually archived sessions stay protected.
- Rows show an unread dot (`sessions.patch { unread }`) and a **Fork** action
  (`sessions.create { parentSessionKey, fork: true }`). Expand a row to see run
  status, session kind, token usage, runtime, and duration.
- **Group by** organizes the table by custom groups, channel, kind, agent, or
  date. Custom groups persist per session through `sessions.patch` (`category`).
  Drag rows onto a section, use the row's group selector, or choose **New
  group**.

Native Claude and Codex catalogs refresh every two minutes while visible and on
reconnect; sessions created in native tools appear on the next refresh. Claude
Desktop rows keep their local custom-group label; OpenClaw never writes it.

Sidebar plugin entries can expand to show nested destinations. Use
**Customize** to pin a child as a top-level entry. **Workboard** appears for
operators with Gateway read access; with write access, its entries offer
confirmed board deletion (`workboard.boards.delete`).
