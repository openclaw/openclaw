---
summary: "Choose the Web or experimental Native Mac experience and use Gateway chat windows"
read_when:
  - Choosing the Web or Native Mac experience
  - Debugging mac WebChat view or loopback port
  - Choosing colors for native chat sessions
title: "WebChat (macOS)"
---

The macOS app uses the **Web** experience by default, embedding the Gateway's
[Control UI](/web/control-ui) in an app window. To use the native window and sessions sidebar,
open **Dashboard → Settings → This Mac → App** and enable **Native experience
(Experimental)**. Turn it off to return to Web.

This preference applies to **Open Dashboard**, **New Gateway Window…**, Gateway
menus, full chat opens, and dashboard launch links. Switching experiences hides
the previous experience's windows, keeps their loaded drafts, and cancels
pending window opens. If a window was visible, the same Gateway opens in the
selected experience. **Settings…** always opens web Dashboard settings;
**Connection…** and **About OpenClaw** open the native Connection window; About selects its **About** tab.

Gateway and account changes still refresh hidden Dashboard windows. Saved web
drafts recover within the same Gateway address and authenticated account; they
are not copied to a different Gateway, account, or recreated SSH tunnel address.

Closing a natively authenticated Dashboard window unloads its page, stopping
background reconnects after that window loses native authorization. Reopening a
retained main window uses the same WebView storage and restores its trusted
Dashboard route; saved drafts remain scoped to the same Gateway address and account.
Minimizing a window or hiding it when switching experiences does not unload its
page. If the app keeps refusing native authorization to an open page, the page
retries quickly about ten times, then about every five minutes; returning to the
window retries at once. A native-auth document replaced during a Gateway switch
is also unloaded; the new Gateway still receives a separate document and its own
authorization.

If the Dashboard cannot load, it shows a recovery page with **Reload** and
**Connection Settings…**. Choose **Navigate → Reload** or press **Shift-Cmd-R** while a
Dashboard window is active to reload its current page. Gateway HTTP errors with
plain-text or JSON bodies use the recovery page; HTML sign-in pages from an
authenticated proxy remain available in the window.

The native chat features below connect to the Gateway and default to the primary
session for the selected agent (`main`, or `global` when `session.scope` is
`global`). Quick Chat remains a native floating composer in either experience.

## Conversation in the native window

The full native chat window renders the connected Gateway's Control UI chat pane,
including its header, transcript, composer, message actions, cards, and side
panels. Its header shares one titlebar row with the native sidebar controls;
the conversation has no second native toolbar. The sidebar, agent and session
roster, Cmd-K palette, menus, window management, and Gateway selection remain
native. Selecting a thread in the sidebar or palette navigates the existing web
pane without reloading it. **New Thread** stays in the sidebar and on Cmd-N:
it creates the session through the native owner, then opens it in that pane.

The Web experience shares the desktop web rail and panel layout with the Tauri desktop app on macOS, Linux, and Windows.
Its panel header and content header occupy the same 52px titlebar row, with back/forward before the content title and search in the rail.
On macOS, the panel title clears the traffic lights and the rail starts below them; Linux/Windows keep the rail aligned with the top row and reserve the top-right caption buttons.
Sessions, Pages, and Online each have a trailing Collapse sidebar button; collapsing leaves only expand-sidebar beside the rail, which continues to own New session and search.

The web pane owns sending, drafts, queues, history, read acknowledgements, Find,
and export. Pane-local keys such as Cmd-F, Return, Shift-Return, and Escape go to
the web view. Links to settings and other pages open the Dashboard for the same
Gateway while the conversation stays in place.

The app reveals the web pane only after the current document reports support.
An older Gateway UI, a readiness timeout, or a load failure selects the existing
Swift chat view. Authentication, TLS, and network failures remain visible errors.
Pending native outbox work keeps its Swift owner until it drains; items are never
copied into web storage. Quick Chat and iOS keep the Swift chat UI.
If the Gateway asks for a short retry while you open a chat, the Swift view
retries the history read automatically.

For comparison, enable **Use native conversation view** in the developer-only
**Debug** tab, then open a new chat window. The Swift rendering details below apply
to that mode, the fallback, and Quick Chat. The web conversation follows the
Gateway's Control UI presentation.

The full native chat window is a split view:

