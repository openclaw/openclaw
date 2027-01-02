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

In a mobile browser, swipe right from the left half of the screen or tap **Expand
sidebar** to open the sidebar. Tap outside it to close it.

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

Hover an icon for its name. Press **⌘B** on Mac or **Ctrl+B** on Windows/Linux to
hide or show the list.

**Users.** Right-click a person to pin them, view their activity, or copy their
activity link. Their card shows their device and how they connect: **Web**, **App**,
**Terminal**, or **Command line**.

**Search.** Open messages from excerpts. Messages from before clearing a chat open in **Review**.
Up to three archived chats appear, with archived message matches last.

**Account menu.** Switch gateways, open **Gateway settings**, choose **Set as
primary**, or open **Updates**. In the Mac app, Command-click a gateway to open it in
a new window. **Updates** shows an **Available** badge on the `stable` and `beta`
channels only.

**Home** shows an activity ring while Home or a child session runs, and a dot when
there is something unread.

**Rail shortcuts.** The defaults are **Automations**, **Customize**, and **Usage**.
Drag a page, dashboard, session, or person into the rail to add it, or use the pin
button in **Pages**. To move or unpin a shortcut, drag it or use its right-click menu
(touch and hold, or Shift+F10). A shortcut does not grant access.

**Pinned sessions.** **Pin session** keeps a row in the **Pinned** section at the top of
Sessions. Drag rows to reorder them. These pins are separate from rail shortcuts. Deleting a
session removes its pins and shortcuts for everyone.

### Session owner filter

