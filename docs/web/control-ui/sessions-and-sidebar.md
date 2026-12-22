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

Session-list errors appear in the sidebar while that list is active. A failed
session action, such as a rename, shows its error with that action.

In a mobile browser, swipe right from the left half of the screen or tap
**Expand sidebar** to open the sidebar. Links, code blocks, tables, media, and
horizontally scrollable content keep their own gestures. Opening **Automations**,
**Customize**, **Systems**, or **Workboard** keeps the drawer open; tap outside it
to close it.

To work directly in a folder on a paired device, select that device, then choose
**Existing folder on** _device_ in the workspace picker. Browse to the folder, or
enter its absolute path, then select **Use this folder**. Only admins can browse
device folders. The option appears only when the session host supports it;
**Auto** cannot select an existing device folder. Files stay on the device. See
[session hosting](/nodes/session-hosting#work-in-an-existing-device-folder). If
the Gateway refuses the first message, the message shows **Not sent · Retry ·
Discard**; **Discard** deletes only the unsent local copy.

## Navigation rail

| Rail item           | Behavior                                                                                        |
| ------------------- | ----------------------------------------------------------------------------------------------- |
| Agent avatar (top)  | Opens the agent menu. In team mode, opens the workspace menu.                                   |
| **Sessions**        | Opens the session list. **New session** (**+**) is in the list header beside **Filter & sort**. |
| **Pages**           | Built-in pages, dashboards, and plugin destinations. Hides dashboards from archived sessions.   |
| **Users**           | People list. The header selects **Online** (default) or **All users**.                          |
| Search              | Command-palette search, below the three view buttons.                                           |
| Personal shortcuts  | Pages, dashboards, sessions, or people that you drag onto the rail.                             |
| Home, Notifications | Fixed at the bottom with your account controls.                                                 |

Hover or focus an icon for its name. Press **⌘B** on Mac or **Ctrl+B** on
Windows/Linux, or use the collapse button, to hide or show the list. Reduced-motion
preferences make clicks immediate. On desktop, opening Home or a rail shortcut
collapses the list.

In **Users**, right-click a person, or focus the row and press Shift+F10, to open
**Pin to sidebar**, **Unpin from sidebar**, **View activity**, or copy/open their
activity link. A person's activity card shows device, platform, and connection type:
**Web**, **App**, **Terminal** (TUI), or **Command line**. Architecture labels such
as **ARM** appear only when reported. Guests have a **Guest** badge on the card.

**Search.** Search failures show **Couldn’t search sessions. Try again.** Choose a
message excerpt in **Search chats** or the command palette to open the original
message, even outside the current chat window. If earlier history fails to load,
choose **Retry earlier messages**. Shortened messages and messages sent before you
cleared the chat open in **Review**. Middle-click, Cmd+click (Mac), or Ctrl+click
(Windows/Linux) opens a result in a new tab.

**Account menu.** When gateway switching is available, open the current-gateway row
to switch gateways, open **Gateway settings**, or **Set as primary**. In the Mac
app, Command-click or Control-click a gateway to open a new window. **Get the apps**
is omitted in the Mac app. **Updates** opens **Settings → Updates** without starting
an update. The `stable` and `beta` channels show an **Available** badge when a
release is ready; the `dev` channel never shows update notifications.

**Home** toggles the Home panel. It shows an activity ring while Home or a tracked
child session runs, otherwise an unread dot. For roles with
`sessions.others: "none"`, an unavailable Home offers **New session**.

**Rail shortcuts.** The default shortcuts are **Automations**, **Customize**, and
**Usage**. Your saved list replaces them, even if you unpin every shortcut. Older
sidebar order and pins are not carried over. Drag a page, dashboard, session, or person into the rail to add it,
and drag shortcuts to reorder them. To move or unpin without dragging, right-click,
touch and hold for half a second, or focus the shortcut and press Shift+F10 or the
Context Menu key, then choose **Move up**, **Move down**, or **Unpin**. Unpinning
removes only the shortcut. Use each destination's pin button in **Pages** to add or
remove it. A pin does not grant access. Unavailable shortcuts keep their saved
position and stay hidden. A shortcut whose title has not loaded is labeled **Open
session**; a missing one shows **Session not found**.

**Pin session** keeps a row in the **Pinned** section at the top of Sessions. Drag
rows to change pin order. Sidebar pins and rail shortcuts are independent.
Archived pins leave Pinned until restored. Select the **Pinned** heading on the
**Sessions** page to collapse it.

### Session owner filter

In Sessions, the header title is the owner-filter chip: **My sessions**,
**Involving me**, **All owners**, or a person's name. **Involving me** includes
sessions you own, prompted, or were mentioned in. **Hide from Involving me**
removes a row from your list; **Advanced → Show in Involving me** in **All owners**
reverses it, and a new mention brings it back. This menu entry appears only when
the Gateway has more than one identity. See
[Multi-user mode](/concepts/multi-user#finding-sessions-by-owner).

- The owner filter stays within the agent selected in the agent picker. Choose
  **Show all** to browse across agents.
- Owner filters also apply to **Pinned**; non-matching pins are hidden, not
  removed. Rail shortcuts ignore the filter.
- The owner picker lists only owners of sessions you can read. Selecting an owner
  never grants access.
- The choice is saved per Gateway and profile in this browser. Without a saved
  choice, profiles start with **All owners**; guests (roles that can only view other
  people's sessions, as [Visitor Access](/start/multiplayer#invite-guests) requires)
  start with **Involving me**. A confirmed profileless connection shows **All
  owners**.
- On a single-user installation the header is a plain **Sessions** title.

A ring around a session's icon means its turn or hidden subagents are running;
when only subagents run, it is labeled **Subagents working**. Background processes
after a turn ends appear under **Details → Processes** and in the **Processes**
panel, not as sidebar activity.

On mobile chat, open navigation and choose **Sessions** to reach **New session**.
Other mobile pages show **New session** (**+**) in the topbar. In team mode, **New
session** first opens an agent picker.

### Personal navigation storage

For authenticated profiles with write access, pins and their order are stored in
the Gateway user-preference store and follow the profile across devices. Both pins
and rail shortcuts use the `ui.railShortcuts` preference; older `ui.sidebarEntries`
values are ignored. Historical shared pins are not copied into profiles, so pin
the chats you want after upgrading.

Clients that do not advertise `personal-session-pins` keep the shared pin list.
macOS clients show legacy pins read-only when the Gateway does not advertise
`personal-session-pins`; update the Gateway to edit personal pins. Session tools
use the requester's pins.

On read-only connections or without a durable profile, the browser keeps its own
layout. Sidebar width and scroll position always stay on the device.

## Move an existing session

Right-click a session or open its chat-header actions. **Move to cloud…** appears
for a local session when you can use a configured cloud profile. **Move session…**
does the same for an active cloud or device session, including moving back to the
**Gateway**. The session keeps its identity.

- Moving requires a session-owned worktree or repository workspace.
- A local session with an active turn must finish that turn first.
- Moving an active remote session warns before interrupting its turn and does not
  replay it.
- Continuing from an offline device requires confirmation because unsynced files
  and in-flight work may be lost.
- Device moves require write access; cloud profiles require administrator access.
- A [deployment-required worker profile](/gateway/cloud-workers/placement-and-machine-selection#a-deployment-required-openclaw-destination)
  is selectable only without operating-system or machine-class overrides.

If a move fails, use **Retry move** from the **Move failed** chip or the banner
above the composer. It resumes the saved destination. The composer stays blocked
until the move recovers.

## New session names

In **New session**, after you pause typing for one second, the selected agent's
utility model prepares a session name. It starts after 12 characters, sends at most
the first 1,000 characters to that provider, and sends no attachments. It is
disabled in incognito and for slash commands. Messages containing only links, or
fewer than four words with no links, wait until the first reply finishes so naming
can use the message and the start of the reply. Draft preparation never falls back to the primary model or blocks the session if the utility model fails. A utility model on the
same provider uses the selected personal account unless it has its own auth
profile.

**Start session** uses a ready prepared name; otherwise naming runs after
submission, with those brief openings deferred until the first reply finishes.
After submission, naming can fall back to the primary model. While a brief opening waits for a reply, the header and sidebar show the first message. A later naming retry keeps that preview visible.
If naming fails, they show a shortened first message, the worktree checkout, or
"New session", and the next message tries again. Once a title or custom name is
saved, it is not regenerated. Automatic titles follow the language of the first
message and are capped at 60 characters.

New worktree branches use the session title, or a two-word crustacean-themed name
if naming has not finished. They never use the first message. Explicit worktree
names are preserved.

## New-session preferences and recents

For connections with a durable profile, the Gateway stores each agent's latest
folder, worktree, model, thinking, and fast-mode choices. The picker shows up to
five recent places from sessions that profile created, excluding helper sessions
that agents spawn. Guests with session access can save these choices without
broader write permission. Connections without a durable identity use
browser-local preferences.

In **Project → Browse**, Enter opens the typed path, Up/Down highlight a folder,
Tab completes a name, and Escape returns to **Browse**.

If **Current checkout** is unavailable for the selected agent and a managed
checkout is allowed, New session selects **New worktree** and shows why. When Git
discovery fails with a permission denial, the message names the required access
and directs you to the person who manages OpenClaw.

A custom worktree **Name** applies only to the submitted session and is cleared
after the start is accepted. If clearing it cannot be confirmed, a warning asks you
to check **Name** before starting another worktree.

If a remote project session fails while cloning, the chat shows the failure
summary; correct the problem and send a new message to retry. An unrecognized Git
failure shows a **Diagnostic ID**. Give it to the Gateway operator to find the
matching `projects/clone` file-log entry.

Accepted messages, including those waiting for workspace preparation, stay visible
until their turn starts and are never resent automatically after a cancel or
restart. Copy a stopped message into the composer to try again. Use **Show earlier
unsent messages** and **Show latest unsent messages** to page through them. You can
keep typing and queue follow-ups while a new chat starts; keep the tab open until
the Gateway confirms the session. See
[Offline and reconnect](/web/control-ui/offline-and-reconnect).

## Systems workspace

Open **Pages → Systems**, or `/systems`, to inspect this computer, cloud devices,
and paired devices. While Systems is open, **Sessions** in the rail shows the
device list.

**Filter & sort devices** sorts online first (default), offline first, or
alphabetically, and filters by **All**, **Online**, or **Offline**. Cloud workers
whose teardown is complete are excluded.

The **Command center** shows totals across online machines, fleet load, one card
per machine, sessions by machine, and offline machines. Choose **15m**, **1h**, or
**6h** to change the chart range. A machine page shows hardware facts and charts
for load, memory, free disk per volume, and network throughput. The Gateway keeps
six hours of readings in memory. Unavailable measurements show "—"; if earlier
readings fail to load, choose **Retry**. A connected machine that stops reporting
keeps its last readings with a stale notice.

Choose **View screen** on a desktop-capable machine to open the Desktop viewer, and
**Hide screen** to close it. Pairing and access permissions still apply. Backup
health is in **Settings → Agent Defaults → Session**; see
[backups](/install/backups). See [Cloud Worker Desktop](/gateway/cloud-workers/desktop)
for worker desktop setup.

## Sidebar navigation

**Filter & sort** has two parts. **Reset** restores all defaults below and keeps
the owner choice.

| Setting                  | Choices                               | Default        |
| ------------------------ | ------------------------------------- | -------------- |
| **Status**               | Active, Snoozed, Archived, All        | Active         |
| Automation sessions      | On, off                               | Off            |
| System sessions          | On, off                               | Off            |
| **Group by**             | Custom groups, Project, Person, None  | Custom groups  |
| **Nest custom groups**   | On, off (with **Group by → Project**) | Off            |
| **Sort by**              | Created, Last updated, Owners         | Last updated   |
| **Hide empty groups**    | When filtering, Always, Never         | When filtering |
| **Show message preview** | On, off                               | Off            |

- **Last updated** orders by conversation activity. Renaming, pinning, archiving,
  snoozing, recoloring, and read state do not move a row.
- **Owners** appears when the roster has multiple owners; it groups by owner name
  and keeps Created order in each group.
- **Hide empty groups**: **When filtering** hides empty native sections while a
  status or owner filter is active; **Always** also hides them unfiltered; **Never**
  keeps them visible. The choice is stored in this browser per user and Gateway.
- **System sessions** shows internal GitHub publication records.
- **Session sources** opens its Settings destination.

The filter button names the current **Status** and shows a dot when it is not
Active. On phone-width layouts the panel opens as a bottom sheet. Keyboard: Right
opens a submenu, Left closes it (reversed in RTL), Up/Down move, Enter selects, and
Escape closes the picker and then the popover.

**Zones.** With **Custom groups**, the list has **Pinned**, custom groups (the
session `category`), **Other** (ungrouped chats), **Groups** (group and room
conversations), and **Coding** (worktree or exec-node sessions, which show a
`repo · branch` line and the node host, ACP harness sessions, and external CLI
catalogs). Coding starts collapsed. **Project** buckets by repository or workspace
checkout, **Person** by owner, and **None** shows one flat list. The main session is represented by Home.

Custom group names, order, and New Session defaults are stored in the Gateway
(`sessions.groups.*`). Each group header has a **+** that starts a session in that
group. The group menu offers **New session defaults** (working directory and Local
or Worktree), **Rename group**, **New group**, and **Delete group**. Deleting a
group moves its sessions to Other. Creating a Worktree requires an initial commit.

**Nested sessions.** Drag an ungrouped chat onto another active chat in the same
agent to nest it. The breadcrumb follows placement. Dropping onto a pin nests a
child, pins a top-level chat, or reorders existing pins. To promote a child,
drag it onto **Move to top level** or choose that menu action. Moves preserve
the URL, transcript, workspace, origin, and execution.

Subagent runs aren't rows. Open **Subagents** on the parent or use
[the subagent commands](/tools/subagents/slash-command).

**Row indicators.**

| Indicator     | Meaning                                                                    |
| ------------- | -------------------------------------------------------------------------- |
| Unread dot    | New visible content since you last read it.                                |
| Activity ring | A run is starting or executing. Shows **Queued** while waiting for a slot. |
| Pencil badge  | Unsent composer text.                                                      |
| Amber icon    | Agent requested attention.                                                 |
| Globe badge   | Cloud-worker lifecycle state.                                              |
| Archive glyph | Archived row (dimmed).                                                     |

A run that ends with `NO_REPLY` or another non-visible result does not mark a
session unread. Hover the attention icon to see the pending question or approval.
Hover a session to see its project, branch, pull requests with CI status (**Status
unavailable** when GitHub data is missing), and attached automations. Owner avatars
appear only when more than one human is identified.

**Multi-select.** Alt/Option-click toggles rows, and Shift-click extends the
selection. The menu then offers **Mark N as unread/read**, **Move N to group**,
**Archive N**, and **Delete N**. Press Escape to clear.

**Paging.** The sidebar loads at most 300 sessions across agents. Working
indicators and reply previews also cover older visible, non-archived chats. **Show more**
reveals loaded rows in a group; **Load more sessions** fetches older sessions.

**Show all.** Choose **Show all** in the agent switcher to group sessions by agent,
with shared sessions under **Multi-agent**. In this team mode, the rail shows a
workspace identity, and the menu starts with **Create new agent**. Choose **Pin**
in an agent's menu to add it as an avatar tile above the roster; agent pins are
saved in this browser. The agent menu offers **Pin/Unpin**, **Sessions**,
**Settings**, and **Delete** when permitted. Agent identity chips include the agent
ID, such as `Molty (agent:main)`.

### Archive, snooze, and read state

**Archive** hides the row and offers **Undo** while the notification is open. The
archive is sent when the notification closes. A session with live nested sessions
asks **Also archive nested sessions?** with **Archive all (N)** or **Archive only
this session**. **Archive session and children…** collects all accessible nested
conversations and confirms the count.

**Snooze** hides a session from **Active** until its wake time, a new message, or a
completed run. It does not stop runs or automations. Presets are **In 1 hour**, **In
3 hours**, **This evening** (18:00 local), **Tomorrow** (09:00 local), and **Next
week** (Monday 09:00 local). Choose **Wake session** to wake it early. Archived,
main, and sentinel sessions cannot be snoozed; archiving clears a snooze.

**Mark as unread** keeps a session unread until you reopen it or choose **Mark as
read**. Opening a session as a viewer does not mark it read. Reading a parent also
acknowledges its unread subagent runs, except failed runs.

**Delete** removes the selection immediately and finishes on the Gateway in the
background, stopping any attached cloud worker first. If it fails, the session
reappears with an error.

**Rename** in the sidebar, chat header, or Sessions page edits the custom name.
Clearing a custom name restores the generated title. A custom name always takes
precedence over an automatic title.

On the **Sessions** page, rows show the creator with the agent in a badge. Expand a
row to open **Session details** and its subagents.

### Session menu

| Menu         | Actions                                                                                                                                                         |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Root         | **Pin/Unpin**, **Rename**, **Mark as unread/read**, **Copy link**, **Open in**, **Assign to…**, **Move to group**, **Archive/Restore**, **Snooze/Wake session** |
| **Advanced** | **Icon & color**, **Fork session**, **Copy details**, **Send messages**, **Receive messages**, **Hide/Show in Involving me**, **Delete**                        |
| **Open in**  | **New tab**, **New window**, **Split right**, **Split below**, native editors, **Continue in terminal** (chat header)                                           |

Right-click a row, or focus it and press **Shift+F10** or **Menu**. Touch layouts
show **Pin**, **Archive**, and a menu button. Only root sessions and Home-linked
dashboard sessions can be pinned.

- **Assign to…** appears when more than one eligible person or agent exists. See
  [session ownership](/concepts/multi-user#assigning-an-owner).
- **Move to group** includes **New group**, **Remove from group**, and **Search
  groups**.
- **Fork session** creates a separate session from the last completed message and
  keeps local workspaces. **Fork from here** works the same way.
- **Copy details** offers the preview link, conversation Markdown, and session ID.
  Links still require Gateway authentication and session access.
- `/export` and `/export-session` download the full conversation as Markdown. They
  take no file path, and fail instead of downloading a partial file.
- **Session sharing** in the chat header manages teammate visibility and public
  access.

### Share a session publicly

1. Open the saved session and select **Session sharing** in the chat header.
2. Under **Link sharing**, enable **Anyone with the link**, review **Make this
   session public?**, then select **Make public**.
3. Select **Copy public link**, or scan the QR code. The **Public** badge stays in
   the chat header while the session is public.
4. Open the URL in a signed-out browser to check the read-only view and **Log in**
   button.
5. Select **Disable public access** to stop anonymous reads. Saved copies cannot be
   recalled.

Only the creator or a Gateway admin can enable public access, and only for saved,
non-incognito sessions. The public page shows conversation text, eligible images,
saved inline widgets, and tool-step summaries. Text is not secret-masked: review it
for credentials first. See
[Public session transcripts](/web/urls#public-session-transcripts).

### Session placement

A session on a worker shows **Runs on Cloud** in the chat header. Hover a cloud
session to see its provider, profile, operating system, machine class, vCPU, and
memory.

- **Move session…** (requires `operator.write`) moves the session to the Gateway,
  a paired device, or (with `operator.admin`) a cloud profile. Choosing a different
  machine class on the same profile resizes the session. The chip shows **Moving
  to…** during the move.
- **Stop cloud device…**, **Stop device worker…**, or **Stop worker…** reclaims the
  worker through `sessions.reclaim`.
- Messages sent while a worker is provisioning show **Received · setting up
  device** and start when it is ready.

### Session icons

Choose **Advanced → Icon & color** to set an emoji, a named icon (`braces`, `book`,
`monitor`, `bot`, `kanban`, `coins`), or **Custom icon…**. Custom SVGs must be
self-contained, at most 16 KiB decoded, and include
`xmlns="http://www.w3.org/2000/svg"` and a `viewBox`. Scripts, embedded documents,
and external references are rejected. The `sessions` agent tool can set the same
`icon` field; an empty value removes it.

## Session colors

In **Advanced → Icon & color**, pick one of eight colors to tint the row. Choose
**Default** to clear the color, or **Reset to default** to clear both icon and
color. The colors match Claude Code's `/color` names, so imported Claude Code
sessions keep their color.

## Direct session shortcuts

| Shortcut                                                                | Action                                            |
| ----------------------------------------------------------------------- | ------------------------------------------------- |
| **⌘N** / **Ctrl+N** (desktop apps)                                      | Open **New Session** with the composer focused.   |
| **⌘⇧O** / **Ctrl+Shift+O** (web browsers)                               | Open **New Session** with the composer focused.   |
| **⌘⇧A** / **Ctrl+Shift+A**                                              | **Archive** the current chat pane, with **Undo**. |
| **⌘B** / **Ctrl+B**                                                     | Toggle the sidebar.                               |
| **⌘K**, **⌘P**, **⌘Shift+P** / **Ctrl+K**, **Ctrl+P**, **Ctrl+Shift+P** | Open the command palette.                         |
| **⌘/** / **Ctrl+/**                                                     | Open or close keyboard-shortcuts help.            |

These shortcuts work from the composer. Mac **Ctrl+B** and **Ctrl+K** stay
available for text editing. If your browser handles a chord itself, use the
on-screen control. In the macOS app, **File → New Gateway Window…** has no
shortcut.

## Command palette

The command palette searches sessions, settings, plugins, and commands, and can
start a task without leaving the current page. A multiline prompt, or one of 60 or
more characters, switches it to compose mode.

- **Enter** opens or runs the selected result.
- **Shift+Enter** adds a line.
- **Command+Enter** (macOS) or **Ctrl+Enter** (Windows/Linux) starts a new session
  in the background. **New session** beside the input does the same.
- **@** mentions up to ten people. For roles with `sessions.others: "invited"`, a
  mention from the creator or an admin grants membership.
- Pasted images can start a session alone or with text.

Choose the workspace, machine, or **New worktree** beside **New session settings**.
Turn on **Remember settings** to keep palette choices separate from your defaults.
A failed submission keeps the prompt, mentions, images, and choices.

## New session page

The **+** in the **Sessions** toolbar opens a draft at `/new`; nothing is created
until you send the first message. **+** controls are links, so Command-click,
Ctrl-click, or middle-click opens a new tab. Each agent's **+** opens
`/new?agent=<id>`.

**Destination.** Connections with `operator.write` can choose **Local** (the Gateway
host), **Auto** (least-busy device), or a paired device from `environments.list`.
Administrators also see configured cloud profiles and **Connect a device**. A cloud
profile is selectable when it supports the selected runtime. OpenClaw needs a
current session host that supports sandbox exec, so Windows hosts and hosts that
need an update stay unavailable; Codex needs an authorized exec-server command.
Neither uses a worker slot. Unavailable destinations stay
visible with a reason and next step. For a cloud profile, hover to pick its
operating system and machine class.

**Hosted workspaces** lists provider-managed environments, including **OpenAI
(Agents API)** when configured. They do not mount local folders; use chat
attachments for files. Agents API requires an OpenAI API key, not a ChatGPT
subscription. See [Agents API setup](/plugins/agentsapi).

**Folder and worktree.** The folder defaults to the agent workspace. Write-scoped
connections can use any folder inside a configured agent workspace; other absolute
Gateway paths require `operator.admin`. The optional **Worktree** control uses
`worktrees.branches` for the base branch and an optional name (branch
`openclaw/<name>`). Leave **From** empty to fetch `origin` and use its default
branch; if that fails, the Gateway uses the source checkout's `HEAD`. A device or
cloud destination with a Gateway folder uses a managed worktree. A GitHub repository
with **Remote checkout** sends its URL and ref to the runner.

**Model, Effort, and Speed** are separate composer controls. Choose **Speed** in the
Effort menu. Search the model picker by name, ID, provider, or runtime.

**Draft and Incognito.** **Draft** keeps a new session private until you publish it.
**Incognito** creates a web-only thread that stays in memory for 24 hours or until
the Gateway restarts and skips the automatic memory flush. The model provider still
processes messages, and tools can still write files. On multi-user gateways, only
admin-scope connections can create or view incognito threads. Incognito does not
protect against the Gateway operator. If an app update needs a page reload while an
unsent Incognito draft exists, sending pauses; choose **Refresh**, then **Review
private draft** to copy the text or download staged files before you discard it.

**Execution permission.** An explicit choice is saved with the browser draft.
**Default** uses the agent's configured default. **Full access** requires admin.

**Browse folders** lists Gateway folders through `fs.listDir`. Write-scope browsing
stays inside the agent workspace; admins can browse any Gateway path.

### Start a native coding CLI

The **+** beside **Codex** or **Claude Code** opens a native CLI draft. Choose the
machine and folder, optionally enter a prompt, and press **Start in terminal**. The
CLI uses that machine's own account, model, and configuration.

Native starts require:

- `operator.admin`
- `gateway.cliAgents.enabled`
- an enabled catalog plugin and its installed CLI
- terminals enabled (`gateway.terminal.enabled: false` blocks native starts)

The **Where** picker lists the Gateway and connected nodes that can run a fresh
start. After installing a CLI, reconnect to the Gateway; after approving a node
capability, reconnect that node. Gateway-local Codex uses the catalog's primary
profile, normally `CODEX_HOME` or `~/.codex`. On a node, enter an existing absolute
directory. Native starts do not support cloud or **Auto** placement, attachments,
model controls, or Incognito. Errors never fall back to another host or a Chat.

### OpenClaw Chat workspace startup

After you send, the message shows **Starting** while the Gateway creates the
session, then the chat opens. If creation is rejected, your prompt and attachments
stay available. If navigation fails, choose **Open session**.

Press **⌘Enter** on Mac or **Ctrl+Enter** on Windows/Linux to start in the
background. With the **Cmd/Ctrl+Enter** send shortcut selected, add **Shift**.
**Draft** sessions and native CLI starts always open the new session.

If the model catalog is still loading after 20 seconds, the session is not created;
retry shortly.

For worktree, device, and cloud sessions, the chat shows provisioning, workspace
preparation, and first-message delivery. Setup failures stay in the session; fix
the problem and send again, or choose **Retry**. Remote starts dispatch by
`deviceId`, `autoDevice: true`, or `profileId` and then send the first message
without duplicates. Explicit and automatic device dispatch require
`operator.write`; cloud profile dispatch requires `operator.admin`.

If the first send is rejected, the message shows **Not sent** with **Retry**.
Reconnects show **Reconnecting** and resend automatically. If a reload is blocked by
unsaved starts, choose **Discard unsaved starts and reload**.

Unsent text and attachments are recoverable only in the same browser profile and
Gateway credential scope. The browser keeps the 20 most recently edited drafts per
credential scope for up to seven days, with at most 25 MiB of attachments per draft.
Incognito drafts are never saved; reloading or closing the tab discards them. An
expired Incognito link offers **New Incognito session**.

<a id="register-an-existing-repository" />

**Projects.** The picker lists agent workspaces and repositories registered with
`projects.register`. Checkout paths and origin URLs require `operator.write`.
Connections without `operator.write` see public GitHub projects and projects their
role grants; a project reached only through a
[role grant](/gateway/operator-scopes#project-grants) always opens in a new
Worktree. If a checkout moved, re-register it.

<a id="projects-tab" />

**Projects tab.** The Sessions page **Projects** tab lists visible projects with
their type, checkout location, and shared roles. Admins use **Register project** to
**Browse folders on this computer** or **Clone from GitHub**, and can rename or
remove projects. The Gateway refuses to delete a clone while a session or worktree
uses it. **Shared with roles** toggles the project ID in each role's
[`projects` grant](/gateway/operator-scopes#project-grants) in
`gateway.roles.definitions`. Admin roles, roles with `operator.write`, and roles
with `projects: "*"` always have access.

Register a checkout from the [Gateway CLI](/cli/gateway/query#gateway-call-%3Cmethod%3E).
Registration requires `operator.admin`; listing requires `operator.read`.

```bash
openclaw gateway call projects.register \
  --params '{"path":"/srv/projects/example","name":"example"}' --json
openclaw gateway call projects.list --json
```

Use an absolute path on the Gateway host. The Gateway service account must be able
to read the checkout, and `HEAD` must resolve to a commit. `name` defaults to the
directory name. Registering the same repository again returns the existing project.
Rename with `projects.rename`, which keeps the project ID:

```bash
openclaw gateway call projects.rename \
  --params '{"projectId":"example","name":"Example"}' --json
```

With `operator.write`, `projects.list` accepts `{"includeObserved":true}` to include
checkouts discovered from visible sessions and managed worktrees.

**Projects from GitHub.** Search the picker or paste a GitHub HTTPS or
`git@github.com` URL. Remote destinations fetch the repository on the runner;
Gateway execution clones it into the Gateway-managed projects area. Search requires
`operator.read`, cloning requires `operator.write`, and deleting a clone requires
`operator.admin`.

| Setting                                  | Purpose                                                                                      |
| ---------------------------------------- | -------------------------------------------------------------------------------------------- |
| `gateway.controlUi.github.token`         | SecretRef for picker search of affiliated and private repositories.                          |
| `gateway.controlUi.github.host`          | Enterprise host for that credential. Default `github.com`.                                   |
| `gateway.projects.nativeGitHubSearch`    | `true` uses the host's native GitHub identity for search.                                    |
| `gateway.github.host`                    | GitHub Enterprise host.                                                                      |
| `gateway.github.apiBaseUrl`              | Enterprise API base, such as `https://HOSTNAME/api/v3`. GraphQL requests use `/api/graphql`. |
| `gateway.projects.defaultRepository.url` | Repository preselected on New Session when the user has no saved choice.                     |
| `gateway.projects.defaultRepository.ref` | Optional ref for that repository.                                                            |
| `cloudWorkers.projectProfiles`           | Maps a repository to a worker profile.                                                       |

Public search and cloning work anonymously. Private remote checkout uses the shared
`tools.github` identity. Without a SecretRef, `GH_TOKEN` then `GITHUB_TOKEN` apply
to `github.com` only. `GH_ENTERPRISE_TOKEN` or `GITHUB_ENTERPRISE_TOKEN` requires
`GH_HOST` to match the Enterprise host. Search results are cached for 60 seconds.
SecretRef ownership is not an OS-user security boundary.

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

For agent GitHub CLI identity and Git author setup, see
[`tools.github`](/gateway/config-tools#tools-github).

### GitHub read freshness

GitHub hover previews, repository search, and account facts reuse the last result
while a background request refreshes it. RPC responses mark that result with
`stale: true`. Cold reads and explicit preview refreshes wait for GitHub.