- **Agents and threads sidebar**: named agents appear above the searchable thread list, with their configured emoji, resolved text avatar, or name initial, a quiet selection highlight, and activity and unread summaries from loaded sessions. Selecting an agent opens its primary conversation and names the thread section for that agent; switching back restores that conversation's text draft. Pinned threads, gateway-backed groups, and recent threads keep their existing sections. The view options below control message previews and background sessions. Spawned child sessions nest beneath their parent inside each section; collapsed parents summarize running, failed, and unread descendants. Context menus support session info, rename, pin, fork, read/unread, snooze/wake, archive/restore, icon and color, group moves, owner assignment, and delete. **Copy** offers the session link, preview link, complete Markdown transcript, and durable session ID. **Open in → New window** opens the same Gateway, agent, and session; editor shortcuts appear only for a resolved local working copy. Gateways with multiple sharing identities also offer **Show in/Hide from Involving me**. Right-click a custom-group header to rename, create, or delete a group. **New Thread** (Cmd-N) creates immediately for the selected agent via `sessions.create`; its adjacent options popover starts with the selected agent and offers **Separate working copy** to create a managed Git worktree with an optional base branch or commit.
- **Window toolbar**: a plain conversation title and active agent, a labeled working, queued, or attention state when known, Find in Conversation, and a session actions menu. Pending questions and current model authentication failures also surface attention; answered or expired questions do not. The menu can rename or fork the current session and update its pin, read, or archive state. **Threads…** (Shift-Cmd-S) opens the Active/Archived manager for gateway search, group management, session inspection, rename, pin, archive, and restore. Use the sidebar’s **Snoozed** status to find sleeping threads and wake them early. Select mode applies pin, unpin, archive, or delete to several active sessions while keeping individual failures visible. Separate menu checkmarks show or hide assistant reasoning and tool activity; both are on by default and remembered across launches.
- **Transcript and composer**: a centered reading column keeps messages and the composer aligned in wide windows. Assistant messages render as plain text without repeated avatars, user messages as muted accent bubbles. Dark mode uses softer gray text on charcoal while retaining enhanced text contrast; Increase Contrast raises text contrast further. The rounded composer names the selected agent, starts at a compact single-line height, grows with multiline drafts, and keeps attachment, model, voice, and send controls aligned beneath the text. The **+** menu contains attachments, branches, and tool-call verbosity. Choose **+ → Attach…**, drop files onto the composer, or paste files copied in Finder to stage attachments. The picker includes images, video, audio, PDFs, text/code, CSV, JSON, Markdown, ZIP archives, and Office documents. File chips show the filename and size and can be removed before sending. The context ring shows token usage and session cost and offers **Compact Thread**. The model menu groups models by provider, keeps pinned and recent models at the top, and lets you pin or unpin the selected model. **Model sign-in** lives in this menu and remains available when no models are listed. When the selected model cannot send because its credentials are missing or invalid, an inline notice beside the composer offers **Model sign-in** and **Retry**. Temporary cooldowns do not show this authentication notice. **Effort** contains thinking and Fast response settings. Controls adapt to narrow windows while keeping voice and send actions visible. Return sends; Shift-Return inserts a newline. Copy, Reply, Listen, and a message actions menu appear beneath messages on hover or keyboard focus; right-click actions remain available. Tool activity uses compact cards with explicit working, finished, failed, or no-result labels; expand a card to read its result or diff. Inspect native subagent runs from the parent conversation with `/subagents list`, `/subagents info <id|#>`, and `/subagents log <id|#>`. Pending agent questions render as native cards with single- or multi-select options, free-text **Other** answers, expiry countdowns, and shared terminal state. Empty chats offer desktop starter prompts. Typing `/` opens slash-command autocomplete backed by `commands.list`, with arrow/Tab/Return/Escape keyboard navigation. Right-click a message to copy its visible Markdown without hidden reasoning. Truncated assistant messages also offer **Open Full Message**, which loads a selectable Markdown reader. Use **Listen** for gateway TTS with a local speech fallback; it is disabled while Talk Mode is on or a voice note is being recorded in that chat window, and stops when either condition becomes active.
- **Command Palette**: press Cmd-K or choose **Navigate → Command Palette…** in a full native chat window. The palette opens with its search field focused, followed by agents, threads in sidebar order, and existing window actions: New Thread, Threads…, Find in Conversation, and Export Transcript…. Typing immediately filters loaded titles, agent names, and available cached previews, then searches the selected agent’s older active threads through the same Gateway search as **Threads…**. Exact matches rank ahead of prefixes and substrings. Palette thread rows show timestamps and secondary text: current activity or attention first, then available cached previews. Agent names appear only for threads belonging to a different agent. Up/Down selects a result, Return or a click opens it, and Escape closes the palette and returns focus to the composer. The command uses only the key native chat window and its Gateway; it is disabled when another surface is key. Web navigation is unchanged.

- **Find in Conversation**: press Cmd-F to search user and assistant text in the loaded conversation. Return or Cmd-G moves to the next matching message; Shift-Cmd-G moves backward. The selected message is outlined and revealed without incoming replies pulling you away. Escape closes Find. Search does not fetch older history or search hidden reasoning and tool payloads.
- **Voice controls**: the composer can start or stop the existing macOS Talk Mode without replacing its menu-bar overlay. While Talk Mode is active, the composer shows its listening/thinking/speaking state, live audio activity, and an expandable rolling transcript. Right-click the Talk button to choose **System Default** or a connected microphone; this is the same microphone selection used by Voice Wake and push-to-talk. If a selected microphone disconnects, the active Talk session falls back to the system default and tries the selection again the next time Talk Mode starts. A separate microphone action records a voice note when Talk Mode does not own audio capture.

