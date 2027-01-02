---
doc-schema-version: 1
summary: "Ask OpenClaw, the Home dock, the operator terminal, and the browser panel"
read_when:
  - Opening a terminal or browser beside a conversation
  - Using Ask OpenClaw for setup and repair
  - Using the Home dock
title: "Panels and docks"
sidebarTitle: "Panels and docks"
---

On phones, **Home** and **Ask OpenClaw** stay closed when you load or reload a
page. If you open either panel, it stays open through a brief reconnect.

On iPad, **Home**, **Ask OpenClaw**, and plugin conversations open over the
current page, even in landscape or Split View. Tap **X** to return to your draft
and any open files. If you saved a split chat layout, only the active chat appears.
Saved desktop docks stay closed on iPad. **Add to Home agent** opens the full
Home chat with your quote. Use **Back** to return from that page.

## Chat side panel

Open tools from the panel's **+** menu: **Terminal**, **Browser**, **Files**,
**Review**, **Side chat**, and, when available, **Desktop** and **Discussion**. The
panel docks right or bottom and can expand over the chat. Drag tabs to reorder
them. Each session remembers its own layout in this browser. For shortcuts, see
[Side panel keyboard shortcuts](/web/control-ui/settings#side-panel-keyboard-shortcuts).

On iPad, **Panels** opens a drawer below the chat in either orientation.
On phones, use the **Panels** button. The selected tool fills the conversation area.

- **Details** shows task progress, pull requests, and automations. On desktop,
  **Pull requests** shows up to five entries. With nine linked requests, select
  **Show 4 more** to see all nine or **Show less** to return to five.
  **Pause all** pauses future runs of every automation you can manage in this session.
  **Resume** restarts only the ones you paused together, until you reload the page.
- In **Review**, choose **Sync locally** to copy a command that mirrors the
  session's committed changes in a local checkout.
- **Desktop** opens by itself when a desktop is assigned to the session. Closing
  the tab or minimizing the panel stops this for that session; the **+** menu still
  opens it. A hidden Desktop tab disconnects after 30 seconds and reconnects when
  you return. **Disconnect** keeps it disconnected until you choose **Reconnect**.

## OpenClaw system care

Open **Settings → Ask OpenClaw** for setup and repair, or choose **Ask OpenClaw**
from the command palette. Both show one conversation for the whole Gateway. You can
close the UI while a reply is running and read it later.

If no provider is configured, choose **Connect an AI provider**. If the conversation
shows a runtime error, choose **Retry**; your draft stays.

Ask OpenClaw knows which Control UI page you are viewing, so you can ask "configure
this channel" or "why is this page empty?". It does not use your agent's persona
files.

| Say                       | Result                                                                                                                                                                                                  |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `configure gateway`       | Choose the port, bind address, token or password auth, and Tailscale exposure. This changes config only, and only for a local Gateway.                                                                  |
| `restart gateway`         | Apply saved Gateway settings. This may disconnect the chat or require a new sign-in.                                                                                                                    |
| `import memory`           | Copy detected local memory into the default agent's workspace. It does not import credentials or skills. For more options, use [Import agent memory](/web/control-ui/settings#import-assistant-memory). |
| `config get gateway.port` | Run an exact command. The Gateway asks for confirmation before it applies changes.                                                                                                                      |

It also guides you through channel, workspace skill, and web-search setup. Secret
steps mask your input. For remote mode, use `openclaw onboard` or
`openclaw configure`. See [`openclaw setup`](/cli/openclaw) for all operations and
approval rules.

With a [required worker](/gateway/cloud-workers/native-inference), use Settings or an
exact command to inspect or change the Gateway.

If the Gateway reports a problem, such as a disconnected channel, the page can show a
suggestion. Click it to ask OpenClaw for a diagnosis, or dismiss it.

## Home dock

Select **Home** in the sidebar footer, or in the toolbar when the sidebar is
collapsed. The selected agent's main conversation opens in the dock.
Select the agent's name to open the full chat page.

In desktop chat windows wider than 640 pixels and narrower than 840 pixels, **Home**
opens full screen. To quote another chat, highlight text there and choose
**Add to Home agent**. Home opens with the quote attached to your draft.
Your other draft stays in the original chat.

- Drag the dock's left edge, or focus it and use the arrow keys, to resize it from
  360 to 480 pixels. On phones and iPads it opens as a full-width sheet.
- In split view, the dock hides while a pane shows the same conversation. It returns
  when that pane closes or shows something else.
- When a panel leaves too little room for the page, the sidebar collapses. It
  returns when there is space, unless you collapsed it yourself.
- With read-only access, the dock opens in view-only mode.
- Your draft and attachments follow the conversation between the page and dock.
- Pills above the queue and message box show running subagents, task progress,
  a goal, or pull requests. Select one to open it.

**Add context from another chat.** With the dock open, highlight text in the chat and
choose **Add to Home agent**. You can add a comment. Home sends the quote with your
next message.

**Current page.** Messages you send from the dock tell the agent which page or session
is open beside it, including the session's title, workspace, and open file. The
conversation doesn't show this. Commands that start with `/` or `!` don't include the
current page. Beside an incognito chat, the agent isn't told which chat it is.

## Plugin conversation docks

A plugin can open a conversation in the dock. It uses the same chat, drafts, and
permissions as Home. On desktop it can dock right or bottom. Opening it replaces
Home, Ask OpenClaw, or another conversation dock.

An attached reference shows its title below your sent message, or **Context attached**
if it has no title. Select it to open the original item if the plugin supports it.
Otherwise, the label expands to show the context captured when you sent the message.
In your agent's main conversation, only card and question references show a label.
The page you're viewing stays hidden. If a saved reference also identifies another chat,
**Context attached** keeps that chat's title private.

## Operator terminal

The operator terminal opens a shell on the Gateway host, in the active agent's
workspace. It is on by default and requires an `operator.admin` connection.

<Warning>
A Gateway-local terminal is an unconfined host shell that inherits the Gateway process environment. If the Gateway can read credentials or write configuration files, an operator with this shell can too. Direct file writes bypass Gateway API restrictions such as `OPENCLAW_CONFIG_READONLY`.
</Warning>

| Setting                                          | Default      | Effect                                                                                                                                                                 |
| ------------------------------------------------ | ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gateway.terminal.enabled`                       | `true`       | `false` closes every terminal and removes the agent's `terminal` tool. Applies without a restart. After you turn it back on, reload the page.                          |
| `gateway.terminal.shell`                         | Host default | Shell to start. See [Gateway configuration](/gateway/configuration-reference#gateway).                                                                                 |
| `gateway.terminal.detachedSessionTimeoutSeconds` | `300`        | How long a disconnected terminal keeps running. `0` ends it on disconnect.                                                                                             |
| `OPENCLAW_DISABLE_GATEWAY_LOCAL_TERMINALS=1`     | Unset        | Environment variable that blocks terminals on the Gateway host but allows them on connected nodes. Config cannot override it. Restart the Gateway after you change it. |

To restrict [Gateway-hosted automation](/automation/cron-jobs/managing-jobs#configuration),
use its separate control. Agents with `sandbox.mode: "all"` cannot have terminals;
changing an agent to that mode closes its terminals.

A Gateway running on Bun may need Node on its `PATH` for terminals. See
[Bun](/install/bun#known-limitations).

### Open and use a terminal

- Press **Ctrl + backtick**, or choose **Terminal** from the side panel's **+**
  menu. Choose it again for another shell. **Terminal sessions** lists open shells.
- `/terminal` opens a full page. See [terminal URLs](/web/urls#terminal-urls). The
  iOS and Android apps use the focused view at `/focus/terminal`.
- In the focused view on a touchscreen, tap **Paste** to insert text at the
  prompt. For remote access, open the Control UI over HTTPS so the browser can
  read the clipboard. Allow clipboard access if prompted.
  If the text contains unsafe terminal control characters, **Paste** sends
  nothing. Remove those characters and copy the text again. Tabs and line
  breaks are allowed.
  With bracketed paste enabled, Bash waits for **Return**. Otherwise, each
  pasted newline can run a command immediately, including a final newline.
  Use the up and down arrows to browse command history and the left and right
  arrows to move the cursor. Tap the prompt to type. You can use the arrows,
  **Paste**, and **Return** (↵) with the keyboard open or closed.
- Selecting text copies it.
- A terminal closes by itself when its shell exits with code 0. Other exits stay
  visible.

### Terminal lifetime

- A page reload, laptop sleep, or network drop does not end your terminal. The same
  browser tab reattaches with recent output, within the timeout above. Input pauses
  until it reconnects.
- A terminal opened from a chat's side panel belongs to that conversation. Closing
  its tab only detaches your browser. It ends when its shell exits, the agent closes
  it, the session is archived, an Incognito session is reset, or the Gateway stops.
- A Gateway restart ends every terminal.

### Agent access to terminals

Owner-authorized, unsandboxed agents can use the `terminal` tool to list, read,
resize, write to, or close terminals that you opened in the same chat. They cannot
open shells or reach other sessions' terminals.

| Session permission                                        | Agent input to the terminal              |
| --------------------------------------------------------- | ---------------------------------------- |
| **Full access** (`full`)                                  | Sent immediately                         |
| **Ask me** (`guarded`), **Auto-review** (`workspace`)     | Needs your approval for each exact input |
| **Read only** (`read-only`), or `tools.exec.mode: "deny"` | Not allowed                              |

### Upload files to a terminal

Drag files onto the terminal, paste an image, or use the paperclip button. OpenClaw
copies each file to the machine that runs the shell and inserts its quoted path at the
cursor. It never presses Enter.

- Each file can be up to 16 MiB. The staging directory holds up to 256 MiB and 64
  files. If it is full, move or remove staged files, or wait for cleanup.
- Staged files are deleted after 24 hours. Move or copy anything you need to keep.
- If one file fails, retry it, or choose **Insert uploaded paths** to use the files
  that finished.
- Supported shells are PowerShell, `cmd.exe`, `sh`, Bash, Dash, Ash, Ksh, Zsh, and
  Fish, including Git Bash. Other shells are refused. `cmd.exe` paths that contain
  `%` or `!` are refused. For a WSL terminal, run the Gateway inside WSL.

If staging stays locked after a crash, the error names a lock directory. It is under
the home directory of the Gateway or node account on Windows, and under that process's
temporary directory (`TMPDIR`, `TMP`, or `TEMP`) elsewhere. Stop every Gateway and node
host that uses the directory, remove only the named lock directory, and restart them.

### Open Codex and Claude Code sessions

Right-click a discovered session in the sidebar, or use its menu, to open it in the
viewer or in a terminal. To make a normal click open the terminal, set **Settings ›
Chat → Open Codex/Claude threads in** to **Terminal**. The default is the read-only
viewer.

The terminal runs the CLI's own resume command, such as `codex resume` or
`claude --resume`, on the machine that has the session. On a paired node, approve the
pairing upgrade when OpenClaw asks for it. If a node does not support terminals, only
the viewer is available. Older nodes can run a terminal but cannot receive uploaded
files.

### Terminal fonts

The terminal uses **JetBrains Mono** with **Symbols Nerd Font Mono**, both included. To
change it, enter a font family in **Settings → Appearance → Typography → Terminal
font**, or choose **Use default**. The font must be installed on the computer running
your browser. Programming ligatures are not supported.

## Browser panel

The **Browser** tab shows the browser that your agents control through the
[browser tool](/tools/browser-control). You can click, scroll, type, and navigate in it.
It needs an `operator.admin` connection and a Gateway that offers `browser.request`.

Open it from the panel's **+** menu, or ask your agent to "show the browser side panel".
Agents use the `screen` tool's `browser_show` and `browser_hide` actions. To save a
browser page as a dashboard, see
[Browser dashboard](/web/dashboards#share-a-browser-dashboard-with-your-agent).

- If the browser is stopped, choose **Start browser** or type an address.
- To paste, click the page's input field and press **⌘V** or **Ctrl+V**, or right-click
  and choose **Paste**. This needs a managed browser; Chrome MCP existing-session
  profiles do not support it.
- If a site asks for a passkey, the dialog appears on the browser host. Finish it
  there, or press **Escape** in the preview to dismiss it.
- Outside the macOS app, turn on **Settings → Infrastructure → Browser → Open links in
  Control UI browser** to open external links in this panel. It is off by default.

### Mac tabs

In the macOS app, external links open as native **Mac tabs** in the same panel. They do
not need `browser.request`. Press **⌘T** for a blank tab. Right-click a link for **Open
in Browser Panel**, **Open in Default Browser**, or **Copy Link**.

Mac tabs belong to the chat session that opened them. Login cookies are shared across
the window. Links in Settings open in your default browser.

### Download a file

Open **Browser actions** and choose **Download file**. Mac tabs show a Save
dialog. Agent tabs use their browser profile's session; browser nodes have a 10 MiB
limit per file.

Agent profiles with the default network policy, private-network restrictions, or
hostname rules refuse this download. Use **Open in your browser** instead.

### Send page context to the agent

- **Annotate (pencil)**: draw on the page, then choose **Send to chat**.
- **Inspect (pointer)**: hover to see an element's selector, name, role, and size, then
  click to add it.

Both add a card with a screenshot to your message and leave your draft text unchanged.
A message can hold up to four cards and 8,000 characters of annotation text. In agent
tabs, Inspect, wheel scrolling, and back/forward need `browser.evaluateEnabled` (on by
default).

Unsent attachments stay with their session after a reload or restart, within the
[draft limits](/web/control-ui/sessions-and-sidebar#new-session-page). If the browser
cannot store them, the page shows a warning.

## GitHub side panel

Click a GitHub issue, pull request, or commit link to read it beside the conversation.
The reader shows descriptions, comments, review comments, and file diffs. It is
read-only and supports public repositories.

- Links inside the reader open in their own tabs, up to ten. Use **+**, or **Link
  reader** in the side panel's **+** menu, to enter a URL.
- **Refresh** fetches the item again. Long discussions and large patches are marked as
  incomplete.
- Use **Open on GitHub** for private repositories, comments, and merges.
- Cmd/Ctrl-click and middle-click open links normally. Hold Ctrl or Cmd to hide hover
  previews.

The bundled [GitHub plugin](/plugins/github) provides the reader and hover previews. If
you disable it, GitHub links open as ordinary links.

## Related

- [Chat](/web/control-ui/chat)
- [Sessions and sidebar](/web/control-ui/sessions-and-sidebar)
- [Settings](/web/control-ui/settings)
- [Session dashboards](/web/dashboards)
