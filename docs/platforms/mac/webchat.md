---
summary: "Choose the Web or experimental Native Mac experience and use Gateway chat windows"
read_when:
  - Choosing the Web or Native Mac experience
  - Debugging mac WebChat view or loopback port
  - Choosing colors for native chat sessions
title: "WebChat (macOS)"
---

The macOS app uses the **Web** experience by default: the Gateway's
[Control UI](/web/control-ui) in an app window. To use the native window and
sessions sidebar, open **Dashboard → Settings → This Mac → App** and enable
**Native experience (Experimental)**. Turn it off to return to Web.

The choice applies to **Open Dashboard**, **New Gateway Window…**, Gateway menus,
full chat opens, and dashboard launch links. Switching hides the other
experience's windows and keeps their drafts. **Settings…** (Cmd-,) always opens
web Dashboard settings. **Connection…** and **About OpenClaw** open the native
Connection window, so you can repair connectivity without a working Dashboard.

Saved web drafts stay with the same Gateway address and account. They are not
copied to another Gateway, account, or SSH tunnel address.

If the Dashboard cannot load, use **Reload** (Shift-Cmd-R) or **Connection Settings…** on
the recovery page.

In the Web experience, the Dock badge counts unread sessions loaded in the main
Dashboard sidebar. A pinned session counts once, even when it also appears in a
group. Other Gateway windows do not add to the count. The badge clears when
there are no unread sessions, the main window closes, or its Gateway disconnects.

Native chat opens the selected agent's primary session. Quick Chat is native in either
experience.

## Conversation in the native window

The native window shows the Gateway's chat pane next to a native sidebar, Cmd-K palette,
and menus. **New Thread** (Cmd-N) starts a session.

If the Gateway's UI is too old, times out, or fails to load, the window uses a built-in
native chat view instead. To use that view yourself, enable **Use native conversation
view** in the developer **Debug** tab and open a new chat window. The composer and
attachment details below apply to that view and to Quick Chat.

### Sidebar

- **Agents and threads**: agents appear above the searchable thread list with
  their emoji, avatar, or initial. Select an agent to open its primary
  conversation. Child sessions nest under their parent. **Load more** reaches
  older threads; typing filters loaded rows, then searches the Gateway.
- **Context menu**: session info, rename, pin, fork, read/unread, snooze/wake,
  archive/restore, icon, **Color**, group moves, owner assignment, delete,
  **Copy** (session link, preview link, Markdown transcript, session ID), and
  **Open in → New window**. Right-click a custom group header to rename, create,
  or delete groups, or choose **Group defaults…** to set the folder and optional
  **Separate working copy** for new sessions.
- **New Thread options**: choose the agent and **Separate working copy** to
  create a managed Git worktree from an optional base branch or commit.
- **Batch actions**: Cmd-click or Shift-click root threads, then use **Actions**
  to mark read or unread, move groups (including **Move to group → New group…**),
  archive, restore, or delete. Choose **Done** to leave. Failed rows can be
  retried.
- **Drag and drop**: drag a root thread to **Pages** to pin it, onto a group to
  move it, or to the list background to unpin it. Drag group headers to reorder.
  These need write access; pin ordering needs administrator access.
- **Detail cards**: hover or focus a row to see age, people, channel, workspace,
  pull request status, progress, and last message.
- **Undo archive**: when the Gateway supports it, archive offers **Undo** for six
  seconds. If the working copy is already gone, **Restore** recreates it from the
  retained snapshot. Otherwise use **Threads… → Archived**.

### Snooze

Choose **Snooze** on a root thread: **In 1 hour**, **In 3 hours**, **This
evening** (18:00), **Tomorrow** (09:00), or **Next week** (Monday 09:00), all
local time. The thread wakes at its deadline, when you send a message, or when an
agent run completes. Use **Wake session** to wake it early. Snooze never stops
runs, blocks messages, or disables automations. Archived, child, and protected
main threads cannot be snoozed.

<a id="thread-view-options" />

### View options

Open **View options** beside the **Threads** heading.