In Sessions, the header title is the owner-filter chip: **My sessions**,
**Involving me**, **All owners**, or a person's name. **Involving me** includes
sessions you own, prompted, or were mentioned in. **Hide from Involving me**
removes a row until you are mentioned again; **Advanced → Show in Involving me**
reverses it. See [Multi-user mode](/concepts/multi-user#finding-sessions-by-owner).

- The filter covers the selected agent. Choose **Show all** to browse across agents.
- It also hides pinned sessions that do not match.
- You see only owners of sessions you can read.
- The default is **All owners**. Guests ([Visitor Access](/start/multiplayer#invite-guests))
  start with **Involving me**.
- A Gateway with one user has no filter.

Background processes that outlive a turn appear under **Details → Processes** and in
the **Processes** panel, not as sidebar activity.

### Personal navigation storage

With a signed-in profile and write access, your pins and shortcuts follow you across
devices. Otherwise they stay in the browser. Shared pins from older versions are not
copied to your profile, so pin those chats again after you upgrade. If the macOS app
shows pins as read-only, update the Gateway.

## Move an existing session

Right-click a session or open its chat-header actions. **Move to cloud…** appears
for a local session when you can use a configured cloud profile. **Move session…**
does the same for an active cloud or device session, including moving back to the
**Gateway**.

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
above the composer. You cannot send messages until the move succeeds.

## New session names

While you type, the [utility model](/gateway/config-agents/models) can suggest a title
in your language from up to 1,000 characters, without attachments. Incognito and
slash commands skip draft naming.

For [brief openings](/concepts/session#how-messages-are-routed), the sidebar shows
your message until the first reply helps name the chat. If naming fails, the next
message retries. Saved titles change only with **Rename**.

New worktree branches use the session title, or a two-word random name. Names you enter
yourself are kept.

## New-session preferences and recents

New session remembers each agent's latest folder, worktree, model, thinking, and
fast-mode choices, in your profile if you have one. The picker also shows up to five
recent places.

In **Project → Browse**, Enter opens the typed path, Up/Down highlight a folder, Tab
completes a name, and Escape returns to **Browse**.

If a remote project fails to clone, correct the problem and send a new message to retry.
If you see a **Diagnostic ID**, give it to the Gateway operator to find the
`projects/clone` log entry.

You can keep typing and queue follow-ups while a new chat starts. Keep the tab open
until the session appears. Messages are not resent after a cancel or restart; copy a
stopped message into the composer to try again. See
[Offline and reconnect](/web/control-ui/offline-and-reconnect).

### Work in a folder on a paired device

Select the device, then choose **Existing folder on** _device_ in the workspace picker.
Browse to the folder or enter its absolute path, then select **Use this folder**. Only
admins can browse device folders, and **Auto** does not offer this option. Files stay on
the device. See
[session hosting](/nodes/session-hosting#work-in-an-existing-device-folder).

## Systems workspace

Open **Pages → Systems**, or `/systems`, to inspect this computer, cloud devices,
and paired devices. **Filter & sort devices** sorts and filters by online state.

The **Command center** shows totals across online machines. Choose **15m**, **1h**, or
**6h** to change the chart range. A machine page shows hardware facts and charts for
load, memory, free disk, and network. History covers six hours and is lost when the
Gateway restarts. Unavailable measurements show "—".

Choose **View screen** on a desktop-capable machine to open the Desktop viewer, and
**Hide screen** to close it. Backup health is in **Settings → Agent Defaults → Session**; see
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

- **Last updated** follows conversation activity. Renaming, pinning, or archiving does
  not move a row.
- **Owners** appears when there are several owners.
- **System sessions** shows internal GitHub publication records.
- The filter button shows a dot when **Status** is not Active.

**Zones.** With **Custom groups**, unassigned chats, including coding chats,
appear in **Other**. Pins, custom groups, group conversations and CLI catalogs
stay separate. **Project** groups by checkout, **Person** by owner, and **None**
shows a flat list. **Home** opens the main session.

Saved **Coding** chats remain accessible offline after upgrading. Reconnect for more.

**Custom groups.** The **+** in a group header starts a session in that group. The group
menu offers **New session defaults** (working directory and Local or Worktree),
**Rename group**, **New group**, and **Delete group**. Deleting a group moves its
sessions to Other. A Worktree needs a repository with at least one commit.

**Nested sessions.** Drag a chat onto another chat of the same agent to nest it. To undo
this, drag it onto **Move to top level** or choose that menu action. The chat itself
does not change.

To let another chat of the same agent supervise a chat, open its menu and choose **Hand over
to another chat…**. Its questions and approvals then also appear in the supervisor chat, and
work the supervisor sends with `sessions_send` reports back there. Work you start in the
handed-over chat yourself sends no result to the supervisor. Handing over removes the chat from its
group. Choose **Take back** to make it independent again.

Subagent runs are not rows: open **Subagents** on the parent, or use
[the subagent commands](/tools/subagents/slash-command).

**Row indicators.**

| Indicator     | Meaning                                                                    |
| ------------- | -------------------------------------------------------------------------- |
| Unread dot    | New visible content since you last read it, once the agent has finished.   |
| Activity ring | A run is starting or executing. Shows **Queued** while waiting for a slot. |
| Pencil badge  | Unsent composer text.                                                      |
| Amber icon    | Agent requested attention.                                                 |
| Globe badge   | Cloud-worker lifecycle state.                                              |
| Archive glyph | Archived row (dimmed).                                                     |

Hover the attention icon to see the pending question or approval. Hover a session to see
its project, branch, and pull requests with CI status. Attached automations are listed in
the conversation's [**Details**](/web/control-ui/chat#session-details).

**Multi-select.** Alt/Option-click toggles rows, and Shift-click extends the
selection. The menu then offers **Mark N as unread/read**, **Move N to group**,
**Archive N**, and **Delete N**. Press Escape to clear.

**More sessions.** The sidebar loads at most 300 sessions. **Show more** reveals loaded
rows in a group; **Load more sessions** fetches older ones.

**Show all.** Choose **Show all** in the agent switcher to group sessions by agent.
Sessions shared by several agents are under **Multi-agent**. The menu then starts with
**Create new agent**. Choose **Pin** in an agent's menu to keep it at the top in this
browser.

### Archive, snooze, and read state

**Archive** hides the row and offers **Undo** while the notification is open. If the
session has nested sessions, choose **Archive all (N)** or **Archive only this
session**.

**Snooze** hides a session from **Active** until its wake time, a new message, or a
completed run. It does not stop runs or automations. Presets are **In 1 hour**, **In
3 hours**, **This evening** (18:00 local), **Tomorrow** (09:00 local), and **Next
week** (Monday 09:00 local). Choose **Wake session** to wake it early. You cannot snooze
the main session.

**Mark as unread** keeps a session unread until you reopen it or choose **Mark as
read**.

**Delete** removes the session and stops its cloud worker. If it fails, the session
reappears with an error.

**Rename** sets a custom name. Clear it to restore the generated title.

On the **Sessions** page, expand a row to open **Session details** and its subagents.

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
- **Fork session** creates a separate session from the last completed message and
  keeps local workspaces.
- **Copy details** offers the preview link, conversation Markdown, and session ID.
  Recipients need access to the session.
- `/export` and `/export-session` download the full conversation as Markdown.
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
non-incognito sessions. Text is not masked for secrets: review it for credentials first.
See
[Public session transcripts](/web/urls#public-session-transcripts).

### Session placement

A session on a worker shows **Runs on Cloud** in the chat header. Hover a cloud session
to see its machine details.

- **Move session…** (requires `operator.write`) moves the session to the Gateway,
  a paired device, or (with `operator.admin`) a cloud profile. Choosing a different
  machine class on the same profile resizes the session.
- **Stop cloud device…**, **Stop device worker…**, or **Stop worker…** releases the
  worker.
- Messages sent while a worker is provisioning show **Received · setting up
  device** and start when it is ready.

### Session icons

Choose **Advanced → Icon & color** to set an emoji, a named icon (`braces`, `book`,
`monitor`, `bot`, `kanban`, `coins`), or **Custom icon…**. Custom SVGs must be
self-contained, at most 16 KiB decoded, and include
`xmlns="http://www.w3.org/2000/svg"` and a `viewBox`. Scripts, embedded documents,
and external references are rejected. Agents can set the icon too.

## Session colors

In **Advanced → Icon & color**, pick one of eight colors to tint the row. Choose
**Default** to clear the color, or **Reset to default** to clear both icon and
color.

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
available for text editing.

## Command palette

The command palette searches sessions, settings, plugins, and commands, and can
start a task without leaving the current page.

- **Enter** opens or runs the selected result.
- **Shift+Enter** adds a line.
- **Command+Enter** (macOS) or **Ctrl+Enter** (Windows/Linux) starts a new session
  in the background. **New session** beside the input does the same.
- **@** mentions up to ten people. For roles with `sessions.others: "invited"`, a
  mention from the creator or an admin grants membership.
- Pasted images can start a session alone or with text.

Choose the workspace, machine, or **New worktree** beside **New session settings**.
Turn on **Remember settings** to keep palette choices separate from your defaults.

## New session page

The **+** in the **Sessions** toolbar opens a draft at `/new`; nothing is created
until you send the first message.

**Destination.** With `operator.write`, choose **Local** (the Gateway host), **Auto**
(least-busy device), or a paired device. Administrators also see cloud profiles and
**Connect a device**. Unavailable destinations show a reason and a next step. For a
cloud profile, hover to pick its operating system and machine class.

- OpenClaw needs a session host that supports sandbox exec. Windows hosts do not.
- Codex needs an authorized exec-server command.

**Hosted workspaces** lists provider-managed environments, including **OpenAI
(Agents API)** when configured. They do not mount local folders; use chat
attachments for files. Agents API requires an OpenAI API key, not a ChatGPT
subscription. See [Agents API setup](/plugins/agentsapi).

**Folder and worktree.** The folder defaults to the agent workspace. With
`operator.write`, you can use any folder inside a configured agent workspace. Other
Gateway folders require `operator.admin`. Turn on **Worktree** to work on a separate
branch, `openclaw/<name>`. Leave **From** empty to start from the default branch of
`origin`. If the fetch fails, OpenClaw uses the last fetched copy and warns you. Without
an `origin`, it starts from the checkout's current commit. Device and cloud sessions that use a Gateway folder always use a worktree.

**Model, Effort, and Speed** are separate composer controls. Choose **Speed** in the
Effort menu. Search the model picker by name, ID, provider, or runtime.

**Draft** hides a new session from other people's lists until you publish it; admins can see it. [Draft visibility](/concepts/multi-user#drafts) is not a security boundary: people allowed unsandboxed commands can still read drafts. A role's [required sandbox](/gateway/operator-scopes#sandbox-requirement) blocks this for covered session commands; [exclusions apply](/gateway/operator-scopes#sandbox-exclusions).

**Incognito** creates a web-only thread that lasts 24 hours or until the Gateway
restarts. The model provider still processes messages, tools can still write files, and
the Gateway operator can still see it. On multi-user gateways, only admins can use
Incognito. If the page needs a reload while you have an unsent Incognito draft, choose
**Refresh**, then **Review private draft** to copy it first.

**Execution permission.** **Default** uses the agent's configured default. **Full
access** requires admin.

### Start a native coding CLI

The **+** beside **Codex** or **Claude Code** opens a native CLI draft. Choose the
machine and folder, optionally enter a prompt, and press **Start in terminal**. The
CLI uses that machine's own account, model, and configuration.

Native starts require:

- `operator.admin`
- `gateway.cliAgents.enabled`
- an enabled catalog plugin and its installed CLI
- terminals enabled (`gateway.terminal.enabled: false` blocks native starts)

After you install a CLI, reconnect to the Gateway. After you approve a node capability,
reconnect that node. On the Gateway, Codex normally uses `CODEX_HOME` or `~/.codex`. On a
node, enter an existing absolute folder. Native starts do not support cloud or **Auto**
placement, attachments, model controls, or Incognito.

### OpenClaw Chat workspace startup

After you send, the message shows **Starting**, then the chat opens. If the session
cannot be created, your prompt and attachments stay available.

Press **⌘Enter** on Mac or **Ctrl+Enter** on Windows/Linux to start in the background.
With the **Cmd/Ctrl+Enter** send shortcut selected, add **Shift**.

Worktree, device, and cloud sessions show their setup progress. If setup fails or a
message shows **Not sent**, fix the problem and choose **Retry**. **Discard** deletes
only the unsent local copy. If unsaved starts block a reload, choose **Discard unsaved
starts and reload**.

Unsent drafts stay in the same browser profile. The browser keeps the 20 most recent
drafts for up to seven days, with at most 25 MiB of attachments per draft. Incognito
drafts are never saved.

<a id="register-an-existing-repository" />

**Projects.** The picker lists agent workspaces and registered repositories. Without
`operator.write`, you see public GitHub projects and projects that your role grants,
and checkout paths and origin URLs are hidden.
Projects from a [role grant](/gateway/operator-scopes#project-grants) always open in a
new Worktree.

<a id="projects-tab" />

**Projects tab.** The Sessions page **Projects** tab lists the projects you can see.
Admins use **Register project** to **Browse folders on this computer** or **Clone from
GitHub**, and can rename or remove projects. You cannot delete a clone while a session
or worktree uses it. **Shared with roles** sets each role's
[`projects` grant](/gateway/operator-scopes#project-grants).

Register a checkout from the [Gateway CLI](/cli/gateway/query#gateway-call-%3Cmethod%3E).
Registration requires `operator.admin`; listing requires `operator.read`.

```bash
openclaw gateway call projects.register \
  --params '{"path":"/srv/projects/example","name":"example"}' --json
openclaw gateway call projects.list --json
```

Use an absolute path on the Gateway host. The Gateway service account must be able
to read the checkout, and `HEAD` must resolve to a commit. `name` defaults to the
directory name. If a checkout moved, register it again.
Rename with `projects.rename`, which keeps the project ID:

```bash
openclaw gateway call projects.rename \
  --params '{"projectId":"example","name":"Example"}' --json
```

With `operator.write`, `projects.list` accepts `{"includeObserved":true}` to include
checkouts discovered from visible sessions and managed worktrees.

**Projects from GitHub.** Search the picker or paste a GitHub HTTPS or
`git@github.com` URL. Search requires `operator.read`, cloning requires `operator.write`, and deleting a clone requires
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
`GH_HOST` to match the Enterprise host. A SecretRef does not isolate the token from other
processes that run as the same OS user.

```json5
{
  gateway: {
    github: { host: "ghe.example.test", apiBaseUrl: "https://ghe.example.test/api/v3" },
    controlUi: {
      github: {
        host: "ghe.example.test",
        token: { source: "store", provider: "default", id: "GHE_SERVICE_TOKEN" },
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

## Related

- [Chat](/web/control-ui/chat)
- [Panels and docks](/web/control-ui/panels)
- [Multi-user mode](/concepts/multi-user)
- [Control UI URLs](/web/urls)