Cmd-click thread rows to select several, or Shift-click to select a range.
The batch bar shows the selected count and an **Actions** menu for marking
threads read or unread, moving them between groups, archiving or restoring,
and deleting eligible threads. Child threads and rows hidden inside collapsed
groups are excluded from batch actions. Choose **Done** to leave batch mode.
Failed operations appear beside the affected rows so you can retry them.

Drag a root thread to **Pages** to pin it, or between pinned threads to change
its position. Drop it onto a group to move it there and unpin it, onto the
ungrouped section in category grouping to remove its group, or onto the list background to unpin it while keeping its
group. Drag group headers to change their order. These actions require write
access on the connected Gateway; pin ordering requires administrator access.

Right-click a custom-group header and choose **Group defaults…** to choose where
new sessions in that group start. Use **Agent workspace** or browse folders on
the connected Gateway. **Separate working copy** is available after the Gateway
confirms that the folder supports Git worktrees. Changing folders clears that
choice; unavailable folders offer **Retry** and keep Save disabled. Failed saves
retain your choices so you can try again.

Choose **Snooze** from an eligible root thread’s context menu to hide it from
**Active** until **In 1 hour**, **In 3 hours**, **This evening** (18:00 local),
**Tomorrow** (09:00 local), or **Next week** (next Monday at 09:00 local).
This evening appears only when more than an hour away; Next week is omitted
on Sundays because it matches Tomorrow. Presets show the local wake time.
The Status filter remembers **Active**, **Snoozed**, **Archived**, or **All**.
Snoozed and All show **Wakes** with the scheduled time; choose **Wake session**
from the thread’s menu to bring it back early.

Snooze is saved by the Gateway and never stops a run, blocks messages or agent
tools, disables automations, or changes the thread’s worktree. The thread wakes
at its deadline, when you send a message, or when an agent run completes.
System events and runs that preserve visible session state do not wake it.
Snoozing keeps an existing pin. Wake a snoozed thread before pinning it; archiving
clears its snooze. Archived, child, and protected main or sentinel threads
cannot be snoozed.

The sidebar loads threads in pages; choose **Load more** to reach older threads.
In **All agents**, conversations with the same short key remain separate and keep
their owning agent when selected or changed.
Command-click or Shift-click to select several root threads, then choose
**Actions → Move to group → New group…** to create a group and move the selection.
If some moves fail, the group and completed moves remain; affected rows show
errors so you can retry.
Typing filters loaded rows immediately, then searches session names, metadata,
and messages on the Gateway. Results appear in relevance order. Notices explain
when message indexing is still in progress or archived transcripts are excluded.
Choose **Retry** after a list or search failure. Loaded rows stay visible while
the same Gateway reconnects.

Hover over a thread or focus its row with the keyboard to see a detail card.
When available, it shows the session's age, people, channel, workspace, pull
request status, progress, and last-message preview or agent notepad. Move into
the card to follow its links; press Escape to close it and return to the row.
These cards are available in the full native macOS sidebar.

The sidebar and New Thread picker show the agent roster immediately, using
configured names or agent IDs. Resolved identities update each agent as they
arrive, including the toolbar subtitle and composer, without delaying selection.
Configured names keep precedence; the Gateway's default identity is **Assistant**.
Text and emoji avatars refresh with the same catalog after reconnects or identity
changes. Badges show at most two complete characters, preserving emoji sequences.
Agent rows and cross-agent Pages show a configured image when available, falling
back to text or a name initial. Session detail cards can also show authenticated
images for agents and participants.

File attachments keep their original filename, MIME type, and bytes through the durable outbox. Admission uses the Gateway’s advertised image and file size limits. The file limit also caps the combined bytes of all attachments in one message, with images counted after resizing. Files that exceed the remaining budget stay out of the draft; send admission rechecks the total and keeps an oversized draft intact. For older Gateways that do not advertise limits, native chat caps non-image files and the combined attachment budget at 19,464,192 bytes (the decoded budget for a 25 MiB frame), and processed images at 5 MB after resizing. Image source reads have a separate 64 MiB cap to bound resize-input memory; a larger source photo within that cap can be sent when its resized JPEG fits the image and batch budgets. Empty or unreadable files show **Could not attach**; oversized files show **Too large to send**, with the affected filenames. Recorded voice notes keep their separate recording flow. Sent uploads remain visible after history refresh; downloading inbound uploads from native history is not supported yet. Assistant-generated managed files retain their **Download file** action.

The anchored compact chat panel from the menu bar keeps the compact single-column layout with the same model, thinking, verbosity, and Fast controls inline, plus starter prompts, Talk Mode, voice notes, and Listen. Assistant reasoning and tool activity remain hidden in this compact surface.

Native chat preserves Markdown paragraph breaks, including before lists and
while responses are streaming.

In the full macOS chat window, all assistant text, images, and other attachments
stay visible after a turn completes. Contiguous reasoning and tool work fold into
separate **Worked** disclosures in place. Expand one to inspect that stretch of work;
loading older history keeps expanded sections open. Collapsed headings list operation
kinds and failed, blocked, skipped, or unknown outcomes; expanding a section also
shows its total tool-call count. Active turns,
work without a final answer, and unresolved or failed work after the answer remain
expanded. Work stays on its own side of forwarded messages, new inputs, and
history dividers. Find in Conversation expands the transcript while searching.
This presentation applies to primary agent conversations and new threads without
changing stored history or transcript exports.