| Option                   | Values                                               | Default        |
| ------------------------ | ---------------------------------------------------- | -------------- |
| Status                   | **Active**, **Snoozed**, **Archived**, **All**       | Active         |
| Owners                   | Search owners, yourself, or **Involving me**         | All            |
| Group by                 | **Category**, **Project**, **Person**, **None**      | Category       |
| Hide empty groups        | **When filtering**, **Always**, **Never**            | When filtering |
| Sort                     | **Created**, **Last updated**, **People**            | Created        |
| Show message preview     | On or off                                            | Off            |
| Show automation sessions | On or off (cron conversations)                       | Off            |
| Show system sessions     | On or off (includes unnamed heartbeat conversations) | Off            |

**Reset** restores the defaults. Choices are saved per app profile. **All
agents** shows an expandable roster in configured agent order; **Selected agent**
returns to one agent's threads.

### Session catalogs

Plugins can add session catalogs to the sidebar for a selected agent. **Open in
OpenClaw** opens a session; sending its first message adopts it. Right-click a
catalog heading to group by **Project**, **Person**, or **None**, filter by
owner, or **Hide from sidebar**. Restore it under **View options → Session
catalogs**. **Session sources…** opens Dashboard Appearance settings. Catalogs
refresh every two minutes while visible.

### Online, approvals, and identity

The **Online** section lists people, their activity, and open and running
session counts. Hover a person for details; **View Activity** opens their
Dashboard Activity page.

Rows show a question or approval button for their oldest pending request. Click
it to read the preview without switching conversations. Previewing does not
approve anything. Approval cards apply only to the Gateway that requested them.

The identity card at the bottom shows the current Gateway and **Primary** when
applicable. Click it for the Gateway list, **Manage Gateways…**, **Open
Dashboard**, **Settings…**, **Usage**, and **About OpenClaw**. **Retry now**
appears while disconnected.

### Toolbar and composer

- **Toolbar**: title, agent, working/queued/attention state, Find, and a session
  menu. **Threads…** (Shift-Cmd-S) opens the Active/Archived manager. Menu
  checkmarks show or hide reasoning and tool activity (both on by default).
- **Composer**: Return sends; Shift-Return inserts a newline. The **+** menu has
  attachments, branches, and tool-call verbosity. The model menu groups models
  by provider and includes **Model sign-in**; a credential failure shows
  **Model sign-in** and **Retry** beside the composer. **Effort** holds thinking
  and Fast settings. The context ring shows usage and cost and offers **Compact
  Thread**. Typing `/` opens command autocomplete from `commands.list`.
- **Messages**: Copy, Reply, Listen (Gateway TTS with local fallback), and an
  actions menu. Listen is off while Talk Mode or a voice note recording is
  active. Tool activity uses compact cards. Finished reasoning and tool work
  fold into **Worked** sections. Truncated messages offer **Open Full Message**.
  Inspect subagents with `/subagents list`, `/subagents info <id|#>`, and
  `/subagents log <id|#>`.
- **Command Palette** (Cmd-K or **Navigate → Command Palette…**): agents,
  threads, New Thread, Threads…, Find in Conversation, and Export Transcript….
- **Find in Conversation** (Cmd-F): searches loaded user and assistant text.
  Cmd-G and Shift-Cmd-G move between matches. It does not fetch older history.
- **Voice**: start or stop Talk Mode from the composer. Right-click the Talk
  button to choose **System Default** or a microphone. A separate button records
  a voice note.

Completed answers show up to eight **Sources** cards for pages from web search or
fetch. Fenced `mermaid` blocks render as diagrams locally; invalid diagrams keep
their source, and failures offer **Retry diagram**. Message groups show a time
label and the originating model.

### Attachments

Choose **+ → Attach…**, drop files, or paste files from Finder. Supported types
include images, video, audio, PDFs, text and code, CSV, JSON, Markdown, ZIP, and
Office documents. The Gateway's advertised image and file limits apply, and the
file limit also caps the combined size of one message.

| Limit (Gateways that do not advertise limits) | Value                                    |
| --------------------------------------------- | ---------------------------------------- |
| Non-image files and combined attachments      | 19,464,192 bytes (25 MiB frame, decoded) |
| Processed images                              | 5 MB after resizing                      |
| Image source read                             | 64 MiB                                   |

Empty or unreadable files show **Could not attach**; oversized files show **Too
large to send**. Downloading inbound uploads from native history is not
supported yet.

### Session colors

