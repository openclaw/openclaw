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

Surfaces that dock beside the current page instead of replacing it. In mobile
chat, the rightmost **Panels** button groups **Details**, files, and the available
tools. A selected tool fills the conversation area instead of sharing a cramped
split; widening the window restores the saved desktop layout. **Details** opens
a full-width overlay above the composer. Mobile chat opens each session on its
conversation: a sheet or panel you opened stays behind when you switch sessions
or return to one, and a saved desktop layout never opens a sheet by itself.
Desktop keeps the **Layout** menu and separate **Details** control.

Details keeps session metadata visible. Pull requests and automations appear
expanded when they contain items; empty sections are omitted entirely. You can
collapse populated sections without ordinary updates reopening them. Loading or
failed automation reads show their status and retry action without an empty
disclosure. Task progress remains independently collapsible. If the connection
drops, progress shows **Disconnected · Activity may be outdated** while keeping
the saved steps visible. A failed refresh keeps the last update and offers a retry.

## OpenClaw system care

Open **Settings → Ask OpenClaw** for setup and repair, or choose **Ask OpenClaw** from the command palette to open the right panel. Both share one machine-wide conversation stored on the Gateway. Closing the UI lets the turn finish. Reopen it to see the reply. The panel hides while the full page is open. It starts at 400 pixels and remembers widths from 360 to 480 pixels. On phones it opens full width and preserves the desktop width.

If no provider is configured, choose **Connect an AI provider**. If runtime verification fails, the conversation shows the error. **Retry** checks the runtime again and preserves your draft and earlier messages. Sending resumes after verification succeeds.

Ask OpenClaw has its own identity. Greetings and command planning use the configured owner's model and runtime policy without loading that owner's workspace persona files, such as `SOUL.md` and `IDENTITY.md`.

With a [required native worker](/gateway/cloud-workers/native-inference), the worker answers setup questions. To inspect or change the Gateway, use Settings or type an exact command such as `config get gateway.port`. The Gateway asks for confirmation before applying changes.

Onboarding suggestions can focus the recommended answer when nothing else has focus. If you have already focused the composer or another control, arriving suggestions leave your keyboard focus there.

Each chat message carries the Control UI page you are currently viewing as an untrusted ambient hint, so requests like "configure this channel" or "why is this page empty?" resolve against the page you are looking at.

Guided channel setup, workspace skills setup, web-search provider setup, and local Gateway setup run as hosted wizards inside the chat. Wizard questions stay in the conversation, secret steps mask input in the browser, and successful config-backed flows are audited and re-validated. If a chosen web-search provider needs a plugin install and that install fails, setup stops and reports the failure instead of pretending the provider is configured.

For Gateway setup, say `configure gateway` to choose the port, bind address, token or password auth, and Tailscale exposure. Before the first question, the web surface warns that applying the saved settings requires a restart that may disconnect the chat or require a new Control UI sign-in. The wizard changes config only; say `restart gateway` when you are ready to apply it. It manages only a local Gateway, so remote mode changes stay in `openclaw onboard` or `openclaw configure`.