Subagent activity uses one claw shape throughout its lifecycle: muted and still
while queued, animated while running, briefly green after completion, and dimmed
after cancellation. Failed tasks add a small warning badge; timed-out tasks add
an amber clock. Hover for the exact status, which is also available to VoiceOver.
Names stay free of status suffixes, and unnamed tasks appear as **Subagent**.
Reduced Motion keeps the running claw still. Existing detail expansion and
completed-task retention are unchanged.

## Message times and models

Completed message groups show a quiet time label alongside message usage. Recent
messages use relative time; messages at least a week old show a compact local
date, including the year when needed. Hover the time for the full date, time,
and time zone; VoiceOver reads those exact details too. Assistant replies also
show the originating model recorded in the transcript, when known. Changing the
composer's model does not relabel earlier replies. Live streaming, commentary,
and tool activity do not gain timestamp footers.

## Thread view options

Open **View options** at the right of the native sidebar's **Threads** heading.
The **Filters** panel stays open as you change options. Choose **Active**,
**Snoozed**, **Archived**, or **All** threads. When multiple sharing identities are available,
expand **Owners** to search owners, select yourself, or choose **Involving me**.
The button counts active owner and status filters; **Reset** restores the defaults.

**Group by** offers **Category**, **Project**, **Person**, and **None**; **Person**
appears when the Gateway supports multiple owners. **Hide empty groups** can hide
empty destinations **When filtering** by owner, **Always**, or **Never**.
**Sort → Created** is the default, with newest threads first; threads without a
creation date follow dated threads. Choose **Last updated** to sort by recent
activity instead, or **People** to sort by owner when available. Pinned threads
keep their pin order. These choices are saved locally for the app profile.

Rows place unread, running, queued, and attention indicators before the title.
Linked channel names stay visible when previews are off.
Child rows show runtime when available. Session icons render supported named
glyphs as native symbols and display emoji; custom SVG icons use the default
session glyph. Badges identify sharing drafts, incognito sessions, forks,
archived sessions, and cloud placement, including disk pressure and workspace
conflicts. Hover a row or give it keyboard focus to reveal **Pin**/**Unpin** and
**Archive**/**Restore** actions.

With a supporting Gateway UI, rows also show the web sidebar's unsent-draft
pencil and the count of outbox messages needing attention, including other
conversations in that web window. **More actions…** opens the selected thread's
web actions menu, including plugin actions and **Stop cloud device…** when
available. Confirmation, progress, and errors stay in the web conversation.
Older Gateway UIs keep their existing conversation behavior without these extras.

When the Gateway supports it on your connection, archiving from the sidebar
offers **Undo** for six seconds. Hovering or focusing the notice pauses the
countdown. Undo can restore threads that were successfully archived, without
changing your personal pin order. If Archive cleared a shared pin, Undo creates
a fresh shared pin unless a later edit superseded it. If the Gateway has already
removed the working copy, choose **Restore** beside the failure to recreate it
from the retained snapshot. Restore does not re-pin the thread. On a
personal-pin connection without Undo, use **Threads… → Archived** to restore it.
With an older Gateway that does not support personal pins, the existing Undo
still appears and can restore the shared pin that the same Archive cleared.

A confirmed restore returns the thread to Active without changing the current
conversation. Changing filters or agents does not cancel Undo; reconnecting does.
If the archived thread was replaced, the Gateway refuses the action.

**Show message preview**, **Show automation sessions**, and **Show system sessions**
are off by default. Automation sessions are cron conversations; system sessions
are identified from their recorded creation source. Human-created and named
internal conversations remain visible. The selected conversation stays visible
even when its automation or system category is hidden. These choices are saved
locally for the app profile.

Unnamed heartbeat conversations also hide under **Show system sessions**.
Named heartbeat conversations remain visible.

Message previews prefer the Gateway's latest message preview, using the native
transcript cache only when the row has no server preview. Turning previews off
hides ambient message and activity text while preserving pending approval
subtitles and critical observer status, such as stuck or waiting for user input.
Questions and errors use leading indicators without adding a subtitle.

Select an agent to open its primary conversation. That conversation is omitted
from the thread list when its agent entry is available, and its loaded children
remain reachable. If the agent catalog is unavailable, the primary thread remains
in the list for recovery.

Expand a thread to load its child conversations. Subagent runs contribute status
to their parent while persistent descendants remain navigable; children assigned
to a group appear in that group. Expansion initially shows four children, plus
selected or active branches and branches with unread messages, failed descendants,
workspace conflicts, or attention requests. **Show more** reveals all loaded
children; collapse and reopen to return to the compact list. Failed or incomplete
child reads offer **Retry** and retain previously loaded children. Expansion also
keeps children already known from the thread roster when the child read returns
fewer rows. The selected status filter applies to children as well as roots.