Right-click a session in the sidebar or the menu-bar session submenu and choose
**Color**: red, blue, green, yellow, purple, orange, pink, or cyan. **Default**
clears it. The Gateway stores the color name.

## Multiple Gateway windows

Open **Connection… → Gateways** to add or remove Gateway profiles. Each profile
has a private-network `ws://` or secure `wss://` endpoint with browser sign-in or
an optional token or password, stored in the macOS Keychain. Hostnames default
to HTTPS. For Cloudflare Access, **Connect** opens your browser; see
[browser sign-in](/platforms/mac/remote#connect-with-your-browser).

- Secure token/password profiles pin their own certificate on first use and do
  not inherit `gateway.remote.tlsFingerprint` from the primary Gateway.
- Each browser-authenticated profile has isolated dashboard browser data. Use
  **Reconnect** to renew an expired session. If content prompts **Sign in to
  continue loading content**, choose **Sign in** in the Mac app; signing in to a
  normal browser tab does not help.
- Removing a profile closes its windows and deletes its saved credentials.

Choose **File → New Gateway Window…** to open a new independent window for a
Gateway. The **Gateways** menu lists the primary Gateway, **This Mac**, and saved
Gateways with Command-1 through Command-9. Hold Option (or press Option-Command
with the digit) to open another window. Cards show health, version, endpoint,
latency, and window count. The Dock menu lists **Open OpenClaw**, **Settings…**,
and every Gateway. In the Web experience, clicking the Dock icon or choosing
**Open OpenClaw** returns to the last focused Dashboard window when both it and
the main Dashboard window remain open. To open or focus a specific Gateway,
choose it from the Dock menu's Gateway list.

The app reopens the selected Gateway after restart. In the Web experience, the
sidebar identity menu lists the same Gateways; Command-click or Control-click
opens a separate window. **Set as primary…** makes a token-authenticated profile
the primary Gateway after confirmation. Password-only and browser sign-in
profiles cannot be primary.

The primary Gateway keeps Mac node capabilities and Talk Mode. Other Gateway windows only
control their Gateway.

## Quick Chat bar

Quick Chat is off on new installs. Updates keep your current settings.
In **Dashboard → Settings → This Mac → App**, turn on **Quick chat enabled**.
Press Option-Space (⌥Space) in any app or choose **Quick Chat** from the menu bar
to open a floating composer for the selected agent's main session.
To use different keys or clear the shortcut, choose **Change…** beside **Quick chat shortcut**.

- Return sends and shows the reply above the composer. Command-Return sends and
  opens the full chat window. Shift-Return adds a newline. Escape or clicking
  outside dismisses the bar.
- The history button picks one of the five most recent sessions or **New message
  to &lt;agent&gt;**.
- The microphone button dictates on this Mac. The first use offers a voice pack of
  about 35 MB for your language. Once it is downloaded, audio stays on the Mac and
  dictation works offline. Until then, or when your language has no pack, Apple Speech
  runs and also needs Speech Recognition access. To switch engines or remove a pack,
  open **Settings → Talk → Quick Chat dictation**.
- The model control changes the session's model. **Effort** sets thinking for
  messages sent from this Quick Chat; **Use session default** resets it.
- **+ → Capture a screenshot** offers **Capture Window…** or **Capture Area…**
  (needs Screen Recording access).
- **+ → Attach text from &lt;app&gt;** attaches the focused window's text, and
  **Paste to &lt;app&gt;** pastes a finished reply into the previous app. Both
  need Accessibility access.

## Launch and debugging

These commands need a source checkout and an app built with
`./scripts/package-mac-app.sh`.

- Open chat at launch: `dist/OpenClaw.app/Contents/MacOS/OpenClaw --chat`.
- Keep windows behind the active app: add `--no-activate` to `--chat` or `--dashboard`.
  Permission prompts, file dialogs, Keychain access, and external links wait until you
  relaunch without it.
- Logs: `./scripts/clawlog.sh` (subsystem `ai.openclaw`, category `WebChatSwiftUI`).

## Offline storage

Sessions and transcripts are cached per Gateway in
`~/Library/Application Support/OpenClaw/databases/gateway-cache.sqlite`. Pending commands
are in `client-state.sqlite` in the same folder.

## Related

- [WebChat](/web/webchat)
- [macOS app](/platforms/macos)