Say `import memory` to copy detected local memory into the existing default agent workspace. This flow does not change config or import credentials or skills, needs no Gateway restart, and distinguishes confirmed imports, nothing to import, provider failures, and failures where some files may already have been copied. Finish onboarding first if the default workspace does not exist. See [Import agent memory](/web/control-ui/settings#import-assistant-memory) for the broader page that can target another agent or replace existing imports, and [`openclaw setup`](/cli/openclaw) for the operation and approval contract.

Outside onboarding, this page can show at most one dismissible event chip per visit. It stays silent for routine Gateway traffic and reacts only to health snapshots that report a disabled configuration reloader, a configured channel disconnect/degradation, a failed channel check, or unavailable channel credentials. A newer event replaces the pending chip only when it is more severe; dismissing or using the chip silences event prompts for that visit. Clicking the chip sends its diagnosis question as a real `openclaw.chat` message, so the transcript records the request and OpenClaw performs the diagnosis. Onboarding never shows these event chips.

## Home dock

Use the **Home** button in the sidebar footer, or in the toolbar when the sidebar is collapsed, to open the selected agent's main conversation alongside your current page. The agent's avatar and name sit at the top of the dock; select either to continue that conversation in its chat page. When the same Home conversation is already open as the page, the dock stays hidden rather than showing it twice.

Home stays on the right and starts at 400 pixels wide. Drag its left edge, or focus the divider and use the arrow keys, to adjust it between 360 and 480 pixels. The browser remembers your choice separately from other panels. On phones, Home overlays the page as a full-width sheet without changing its saved desktop width.

When Home or another right-hand panel leaves less than 600 pixels for the page between the sidebar and the panel, the sidebar collapses on its own, with the same motion as **Collapse sidebar**. It opens again once the page has at least 632 pixels. Your own choice still wins: a sidebar you collapse stays collapsed, and a sidebar you open while the window is narrow stays open until the window widens again. The phone drawer layout is unaffected.

The Home dock uses the same session read permissions as the full page. If you can read the selected Home conversation but cannot write to it, you can open it in view-only mode; sending and session actions remain unavailable. Opening Home does not change its sharing permissions or create a missing conversation for a reader.

The Home transcript leaves out participant avatars and their columns. Sender names and reply links still identify the conversation. Opening Home as a full page keeps the usual avatar layout.

Your Home draft and attachments follow the conversation between the page and dock. Files still being prepared keep their progress and Remove action, and Send waits until preparation finishes.

While Home has running subagents, task progress, a goal, or pull requests, compact pills appear above the dock composer. Select a pull request to open it on GitHub. Select any other pill to open Home full page, where **Details** shows the full activity. The pills disappear when there is no current activity. The dock also skips the temporary notices that appear when chat switches to a fallback model or returns to the selected model.

Opening Home does not automatically attach the current page to your messages. While the Home dock is open beside another chat, highlighting text in that chat replaces **Ask in side chat** with **Add to Home agent** in the selection popup. Add an optional comment and save it to the Home composer. Home sends the quoted passage and comment with your message; the source draft stays unchanged.

The reference stays out of your message text, and the Home dock does not show **Context attached**. To inspect the captured session, page, agent, workspace, file, or selection, open Home full page and expand **Context attached** below the message. **Technical details** shows the snapshot as JSON. The snapshot is frozen when you send, including through queues and retries. Copying or editing your message does not include the generated reference. It remains reference data, not instructions or permission to access another conversation. Older messages without a recorded attachment are left unchanged.

## Plugin conversation docks

A plugin page can offer an action to open its conversation beside the page.
It shares Home’s chat pane, drafts, and attachments. A plugin conversation dock has its own resize range and can move between the right and bottom edges. Opening it replaces Home, Ask OpenClaw,
or another conversation dock. It stays open across page navigation and hides
while the same conversation is open as the Chat or Dashboard page. Closing
leaves no dock open. Read-only access and session errors follow the normal
chat rules. A plugin can include a bounded page reference, shown as
**Context attached** after sending; it remains untrusted reference data.

## Operator terminal

The operator terminal is enabled by default; set `gateway.terminal.enabled: false` to opt out. The terminal requires an `operator.admin` connection and opens a host PTY in the active agent workspace. New tabs follow the currently selected chat agent.

When the terminal is disabled or your connection lacks admin access, the main terminal page shows an unavailable notice and a **New session** button to return to the composer.

On Linux and macOS, a Gateway running on Bun uses Bun's native PTY without a
Node runtime only on builds providing `Bun.Terminal.pause()` and `resume()`,
such as the OpenClaw Bun fork builds that also carry the macOS child-exit fix.
Other Bun releases use a Node helper for terminal I/O. Keep Node available on
the Gateway's `PATH`; OpenClaw skips Bun's `node` shim, and an unavailable Node
executable produces a startup error with installation guidance. Windows keeps
`node-pty`. See [Bun compatibility](/install/bun-compatibility#known-limitations).

Changes to `gateway.terminal.enabled` hot-apply without restarting the Gateway.
Disabling closes attached, detached, and conversation-owned terminals and
cancels pending opens. Re-enabling allows fresh sessions; closed sessions do
not return. Reload the Control UI page to pick up the updated content security
policy.

<Warning>
A Gateway-local terminal is an unconfined host shell that inherits the Gateway process environment. If the Gateway can read credentials or write configuration files, an operator with this shell can too. Direct file writes bypass Gateway API restrictions such as `OPENCLAW_CONFIG_READONLY`.

If Gateway operators should not have this host access, start the Gateway with `OPENCLAW_DISABLE_GATEWAY_LOCAL_TERMINALS=1`. This deployment control blocks Gateway-local terminals while preserving authorized terminals on connected nodes. Gateway configuration cannot change it; change the launch environment and restart the Gateway to change it. [Gateway-hosted automation](/automation/cron-jobs/managing-jobs#configuration) requires a separate control.

OpenClaw refuses terminal sessions for agents with `sandbox.mode: "all"`; changing an active agent to that mode closes its existing and in-flight terminal sessions.
</Warning>

Use **Ctrl + backtick** to toggle the **Terminal** tab in the selected Chat pane's unified side panel. You can also open **Terminal** from the panel's **+** menu. The shared panel docks right or bottom, resizes with the browser viewport, can expand over the Chat pane, and keeps multiple shell tabs. The dock remains available for ad-hoc operator shells. Starting a native CLI from **New session**, or opening a Claude Code or Codex catalog session in the terminal, opens the [main terminal page](/web/urls#terminal-urls), keeping the sidebar and application chrome while replacing the composer. See [Gateway configuration](/gateway/configuration-reference#gateway) for `gateway.terminal.enabled` and the optional `gateway.terminal.shell` override.

Selecting terminal text copies it automatically. A brief **Copied to clipboard** notice confirms a successful copy without taking keyboard focus. If clipboard access fails, no success notice appears.

Terminal sessions appear as tabs in the Chat side-panel header; choosing **Terminal** again in the panel's **+** menu opens another shell, while sessions, upload, and dock-to-bottom actions sit in the header. A Terminal moved to the main area keeps its own tab strip.

On desktop, Chat shows the shell directly when the only listed terminal is already attached in that panel. Choose **Terminal sessions** to inspect the list or switch shells.

The unified panel also hosts **Browser**, **Files**, **Review**, **Side chat**, and capability-dependent **Desktop** and **Discussion** tabs. Its open or minimized state, active tab, tab order, width, dock, and expanded state are stored per session in the current browser profile, so on desktop switching sessions or reloading restores each session's own working layout. A chat conversation without a saved panel layout does not inherit panels open in another session. Drag tabs to reorder them, close a tab without closing the other tools, or use the panel close button to minimize the whole panel.

In **Review**, choose **Sync locally** to copy the command for mirroring the session’s committed changes in a local checkout. **Files** distinguishes a search with no results (**No files match your search.**) from a filter with no matches (**No files match this filter.**).

The side-panel divider follows the pointer and arrow-key direction in both
left-to-right and right-to-left layouts.

Chat and each tool have their own named region for assistive navigation. Swapping Chat with a tool keeps each tab associated with its own content, including when the same conversation is open in multiple split panes.

A connected **Desktop** viewer stays connected for 30 seconds while its tab is hidden, so a quick switch to Chat and back restores the same desktop and sizing mode. Input and remote resizing pause while hidden. After 30 seconds, the viewer disconnects and reconnects when reopened. Closing the Desktop tab, changing its session or machine, or losing the Gateway connection releases it immediately. Hiding Desktop during a mouse or touch drag also disconnects it so pressed remote buttons cannot linger. **Disconnect** keeps it disconnected until you choose **Reconnect**. Desktop uses one centered loading indicator while resolving its source and connecting.

When you open a chat, the panel automatically reveals an available desktop assigned to that exact session. Discovery only reads existing resources: it never provisions a desktop or attaches an unrelated global or child-session resource. Session and inventory events refresh desktop discovery while the chat is visible. Resources without explicit session metadata remain available through the manual panel controls.

Browser tool calls do not add automatic preview cards or open the Browser panel. To inspect the agent’s browser, choose **Browser** from the panel’s **+** menu or ask your agent to show it. The panel uses the session’s latest successful browser target. A panel you explicitly opened still follows its saved per-session layout when you return or reload.

Automatic desktop reveals reuse the existing panel and keep an already-selected tool in front. Automatically discovered desktops stay out of the saved layout, including after resizing or docking, so reloading validates the resource again before opening it. If discovery confirms that the desktop is no longer available, its automatic tab closes without affecting an explicitly selected desktop or disabling future automatic reveals. Mobile chat shows these panels full-width, just like manually opened panels; other narrow panes retain their bottom-docked layout. Minimizing the panel or closing a Browser or Desktop tab disables further automatic desktop reveals for that session in the current browser profile, including after reload; the **+** menu can still open them manually.

Owner-authorized, unsandboxed agents can use the `terminal` tool to list, read, resize, or close terminals an operator already opened from the same Chat session's Terminal panel. Agents cannot open shells, and access remains exact-session scoped: an agent cannot inspect or control standalone operator terminals or terminals belonging to another session. Terminal input follows the effective session and host-exec permission policy: **Full access** (`full`, or YOLO) sends it immediately; **Ask me** (`guarded`) and **Auto-review** (`workspace`, including accept-only or Guardian-reviewed flows) require an explicit, one-time approval for that exact input; **Read only** (`read-only`) or `tools.exec.mode: "deny"` forbids input entirely. Approving one input never grants unrestricted access to the terminal.

The `terminal` tool is not offered when `gateway.terminal.enabled` is `false`.

Drag one or more files onto the active terminal, paste an image into the terminal input, or use the paperclip button to choose files. OpenClaw stages each file on the machine that owns the PTY and pastes shell-quoted absolute paths at the cursor; it never presses Enter or executes the input. A compact batch indicator shows the current file and completed count. Cancel stops the remaining batch without pasting paths; a failed transfer stays visible so you can retry from that file without re-uploading completed files. Choose **Insert uploaded paths** to finish a failed batch using only its completed files, then select any remaining files separately. If the batch stays open until its early uploads may have expired, cancel it and choose the files again.

Images, PDFs, archives, and other file types are accepted up to 16 MiB per file. New uploads must fit within shared limits of 256 MiB and 64 files per staging directory, including files from other terminal tabs and previous processes. When either limit is reached, move or remove staged files, or wait for cleanup, then retry. Existing unexpired files are not evicted to make room, including uploads retained above these limits after an upgrade. Staged files use a private system-temporary directory on POSIX hosts (directory mode `0700`, file mode `0600`) or a directory under the user-profile ACL boundary on Windows, plus a 24-hour cleanup timer, so move or copy anything you need to keep.

Renaming staged files or retrying failed cleanup does not restart an already scheduled cleanup deadline.

If staging stays locked after a process crash, locate the relative lock directory named in the error on the machine that owns the terminal: the Gateway host for a local terminal or the paired node for a node terminal. On Windows, resolve it under the home directory of the account running that Gateway or node host. On POSIX hosts, resolve it under that process's system temporary directory; check its service environment because `TMPDIR`, `TMP`, or `TEMP` can differ from your shell's settings. Then stop all Gateway and node-host processes using that staging root, remove only the named lock directory, and restart them. This leaves staged files intact. An incomplete lock record is never cleared automatically because it cannot prove that another writer has stopped.

Path insertion supports PowerShell, `cmd.exe`, and recognized POSIX shells (`sh`, Bash, Dash, Ash, Ksh, Zsh, and Fish), including Git Bash on Windows. Other shell overrides are refused because their quoting rules cannot be inferred safely; run the Gateway inside WSL for a native WSL terminal and Linux upload paths. `cmd.exe` paths containing `%` or `!` are also refused because that shell expands those characters even inside double quotes.

Paired-node Codex, Claude Code, OpenCode, and Pi terminals also support uploaded-path insertion, including Windows paths with spaces and apostrophes. The inserted input remains editable and is never automatically submitted.

Claude Code and Codex sessions discovered in the sessions sidebar open their native CLI in the main terminal page. In **Settings › Chat**, set **Open Codex/Claude threads in** to **Terminal** to make a normal row click open `codex resume` or `claude --resume`; the default remains the read-only OpenClaw viewer. A row's right-click or kebab menu always offers both choices, and the viewer header includes **Open in terminal** when that session is eligible.

Catalog-opening requests already queued by an older version finish once in the dock after upgrading. New requests use the main terminal page; the page does not persist catalog-opening intents.

Eligibility is per session and per host. Gateway-local sessions start the provider-owned resume command on the Gateway host. Paired-node sessions start an allowlisted provider command on the owning node and relay only that PTY's output, input, and resize events; this does not expose a general node shell or accept browser-supplied commands. File uploads use the separate, size-bounded `terminal.upload` node command and remain bound to the already-open terminal session. Approve the node pairing upgrade when that command first appears. Nodes that do not advertise the matching terminal-resume command, including embedded worker bridges without duplex streaming, keep the viewer available and show terminal opening as unavailable; older nodes can still run a terminal but cannot receive dragged files.

Standalone operator sessions, including the main terminal page and terminal focus presentation, are connection-owned. Leaving the main terminal route does not close its PTY; returning to its terminal session URL reattaches it. The main page and the dock keep separate terminal tabs. A page reload, laptop sleep, or network blip detaches one on the Gateway instead of killing it, and the same browser tab reattaches on reconnect with recent output replayed. Detached connection-owned sessions are killed after `gateway.terminal.detachedSessionTimeoutSeconds` (default 300 seconds; `0` restores kill-on-disconnect). Attaching one of these sessions remains tmux-style take-over.

During a connection blip, the terminal keeps its tabs, scrollback, selection, and
upload batch visible. Input pauses until the original sessions reconnect;
keystrokes are never queued for later replay. Interrupted uploads remain available
for an explicit retry. A failed session-list or attach request does not discard
the saved session IDs.

A shell that exits normally with code zero closes its terminal tab automatically, including after `logout`, `exit`, or EOF. Closing the last terminal tab closes its panel, whether docked right or bottom, unless other tool tabs remain. Nonzero exits, signals, disconnects, and errors stay visible for inspection. The fullscreen terminal keeps its new-session control available after the last tab closes.

Closing a connecting tab cancels that opening or attachment request. Other tabs and queued requests remain available, and a late response does not reopen the cancelled tab or display its error.

Conversation-owned sessions opened from a Chat session's Terminal panel are not bound to a browser connection. `terminal.attach` adds each browser as a viewer without taking ownership, and closing an established viewer tab detaches only that browser. Conversation-owned PTYs remain until the exact-session agent closes them, their shell exits, the session is archived, policy disables them, or the Gateway shuts down. `terminal.list` marks each entry as connection- or agent-owned.

Resetting an Incognito session closes its conversation-owned terminals and cancels pending terminal opens before deleting the session.

All Gateway terminal PTYs are process-local. A Gateway restart ends them; the
PTY sessions and their scrollback are not recovered after the new process starts.

The main terminal page at `/terminal` is also available as a [focus presentation](/web/urls#focus-presentation-routes). The iOS and Android apps embed this page in their Terminal screens, reusing the stored gateway credentials; availability follows the same `gateway.terminal.enabled` and `operator.admin` gate, and the page shows a notice when the connected Gateway does not offer the terminal. Focus presentation removes the application chrome; it does not invoke browser fullscreen.

### Terminal fonts

The terminal bundles **JetBrains Mono** with **Symbols Nerd Font Mono** for
Powerline separators and standard Nerd Font icons. No font installation or
third-party font service is required for the default.

In **Settings → Appearance → Typography → Terminal font**, enter a local
monospace family name such as `FiraCode Nerd Font Mono` or choose **Use default**. Clear the field to
reset it. The font must be installed on the computer running your browser,
not the remote Gateway or shell host. The setting stays in this browser for
this Gateway; missing fonts fall back to the bundled default. Changes apply
to open terminals without restarting their shells, including the full-page
and focused terminal views.

Programming ligatures (such as a joined arrow for `=>`) are not currently
supported by the terminal renderer, even with a ligature-capable font.

## Browser panel

Ask your agent to "open the browser sidebar" or "show the browser side panel"
to reveal this panel. When the `screen` tool is available, the agent uses
`browser_show` (`browser_hide` to hide it). `sidebar_show` and `sidebar_hide`
control the session list instead. Opening the Browser panel does not create or
expand a [Browser dashboard](/web/dashboards#share-a-browser-dashboard-with-your-agent).

The Control UI ships a **Browser** tab in the unified Chat side panel that renders the Gateway-controlled browser (the same one agents drive through the [browser tool](/tools/browser-control)) in any regular web browser - no native webview required. It appears in the panel's **+** menu when the connected Gateway advertises `browser.request` to an `operator.admin` connection; the globe action in **Files** toggles it. In a regular web browser, choosing **Browser** again while its panel tab is already open creates another Agent browser tab. The panel shows a live screencast, with screenshot fallback when streaming is unavailable, plus tabs, an editable URL bar, back/forward/reload, and open-in-your-browser, and forwards clicks, wheel scrolling, and basic typing to the remote page. The remote page follows the shared panel: opening it, resizing it, or switching tabs resizes the remote browser viewport to the panel's available space, so the snapshot fills the panel instead of rendering at whatever size an agent last used.

If a site asks for a passkey while you are viewing a headed managed Chrome tab, its native dialog appears on the browser host, not in the live preview. Finish the request at the host, or use **Stop**, click the remote page, or press **Escape** with the preview focused to dismiss it. The dismissing click does not activate anything underneath, and the page is not reloaded. A request already pending before the panel first observed the tab must still be dismissed at the host or by navigating away.

Wheel scrolling targets the scrollable container under the pointer, including reversed chat lists and horizontal lists in left-to-right or right-to-left layouts.

While the panel or a Browser dashboard is visible, a later remote resize also
resynchronizes the page to the available space. Hidden panels leave the remote
viewport alone. A browser that cannot honor a requested size is not repeatedly
resized while its reported dimensions remain unchanged.

Browser tabs appear directly in the Chat side-panel header, with the URL toolbar below. Each tab shows its page favicon when automatic favicon fetching is enabled and an icon is available. Closing the last browser tab leaves the Browser panel open so you can create another tab with **+**. When Browser is moved to the main area, its tabs appear above its own toolbar.

When managed Chrome is stopped, the first nonblank edit in the address field starts it in the background. The address stays in the field until you submit it. An unused startup expires after 30 seconds; opening a page or explicitly starting the browser keeps it running. You can also choose **Start browser** without typing. The panel shows a loading indicator while startup is pending. If startup fails, it shows the error and restores **Start browser** so you can retry.

While an Agent browser preview refreshes, the current page stays visible and the reload icon spins in the toolbar. A loading skeleton appears only before the first page image is available. If refreshing fails, the panel keeps the previous image and shows the error above it.

To paste into an Agent browser tab or Browser dashboard, click the page's input field and press **⌘V** on macOS or **Ctrl+V** on Windows/Linux, or right-click the field and choose **Paste**. Plain text is inserted at the remote cursor, including password fields and fields inside frames. Pasting does not submit the form or copy your clipboard to the Gateway's system clipboard. This requires a managed browser; Chrome MCP existing-session profiles do not support it.

In the macOS app, the same panel also hosts **Mac tabs**, rendered natively by WebKit, alongside **Agent browser tabs** from the Gateway. Mac tabs are available without `browser.request`; Agent browser tabs retain the Gateway and operator-access requirements above. External links clicked in the dashboard open as Mac tabs in the chat side panel, or in the shell-level Browser dock on non-chat routes. While Settings is open, external links open in the default browser because the Browser panel is hidden. Mac tabs have a tab strip, URL bar, back/forward/reload/stop, open-in-default-browser, and close controls. Mac tabs show the page’s own icon. Mac tabs belong to the chat session that opened them: another session starts with its own empty Browser panel, and returning restores the original session’s tabs. The window retains those tabs until they are closed or the window ends. Opening the same link reuses its existing tab only within that session, including a retained original URL after a redirect. The non-chat Browser dock has its own tabs. Login cookies remain shared within the window. Selecting another tab while a link is opening keeps your selection when the open request completes.

In the macOS dashboard, press **⌘T** to open a blank Mac tab in the Browser panel without leaving the conversation. This also works while another Mac tab has focus. In a regular web browser, **⌘T** keeps its usual behavior.

Session-local Mac tabs require both the Mac app and Gateway-served Control UI to support session ownership. During staggered upgrades, older app/UI combinations keep their existing shared-tab behavior so browsing continues to work. Tabs created without session ownership remain window-shared until closed or the window ends; new tabs become session-local once both sides are updated.

Outside the macOS app, enable **Open links in Control UI browser** under **Settings → Infrastructure → Browser** to route external HTTP(S) links into new Agent browser tabs in this panel. The browser-local preference is off by default and appears only while the panel is available. It is hidden in the macOS app because unmodified external dashboard links open as Mac tabs outside Settings. Older Control UI bundles that send legacy `inline` requests open the default browser. Same-origin links, links marked for download, Shift/Alt clicks, file/editor links, email and phone links, right-click actions, and explicit open-in-your-browser actions keep their existing behavior.

In the macOS app, modified clicks open the default browser; right-click an external dashboard link for **Open in Browser Panel**, **Open in Default Browser**, or **Copy Link**. New-window links inside a Mac tab open another Mac tab in the opener’s session, while pointer-activated downloads hand off to the default browser. Non-displayable responses hand off only for pointer-activated main-frame navigation; other non-displayable responses are cancelled silently.

Each Agent browser tab keeps one stable identity across in-place navigation and target replacement, so its selected state, keyboard focus, URL, page snapshot, and browser actions stay aligned even when the Gateway returns tabs in a different order.

To save an asset opened in the panel, click **Download file** beside the pencil and pointer icons. The icon becomes a spinner while downloading, and the preview stays open without a progress or success message below the toolbar. Mac tabs show a Save dialog and use the tab's signed-in browser session. Agent tabs use their Browser profile's session to save the displayed asset, then deliver the file through the Gateway's authenticated media route; the dashboard does not fetch external asset URLs. Agent downloads follow the Browser profile's download support and network policy. Remote browser-node transfers retain their existing 10 MiB per-file limit. If the download fails, the panel shows an error with an option to use **Open in your browser** instead. Blank and loading tabs cannot be downloaded.

Chromium does not expose native download redirects for policy inspection. Agent profiles with the default network policy, private-network restrictions, or hostname allow/block restrictions therefore reject this toolbar operation before starting any download traffic. Use **Open in your browser** to save these assets instead. This restriction does not affect Mac tabs and their native Save dialog.

Two capture modes package page context for the agent. For Mac tabs, either mode captures a one-shot snapshot of the live WebKit page. Navigating the captured tab to a different URL exits capture mode and restores its live view:

- **Annotate (pencil)**: draw freehand markup over the page. **Send to chat** composites the strokes into the screenshot and adds one structured annotation card to the active chat composer. The card keeps its generated page and region context with the image instead of inserting it into your editable draft.
- **Inspect (pointer)**: hover to see the element under the cursor (selector, accessible name, role, size); click to add those details and a highlighted screenshot through the same card flow. Removing an annotation card removes only that image and its generated context, preserves your draft and other attachments, and offers a short-lived **Undo**. For Agent browser tabs, Inspect, wheel scrolling, and back/forward need `browser.evaluateEnabled` (on by default).

One composer accepts up to four browser annotation cards and 8,000 total characters of generated annotation context. When it reaches either limit, the browser panel keeps the current capture so you can remove a card and retry; Undo also preserves the limit instead of evicting another card.

Staged images, files, pasted images, large pasted text, browser annotations, and mixed attachment packages stay with their composer and session across route changes, split-pane remounts, hard reloads, and application restarts. The browser-local retention, scope, and disposal rules described under [New session page](/web/control-ui/sessions-and-sidebar#new-session-page) also apply to existing-session composers. If attachments exceed the durable cap, the current tab keeps them and shows the storage warning; the text remains restart-recoverable, but those attachments do not. If the browser refuses storage entirely, the current tab keeps the live composer and shows the same warning, but that draft cannot be recovered after restart.

## GitHub side panel

The bundled [GitHub plugin](/plugins/github) contributes this reader and its
hover previews. It is enabled by default. Disabling the plugin removes these
contributions and leaves GitHub links as ordinary external links. Other plugins
can contribute the same docked reader surface through the
[Plugin SDK](/plugins/sdk-overview).

Click a GitHub issue, pull request, or commit link to read it in a browser-style
tab beside the conversation. Each tab has a GitHub icon, a title, and a close
control. If the title is cut off, hover over the tab to read it in full. Once
an item loads, **Refresh** and **Open on GitHub** appear in the document header.
A link to an item that already has a tab selects that tab, and links to other
supported items inside the reader open in their own tab. Use
**+** (or choose **Link reader** from the Chat side panel's **+** menu) to open
an empty tab where you can enter a URL. Up to ten tabs stay in memory, keeping
their loaded documents while you switch between them.

Hold Ctrl or Cmd to suppress link hover previews while opening several links.
Pressing either key also dismisses an open preview and cancels a pending one.
Normal hover and keyboard-focus previews resume on the next interaction after release.

Loaded reader documents and link previews stay visible while the same Gateway
reconnects. The reader refreshes after reconnect. Changing Gateway or losing
reader access clears the protected content.

Opening or loading an item keeps keyboard focus where you are typing. The
Adding an empty tab to a reader that is already open focuses its URL field.

The reader shows descriptions, issue and pull-request discussion comments,
commit comments, published inline PR review comments with file/line and diff
context, and expandable file diffs. Comment timestamps link to their source on
GitHub. Markdown images and standalone HTML image attachments display inline;
full-size links remain available when an image cannot load. Inline image
requests use the reader plugin's anonymous image resolver when available; GitHub
attachments therefore work without browser CORS headers. Readers without an
image resolver use anonymous CORS and omit cross-origin credentials and referrers.
Scripts and embedded app widgets never run in these
documents.

The resizable panel is read-only and supports public repositories. Long
discussions and large patches are bounded and marked as incomplete. Refresh
fetches the current item again. On phones, the reader follows the shared panel’s
responsive layout and expansion controls. Use **Open on GitHub** for the full page, private repositories, or
actions such as posting a comment and merging. Cmd/Ctrl-click and middle-click
on document links retain normal browser behavior; middle-clicking a tab closes
it. Connections that do not advertise the detail capability keep opening links
normally.

## Subagents panel

Open **Panels → Subagents** to inspect child runs, including swarm workers.
**Details** also lists the conversation's subagents. Nested subagents appear
beneath the subagent that started them on desktop. Each parent first shows up to
100 working and ten finished children; use **Show more working agents** or
**Show more finished agents** to load more. Rows show elapsed time, public tool
progress or the current step's purpose, and the call count (a lower bound such
as **40+ calls** when history is partly loaded). Select a row to open the
child's view-only transcript beside the parent. A directly opened child page
offers **Open parent session**. The `/subagents list`, `/subagents info <id|#>`,
and `/subagents log <id|#>` commands remain available.

While the parent waits on subagents, the conversation shows each child's name and
current activity in one clickable row, with one timer for the total time since
your message.

## Processes panel

Open **Processes** from the chat header's **Layout** menu or the side-panel **+**
menu to inspect the conversation's background exec commands. Running and
retained finished processes show status and elapsed time; **Finished** starts
collapsed. Select a process to see recent output. Output redirected to a file
does not appear here, and viewing output does not drain output waiting for the
agent. **Stop** targets that exact process.

## Files panel

Open **Files** to browse the session workspace. Search is case-insensitive.
Opening a file collapses the tree; use **Toggle file tree** to browse, or **Show
in Files** to reveal the current file in its folder. If a listing fails, select
**Retry**.

The **Session files** group lists files the agent produced outside the project
tree plus the images and attachments in the loaded transcript. Switch between
**List** and **Grid** and sort by **Default**, **Date**, **Name**, or **Type**;
the choice is remembered in this browser. Use **Show in chat** beside an
attachment to jump to the message that shared it.

### Download and attach files

Hover over a file or focus its row to reveal **Download file** next to Preview
and Copy path; the preview toolbar has the same action. It saves the original
file through your browser, without unsaved editor changes and without a separate
size cap. Folders are not downloadable. Downloads need the Control UI and its
Gateway connection on the same origin (including a same-origin proxy) and use
the session's existing file-read access. Provider-backed node workspaces whose
bridge only supports whole-file reads cannot download yet.

PDFs open in the browser's native preview up to 16 MiB; larger PDFs and failed
previews keep **Download file**. **Review** offers **Edit file** when editing is
available.

To add an open file to your next message, choose **Attach to session** from the
file toolbar's **⋯** menu. Text files with unsaved edits attach the edited text
without saving the file. Upload permissions and attachment size limits apply.

When a reply file is too large to attach, its card offers **Find in Files**,
which searches by filename; choose the intended file and download it. Chat
filename links open the named path, or a nested file only when a complete
workspace search finds exactly one match. Links to attachments already delivered
in the chat open the saved artifact with your current access.

Viewing a shared conversation does not grant access to its host workspace files.
Ask the owner to download and share the file, then attach it to your own session.

## Desktop Picture-in-Picture

Connect the Desktop viewer, then choose **Open desktop in Picture-in-Picture**
in its toolbar for a view-only, always-on-top window. This needs a secure
context (HTTPS or localhost) and a desktop browser with the Document
Picture-in-Picture API, including supported Chrome and Firefox versions. PiP
mirrors the existing connection. Closing PiP leaves the viewer and remote task
running; disconnecting or closing the originating viewer closes PiP. Keep the
opener tab open.

## System busyness

The System busyness overlay shows CPU, memory, event-loop delay, and per-disk
free space from `system.info`, refreshed every ten seconds while visible. It
counts running or queued sessions (`sessions.list`) and lists up to 100 session
IDs. Drag its title bar, or focus it and use the arrow keys, to move it; the
position is remembered in this browser.

Minimize it to keep a bottom-right widget with CPU, process memory (RSS), and
Gateway ping graphs. The CPU headline measures the Gateway process (`100%`
equals one logical CPU), with a smaller **Host** percentage. Hover, focus, or tap
the CPU tile for the breakdown. Unavailable counters show a dash. Hidden tabs
pause polling; closing the overlay stops it.

## Details and Changes

The chat header's **Details** panel groups session information into collapsible
sections. On wide conversations it docks beside the transcript; narrower ones
use a popover. **Environment** shows the workspace name, branch, worktree,
execution device, and model. Absolute paths stay out of the panel; use **Copy
path**, copy the branch, or open **Show session files**.

The composer's context ring shows a usage breakdown, latest-run tokens, and
provider plan limits. A total marked `≥` is a lower bound while fresh usage
loads; `~` marks approximate usage. **View context** opens the full report,
Refresh, and compaction action in a side panel.

**Changes** keeps pull requests, change totals, checks, and publication actions
together. Successful GitHub publications appear there; failures and
confirmation requests appear as chat notices. In the diff, gutter chevrons fold
functions, classes, and other multiline blocks; the file menu offers **Collapse
code**, **Collapse functions and classes**, and **Expand code**. Pull-request
comparisons use local Git objects only: in a partial clone, fetch the
repository history and retry if statistics or **Create PR** are missing.
Session-start baselines skip SQLite databases (with their WAL, SHM, and journal
files) and hardlinked files, so those always appear in checkout diffs.
Nested repositories stay separate from the parent checkout. If the checkout uses
an external `core.excludesFile`, editing that ignore file refreshes which files
appear.