Choose **All agents** to see an expandable roster in configured agent order.
Pinned threads stay in **Pages** above the roster, show their owning agent's
avatar, and keep their expandable children even when that agent is collapsed.
**Selected agent** returns to that agent's pins, groups, and threads.

Each agent header opens its main chat. Its menu offers **New Session**,
**Open main chat**, **All sessions**, and **Collapse others**. **All sessions**
opens that agent's thread manager without changing the active chat or draft.
Expanded headers summarize Home activity; collapsed headers also summarize
their hidden conversations. Use **Show more** and **See less** to adjust the
visible rows. The scope and collapsed headers are remembered for each Gateway.
Expanded Pages summarize their own activity and hidden subagent runs; visible
children show their own signals. Run indicators pause while disconnected.
For older threads beyond the all-agent overview, switch to **Selected agent**
and choose **Load more**, or search through **All sessions**.

## Session catalogs

Plugins can add session catalogs to the native sidebar. **Open in OpenClaw** opens
the conversation; sending its first message adopts it into OpenClaw. Adopted
sessions stay in their catalog section without a duplicate in the ordinary thread
list. Catalogs appear for a selected agent and are hidden in the all-agents and
archived views. Adopted sessions remain reachable in **Search results**,
independently of collapsed catalog groups. Adopted rows follow the sidebar status
filter, including archive and snooze changes. Catalog sources require read access;
deleting a source session also requires write access.

Right-click a catalog heading to group its sessions by **Project**, **Person**, or
**None**, filter by owner, or choose **Hide from sidebar**. Restore a hidden catalog
with its toggle under **View options → Session catalogs**. **Show all owners** in
the same menu clears an owner filter even when it leaves no catalog rows. Grouping and visibility are
saved locally for each Gateway profile. This deliberately differs from the web
sidebar, which restores hidden catalogs through Dashboard settings and stores
the preference in the browser.

**Session sources…** opens the same Gateway's Dashboard Appearance settings, where
you can manage session sources. The native handoff opens the page without scrolling
to the Session sources settings block. **Open in Terminal** is not offered because
the native sidebar has no catalog terminal action. Catalogs refresh every two
minutes while the sidebar is visible and connected, and immediately when it
becomes visible or reconnects. **Load more** and **Retry** operate independently
for each catalog. Source failures stay visible with **Retry**, including before
the source returns its first session.

## Online people

The native sidebar's **Online** section includes your own identity and distinguishes
active, idle, and unobserved activity. Collapse it to a compact facepile. Open and
running session counts come from the Gateway across agents, independently of the
loaded thread list; unavailable counts stay unknown and offer retry after a failure.

Hover or focus a person to inspect reported connections, interaction times, and
visible session links, including threads loaded with **Load more**. Recent links stay in place while the card is open and
disappear if they become ineligible. **View Activity** opens that person's Activity
page in the Dashboard for the same Gateway. Thread rows show other viewers,
combining duplicate connections and excluding your own identity.

The identity card at the bottom of the native sidebar uses your name and avatar
from **Online**. When healthy, it shows the current Gateway's name and **Primary**
when applicable; otherwise it shows **Connecting…**. Click it for the Gateway
list, current and primary indicators, the option to make an eligible profile
primary, **Manage Gateways…**, **Open Dashboard**, **Settings…**, **Usage**, and
**About OpenClaw**. **Retry now** appears while disconnected. The adjacent
attention button counts requests of the same kind as the oldest pending request
(questions or approvals); click it for details without changing conversations.
A separate retry button appears if thread groups fail to load. Batch actions
stay above the footer.

## Pending questions and approvals

Thread rows, agent rows, and collapsed group headings show a question or approval
button for their oldest pending request. Parent threads include pending requests
from their descendants. Hover for the preview and the number of additional
requests of the same kind, or activate the button to read the full preview without
switching conversations. VoiceOver exposes the same details.

Approval previews include command, plugin, and system-agent requests from the
window's Gateway. They refresh after reconnecting and clear when resolved or
expired. Multiple windows for the same Gateway share that queue; different
Gateway connections keep their requests separate. Previewing a request does not
approve it or expand the actions available in the existing approval surfaces.

## Sources

Completed answers in native chat and Quick Chat show up to eight compact
**Sources** cards for cited pages returned by web search or web fetch during
that answer's run. Click a card to inspect the recorded **Search snippet** or
**Page excerpt** in a popover, then choose **Open source** to visit the page.
Cards without recorded excerpts say so; opening a source preview does not
retrieve the page again.

Source icons follow the Gateway's automatic favicon preference and use its
authenticated favicon service, with a globe when disabled or unavailable.
Session links and GitHub issue or pull request links keep their existing cards.

## Diagrams

Completed fenced blocks labeled `mermaid` render as diagrams in native chat,
including Quick Chat. Rendering runs locally using bundled assets. A fence is
complete when its closing delimiter arrives or the response finishes; incomplete
streaming fences remain code.

Use the small options button at the top right to view or copy the source and
expand the diagram. The copy button also appears on hover or keyboard focus.
Click the diagram to open its vector preview, where you can zoom and pan. Close
the preview with its close button or Escape. In Quick Chat, closing the preview
returns to the reply; clicking outside both the bar and its preview dismisses
Quick Chat.

Invalid or oversized diagrams keep their source readable. Temporary rendering
failures offer **Retry diagram** in the options menu.

## Session colors

Right-click a session in the sidebar, or open its menu-bar session submenu, and choose **Color**. Select red, blue, green, yellow, purple, orange, pink, or cyan. **Default** clears the color.

A colored session has a narrow leading stripe in sidebar and menu-bar rows. The open chat title uses a labeled activity state instead of a color dot. Unset colors show no stripe. The Gateway stores color names, not hex values; the app adjusts their hues for light and dark appearances.

## Multiple Gateway windows

Open **Connection… → Gateways** to add or remove reusable Gateway profiles. Each
profile contains a private-network `ws://` or secure `wss://` endpoint with
browser sign-in or an optional token or password; credentials are stored in the
macOS Keychain. Entering a hostname in **Add Gateway** defaults to HTTPS.
For Cloudflare Access, **Connect** opens the default browser to establish your
personal session. See [browser sign-in and website launch links](/platforms/mac/remote#connect-with-your-browser).

Secure token/password profiles maintain their own system-trust-gated first-use certificate pin
and do not inherit `gateway.remote.tlsFingerprint` from the primary Gateway.
Dashboard windows enforce that same saved-profile pinning policy.
Browser sessions use normal HTTPS trust and remain bound to their authenticated
Gateway origin, including its port. Each browser-authenticated profile has its
own dashboard browser data, isolated across named app profiles. Manual
token/password profiles retain their existing browser store and preferences.
Signing in with your browser starts a personal store without copying credentials
from the shared browser store. Mac tabs in a browser-authenticated dashboard
use a separate temporary browser session, shared by that window's Mac tabs.
Removing a profile closes its native chat and dashboard windows and shuts down
its secondary connection.
Updating a saved profile's credentials refreshes its open dashboard windows.
Use **Reconnect** to renew an expired browser session. Reconnecting the same
account retains its browser preferences. Changing accounts or removing a
browser-authenticated profile clears its isolated dashboard browser data;
removing any profile also removes its saved credentials.

If images or files prompt you to **Sign in to continue loading content**, choose
**Sign in** in the Mac app. The app renews the affected Gateway's session and
returns to the open conversation. Signing in to an ordinary browser tab alone
does not refresh the Mac app's separate browser session.

Choose **File → New Gateway Window…**, then select a Gateway. This action has no keyboard shortcut.
The picker includes the primary Gateway, **This Mac** when it also hosts a local
Gateway, and saved profiles. It remembers the selected Gateway. Every selection
creates a new independent window in the chosen Web or Native experience, so the
same Gateway can appear in multiple windows with different active sessions and
navigation state.

The main **Gateways** menu is always present. It lists the primary Gateway, when
configured, then **This Mac** when available and saved Gateways, with Command-1
through Command-9 in that order. Select an item to open its window in the chosen
experience or bring its existing window to the front. Hold Option for **New …
Window**, or use Option-Command with the same digit, to open another independent
window. Cards show health, version and shortened build ID, endpoint, latency, and
open window count for the selected experience. Browser-authenticated profiles
show **Access** and session expiry. A **Primary** badge identifies the primary
Gateway, and a front-window marker follows the selected experience's frontmost
window. **Manage Gateways…** opens **Connection → Gateways**, even when the list is
empty. For SSH-tunneled primaries, the primary row uses the SSH host name rather
than the loopback tunnel endpoint, unless a matching saved Gateway supplies its name.

Right-click the OpenClaw Dock icon for **Open OpenClaw** and **Settings…**.
When more than one Gateway is configured, this menu also lists every Gateway;
the checkmark follows the selected experience's frontmost Gateway window.

In the Web experience, clicking the Dock icon or choosing **Open OpenClaw**
returns to the last focused Dashboard window when both it and the main Dashboard
window remain open. This is separate from the startup Gateway selection. To open
or focus a specific Gateway, choose it from the Dock menu's Gateway list.

The menu checks health only while open, retaining cached facts between openings.
Before the first result a card shows **checking…**; failed checks show
**unreachable** and the last successful contact time when known. Closing the menu
cancels in-flight checks and closes idle check connections for saved Gateways with
no open Web or Native windows. It never disconnects the primary Gateway.

The app also reopens your selected Gateway in the chosen experience after an app
restart.
Choosing **Primary** switches startup back to the primary Gateway. Background
connection refreshes do not change this selection.

Windows for the same saved profile and browser account share a Gateway
connection, transcript cache, offline outbox, and route leases while staying
independently navigable. Renewing that account's session preserves its queued
messages. Switching accounts closes the old account's native chat windows;
its cached history and queued messages stay with that account and are available
when you sign back in. Token/password profiles retain their profile-scoped
cache and device authentication. Windows for different profiles stay connected
and run chats simultaneously.

The menu-bar app's configured Gateway remains the owner of Mac node
capabilities and Talk Mode. Additional Gateway windows are operator-only, so a
second Gateway cannot silently retarget global microphone or device controls.
Listen/TTS and normal chat actions use the window's own Gateway connection.
Inline widgets also load from that window's Gateway.

### Gateway picker

In the Web experience, the sidebar identity menu lists the Mac app's configured
Gateways, with health, primary, and current-selection indicators. The selected Gateway shows a checkmark
in place of its shortcut hint. Other rows among the first nine show **⌘1–9**
shortcuts in native Gateway menu order; later rows have no shortcut hint.
Choose a Gateway to replace the current dashboard in the same window, or
Command-click or Control-click it to open a separate dashboard window. **Set as
primary…** makes the viewed token-authenticated profile the Mac app's primary
Gateway after confirmation. The app replaces the primary Gateway's credentials
and closes its native chat window; independent saved-profile windows stay open.
Native chat windows stay open while the same Gateway connects at launch or
reconnects. This includes windows opened with `--chat` or `--no-activate --chat`.
Dashboard windows displaying **Primary** follow the new connection, including
windows opened separately. While connected, the sidebar footer also shows the
current Gateway and marks it when it is primary. Password-only and browser
sign-in profiles can be viewed but cannot be made primary.

Dashboard commands such as New Session and the command palette act on
the frontmost Gateway window.

Native approval cards and dialogs apply only to the Gateway connection that
requested them. Changing Primary does not transfer a pending approval to the
new Gateway.

Manage channels, Gateway configuration, skills, and cron jobs in the Dashboard
for the intended Gateway. **Settings…** (Cmd-,) opens web Dashboard settings in
either experience; **Settings → This Mac** controls this Mac's local capabilities
from any embedded Dashboard window. **Connection…** remains native so you can
repair connectivity without a working Dashboard.

## Quick Chat bar

Press Option-Space (⌥Space) or choose **Quick Chat** from the menu bar menu to open a floating composer for the main session. Open **Dashboard → Settings → This Mac → App** to change the global shortcut in a native recorder panel, then choose **Done**.

Quick Chat shows the targeted agent (avatar or emoji, with the agent's name as the placeholder) and sends to that agent's main session. Its two-row composer keeps the draft above attachment, model, thinking, dictation, and send controls, matching the web chat layout. After Return accepts a send, the bar stays open and reveals the streamed Markdown reply and recent transcript above the same composer. The chevron expands or collapses the conversation without clearing the draft or interrupting the reply. Completed task details scroll with the transcript instead of occupying the writing area. Press Command-Return to send and open the same target in the full chat window, Shift-Return for a newline, or Escape to dismiss the whole bar and reply area. Clicking outside also dismisses it. Connection messages appear only when attention is needed. When relevant macOS permissions are missing, an attached strip offers **Grant** and **Not now** actions.

Use the microphone button to dictate into the composer. Partial speech results replace the dictated span live while preserving text that was already in the composer. Press the button again, Return, or Escape to stop; sending, hiding, or unfocusing Quick Chat also releases the microphone. The first use asks for macOS Microphone and Speech Recognition access. Quick Chat uses Apple Speech and may use its network services; only passive Voice Wake requires on-device recognition.

The model control shows the target session's current model. The separate **Effort** control opens a stepped thinking slider with the levels advertised by that model, plus Fast mode when supported. Drag the slider or use its arrow keys to choose a level; **Use session default** restores inherited settings. The context ring shows the conversation's usage when available and offers **Compact Thread**. A model choice updates that session and therefore persists there, while a reasoning choice applies only to each message sent from the current Quick Chat presentation. Local choices reset when the bar hides. Switching agents or choosing a recent session keeps explicit choices but reloads the newly targeted session's underlying model state.

Click the history button to choose from the five most recently updated sessions or return to **New message to &lt;agent&gt;**. A recent selection sends to that exact session and changes the placeholder to **Reply in &lt;session&gt;**. When you hide Quick Chat, it reopens on the selected agent's main session with that conversation's draft or an empty composer. To resume a reply you left in a recent conversation, pick it again from history. Switching agents from the avatar menu also clears the recent target.

Command-Return opens the conversation of the agent that received the send in the selected Web or Native experience, including when session scope is global.

Choose **+ → Capture a screenshot** for **Capture Window…** or **Capture Area…**. Window capture labels every visible window; area capture dims each display while you drag a region and shows its live size. The selected screenshot is sent to the chosen agent with any typed text as its caption. The first use asks for macOS Screen Recording access. Escape, clicking empty space, or clicking without a meaningful area drag cancels.

Choose **+ → Attach text from &lt;app&gt;** to attach text from the focused app's focused window. Quick Chat shows the result as a removable context chip rather than placing the captured text in the composer; sending appends the chip's text to the outgoing message and then clears it. This requires macOS Accessibility permission. Quick Chat also clears attached text when you switch conversations, switch agents, or close the bar.

After a reply finishes, choose **Paste to &lt;app&gt;** to copy its visible assistant text, excluding hidden reasoning, to the general pasteboard and paste it into the app that was frontmost. This requires macOS Accessibility permission. The action replaces the current pasteboard contents and then hides Quick Chat.

Disable the feature entirely under **Dashboard → Settings → This Mac → App**; the same section opens the shortcut recorder.

- **Local mode**: connects directly to the local Gateway WebSocket.
- **Remote mode**: uses the configured direct `ws://`/`wss://` route or the app-managed SSH tunnel as the data plane.

## Launch and debugging

Set `OPENCLAW_DEBUG_CONVERSATION_BRIDGE=1` when launching a development build to
log conversation bridge message types, revisions, document IDs, command request
IDs, and outcomes through `NSLog`. This tracing is off by default and excludes
conversation content, session names, and arbitrary web error descriptions.

Run the commands below from the repository root in a POSIX shell such as `zsh`
or `bash`, after `./scripts/package-mac-app.sh` has produced `dist/OpenClaw.app`.

Dashboard launch links also use the selected experience. Links inside the
embedded Dashboard can open the app with either a pointer click or keyboard
activation. Agent-action and Gateway-setup links keep their existing run and
connection confirmation rules.

- Manual: menu bar → **Open Dashboard**, using the selected experience.
- Auto-open for testing:

  ```bash
  dist/OpenClaw.app/Contents/MacOS/OpenClaw --chat
  ```

  (`--webchat` is accepted as a legacy alias.)

- Background automation/proof rigs:

  ```bash
  dist/OpenClaw.app/Contents/MacOS/OpenClaw --no-activate --chat
  ```

  `--no-activate` keeps app-initiated windows and panels behind the active app
  and suppresses application activation for the entire process. Combine it with
  `--chat` or `--dashboard`; `--background-only` still suppresses automatic windows.
  Drive the app through background Accessibility and capture a window by ID with
  `screencapture -l <windowId>`, which can capture occluded windows. When launching
  through Launch Services, use `open -g -n dist/OpenClaw.app --args --no-activate --chat`
  so the launcher also leaves focus alone.

  Sheets may become key within the inactive app. Update dialogs, macOS permission
  requests, web media-permission prompts, and file dialogs are deferred; Keychain
  operations that need interaction fail through the existing
  error/log paths. Relaunch without the flag to grant access or choose files, then
  retry automation. External navigation (Finder, browsers, and editor launches)
  is also deferred and logged. Normal launches retain their existing focus behavior.

- Logs: `./scripts/clawlog.sh` (subsystem `ai.openclaw`, category `WebChatSwiftUI`).

## How it is wired

- Data plane: Gateway WS methods `chat.history`, `chat.message.get`, `chat.send`, `chat.abort`, `chat.inject`, plus `question.list` and `question.resolve`, and events `chat`, `agent`, `presence`, `tick`, `health`; question cards follow `question.requested` and `question.resolved` events and refresh from `question.list` after reconnects.
- `chat.history` returns a Gateway-prepared display transcript: inline directive tags, plain-text tool-call XML payloads (`<tool_call>`, `<function_call>`, `<tool_calls>`, `<function_calls>`, including truncated blocks), and leaked model control tokens are stripped. Stored assistant history honors explicit visibility, phase, and delivery facts first. Otherwise, an answer consisting solely of `NO_REPLY` is hidden regardless of casing, including inside `<final>` tags with or without preceding inline reasoning. User text is never classified as silence. Oversized rows can be replaced with a truncated placeholder.
- Session: defaults to the primary session as above; the UI can switch between sessions.
- Session groups: `sessions.groups.list`, `sessions.groups.put`, `sessions.groups.rename`, and `sessions.groups.delete` own the path-free group catalog. Write-scoped `sessions.groups.defaults` and `sessions.groups.update` own optional New Session folder/worktree defaults. Membership is the session `category` updated through `sessions.patch` or assigned during `sessions.create`.
- Unread state: after a session activates and its live history loads successfully, the app clears the unread state it observed. A manual unread marker created while that session is already open remains through refreshes and run completion; leave and reopen the session, or mark it read explicitly, to clear it. Failed history loads do not clear unread state, and a transient patch failure retries on the next activation. During staggered upgrades, an older active app can still send a bare read acknowledgement that clears the marker. Cross-client protection therefore requires every active app to support the acknowledgement contract; update all connected clients before relying on the reminder.
- Onboarding uses a dedicated session to keep first-run setup separate.
- Offline storage: recent sessions and transcripts are cached per Gateway in `~/Library/Application Support/OpenClaw/databases/gateway-cache.sqlite`. Client-owned pending commands and routing state live separately in `client-state.sqlite` in the same directory. Cold opens paint cached transcripts before the connection is ready and refresh once the Gateway responds.

## Security surface

- Remote mode forwards only the Gateway WebSocket control port over SSH.

## Known limitations

- The UI is optimized for chat sessions, not a full browser sandbox.

## Related

- [WebChat](/web/webchat)
- [macOS app](/platforms/macos)
