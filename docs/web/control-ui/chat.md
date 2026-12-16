---
doc-schema-version: 1
summary: "Composer controls, transcript rendering, side chat, and hosted embeds"
read_when:
  - Using the composer, tool cards, or session panels
  - Finding and installing capabilities from chat
  - Rendering tables, LaTeX math, Mermaid diagrams, or hosted embeds
  - Adjusting transcript layout or message width
title: "Chat"
sidebarTitle: "Chat"
---

How the chat pane behaves: session controls, the composer, and how the transcript renders.

Session sharing distinguishes owners, members, and viewers. A read-only session does not grant permission to send messages. Public sharing asks **Make this session public?** before publishing. Review the conversation and images for private information: disabling public access cannot recall downloaded copies.

## Goals, questions, and recovery

A goal belongs to a session. Saving an edited goal does not start a reply. Replacing
its objective during a reply interrupts that reply, updates the objective, and
resumes the goal. Starting a new goal after the current goal is complete asks you
to confirm the replacement. Confirming starts a fresh goal with new usage accounting;
canceling keeps the completed goal and your draft. A completed goal remains read-only
when editing its objective. If you switch sessions while entering a goal, cancel the
entry and select **Goal** again in the session you want to use.

If an answer cannot be sent, its draft stays saved so you can retry. If browser
storage fails, keep the tab open or copy the draft before reloading. A goal update
that cannot save its recovery request is not sent; free browser storage and try
again. For an unconfirmed goal update, use **Check outcome** before changing it.

**Session paused as a precaution** means the provider has findings to review
before the session can continue. Queued messages stay held; review and retry each
message separately after continuation is accepted. A session stopped without
reviewable findings cannot continue.

Chat shows a system notice when it switches to a fallback model or returns to
the selected model. The notice names both models and shows the reason, if one was
recorded. It doesn't repeat while chat keeps using the same fallback model.

An existing session with an empty transcript shows **No messages yet** and keeps
the composer available. The agent welcome and recent sessions appear only on the
**New session** page. If no model is configured, the existing session's composer
banner still offers **Set up a model**.

Click a session-menu submenu, such as **Assign to…**, to open it immediately.
Hovering still uses a short delay so moving across the menu does not open every submenu.

After the layout settles, a short chat can load one older page automatically.
This can happen when the opening page has no visible messages or restored
messages don't fill the pane. A scrollable pane or a compact first page with visible
messages waits for you to scroll up or select **Show earlier**. Hidden panes and
background tabs don't fill automatically. An incomplete history page doesn't
show the new-chat welcome screen.

Scroll up or select **Show earlier** to load more. One action can take up to
three paging steps to get past hidden or overlapping messages. If the browser
saved only part of the history and needs to check where it ends, that check
uses one step without adding a message. Repeat the action if older history
remains. Programmatic scrolling doesn't count as reader input.

Hidden history rows do not end pagination while older source rows remain. The
Gateway continues from the consumed source boundary, including hidden rows, and
stops offering earlier history when that source is exhausted.

Enable **Settings → Labs → Speech bubbles** to try the experimental view (off by default).
While enabled, Home uses bubbles by default. The session menu’s **View → Speech bubbles**
option changes only that conversation. Explicit choices stay in this browser for this
Gateway; disabling the lab restores the standard view without clearing them. Re-enabling
the lab restores those choices, including an explicit Home opt-out.
The first message in each group points toward its existing avatar; later messages
keep rounded corners. Commentary stays in the transcript, while labeled activity
rows expand to show the usual tool cards and output. Animated dots mark the current
working state, not completed work. Startup, approval, question, and subagent-wait
controls keep their distinct presentation. Text appears as it arrives, including
short fragments before a tool call or the final response.

If an inactive run's saved history ends during tool use and has no terminal
assistant message, Chat keeps its commentary and tool activity visible. It marks
the run **Interrupted** only when the Gateway recorded that run as aborted; a run
that ended while its background command keeps working is not marked. This
presentation does not resume the run or recover an answer that was never saved.

When a reply fails, the transcript shows a short notice where the reply would
appear. A notice with an explanation or an available recovery action appears as
a card. The notice does not show technical diagnostics.

Archived sessions keep earlier messages and recorded failures readable in the
transcript. Past run failures do not show a recovery banner above the archived
composer; unarchive the session to continue the conversation.
Archive waits for the session's remaining work, including the final save. If
cleanup times out, the session stays unarchived. Try **Archive** again after
cleanup finishes.
Before you archive or delete a session with enabled linked automations, the
confirmation shows their names and any available schedules in read-only cards.

Commentary written alongside tool calls stays in place as its own row, and those
calls join the activity group that follows it instead of appearing as separate rows.

Tool activity names the recorded action and its target, such as a file, command,
or conversation. Consecutive eligible actions share a factual summary such as
**Read files, ran commands**. Expand the group to inspect individual inputs,
outputs, and outcomes. Narration and events with their own placement separate
activity groups.

Claude CLI activity can appear while a turn is running. If the turn finishes
silently without delivering a reply, Control UI hides its activity. The saved
transcript still contains the tool calls and results. Activity for delivered
replies and errors stays visible.

Recorded actions inside Code Mode follow the same presentation rules. Their
execution title and source remain available in the call details. An execution
without representative child actions keeps its descriptive title in the activity
row, including when it fails. Starting another Code Mode execution does not by
itself start another visual group. Activity
summaries stay dimmed until hover or keyboard focus brightens their text, without
an icon tooltip; screen readers retain the exact tool identity. The **Worked for**
header shows elapsed time without adding a tool-call counter when expanded.
When a run finishes while you are reading earlier work, that work stays open
and your reading position is preserved. If you are following the end of the
conversation, completed work folds above the answer. Opening saved history keeps
completed work folded until you expand it.
The **Worked for** summary and reply metadata use the same saved elapsed time,
from the initiating message to the last recorded output for that run. This includes
request preparation and waiting, not just model execution. Starting another turn
or reloading the same complete history does not switch the timing source. If either
saved endpoint is unavailable, the elapsed duration is omitted.
Tool Search calls use the called tool's name, icon, and input details in tool rows
and activity summaries. Built-in tools use semantic icons, including an envelope
for messages, a calendar clock for scheduled jobs, and an image for image generation.
Shared tools keep their semantic icons regardless of the provider. Tools owned by
installed third-party plugins may show the plugin logo when the Gateway has
confirmed a non-OpenClaw ClawHub publisher. Bundled and OpenClaw-published plugins
keep their monochrome activity icons. When an installed, non-bundled plugin
owns an MCP tool but provides no activity artwork for it, chat can use the
plugin's icon instead, even for an OpenClaw-published service wrapper. Missing
or unreadable artwork falls back to the normal tool glyph; unknown tools use a
puzzle icon.

Choose **View → Inline command trail (this browser)** in the session menu to show
compact command, read, and search rows in conversation order while work is running.
Command output advances in place; expand a row for captured output and details.
Grouped tool activity remains the default. This preference does not change which
completed dashboard turns show **Worked for…**. This preference stays in this browser for this Gateway.
If the trail cannot load, grouped commands remain available. Turn the option off
and on to retry; the error’s details retain the technical failure.

A tool stops showing **Running** when its completion arrives, even while the
parent turn continues. If that completion does not establish success or failure,
the row keeps the tool's known purpose and shows **Outcome unknown** separately.
Reloading history preserves the recorded purpose. In imported Claude CLI history,
a tool result without an error flag counts as completed, just as it does live.
Claude Code's internal continuation summaries do not appear in the chat timeline.
A saved call without a loaded result shows **No result available** rather than
counting as an unknown outcome.
Live execution facts and the active run’s replay snapshot establish **Running**;
the run being active alone does not. Refreshing the same session retains those
facts until history records an outcome. Partial output alone does not finish a
tool.

While a turn is still working and has subagents running, its working indicator
ends with their count, such as **3 subagents running**, and counts down as they
finish. Selecting the count opens the **Subagents** panel on its list. Starting
or discovering subagents does not open the panel automatically or change your
selected panel. Child sessions that are not subagents are not part of that count.

Under the reply, each unfinished subagent has its own row
showing its name and current activity headline. Rows stay in launch order as
activity changes and disappear when the subagent finishes. Until a current-run
headline is available, the row shows **Running**, **Queued**, or **Waiting on
subagents** when that child has delegated work of its own. Select a row to open
that subagent in the **Subagents** panel, or its session when the panel does not
list it. The rows reuse the chat's loaded subagent list; they do not load each
child's transcript.

When a direct child session, such as a visible session started with
`sessions_spawn`, asks with `ask_user`, its pending question also docks above
this chat's composer, marked **Asked by** with a link to the child's session.
The composer remains available without interrupting typing or removing
attachments. Collapsing the panel does not cancel the question. Answering from
either session resolves the same question; the child continues and the answered
question stays in its transcript. When `sessions_send` starts work in a peer chat,
its ordinary questions and required manual steps appear in the chat that requested
that run, if you can participate there and answer the worker's question. Home's
implicit links to other sessions do not count as delegation.

When a turn hands off with `sessions_yield`, an acknowledgment it recorded is
the agent speaking: it appears as ordinary assistant text at the end of that
reply, with Markdown, and stays there after the agent resumes. Put answers in
normal assistant text; the acknowledgment is meant as a brief waiting status.

While a confirmed handoff waits on child sessions, chat shows **Waiting for
subagents** and the parent keeps its sidebar activity ring, whether its children
are visible sessions or hidden runs. The chat status belongs to the turn that
handed off; it has no parent-idle elapsed clock. A busy child by itself does not
make a completed parent turn a wait.

When the parent resumes, the handoff records a **Resumed** rule with the duration
of that completed handoff. Its duration stays the same after reload. Expanding
the rule lists the child sessions it waited on and their current status, such as
**Running**, **Paused**, **Needs your input**, **Failed**, **Stopped**, or **Done**.
Each name links to the child's session when the chat's own access-scoped child
list includes it and this pane can open sessions; otherwise it stays plain text.
Cmd-, Ctrl-, or middle-click opens a linked child in a new tab.

A parent update that receives `already_pending` from `sessions_yield` has not
created another handoff. After that update settles, it does not leave a stale
waiting status or start a new idle clock, even while an earlier child continues.
The intervening user message starts a request of its own, so it does not mark
the original handoff as resumed. A later automatic child completion gets an activity row
with the agent completion and when it happened, rather than inventing a new
confirmed handoff or child list. Its settled duration and the completed reply remain
after reload.

The parent’s own working indicator remains visible while the parent is actively
working. There is no additional waiting-status line above the composer. Tool rows
you opened stay open through the handoff. A session that yielded to wait for a
background command keeps its sidebar ring and shows **Waiting for a background
command** in chat. A child task waiting for an incoming continuation instead
shows **Waiting for a message** with a static sidebar pause indicator. Private
continuation context stays hidden.
Turns with only tool calls use the usual activity rows; entries with nothing
displayable do not leave an empty assistant reply.

When everything it waited on has finished, the block stays as it is, without a
working indicator, until the turn resumes. Its answer then continues in that
same block, with one footer at the end. Below a spoken acknowledgment, a thin
**Resumed · 9m 32s later · 3 sessions** rule marks where it picked up again;
select it to see the children it waited on and their current status. Until the
chat's own subagent list has loaded, the rule shows the wait time alone. Tool activity that
resumes with nothing written in between joins the activity row from before the
handoff, unless a **Resumed** rule marks the resume.

Work the agent picks up again on its own continues the block it belongs to, with
or without a handoff: when a background command finishes, when the Gateway
restarts during a run, or when a subagent of this session finishes. An activity row
such as **A background command finished · 3m later** marks where work picked up
again. A subagent completion shows its outcome once in the existing agent
activity row, with the elapsed time alongside it. An earlier answer stays in
place above the activity. A
heartbeat, a scheduled automation, or a message from another person or session
still starts a block of its own. In dashboard sessions, tool activity recorded after the resumed
answer, such as the step that sent it, joins the activity before that answer,
so the answer stays last; a step that failed there stays where it happened. The
working indicator
and the closing **Done in…** line then
describe the whole request: time since you asked, including the wait, and
output tokens from the runs in that block. The token count is left out when the
pane did not see all of those runs, for example after a reload during the wait.
When the loaded transcript does not show your request leading straight into that
block, for example when the request is older than the loaded history, both
lines describe the resumed run alone. A message you send after the handoff
starts a block of its own, with that run's own clock and closing line.

In the tool activity, a subagent's launch row records the launch itself, such
as **Launched Atlas**, using the label its launch gave it rather than its
instructions. Consecutive launches share one row. A later row reports how each
subagent ended: **Atlas finished**, **Atlas timed out**, **Atlas failed** or
**Atlas stopped**, placed when that result arrived. When a stop call already
shows **Stopped Atlas** for the same execution in that run, Chat skips the
repeated stop notice. Listing subagents reads **Listed subagents**. Selecting a name
opens that subagent in the **Subagents** panel; the rest of the row still
expands the call's details. The panel labels elapsed
work as **Duration** and shows **No subagents yet.** before any are listed. Collapsed activity counts subagents on
their own, such as **1 other operation · 3 subagents**. A launch that was
refused started no subagent and is counted with the other operations. While the
step in progress has no title of its own, the collapsed row keeps showing that
count. A launch that opens a
child session in its own right, such as one asked for with `visible`, is not a
subagent: its row and its place in that count stay those of an ordinary
operation.

The running count, the wait's count and name, and a launch row's state and link
come from the session's subagent list. Until the pane has loaded it, the working
indicator shows no count and a wait names no children; a launch
row whose subagent is not in the list shows its name alone. The pane does not
load that list when
[Swarm is turned off](/tools/swarm) with `tools.swarm: false`.

The running count and launch-row names lead to the **Subagents** panel only for subagents that
panel lists, including swarm workers, and only in a pane that has the panel. A
subagent on the ACP runtime is not in that list, so its name opens its session
instead, and a count that includes one is plain text. A pane without a side
panel of its own, such as the transcript the **Subagents** panel shows or a
session embedded in Home, opens the subagent's session as well. Names on a
handoff's waiting line link to the child's session instead, and with several
children **Waiting on 2 sessions** opens and closes its list.

When your role or session policy blocks messages, the composer is disabled and
shows the reason before you try to send. This includes sandbox requirements,
shared-session write restrictions, and read-only operator access. Your existing
draft stays in place when access changes.

In an expanded optional question, focus the panel or an answer option and use its
displayed number shortcuts to select an answer. The displayed **Other** shortcut
focuses the free-form answer instead. These keys preserve any unrelated composer
draft. Other printable keys still type into the composer; editing an answer field,
collapsed questions, and disabled controls keep their existing keyboard behavior.

Saved split panes keep their conversation and arrangement. If an older saved pane
does not identify its agent, it shows **Choose a session** instead of opening
another agent's history. Select that pane, then choose **Home** or a session
in the sidebar. Home works even when you are already on its route; the other
panes stay unchanged.

When the macOS app embeds a single conversation beside its native sidebar, the chat header fills the window's titlebar row.
In the macOS Web experience and Tauri desktop app on macOS, Linux, and Windows, the navigation panel header and content header share the 52px titlebar row, with back/forward before the conversation title and search in the persistent rail.
Collapsing the panel leaves only expand-sidebar beside the rail, which keeps New session and search; the content header still starts with back/forward.
Drag an empty area of the titlebar row to move the window; its buttons keep their normal actions.

## Inline command trail

In the conversation menu, choose **View → Inline command trail (this browser)**
to show commands, file reads, and searches in the conversation as they run.
Each row keeps its status and a preview of its latest output; expand it
for tool details and more captured output. The preview shows at most three visual
rows, keeping the newest text visible when lines wrap. Truncated capture has its
own notice. Inline commands start compact even with Full
verbosity, and your manual expand or collapse choices take precedence. Finished
commands stay visible while the turn continues.
Turning the trail off restores ordinary disclosure defaults and keeps your manual choices.
Edits and other tools keep their existing views.
Compact previews keep the captured text's line structure, including JSON.
Expanded output retains its usual formatting.

For running Codex commands, the preview continues following recent stdout after
the 10,000-character capture limit. This live tail is bounded to 600 characters
and three visible rows. **View captured beginning** opens the retained prefix,
which can differ from the recent output shown in the live tail.
Completion and Stop retire the live tail. Completed output and saved history
keep their existing capture limits. If an interrupted command has no saved tool
result, its partial output may be unavailable after terminal reconciliation or
reload.

Completed OpenAI turns can fold their intermediate work into **Worked for…**.
Open that disclosure to inspect the trail again. Other models keep it inline. Channel sessions
and speech bubbles keep their existing completion behavior. The preference
persists in this browser for this Gateway; grouped activity remains the default.
Live Codex stdout is delivered to panes that enable the inline trail. Switching
it on during a running command recovers the latest bounded output, including
when the command has stopped producing new text. The default grouped view does
not subscribe to this live stdout stream. Channel verbosity stays independent.
If the inline trail cannot load, the conversation stays available in grouped
view and reports an error. Turn the option off and back on to retry.

## Slash-command feedback

Type `/` to open the command menu. `/steer` guides the agent’s current reply;
`/redirect` restarts the agent’s reply with a new message. `/clear` clears the
conversation. The `/help` result uses the heading **Available commands**.

When a `/steer` correction waits for an active reply, the status below your
message explains the wait and clears when the agent takes the correction.
An idle session starts a normal turn. If the active reply cannot accept
steering, the message normally waits for a separate turn. If a shared chat
rejects the correction, use `/followup <message>` to request a separate turn.
See [Steer](/tools/steer) for the collaboration rules.

A `/steer` command that completes immediately shows **Steered.** For `/redirect`,
the chat shows **Redirecting…** while the request is in progress or **Redirected.**
if it finishes immediately.

Command failures explain what could not be done and what to try next. For example,
`/model` shows “Couldn’t load model details. Try again.” when model details cannot
be loaded, followed by the diagnostic in a separate paragraph.

## Command approvals

When a command needs your approval, the session shows **Command approval needed**.
Review the command and **Request details**, then choose **Allow once**, **Always allow**
when offered, or **Deny**. A standalone approval link shows **Admin approval** above
the request. You need approval access to record a decision; viewing a request does
not grant that access. If disconnected, reconnect before deciding.

## Desktop message input

Choose **Settings → Appearance → Chat → Send shortcut** to control how you submit
a message from the chat composer on Windows, macOS, or Linux:

| Send shortcut      | Submit a message                                | Add a line break     |
| ------------------ | ----------------------------------------------- | -------------------- |
| **Enter**          | Enter                                           | Shift+Enter          |
| **Cmd/Ctrl+Enter** | Cmd+Enter on macOS; Ctrl+Enter on Windows/Linux | Enter or Shift+Enter |

These shortcuts also apply when editing a queued message.

These shortcuts apply to an ordinary draft when no suggestion menu is handling
the key. If the agent is already working, submission follows the conversation's
follow-up mode. With **Enter** selected, Cmd/Ctrl+Enter can switch between queuing
and steering for that message; see [Stop and abort](/web/control-ui/chat#stop-and-abort).

When using a Chinese, Japanese, or Korean input method, Enter that confirms a
composition stays with the input method instead of sending the draft. For example,
type `zhongwen` with a Chinese Pinyin input method and confirm `中文`: the text
should remain in the composer. Finish composing, then use the configured send
shortcut or the send button to submit. Choose **Cmd/Ctrl+Enter** if you prefer
plain Enter to add a line after composition has finished.

## Mobile message input

On iPhone, iPad (including desktop mode), and Android, Return adds a line break;
use the **Send**, **Start**, **Ask**, or queued-edit save button to submit.
Keyboard modifiers do not submit either, including while suggestion menus are open.

**Settings → Appearance → Chat → Send shortcut** stays visible and synced on all
devices, but only controls desktop submission. Narrow windows and touchscreen
computers retain desktop shortcuts. Android browsers identifying as desktop Linux
also retain desktop behavior; touch and window size alone cannot distinguish them.

## Context breakdown

Open the context ring beside the composer's model picker to see current usage and
an estimated breakdown of messages and other context, workspace memory, tool schemas,
skills, and the remaining system prompt. The popover also shows latest-run tokens
and provider plan limits, or estimated cost for API-billed sessions. Select
**View context** to open one native Context panel. Open a category to inspect its entries below the fixed usage header. Only one
category opens at a time. Lists longer than 20 entries initially show eight;
**Show all** reveals the complete list and local search. The report loads only while its surface is visible;
**Refresh** reloads the saved report without starting an agent turn.

Contributor sizes use character-based token estimates from the last matching
run report, not the provider's tokenizer. Workspace memory and skills are
subtracted from the system prompt so they are not counted twice. **Messages &
other** is the estimated remainder, including context the report does not track
separately. Unverified injection sizes stay unknown rather than showing zero.
MCP tools remain grouped by source. The secondary **Tools loaded on use** section
shows potential schema sizes for catalog tools outside the direct tool surface,
not current usage; it does not add those sizes to the breakdown.

When a matching last-run prompt budget is available, the Context panel shows
remaining space and the reserve outside the budget. These are estimates, not a promise
of the exact auto-compaction point. **Compact** uses the existing
compaction command and appears only with the required permissions; it is
disabled while a run is active. Latest input/output token counts appear in the
same panel. Compaction preserves the composer draft.

When the provider reports how long the session's prompt cache lives, the
popover that the context ring opens shows a **Prompt cache** row in its Usage
table: `warm for 2:30` counts down, `expired` follows once it runs out, and `—`
stands in while a run is active. With more than five minutes left, as with
hour-long caches, the row shows the clock time it expires (`warm until 2:31 PM`)
and counts down only in the last five minutes. The row is absent when the lifetime is unknown, including after
compaction or a model switch. Idle keep-warm pushes it forward with each
prewarm. `/usage` reports the same countdown, or that the cache has expired.

## Math rendering

The Control UI renders inline LaTeX written as `\(x^2\)`. Single-dollar
expressions like `$x^2$` and prices like `$5 or $10` follow ordinary Markdown.
Use `$$...$$` or `\[...\]` for display equations. Wide display equations
scroll horizontally inside the message instead of widening the page. Focus a
display equation to scroll it with the keyboard. To copy an equation as LaTeX,
select it with any surrounding text, then press **Ctrl+C** (**Cmd+C** on macOS)
or right-click and choose **Copy**.

Chat Find scrolls a matching label into view. You can still search for TeX
commands that aren’t shown literally.

The math engine and fonts load only when a supported expression is displayed.
The source stays readable while they load. If loading fails, readable source
remains; the usual Control UI chunk-recovery flow may perform a bounded reload.

Code, escaped delimiters, currency ranges, and dollar signs in web URLs remain
literal. Unmatched or overly long expressions also remain readable as source.
Each message renders at most 200 expressions, including while it is streaming.
Dense math can still take noticeable time to typeset: lazy loading defers the
download, not the rendering work.

## Image viewing

Uploaded and managed chat images use compressed, size-bounded previews instead
of downloading original photos for display. The browser selects an appropriate pixel density
for signed image URLs; authenticated image requests choose a bounded rendition
for the viewport. Offscreen images wait until they approach the viewport.
Artifact images also receive bounded previews over the authenticated WebSocket
when the Gateway is on another origin or its HTTP media route is unavailable.
A failed preview never silently falls back to downloading original bytes.

Tap an image to open the zoomable viewer. For images with bounded previews,
the preview stays visible while the viewer loads a screen-sized rendition for
the selected image. It doesn't load the rest of the gallery in advance.
Reopening can reuse a cached rendition. A managed image can also reuse an
already-cached original, without fetching it just to open the viewer.

If the sharper rendition for the open image fails to load, select **Retry** to
try sharpening that preview again. If moving to another gallery image fails,
the viewer keeps the current image visible. Select the same direction again
to retry.
Hover over a managed image, or focus it with the keyboard, to reveal **Copy image**
and **Download image** inside its lower-right corner. Devices without hover keep
these controls visible. Selecting the image itself still opens the viewer.
Use **Download image** to save the original file, not the rendition. A failed
preview can still have an accessible original, so its action menu retains copy
and download.
For an SVG attachment, the viewer saves the original SVG bytes and filename.
The download remains a file; it does not open the SVG as an active document.
When the Gateway confirms that the source is unavailable, the card omits these
file actions and keeps its applicable recovery action, such as **Retry**.
Third-party image URLs retain a secondary browser link because their servers
may allow image display but block cross-origin downloads; this is not a recovery
action for uploaded or managed previews.

## Collaborator drafts

In a shared session, another person’s in-progress message stays visible when they pause typing. Draft previews update up to four times per second, keeping the latest text when input arrives faster. After 10 seconds without typing, its label changes from **is typing…** to **Draft** without removing the bubble or shifting the transcript. Typing again updates the same bubble. Sending, clearing the draft, leaving the composer, or leaving the session removes it. An idle preview fades out and smoothly closes its space during the final 300 milliseconds before its 30-second expiry, so an abandoned tab cannot leave it visible indefinitely. Typing again cancels the exit. With reduced motion enabled, the preview stays still and disappears at the same deadline without animation. Draft previews are temporary browser state, not saved messages; changing sessions or reconnecting clears them.

Busy sessions keep the first two people’s preview bubbles in arrival order, including their separate **Draft** lifecycle. Only actively typing people beyond those two appear in the overflow row: its bounded stack shows up to five avatars and one sentence. One, two, or three active overflow collaborators are named naturally; four or five use the first two names and the number of others. With more than five active overflow people, the sentence becomes **Several people are typing…**. Stopping, pausing, sending, or leaving removes a person from that row immediately; the row disappears when nobody remains active there, even while the first two preview bubbles retain drafts. Long names remain visibly part of the sentence, with responsive ellipsis and full accessible names; enlarged text can wrap. The group reserves two text lines. Its first avatar aligns with the preview avatars, and the sentence follows the actual stack width with a small gap. Active typing text uses a subtle shared shimmer; preview **Draft** labels, reduced motion, and forced colors retain legible static text. Editing or pausing does not reorder the two preview slots; a slot opens only when its person sends, leaves, clears, or expires.

## Reactions

Hover a saved prompt or assistant reply and select **Add reaction** beside the
message actions, or the **+** chip at the end of an existing reaction row. The
quick palette offers **👍**, **❤️**, **🎉**, **👀**, **🚀**, and **😂**; an emoji
you already placed shows pressed, and selecting it again removes it. Arrow keys
move through the palette and Escape closes it.

Select **…** for any other emoji. Type or paste one, or open the system emoji
picker with **⌃⌘Space** on macOS or **Win+.** on Windows: a complete emoji is
applied as soon as it lands in the field, so the system picker needs no extra
keystroke. Anything that is not a single emoji stays in the field with a hint.
Backspace in an empty field returns to the palette.

Reaction chips appear directly below each message with a count and animate when
the count changes. Hover a chip to see who reacted, with you listed first.
Select a chip to add your reaction, or select a pressed chip again to remove
yours. Viewers can read the chips; adding or toggling requires permission to
send or suggest in that session. See
[Multi-user reactions](/concepts/multi-user#reactions) for agent and channel behavior.

## Session rail and side chat

While you watch a running session, the Gateway shows the model's latest safe preamble immediately as the session headline. When a utility model is available, it can replace that headline with a richer compact status digest after enough activity accumulates. Open **Side chat** from **Panels** to ask about that session. Side chat uses the shared panel layout on desktop and the shared sheet on mobile.

Side chat answers questions about the selected session and its project without entering or interrupting the main agent run. On the first question, the Gateway lazily loads a bounded visible snapshot of the selected session before answering. If history is temporarily unavailable, the question stays visible with **Retry** instead of being treated as an empty session. Side chat uses read-only access to the target session's history/search and agent workspace. Each person has their own Side chat thread for a session: other people viewing the same session cannot see your questions or answers, and clearing your thread does not affect theirs. Connections without a personal identity, such as those using a shared Gateway token, act as one person and share one thread. Your bounded thread is held in Gateway memory, is restored when you switch sessions in the Control UI, and is cleared when you close its desktop side-panel tab, use **Clear side chat** in the main panel or on mobile, restart the Gateway, or reach idle expiry. Resetting or deleting the session clears every person's thread. It never enters `chat.history`, and private reference context is not stored as operator dialogue. Open it with Shift-Command-S on Apple platforms or Ctrl-Shift-S elsewhere, or type `/btw` or `/side` in the main Control UI composer and press Enter to open Side chat and focus its question box. Selecting `/btw` from the slash menu does the same. Add a question after either command to send it to Side chat; focus moves to its question box when the request finishes. Other clients keep their existing BTW behavior.

When the selected session's primary model runs on a CLI runtime such as `claude-cli`, no utility model is set explicitly, and direct provider authentication is unavailable, Side chat answers through that same CLI runtime. Subscription-only installs need no provider API key. On that route each answer is a tool-free, one-shot side question that uses the bounded session snapshot and observer notes instead of the read-only session tools, and image questions are not supported. Installs with working direct provider authentication keep the direct route, including read-only tools and image support.

Restoring the Side chat thread checks current session visibility without waiting for unrelated session writes. Opening Side chat, reopening its panel, or selecting its tab focuses the question box. If you focus another input or keep typing while Side chat loads or answers, that newer input keeps focus.

Confirming text with an input method does not send the Side chat question. Finish composition, then use the Ask button (or your configured send shortcut on desktop).

Editing a Side chat draft does not interrupt loading its earlier answers. On desktop, closing the Side chat tab waits for the Gateway to confirm the reset; a failed reset leaves the tab and its content open. Hiding the panel or switching tabs preserves the thread and draft. When Side chat occupies the main panel, or on mobile, **Clear side chat** remains available. It removes the earlier content after the Gateway confirms it; drafts, images, and questions added after the click remain.

After a minute, Side chat shows **Still waiting for an answer** instead of cutting off a running answer. The runner detects stalled model requests, and each question has a five-minute upper limit. **Stop side chat answer** stops just that question, without clearing earlier answers, your next draft, or the main session. A stopped or timed-out question offers **Retry** after cleanup; a late answer is not added to the thread.

Side chat returns complete answers, including lists of links, within the thread’s 48 KiB text budget. If a single exchange exceeds that budget, the answer ends at a word boundary with an explicit notice instead of a broken link.

The Control UI keeps the latest 24 Side chat turns, including failed questions. Sending a follow-up keeps earlier failures in order; **Retry** resends that question in place. Failed questions stay in the current pane through a reconnect, but are not persisted across a page reload.

The question box wraps and grows like the main composer. On desktop, Enter (or your configured send shortcut) asks the question, and Shift+Enter adds a line. On mobile, Return adds a line and the Ask button sends. Its toolbar matches the main composer where the control applies to a read-only question: **+** attaches images, `:shortcode:` suggests emoji, the microphone dictates, and the model and effort pickers choose the model, reasoning level, and speed for Side chat's own answers. **Default** follows the utility chain. Auto follows the session provider, not its owner's account pin, and uses the session primary if no utility model is offered. With utility disabled, pick a model. Your choice answers alone under agent and role policy without changing the main session. Side chat choices apply to that agent's sessions for as long as the page stays open. Slash commands, permissions, and Talk stay in the main composer. Highlighting text in a chat message offers **Ask in side chat**. Add an optional comment in the selection editor, then save it to stage an editable comment in Side chat. The question box and main composer stay unchanged. You can send the saved selection and comment on their own, or add a question. The full selection and comment accompany that question as bounded, temporary context. After the answer, the restored thread keeps the question text, but not the attached context. Reselect the passage for a later question.

If the selection alone exceeds the context limit, the editor stays open so you can shorten the selection. An existing draft stays intact. If a comment or the combined selections exceed the limit, the editor stays open so you can shorten the comment or adjust the pending selections.

Drop an image onto Side chat or paste one into its question box. You can send it
with a written question or on its own. Side chat accepts image attachments, not
other file types; its previews never add attachments to the main composer.
Image questions require an image-capable Side chat model. A text-only
model produces a visible error instead of answering without the image; choose
an image-capable model in Side chat's model picker (or utility model) before
retrying.
Images are available only for the current question and are not retained in the
restored text thread. Reattach an image when asking a later question about it.
A failed question keeps its image for **Retry** while the current pane is retained;
reloading the page discards that failed input.

Double-click selections stay inside the message where they started, including
when you drag on the second click. Ordinary drag selection and Select All can
still span multiple messages.

Highlight text and choose **Add to chat** to attach a comment to the main
composer. The optional comment field starts on one line, grows to five lines,
then scrolls internally. Confirm or press Enter to save; Shift+Enter adds a line.
Saving keeps your existing draft and does not send a message.

**Ask in side chat** asks about the passage in Side chat. While the Home agent
sidebar is open alongside another chat, that action becomes **Add to Home
agent**. Choosing it attaches the passage to Home's work context and focuses
the Home composer. Closing the sidebar restores **Ask in side chat**. **New session**
opens the new-session launcher with the passage attached as a
comment; starting the session sends it as a quote ahead of your prompt,
followed by a link to the session it came from. The launcher's comment preview can delete the passage but not edit it, and your
current chat draft is left unchanged.

Saving leaves a small, filled comment marker beside the selected passage. Click
that marker, or the pencil in the comment count's hover preview, to reopen the
same editor beside it. **Save** or Enter saves changes; **Cancel** or Escape discards the edit; and the trash
button deletes the comment. Hover, keyboard-focus, or click the composer's comment
count to open its preview. Deleting one comment keeps the remaining list open;
Escape, a click outside, or moving the pointer away dismisses it. The count's
**Remove all comments** action clears pending comments in one click and returns
focus to the composer without showing a notification. Cleared comments cannot
be undone. The clear action appears on hover or keyboard focus and stays visible on touch.
Clearing pending comments preserves ordinary attachments, the message draft,
and comments already sent in the conversation.
Archiving another split pane leaves the current comment editor and keyboard focus in place.
Saved comments and their source markers follow the composer's existing draft and
queue recovery behavior. When you send, the selected passage appears as a quote in your message,
followed by your comment, and its draft marker is removed. Markdown characters
in the selection are shown literally; your comment can still use Markdown.

The headline owns that run's sidebar subtitle instead of heuristic live activity. It is shared with the official iOS and Android session lists. A final done or failed digest remains visible while the session is unread, then the row returns to its normal work subtitle.

Session observation is enabled by default. Safe preamble headlines do not require a utility model. In Auto, richer assessments and terminal summaries use the observed session's provider and account, subject to the session owner's model policy. In **Settings > Appearance > Sidebar**, you can turn observation off gateway-wide, inspect the resolved small model and its provenance, or choose automatic routing, disable utility tasks, or select an explicit `agents.defaults.utilityModel`. The equivalent config controls are `gateway.controlUi.sessionObserver: false` and `agents.defaults.utilityModel: ""`.

## Session links in messages

Session links in messages open inside the Control UI. This includes `agent:` keys,
root-relative chat URLs, and URLs on the current origin or the Gateway's public origin
when its applied configuration is loaded. Links show the session's title, and hovering
one shows its session card. Session URLs that are not in the loaded sidebar are
resolved through the Gateway, including shortened IDs, using the same access rules as
opening them. Missing, inaccessible, or ambiguous references stay plain navigable links
without a card; links to other origins keep normal browser behavior.
Forwarded-message and “update from” links retain their last resolved title with
the cached transcript, so reconnecting does not briefly replace it with a session key.
Document-relative hrefs are never session links; file references such as
`src/utils/foo.ts` and `qa-café/index.md` retain workspace file handling, including
Unicode names and percent-encoded Markdown link destinations. Explicit Markdown
file links also support spaces, emoji, and punctuation in filenames; for example,
`[Read notes](notes/caf%C3%A9%20note.md)` opens the workspace file. Bare CSV
filenames in authored links, such as `[Read inventory](inventory.csv)`, and code
spans also open the file preview. Local `file:` and `sandbox:/` URLs, such as
`[Open](file:///Users/me/workspace/hello.html)`, open the file they name; file URLs on
another host stay plain text. A `file:` or `sandbox:/` link inside a sentence stays a
link; such links on a line that holds nothing else become attachments. When the attachment policy rejects a linked file's type,
such as an HTML page the agent wrote in its workspace, the reply keeps the link instead
of showing a failed attachment. Plain-text and inline-code file detection stays
conservative to avoid turning prose into links. Unprefixed paths such as
`src/index.ts` require a recognized file extension, so repository names such as
`openclaw/openclaw.ai` remain text. For uncommon file extensions, use an explicit
path such as `./assets/logo.ai` or an authored Markdown link.

In a workspace Markdown file's **Preview**, authored relative file links resolve
from the document's folder. For example, a report in `reports/review.md` can open
`[Evidence](evidence/log.md#details)` as `reports/evidence/log.md` in Files.
This also works for extensionless files such as `../LICENSE` and in
repository-backed workspaces that do not expose a Gateway filesystem path.
Files that exceed the inline preview limit retain their metadata and download action.
The link opens the file without selecting a Markdown heading. Fragment-only links, external URLs, and
conversation links retain their existing behavior. File access still uses the
source session's current permissions. If the document's workspace has changed,
reopen the document before following its links; retained unsaved drafts stay intact.

File links in forwarded messages open against the sending session's workspace,
including links inside collapsed update groups and message details. Their
filename tabs stay in the current chat pane. Files outside the session root
follow that session's file-tool read boundary and also require permission to
start a turn in that session. These out-of-root previews are read-only.

In Chat and New session, the model picker reopens on **Favorites** if that was the last tab you chose and it is still available, even if your current model is not starred. Otherwise, the picker opens on the current model’s provider. Closing the picker clears the search text without resetting which provider lists you expanded.

Provider lists with fewer than ten choices show every option, including models outside the recommendations. Larger lists without recommendations initially show up to nine choices, keeping the current model and **Default** first when available. Choose **All models** to browse the rest, or search the complete catalog directly.

In Chat, New session, and the command palette composer, an exact model name, ID, or `provider/model` reference beats a partial match. When the text matches equally well, selectable favorites come first, followed by selectable catalog recommendations. A dated snapshot follows ordinary matches when its provider also offers the undated ID. Other ties keep the existing catalog order.

On desktop, hover a model row to reveal its favorite star in the trailing column. On the selected row, the star replaces the check while hovered. Arrow-key navigation does not reveal stars. Favorites become available in the provider rail immediately, without closing the picker; model order within each provider stays stable until reopening. Removing the last favorite removes **Favorites** and returns to the selected model’s provider without changing the model. To reorder models in **Favorites**, drag a model row, or focus the row and press **Alt+Up Arrow** or **Alt+Down Arrow**. The new order is saved with your favorites for that agent.

Drag provider icons to reorder the rail, or focus an icon and press **Alt+Arrow**. The order is saved in this browser and survives reloading. While the picker is open and search is not focused, **/** focuses search and **1–9** selects the corresponding available option. The number labels stay hidden; context-window values remain visible.

Inside a provider, drag a model row or focus it and press **Alt+Up Arrow** or **Alt+Down Arrow**. Expand **All models** to move a model into the initial list. The order is saved in this browser for that provider, separately from **Favorites**. **Default** stays at the top, and reordering is unavailable while searching.

While composing text with an input method in model search, Enter, Escape, and arrow keys stay with the input method. They do not select a model, clear the search, or move the highlighted model until composition finishes. Open tooltips also leave Escape to the input method.

When authentication status is available, each provider heading in the chat model picker says how that provider is signed in: **API** for an API key (or an explicitly selected API-key account), the plan name for a provider with one subscription, and **Subscription** for a provider with several. With several subscriptions, the heading adds the email of an explicitly selected account when the Gateway supplies it, and the **Account** rows show each account's email; automatic selection shows no account identity. Hover a truncated heading to read the full text.

## Suggested tasks

Discuss follow-up work in Chat, then use **New session** when you want to start a
separate conversation. The Control UI does not display agent-generated task cards.
The TUI supports task suggestions separately.

## Mobile composer

Only phone-sized layouts collapse an empty, unfocused composer to one line.
Wider windows keep the editor and its controls expanded, even when navigation
uses a drawer. Clicking or focusing the compact composer expands it; on phones,
tapping also opens the keyboard in the same gesture. The expanded editor keeps
your draft and selection while you use its controls, and stays open when you
leave a typed draft.

## Composer predictions

Enable **Settings → Labs → Composer predictions** to try optional next-message
suggestions. The experiment is off by default. After a reply finishes in the
active conversation, OpenClaw can make one additional model request and show a
possible follow-up as muted text in an empty composer. The suggestion is written
as your reply: when the assistant asks a question or offers options, it answers
with the recommended choice. It may show no suggestion, for example while the
assistant is still working or after an error.
It does not predict on every keystroke. Each active browser tab can make its own
prediction request. Read-only, imported, and incognito conversations do not show
predictions.

The small **Tab to complete** badge follows the suggestion without wrapping within the badge.
Press **Tab** to copy the suggestion into your draft.
This never sends it: you can edit or undo it before sending normally. **Escape**
or typing your own message dismisses it. Suggestions are
not saved as messages or collaborator drafts until you accept them. Switching
conversations, hiding the page, or starting another turn discards pending results.

The Labs model selector offers:

- **Utility model** (default): use the agent's configured utility model. A fast,
  inexpensive model is usually the best fit for this short, optional task.
- **Session model**: use the model selected for this session.
- **Default model**: use the agent's configured default model, ignoring the
  conversation's model override.

Predictions use your recent messages in the current conversation (up to 16) and
the assistant's final reply, in an isolated, tool-free request with low
reasoning. Tool calls, tool results and the assistant's progress updates are
skipped, and long messages keep their endings. They cannot run tools, retrieve memory, or send messages. An
unavailable selected model skips the suggestion rather than silently switching
to another model. Enabling the experiment can add model usage and cost; existing
model configuration, provider credentials, and session access rules still apply.

## Composer capability menu

Select **+** beside the chat composer to open attachments and session capabilities in one menu. Available attachment choices appear first, above the session capability controls:

- **Skills** enables or disables individual skills for this session.
- **Plugins** enables or disables configured MCP servers for this session. For a server marked **Needs attention**, select its name, then **Show details** to read the error.
- **Web search** enables or disables managed web search plus native OpenAI and Codex search for this session.
- **Plugins → Manage plugins** opens the Plugins page.

These controls are sparse session overrides, like the model and thinking settings in the chat header. A capability with no override inherits the current agent or global configuration, and OpenClaw applies the resolved values when the next run materializes its tools and skills. When you customize a tool setting, open **+ → Tools for this session** to see your saved choices. Select **Restore tool defaults** to clear them all for this session.

When `tools.web.search.enabled` is `false`, **Web search** stays off in Chat and New session. The disabled control explains the global setting. If a session has an older enable override, selecting the control clears that override while search stays off. An explicit session disable remains saved.

Choose **Media** in Chat or New session to select existing images and videos together where the browser supports mixed selection. On iPhone and iPad Safari, choose the single **Add attachment…** row instead; Safari’s native source menu offers library, camera, and file access. Image-only composers keep their image-only picker and reject video attachments. Selecting media stages it in the draft; it does not send the message.

Camera and general-file behavior are unchanged: Android Chrome, Edge, Firefox, and Samsung Internet send **Camera** straight to the device capture input, without opening a web-camera preview first. Desktop browsers keep the preview, capture, and retake flow. iPhone and iPad Safari use their native source menu without a duplicate **Media** choice. Embedded native hosts keep their existing capture behavior. Canceling capture leaves the message draft unchanged.

Video files selected in Chat or New session show a small local frame preview with a play badge beside the filename. The slot keeps its size while loading. If the browser cannot decode the video promptly, the play icon remains. Removing the attachment releases its preview; generating the preview does not upload the video.

When a selected video exceeds the attachment limit or the remaining batch budget,
select **Compress to fit** to prepare a smaller copy on your device. Compression
starts only after you choose it; ordinary files and videos that already fit stay
unchanged. The encoder loads on demand and runs in a background worker, with
per-file progress while you keep typing. Remove the file to cancel. Nothing is
uploaded until preparation finishes and you send the message.

Compression re-encodes a copy, targets the displayed orientation, and limits the
longest edge to 1920 pixels and frame rate to 30 fps. The original file is never
changed. The final bytes must fit the advertised per-file and batch limits. A
compression failure keeps the card with **Retry compression**; removing it cancels
preparation. Retrying does not add codec support. Trim the video, choose a smaller
file, or try another browser if preparation still fails. See
[Video preparation compatibility](/web/control-ui/chat#video-preparation-compatibility) for output
formats, evidence, and remaining gaps.

In **Plugins**, administrators can select **Add MCP server** and choose a scope. **This session** saves the server definition globally but disabled by default, then enables it only for the current session. **Everywhere** saves the definition enabled globally. Transport, authentication, and other server-definition fields are always global. Session policy can override server enablement and deny individual tools.

Select an MCP server's row to expand its tools inline; its switch enables or disables the server. Toggle individual tools in the expanded list once a run has discovered them. Before that, the list explains why it is empty rather than reporting zero tools: a newly added server has not connected yet, a connected server has not finished listing its tools, or the runtime catalog predates a config change. Sessions that run on the Codex harness keep their MCP connections inside Codex, so their tools do not appear here.

If a server's tools are already expanded, the list refreshes when the current session's run finishes; you do not need to collapse and expand it to see newly discovered tools.

Capability toggles stay disabled until the Gateway, session, and runtime config are loaded, and read-only operators cannot change them. If your account cannot read plugin configuration, **Plugins** explains that its settings are unavailable instead of showing an empty server list. Adding a server requires administrator access. See [Connect MCP servers](/tools/mcp) for the Settings, CLI, and config paths.

Switching capability views focuses the first menu item after the new view renders, while preserving any newer focus choice you make.

## Video preparation compatibility

**Compress to fit** is local, pre-upload preparation in the Control UI's Chat
and New session composers. It is separate from the Gateway's post-upload
[playback renditions](/nodes/media-playback#lazy-playback-renditions). A playable
original, a visible thumbnail, or successful Gateway playback does not prove
that this browser can compress the recording. Native composers need their own
transport and lifecycle proof; a shared worker or embedded WKWebView result is
not native-app qualification.

### Output and input boundaries

The worker prefers MP4 when its H.264 and, for inputs with audio, AAC encoder
checks succeed. Otherwise it checks VP9 and Opus for WebM. These are candidate
paths, not a browser support table:

| Output | Video | Audio, when present | MIME         | Extension |
| ------ | ----- | ------------------- | ------------ | --------- |
| MP4    | H.264 | AAC                 | `video/mp4`  | `.mp4`    |
| WebM   | VP9   | Opus                | `video/webm` | `.webm`   |

Source AAC may be transcoded to Opus on the WebM path. Neither path is lossless
by default. Usable audio does not establish APAC or spatial-audio preservation;
HDR/color preservation also needs separate evidence.

A container such as MOV can hold several different tracks. Container recognition
alone does not establish decoder availability. At the baseline below, the worker
requires exactly one video track, a finite positive duration, available output
encoders, and a valid conversion with **no discarded tracks**. A decodable video
and AAC track can therefore still be refused if another track is unsupported.
Do not classify every MOV, HEVC recording, or Apple device as unsupported from
that refusal. See [Mediabunny's format/codec guide](https://mediabunny.dev/guide/supported-formats-and-codecs)
for the distinction between containers, codecs, and browser capabilities.

### Evidence baseline

Source inspected at OpenClaw
[`068f9a75733f9f55b8393077729550f3b87d99a3`](https://github.com/openclaw/openclaw/commit/068f9a75733f9f55b8393077729550f3b87d99a3),
with UI Mediabunny **1.61.4**:

- The [worker](https://github.com/openclaw/openclaw/blob/068f9a75733f9f55b8393077729550f3b87d99a3/ui/src/pages/chat/components/chat-attachment-video.worker.ts)
  selects the output paths above and rejects discarded tracks. This is source
  inspection, not a physical-device or current-candidate conversion run.
- The [existing browser test](https://github.com/openclaw/openclaw/blob/068f9a75733f9f55b8393077729550f3b87d99a3/ui/src/e2e/chat-video-compression.e2e.test.ts)
  uses a repository MP4 fixture with 256 KiB of padding and a 128 KiB test budget. It
  exercises real preparation, bounded nonempty output, playback dimensions and
  duration, draft/IME behavior, retry, and cancellation through a mock Gateway.
  Playback is **muted**. It does not establish audible audio, A/V synchronization,
  physical Apple behavior, or a particular output codec merely by accepting
  either extension. Controlled missing-encoder coverage is not a browser
  capability measurement. These tests were inspected, not rerun for this baseline.
- [#172844](https://github.com/openclaw/openclaw/pull/172844) reports a
  3,091,704-byte input converted to 752,337 bytes under a 1 MiB budget with
  VP9/Opus, and a rotated case producing 540 × 960 output. Its final head is
  `8d14e2b5e47fe89a50b5c5304c857f89753f8ca1`, with Mediabunny **1.61.0**.
  The report does not bind those earlier size/rotation measurements to an exact
  run revision. These are author-reported historical results, not independently
  executed qualification here. Exact recording/processing versions, fixture provenance,
  and listening/sync evidence are incomplete; do not transfer them to current main.
- The H.264/AAC/additional-APAC rejection reported in
  [#180550](https://github.com/openclaw/openclaw/issues/180550) used a beta.3-based
  backport and Mediabunny **1.61.0** in isolated Chromium. Its exact candidate
  revision was not supplied there. It is a reported **REFUSAL**, not a current-main
  APAC reproduction, physical-Apple run, or successful compatible copy.

### Qualification outcomes

Use these outcomes separately for each executed input/surface pair:

| Outcome                   | Meaning                                                                          |
| ------------------------- | -------------------------------------------------------------------------------- |
| PASS-THROUGH              | Input bytes are unchanged; not compression proof.                                |
| SUCCESSFUL CONVERSION     | Encoding occurred and the agreed checks passed.                                  |
| DISCLOSED-LOSS CONVERSION | Encoding and checks passed after accepted, specific loss disclosure and consent. |
| REFUSAL                   | Preparation actually rejected the input; not compatibility success.              |
| UNTESTED                  | No qualifying execution exists. Unknown is not unsupported.                      |
| BLOCKED                   | A named prerequisite is missing; record it and the next owner/action.            |

### Proposed successful-conversion minimum

The following is a **proposal for agreement**, not an accepted support promise
or completed matrix. No operator/device booking or WKWebView-host access is
confirmed in this baseline. Input descriptions are targets, not probed track
facts. Every row still needs the evidence record below; actual versions,
capabilities, budgets, sizes, and outputs are unmeasured. A pass-through or refusal
cannot satisfy a row once successful conversion is agreed as required.

| ID  | Recording target → processing surface                                                            | Current outcome and missing prerequisite                                                                  |
| --- | ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------- |
| C1  | iPhone H.264/AAC portrait and HEVC/AAC SDR landscape camera inputs → physical iPhone Safari      | BLOCKED: consenting device operator and fixtures.                                                         |
| C2  | Audible iPad screen recording, with orientation coverage → physical iPad Safari                  | BLOCKED: consenting device operator and fixture.                                                          |
| C3  | Apple H.264 and HEVC camera/screen fixtures → macOS Safari                                       | BLOCKED: macOS/browser operator and fixtures.                                                             |
| C4  | Identified fixture → existing macOS WKWebView host's actual Control UI preparation path          | BLOCKED: identify host, access owner, operator, and fixture.                                              |
| C5  | Apple camera fixture → Windows Chrome                                                            | BLOCKED: Windows/browser operator and fixture.                                                            |
| C6  | Apple screen-recording fixture → Windows Edge                                                    | BLOCKED: Windows/browser operator and fixture.                                                            |
| O1  | Actual MP4/H.264/AAC output in a capable browser; may reuse C1–C6                                | UNTESTED: verify capabilities and execute with audible content.                                           |
| O2  | Actual WebM/VP9/Opus output, including AAC-source audio, in a capable browser                    | UNTESTED: verify capabilities and execute; existing Linux Chromium infrastructure is only a candidate.    |
| M1  | Genuine redistributable AAC/APAC input → physical Apple Safari and a qualified WebM-path browser | BLOCKED: mixed-track policy, fixture, and operators; only if that policy is accepted.                     |
| H1  | Apple HEVC/HDR → physical Apple Safari and macOS Safari                                          | BLOCKED: HDR fixture/operators and preservation proof or separate acceptance of disclosed SDR conversion. |

This is not an exhaustive cross-product. Android, other desktop, VP8/VP9/Opus,
and native-client qualification remain subsequent umbrella slices, not erased
requirements. Proposed ownership: Vitor or a maintainer nominates consenting
physical-device/browser operators; device/access owners approve hands-on tests.
The preparation
implementation owner prepares the device runbook and reconciles conversion
evidence. A documented remote-test route is not an allocated environment.

### Evidence record and runbook

For **each row**, retain one record with:

- Recording device/model and recording OS/version, or synthetic/public provenance
  and redistribution license; camera versus screen recording.
- Actual input container and all video/audio tracks, including AAC/APAC where
  present; orientation/rotation, aspect ratio, and SDR/HDR facts.
- Separate processing OS, browser/app version, and surface; exact OpenClaw,
  dependency, and candidate revisions; measured decoder/encoder availability.
- Applicable budget and input/output byte counts; actual output container, codecs,
  MIME, and extension. Do not fill these from the requested encoder alone.
- Exercised boundary, outcome, public-safe evidence link and fixture hash,
  remaining limitation, operator/access owner, and next action. Label evidence
  author-reported, independently inspected, or actually executed. Unavailable
  fields stay unknown with a reason, not an inferred pass.

Use an over-budget recording or the existing controlled test budget. Never raise
production upload limits to obtain a pass. Padding can exercise admission, but
does not establish realistic audible content or prove that encoding occurred.

1. Confirm nonempty output within the applicable budget, unchanged admission
   safeguards, and the actual container/codecs/MIME/extension.
2. Play the copy on the named target. Listen **unmuted** to known expected content;
   automated audio checks support, but do not replace, listening. Use beginning
   and end synchronization markers. Proposed tolerances are at most **100 ms**
   A/V offset/drift and **250 ms** duration difference; record acceptance or a
   justified fixture-specific tolerance before declaring success.
3. Check duration, upright orientation, aspect ratio, no unintended crop, and
   explicit HDR/color/spatial findings. Keep the original bytes unchanged and
   recoverable; usable stereo audio does not prove spatial preservation.
4. Exercise cancellation, removal, retry, failed preparation, draft/session
   replacement, and the ready-result lifecycle. Preserve text/other attachments
   and prevent a removed or stale result from being sent.

Synthetic unknown-codec tracks are not genuine APAC reproduction. Publish only
redistributable fixtures and safe hashes/evidence. Do not publish credentials or
private originals, recordings, paths, configuration, conversations, screenshots,
or runtime logs. Keep the checkpoint's source/candidate revisions, evidence
provenance, proposed/accepted decisions, row outcomes, gaps, owners/access, and
next action current.

### Outstanding compatibility decisions

[#180550](https://github.com/openclaw/openclaw/issues/180550) still needs an agreed
mixed-track policy and qualification matrix. Diagnostics and this documentation
do not make rejected recordings convertible. If maintainers reject an AAC/APAC
compatible-copy fallback, record that decision and the unresolved compatibility
gap. All-track preservation through supported capabilities, dependency support,
or another accepted remedy still require investigation. Missing hardware or a
fixture does not make that outcome optional. A real platform limitation leaves
a failed/blocked cell and an outstanding support/scope decision, not a pass.

The [compression foundation](https://github.com/openclaw/openclaw/pull/172844),
[card/progress/retry flow](https://github.com/openclaw/openclaw/pull/179007),
[named-error proposal](https://github.com/openclaw/openclaw/pull/180319),
[picker discovery](https://github.com/openclaw/openclaw/issues/180298), and
[M4V playback policy](https://github.com/openclaw/openclaw/pull/172163) have distinct
owners. The closed [cross-client playback foundation](https://github.com/openclaw/openclaw/issues/115590)
does not qualify pre-upload conversion. Initial diagnostic, compatible-copy, and
documentation PRs only advance the umbrella. Completion requires the agreed
compatibility outcomes and successful-conversion cells, or an explicit maintainer
scope change; implementation gaps, hardware gaps, and optional follow-ups remain
separate.

## Emoji shortcodes

In Chat and New session, type a colon followed by an emoji name, such as
`:smi`, to see a compact list above the shortcode. The list sizes to its matches
and stays inside the viewport. Use the up and down arrows
to choose a match, then press Enter or Tab to insert it. You can also click a
match. Escape dismisses the suggestions without changing your draft. Selecting
an emoji does not send the message.

Typing a recognized complete shortcode, such as `:smile:`, inserts its Unicode
emoji directly into your draft. Code spans and code blocks, URLs, escaped
shortcodes, and unknown names stay literal. Existing messages are not rewritten.
You can still paste emoji or use your operating system’s emoji keyboard; there
is no separate emoji picker in the composer.

## JSON in chat

Completed JSON objects and arrays in assistant messages and code fences share a
**Tree** view with expandable nested values and a **Raw** view of the original
source. **Copy** copies the source in either view, preserving duplicate keys,
large numbers, and escape sequences. Raw keeps the usual long-code preview,
reveal control, and word wrapping. Chat find matches both the original source
and key/value pairs as shown in Tree, such as `"status": "ready"`. If only the other
view contains the match, Find switches to that view to show it.

Unfinished streaming fences, invalid JSON, and JSON beyond the tree rendering
budget stay readable as source. User-message fences remain plain code that wraps
long lines; when a line wraps, a toggle in the block's corner switches to
horizontal scrolling and back. Passive previews have no interactive controls.

## Chat behavior

Press Ctrl+F (Cmd+F on Mac) in the chat composer to find text in the conversation.
Search matches displayed session titles together with the words around them.
The original session reference remains searchable too.
If a match is inside a closed Markdown section, Find opens it to show the matching
line. A match in the section heading alone leaves the section closed. If the
first match is out of view inside a wide table, an unwrapped code block, or a JSON
tree, Find scrolls that content to show the match.

Active-run progress stays in the transcript rather than repeating a **Working…**
row inside the composer. The composer keeps its **Stop** control and
screen-reader run announcements; subagent-wait details remain above it.

The model picker displays your selected preference, even while a reply is sending,
preparing, or streaming. You can change the model and reasoning effort without
interrupting that reply. Successfully saved choices apply to ordinary queued
messages that have not started; explicit per-message overrides keep their existing
precedence. The current turn keeps its execution settings, and its recorded model
(including any fallback) does not replace the picker label.

During a model change, model and effort controls wait for the new model’s supported
settings. Fast mode and context-window changes remain unavailable during an active
reply. Read-only, disconnected, and unavailable-backend protections still apply.
Sending does not reload the cached model catalog; catalog loading and refresh
feedback stays in the picker.

New session shows the agent's known default model while the model catalog loads.
Model choices are cached in memory for the current connection, agent, session,
and account, so reopening a picker or returning to a draft can show them
immediately. Catalog and account changes invalidate these copies; reconnecting
loads current choices again. Reopening a picker after a reported cooldown expires
checks readiness again. A catalog refresh keeps existing controls visible,
and the Gateway still validates the model and account when starting a run.
Native session activity reuses the same choices until its model or account binding changes.
Repeated changes while a model lookup is pending are collected into one
follow-up lookup for the latest choices.

Loading chat history does not disable the model picker. In **Settings > Models**,
the primary-model picker opens as soon as model rows are known; selecting a new
default still waits for configuration readiness and mutation access.

Catalog refreshes update the open conversation's model and context facts without
reloading unrelated session lists. The shared session store applies lifecycle row snapshots to existing active
members locally. Membership or configuration changes and events without a row
snapshot refresh the affected lists through its paced event scheduler.

Chat refreshes its available commands after skill selections or session settings
change. Repeated changes share one pending refresh per conversation and connection;
if a read is already running, one follow-up read picks up the latest changes.
Older results cannot replace the current command list.

If a New session model lookup does not finish within 30 seconds, the controls
show **Models unavailable**. Open the model picker to retry; your draft stays
in place. A retry waits for the earlier lookup to finish before starting more
work, and its 30-second deadline includes that wait. Reconnecting clears pending
lookups from the previous connection.

When you open an existing session, the conversation appears before supporting
panels and pull-request details load. You can start typing as soon as its identity
is resolved, while the transcript still shows its loading skeleton. The same
composer keeps your draft and focus when the conversation appears. You can send
ordinary messages and attachments while history loads: the message enters the
outbox immediately, leaving the composer ready for your next draft. The open
chat confirms its current session and conversation branch before delivery
continues automatically. Switching chats keeps queued messages tied to their
original conversation. If history fails to load, the queued message stays
available while you resolve the history error. Goals and other slash commands
wait for history; `/stop` and `/approve` remain available. The initial task progress
read reserves only its card slot; the transcript and composer stay available.

When you open a short chat link, identity prepared during the current connection
can make the composer ready sooner. The original link stays in place until the
session lookup confirms the same conversation and its current title.

Other conversations warm only when you hover or focus their navigation entry,
after the visible transcript is ready. Simply connecting does not fetch unopened
conversations.

Background refreshes for saved sidebar filters, groups, automation status, and the
Notifications panel wait until the conversation appears. The progress card refreshes after
the transcript paints. Changing a filter or opening a
group-targeted New session remains immediate.

Panes share outbox recovery for the same conversation. Activity in another
conversation does not restart that recovery; reconnecting checks every saved outbox.
In **Notifications → System**, an outbox item shows the conversation title when
available or **Conversation** otherwise. Select **Review** to open that
conversation without sending or discarding the message.
Messages refused while an agent prepares after a Gateway restart stay queued and
retry automatically, including after the five-minute request deadline. Retries
keep the original conversation and message identity. Remove the queued message
to cancel delivery.
Memory-only messages retained after a storage failure share that conversation queue
and remain available when you leave and reopen the conversation in the same tab.
They also hold automatic update reloads until sent, saved, or discarded. If Refresh
is blocked, choose **Review pending input** to copy its text or download its
attachments, even while the chat is locked for an update. **Keep in this tab**
leaves the message protected. **Discard local copy and refresh** removes only
the reviewed copy; other pending input still blocks refreshing. Manually closing or reloading the browser tab can still lose memory-only
messages.

Files remain in the composer while a submitted message waits for attachment
storage. If you begin another draft during that wait, saving the first message
removes its unchanged files unless another pending submission still owns them.
Your newer text and added or replaced files stay in the composer. A storage
failure keeps those files available for retry.

On wide desktop panes, a compact rail of horizontal marks sits in the transcript's left gutter only when the conversation exceeds the visible height. It gently fades in as the conversation grows and hides again if the whole conversation fits after a resize; reduced motion disables the fade. Hover for a short message preview, or click a mark to jump to that message. Tab focuses the rail; arrow keys move between marks, Enter or Space jumps, Home and End select the endpoints, and Escape dismisses the preview. At rest, all marks are identical 8 × 2px strokes at 10px spacing. They stay faint; marks for messages currently visible in the transcript light up together as you scroll. Hovering a mark grows it to 32px and lights only that mark in text color, with progressively shorter strokes across three neighbors on either side. The wave and highlighted mark stay in place while the pointer moves onto the preview card. Leaving the rail and card, or pressing Escape, clears the wave. The other marks keep their resting colors. Outside that hover range, widths stay fixed. An empty message preview shows “Preview unavailable.” Each visible user message has a mark, and assistant messages from the same run share one mark. Tool calls, results, and progress alone do not create marks. An assistant mark jumps to the first currently displayed response in its run and previews the latest displayed response. Its identity stays stable as streaming output becomes persisted history, and its current-position highlight follows later response content in the same run. The rail covers loaded history; messages without run identity retain their transcript grouping. Long rails scroll internally within 45% of the viewport height, with fades only at ends that hide more messages. Scrolling the transcript keeps the current mark visible; you can also scroll the rail to explore other messages. The rail stays hidden on mobile, in narrow or short panes, and when your saved message width leaves too little gutter space. A jump briefly tints the target message with a soft background, fading over 1.2 seconds without a border or ring. Reduced motion disables mark transitions and shows the target tint statically for one second.

Session dashboards follow the selected conversation's agent, including when multiple agents each use a `global` session. Split panes keep their owners separate; panes showing the same agent and conversation share dashboard updates.

Automatic session titles describe the topic or intended task in your first message.
The naming model is asked for a plain-text label of that message, not of injected
harness or project instructions, and not a copy of the input's JSON wrapper.
They are generated separately from the agent's work, so a title is not a completion
status or a report of tool access. Existing titles and manual names are left
unchanged; click a title to rename it. A connected conversation without a saved
session record keeps its ordinary title. Renaming requires that record and the
appropriate access.

Worktree creation waits up to 30 seconds for a title, then proceeds while naming
finishes in the background. A late title still updates the session without
renaming its local Git branch. If the checkout kept its fallback name, the
session's first publication uses the title for the pushed branch
([managed worktrees](/concepts/managed-worktrees)). Concurrent naming requests share the same work;
if that request fails, a waiting dashboard request retries once. Naming starts
when the first reply begins; if it fails while that reply is still running, as on
a model server that handles one request at a time, it retries once after the turn
ends. If naming still fails, OpenClaw does not save a title. The session shows a
shortened version of the first message if it has text. The next message triggers
another naming attempt unless you set a custom name first.
The Gateway logs a warning when chat naming fails.

Collapsed tool rows keep the tool label visible and truncate long summaries with an ellipsis. Completed answers stay visible outside collapsed work, including when a later Gateway notice arrives. The completed response footer keeps the final answer's timestamp when earlier tool activity is restored after a reload. Expand a tool row to inspect its command, path, or query. Inspect subagent status from the parent conversation with `/subagents list` and `/subagents info <id|#>`, or read recent child messages with `/subagents log <id|#>`. See [Sub-agent slash command](/tools/subagents/slash-command).

While the agent works, its latest tool-activity disclosure shows the current
operation's purpose instead of operation counts. Within that disclosure, each title
gets three seconds to read before a newer title replaces it; rapid calls keep only the newest
pending update. The last purpose stays visible between tools, without a running
ellipsis after that operation ends. The row stays expandable throughout. Failed
or blocked operations and the end of the run bypass the hold, and settled activity
returns to counts, or to a lone workflow's own row as described below. A new
disclosure after inline narration starts with its own
current purpose rather than moving an older operation across the narration.
Reduced motion disables the title transition.

Tool activity summaries count the operations inside a workflow rather than counting its wrapper again. A workflow whose recorded calls are all routine, such as plan or progress updates, is counted itself instead. Once it is no longer the live activity, activity that consists of one such successfully completed workflow shows that workflow's own titled row rather than a count; expand it for the routine calls and **Tool input**. A workflow that failed, was blocked, has no recorded outcome, or went through an approval review keeps the counted row with its status. Execution calls show the agent-provided purpose when available; titles describe intended work, while results determine success or failure. Recorded child calls appear under their operation instead of as separate peer rows. Expand the operation to inspect its children, then expand a child for its command, full output, and reported exit status. **Tool input** retains the wrapper's source and output. Collapsed operations include failures from their children, even when the wrapper or later calls succeed. Error messages and diagnostic paths stay inside the expandable tool details. Nested relationships use recorded call metadata from the same run and survive reloading; calls without an available, unambiguous parent stay separate. Untitled command previews flatten line breaks and truncate long commands; expanded details retain the original source.

Native Codex Code Mode calls show **run JavaScript** when no purpose is available. Expand **Tool input** to read the source. Captured text-block responses display their text directly, and completed command envelopes show readable output with nonzero exit codes kept visible. JSON output is indented without changing number or string values. **Raw details** retains the original response, including execution metadata. For long results, choose **Show full output** to inspect the complete response; copy and download preserve those captured bytes.

Filesystem paths and credential-shaped values remain readable in tool activity and conversation text. Logs and diagnostic exports retain secret masking. Compact tool labels shorten macOS, Linux, and Windows home-directory prefixes to `~` while retaining the directory and filename.

Retries stay in the working claw row: **Retrying…**, **Retrying in …s** when the runtime supplies a deadline, or **Trying fallback model…**. Attempt failures stay out of the conversation while automatic recovery continues. A terminal failure leaves one notice in the thread and preserves any partial reply. Identical failures without a user message between them share one notice with a repeat count. A recovery card explains what stopped the reply and shows the actions available for that failure. For example, **Choose another model** opens the picker without resending, and **Try again** continues from the failure rather than replaying the original prompt. If the card offers **Open Models**, it opens Models settings in the app for the affected provider and the chat’s agent. It does not start sign-in or change credentials. If OpenClaw temporarily can’t check your sign-in, wait a moment, then use **Try again**. These failures don’t require signing in again. If the chat’s selected saved login is unavailable, the card explains how to choose another login instead of offering **Try again**. Unrecognized failures show a generic explanation with the provider's redacted error message underneath while the failure is live. Reopened history shows the generic explanation only. Drafting, using another chat, or receiving background plugin updates leaves the current recovery card alone. If a later background failure takes over recovery, the earlier explanation stays visible without its buttons. Sending in the same chat removes the earlier recovery cards before the Gateway answers, even if the send is rejected. The partial reply stays, and a rejected outgoing message keeps its own **Not sent**, **Retry**, and **Discard** controls. Discarding the rejected message does not bring back the card. With browser storage available, reloading an ordinary chat does not bring it back either. Without browser storage, and in Incognito, dismissal stays in the open pane only. Failures shown only as a text row can stay in the thread.

When scheduled retry is available, the card offers **Try at [time]** instead of **Try again**. Keep the chat open to retry once at that time. If the reset time passes with no retry scheduled, **Try again** becomes available. The card keeps its explanation and shows the time, then counts down in the last minute. **Cancel**, **Stop**, Escape, or `/stop` in the pane where you set the retry cancels the wait. Cancelling the wait or editing the draft restores **Try at [time]** while the chat is still on the limited route and the reset is still in the future. Changing models, leaving the chat, disconnecting, or receiving newer input also cancels the wait. Before the reset, a confirmed switch to an eligible model on another provider replaces **Try at [time]** with **Continue**. A confirmed switch to another eligible provider also offers **Continue** when the original provider did not give a reset time. Switching to another model on the same provider keeps **Try at [time]** available because those models may share the limit. Switching models does not resend anything; select **Continue** to resume the reply. Returning to the chat or reconnecting does not restart the timer. When the time arrives, the chat sends the same continuation as **Try again** and dismisses the card. After that, you can stop the reply from any client with permission to stop the session.

Failed and timed-out turns also show the available failure reason in the sidebar's compact summary and run-error tooltip, including while a session refresh is still catching up. A run-error banner remains available when its durable thread notice has not loaded; once that notice is present, the duplicate banner is hidden.

Other chat error banners, including cloud runner startup failures, show short messages in full. Use **Copy error** beside **Details** in the header to copy the complete diagnostic received by the UI, even while collapsed. **Details** appears only when the complete diagnostic adds information beyond the preview, such as additional lines or text shortened for the preview; repeated lines and whitespace-only differences do not add details. Open it to read and select the complete diagnostic. The disclosure works with Enter or Space; the expanded text wraps long lines and can be scrolled with the keyboard. Copying does not open or close the details, and neither copying nor expanding an error retries the failed operation. Retry and other recovery actions remain separate from the disclosure.

When an active run compacts the conversation while your next message is being prepared, OpenClaw follows the verified continuation automatically, even if the earlier run finishes before preparation does. This keeps the original message and send identity without displaying a retry error.

When a reply fails and its thread notice is unavailable, the card above the composer shows the redacted error on one line, cut off with an ellipsis when it does not fit. It has no details or expansion control; **X** dismisses the card. Sign-in failures offer **Open Models**, and busy-state failures offer **Check status**. If the conversation changes before your message can run, OpenClaw does not redirect the message to a replacement conversation. Select **Refresh** to load the updated history without replacing your draft, then send the message again. Reporting a bug remains available from Help.

<AccordionGroup>
  <Accordion title="Send and history semantics">
    - With the composer caret at the start, ArrowUp recalls earlier prompts and ArrowDown returns to your draft. Reloading a regular chat while browsing earlier prompts restores your unsent draft, not the prompt on display. Each new traversal includes newly loaded history; an active traversal keeps its order. Recall keeps up to 100 distinct user prompts. When you reach the oldest loaded prompt, ArrowUp can read older pages without adding them to the transcript or moving your scroll position. If three pages contain no new prompt, press ArrowUp again to continue or ArrowDown to return. Assistant replies and tool activity do not count toward the limit. While disconnected, recall skips prompts whose complete text still needs to be fetched; those prompts become available again after reconnecting.
    - `chat.send` is **non-blocking**: it acknowledges admission with `{ runId, status: "started" }` and the response streams via `chat` events. An optional `messageSeq` identifies an already committed transcript position; it is omitted when input remains only in accepted custody. Trusted Control UI clients may also receive optional ACK timing metadata for local diagnostics.
    - Quick sends skip the progress label. If the first delivery attempt takes time to start, the outgoing row shows **Waiting to send** with **Discard** to remove the local copy. While awaiting acceptance, the row shows **Sending…** in place of its timestamp until the Gateway acknowledges it or the matching input appears in history. A reconnected row waiting to replay also shows **Waiting to send**, without offering a manual retry: the earlier attempt may already have reached the Gateway. While disconnected, it shows **Waiting for reconnect**, not a delivery-review state. After reconnecting with the same identity and recovery scope, attempted pending messages resend in queue order with their original submission keys, including the first message of a new session. A rejection shows **Not sent** with **Retry** and **Discard**. Discarding a pending copy does not undo or cancel accepted Gateway work. See [Offline and reconnect](/web/control-ui/offline-and-reconnect).
    - Chat uploads accept images, videos, and other files. Images keep the native image path; other files are stored as managed media and shown in history as attachment links. Files appear in their final composer slots as soon as preparation starts, with a per-file progress fill and an in-place error icon if reading fails. Before sending, use **Remove attachment** at the corner of a staged attachment, including one still being prepared; the control supports touch and keyboard input in both Chat and New session.
    - Opening a Markdown attachment (`.md`, `.markdown`, or a Markdown MIME type) in the side panel shows formatted headings, lists, tables, and code blocks. HTML attachments open a sandboxed page with a **Source** switch; other text attachments stay literal. HTML attachment previews accept up to 2 MiB of UTF-8 content; other text previews keep the 256 KiB limit. All retain the original download link; Markdown does not execute embedded HTML or automatically load remote images.
    - Same-origin PDF attachments up to 16 MiB open in a native reader that fills the side panel. Background download-link renewal keeps the reader’s page and zoom when the document is unchanged. Unavailable or oversized previews offer the original download instead; external PDFs and Office documents remain download-only.
    - Staged attachments scroll horizontally when they no longer fit. Faded edges show where more attachments remain, including after adding files or resizing the composer.
    - Re-sending with the same `idempotencyKey` returns the cached acknowledgment when available, or `{ runId, status: "in_flight" }` for an active submission and `{ runId, status: "ok" }` for a recorded submission without a live owner. A recorded user message or durable input receipt prevents another dispatch or transcript append even after a Gateway restart or cache expiry; attachments, commands through `chat.send`, and per-message overrides follow the same rule. Reusing that key with different content returns `chat-request-conflict`. A duplicate acknowledgment confirms acceptance, not successful completion, and preserves any other active response, tool activity, and Stop target in the same conversation.
    - `chat.history` responses are size-bounded for UI safety. When transcript entries are too large, Gateway may truncate long text fields, omit heavy metadata blocks, and replace oversized messages with a placeholder (`[chat.history omitted: message too large]`).
    - Long tool output uses 2,000-character text previews in history. Complete structured results keep their existing display limit so source cards and embedded views remain available. Choose **Show full output** to load the captured result on demand; copying or downloading from that view uses the full result. User and assistant text keep their separate display limits.
    - When a visible assistant message was truncated in `chat.history`, the Control UI automatically fetches the full display-normalized transcript entry through `chat.message.get` by `sessionKey`, active `agentId` when needed, and transcript `messageId`. The preview remains visible while the entry loads; recovered text replaces it inline.
    - Image previews reserve their space while loading. New uploaded images retain their pixel dimensions in saved messages. Previews without dimensions use a temporary 3:2 placeholder, then adopt the decoded image’s aspect ratio without letterboxing; uploaded dimensions also update an already-visible preview. Single images retain that ratio when returning from Settings or reloading the conversation. Open an image to enlarge it.
    - Assistant/generated images are persisted as managed media references. New clients resolve their stable artifact ids through authenticated `artifacts.download` and receive short-lived, exact-resource media URLs, so reloads do not depend on raw base64 payloads or reusable credentials in image URLs. The chat uses bounded thumbnails for still images. When an opaque photo exceeds the preview byte limit, the Gateway tries stronger compression before reducing its dimensions. GIF attachments load their original bytes inline so they animate without opening the image viewer. See [Image viewing](#image-viewing) for how display renditions and original-file actions differ.
    - The Gateway prepares `chat.history` for display, stripping inline directive tags (for example `[[reply_to_*]]` and `[[audio_as_voice]]`), plain-text tool-call XML payloads (`<tool_call>`, `<function_call>`, `<tool_calls>`, `<function_calls>`, and truncated blocks), and leaked ASCII/full-width model control tokens. Stored assistant history honors explicit visibility, phase, and delivery facts first. Otherwise, an answer consisting solely of `NO_REPLY` is hidden regardless of casing, including inside `<final>` tags with or without preceding inline reasoning. User text is never classified as silence. Heartbeat acknowledgments retain their separate display rules. The Control UI renders prepared history and live output without parsing silence tokens.
    - When a native tool call follows an unphased text group containing only an unfinished tool marker (such as `<` or `<tool_`), live chat and history hide that group. A marker fragment without a following native call remains a terminal literal. Prose and inline or fenced examples keep their existing rendering. Stored message text and tool arguments do not change.
    - During an active send and the final history refresh, the chat view keeps local optimistic user/assistant messages visible if `chat.history` briefly returns an older snapshot; the saved transcript replaces those local messages once the Gateway history catches up. Pending sends in shared sessions remain a single bubble while incremental history catches up, even when another participant's reply arrives first. Saved commentary also replaces its matching live item when incremental history arrives after completion, cancellation, or failure, keeping the progress text in its original place.
    - Your pending prompt stays before its own saved assistant reply even when the reply arrives before history recovery finishes after reconnect; existing saved messages keep their transcript order.
    - Live `chat` events are delivery state, while `chat.history` is rebuilt from the durable session transcript. After tool-final events the Control UI reloads history and merges only a small optimistic tail; the transcript boundary is documented in [WebChat](/web/webchat). After an in-place `/clear` or `/reset`, fresh turns keep their user-before-reply order across live updates, incremental history catch-up, and reload.
    - `chat.inject` appends an assistant note to the session transcript and broadcasts a `chat` event for UI-only updates (no agent run, no channel delivery).
    - Root sessions and ordinary Home-linked dashboard sessions can be pinned. Spawned and nested-child sessions retain their sidebar nesting and reject pin requests. Subagent runs also reject pin requests and do not appear in sidebar navigation.
    - The sidebar lists every loaded active session by agent section and pinned/channel/work/custom/Chats buckets with a single New session action that opens the draft dialog. Opening a visible row moves only the highlight. Sessions can be dropped onto Pinned to pin them, or onto a custom group or Chats to move them; custom groups are collapsible and drag-reorderable, group names and order sync through the gateway, and collapsed state stays in the browser. A new dashboard session asynchronously gets a concise generated title from its first non-command message; explicit names and authenticated sender identity remain separate, so account names are never used as generated titles. When New session creates a worktree without an explicit worktree name, OpenClaw also uses the session label or generated title for its branch name, falling back to a readable crustacean-themed name. Set `agents.defaults.utilityModel` (or `agents.entries.*.utilityModel`) to route this separate model call to a lower-cost model or `{ primary, fallbacks }` chain; if that distinct utility chain is exhausted, title generation retries once with the primary model. Expanding another agent section browses that agent's sessions without leaving the open chat.
    - Search the active transcript with **⌘F** on Mac or **Ctrl+F** on Windows/Linux; Mac **Ctrl+F** remains available for native text navigation. Search includes recovered full-message text and updates when an in-flight recovery finishes. Press **Escape** while search is focused to close it, clear the query, and return focus to the control that opened it. Clearing the search keeps recovered text available in the thread.
    - Thread search in the command palette (⌘K on Mac, Ctrl+K on Windows/Linux, or the search button in the top-left control cluster) searches the authorized active-session scope across configured agents on the Gateway, filters internal child/cron/system rows before result limits, and lists the best visible matches next to navigation commands. The result limit does not restrict which sessions can match. Only actual indexing, unavailable transcript history, or search failures show status messages; more matches than the displayed limit is normal. On the **Sessions** page at `/sessions`, the quick filter searches visible session metadata on the Gateway before pagination, including names, agent identity, model/runtime labels, run status, and goal text and usage. The selected agent (or **All agents**) and **Active / Archived / All** filters still apply. **Limit** sets the server page size (50 by default). Scroll to the end of the list to load more matching sessions automatically, or select **Load more**. Table sorting, grouping, overview counts, and **Rows per page** operate on the loaded rows, not a globally sorted result. **Search transcripts** searches message content across the complete selected session scope on the Gateway, separately from the quick filter and roster page size. Available session titles stay with transcript matches even when their sessions are outside the filtered table. Opening a session link preserves its full UUID identity when session identifiers share a prefix, including after reloading links from Sessions and Worktrees.
    - Each sidebar row keeps direct pin access plus a full context menu for unread state, rename, fork, grouping, archive, and delete. Cmd/Ctrl-click opens the session in a new browser tab. Multi-selected rows (Alt/Option-click, Shift-click for ranges) get a batch menu covering unread state, grouping, archive, and delete; batch Archive asks for confirmation when the selection contains active work, then reports per-session failures while archiving eligible rows, whereas batch Delete keeps its separate idle-or-already-archived eligibility. Archive stays disabled for agent main sessions (including `global` in global scope) and the `unknown` sentinel. For any other session, including one with active work, the Gateway stops and fully drains that session's work before archiving it. The selected archived session stays open with an archived notice and **Unarchive** action; deleting the selected session switches Chat back to that agent's main session. If you switch agents while a rename, archive, delete, or batch update is finishing, its completion preserves the newly selected agent's session list, pagination, and ongoing updates, including in Archived and All views.
    - Channel-linked sessions show their messaging service in the sidebar. Hover or keyboard-focus a session to see its linked conversation, chat type, and available contact or account details. Direct chats can show a phone number, email address, or Matrix handle; channel conversations retain their recorded names, and threads or Telegram topics are identified separately. The **In this session** people chip describes session contributors, not current external group membership. Main and dashboard sessions do not become channel-linked just because they last delivered a reply through a messaging service.
    - In the macOS app, the OpenClaw mark uses the otherwise-empty native titlebar strip next to the window controls instead of consuming a sidebar row.
    - On desktop widths, chat controls stay on one compact row and collapse while scrolling down the transcript; scrolling up, returning to the top, or reaching the bottom restores the controls.
    - The session header shows a small facepile beside the workspace chip when other people are viewing the same session; it lists up to three viewer avatars with an overflow count and disappears when you are alone. On multi-user gateways the header also carries the permanent session owner chip and a facepile of up to four participants who have prompted the session (owner excluded); sidebar rows compress the same information into a pair-stack — owner in front, one peeking participant or a +N count behind (see [Multi-user mode](/concepts/multi-user#reading-the-avatars)).
    - Consecutive duplicate text-only messages render as one bubble with a count badge. Messages that carry images, attachments, tool output, or canvas previews are left uncollapsed.
    - User-message bubbles carry transcript actions: a hover rewind button (confirm popover with a "Don't ask again" option) plus right-click **Rewind to here** and **Fork from here**. Rewind repoints the session to the state just before that message and returns its text to the composer for edit and resend (`sessions.rewind`, `operator.admin`). Files still loading for a draft that rewind replaces are discarded, so they cannot attach to the restored prompt. If you edit the composer or select another file while rewind is pending, your newer draft and attachments stay in place, even if that file is still loading. Fork creates a new session from the active-path prefix before the message, opens it, and seeds its composer with the same text (`sessions.fork`, `operator.write`). A local **Fork from here** on a Draft conversation keeps the copy in Draft. If Draft creation is disabled, the fork is refused without changing the original; you can continue working in the existing Draft conversation. Both actions disable with an explanatory tooltip while the agent is working, apply only to persisted user messages, and are rejected for sessions whose conversation is owned by an external agent harness. Rewind moves chat context only — files and other tool side effects are not reverted — and the pre-rewind transcript remains preserved in the append-only session store. When that store contains multiple transcript branches, open **Versions** from the session **⋯** menu in the active desktop chat header, or from **Details → Versions** on mobile. Each version shows a plain-text preview of its latest message, message count, and recency. A checkmark on the right identifies the current version. A note at the top of the list explains that rewinds or repairs preserve conversation copies. Long histories scroll inside the submenu, and navigating away closes it, including with browser Back. Selecting an inactive version switches the current session back to that preserved path (`sessions.branches.list`, `operator.read`; `sessions.branches.switch`, `operator.admin`). Generated images and files on preserved branches are kept with their messages, so they load again after you switch back. The branch menu refreshes as messages are saved, including replies after a rewind, without a page reload. Branch switching is also unavailable while the agent is working, and selecting the already-active branch is a typed no-op error at the RPC boundary. Open chats follow rewinds and branch switches from other tabs without losing their unsent drafts.
    - For GitHub sessions, **Details → Pull requests** lists pull requests associated with the session’s working branch instead of placing separate bars above the composer. Mentioning or linking a PR in conversation does not create a banner. The sidebar and session hovercard separately include recorded PR publications from the session and its accessible descendants; these task results do not change which branch the publishing controls target. Branch-based PR rows stop appearing when the checkout becomes detached or returns to the default branch; the publication flow separately retains its applicable recorded result. Compact rows show the PR title and status. Open a row’s actions menu for its repository and number, code changes, **Checks**, and **CI monitoring**. The section lists every returned PR, with live (open/draft) PRs first. **Checks** shows passed/failed/running/skipped totals and named checks, with failed and running work first. Expand a GitHub Actions job to inspect its ordered steps, statuses, and durations; skipped checks stay in a collapsed group. Check details load on demand rather than on every background summary refresh. CI details follow the commit shown on the row until the session PR snapshot refreshes. Job links open GitHub for full logs. Checks from other CI services remain visible without invented step details. Use **Back** to return from Checks or CI monitoring to the PR actions. The Gateway polls only sessions visible in a connected Control UI and pushes changed snapshots through `controlUi.sessionPullRequests.changed`; it uses the explicit Control UI GitHub credential or the shared process-environment fallback for this read-only preview. When the GitHub API rate limit is hit, rows keep the last known status and show a warning that the status may be out of date; dismissing a row hides it for that session in the current browser profile. On desktop, **Environment** keeps the branch and Worktree badge on the first line, with available diff counts and **Create PR** below. Its ellipsis menu shows eligible publishers under **Publish as**, with a checkmark on the selected account, plus **Hide**. When counters are unavailable, **Create PR** stays available without invented counts. A sole personal account still requires the explicit **Publish as @account** action in the menu. The menu preserves confirmation details, errors, and recovery for the original request; **Retry** opens those recovery controls rather than creating a new publication. **Review** opens the existing publication details when applicable. After publication succeeds, Environment returns to its branch row and the receipt and detected PR appear in **Pull requests**. Mobile keeps its separate publication page with its account selector and publication controls. Connection setup stays in Settings. The controller records read, publish, and confirmation activity separately. Publication only begins after an explicit request. Shared publication status reads the existing receipt instead of replaying Publish. Reconnect restores the latest applicable shared receipt, and a lost acknowledgement can be looked up by its original invocation key. Committed receipt changes refresh that scoped view through session events, without another polling loop. If GitHub cannot refresh a cached PR snapshot, the row marks that state unavailable instead of presenting it as current. Automatic PR refresh hints wait for five seconds of quiet per session; explicit refresh requests are sent immediately. The Gateway coalesces forced refreshes for each watched session within a ten-second window, with one trailing refresh, while switching sessions or hiding the tab updates the watched set immediately. Local Git facts are shared by checkout across sessions and clients; refresh revalidates the relevant refs and staged index instead of discarding unchanged facts. Unstaged-only diff counts update on the five-minute fallback. Recovery keeps an unfinished Git transaction pending without blocking settlement of publication receipts for independent workspaces. The Gateway-owned broker derives the repository and branch from session ownership, verifies the selected connection rather than using the preview credential, and returns the pull request URL or an actionable typed failure. Personal publication requires an idle, reconciled workspace and current write access to the session. Repository-only sessions publish an accepted Git-normalized checkpoint while their worker is idle or after Stop, without creating a Gateway checkout. Remote sessions sourced from a Gateway worktree still require **Stop cloud device…** first. It never follows another participant’s later turn or falls back to another account; unfinished personal publication needs same-owner confirmation after a Gateway restart. See [Publish with your account](/concepts/user-model#publish-with-your-account). The unpublished controls are hidden while an open or draft PR exists for that branch. For Gateway-source checkouts, they also stay hidden once the branch’s PR is merged and the pushed tip still matches the merged head. The branch row comes from local Git or the repository session’s recorded URL and branch, so it stays available while GitHub is rate limited and carries the same stale-status warning, since “no PR found” cannot be trusted until the limit resets.
    - Screen-reader announcements for **Pull requests** use separate count and per-PR CI summaries, outside the interactive rows. Unchanged CI polls and row reordering leave those summaries unchanged. Changes to a PR's CI state or check totals update its summary, including progress while checks are still pending and two PRs exchanging failing and passing states.
    - The **CI monitoring** page provides **Auto-fix CI & address comments**, **Auto-merge when ready**, and **Auto-archive on merge or close**. Each opt-in creates a separate, durable agent automation for the PR whose monitoring page you opened, checked every five minutes while the Gateway runs. Additional PRs in the session are not included and do not block that PR’s auto-merge. They continue when the browser is closed and survive Gateway restarts. Auto-fix checks the PR every five minutes. When the PR head has failing checks, or a reviewer, maintainer, bot, or the PR author leaves a new comment, review, or unresolved review-thread comment, it sends the session agent one plain message with the PR link and the failed check names or the new comments; the agent decides what to do. The same failing checks on the same head are reported once; a re-run that fails again is reported again. Nothing is sent while a publication is still in progress. If the agent turn fails, the same feedback is sent again on the next check. When the PR is merged or closed, Auto-fix removes itself. Repair, merge, and archive agent turns consume model usage. Repair and merge runs use the named session and normal repository workflow, verifying the selected PR’s checkout without disturbing unrelated work. A conversation reset does not change their PR target. Merge readiness includes required reviews and checks—not just the green CI total—and never grants an approval or bypass. Archive runs independently, verifies the PR is merged or closed, uses the archive API’s exact-session-ID guard, and defers if the session has other active work or PRs; normal archive behavior can clean up its managed worktree. Changing a toggle requires automation administration permission. Turning one off requests cancellation of its current run and prevents future runs, but does not undo effects already accepted by GitHub. Toggles update immediately while saving in the background, without adding status rows or reloading the panel. Other toggles remain usable while one saves. The monitoring page reports only errors and blockers, including scheduler pauses and run failures. After an uncertain save, use **Try again** to refresh the saved state before making another change.
    - The session diff panel shows what a session's checkout actually changed: **Changes** in **Details → Environment**, or **Code changes** in a pull request’s actions, opens a per-file viewer with normalized added/deleted/modified counts, collapsible files, wrapping and unified/split layouts with source syntax highlighting, file copy/open/editor actions, and "N unmodified lines" markers between hunks. In a narrow desktop Review panel, selecting a file in the tree keeps its full filename above the diff. The scope controls switch between all changes, uncommitted work, and individual commits while showing how far the branch is ahead of its merge base; committed branches also provide a copyable local sync command. For a local managed workspace with an accepted source base, all changes and branch history use that base, including after a base refresh when shared default-branch refs lag. Uncommitted work remains relative to HEAD, and an individual commit shows its actual changes against its first parent. Diffs are computed server-side through the `sessions.diff` Gateway method; binary and oversized files degrade to stats-only entries, and the button only appears when the connected Gateway advertises `sessions.diff`. Incomplete results show a warning even when no files could be displayed; only a complete empty result reports no changes. Review follows the session checkout once a new worktree is prepared and shows no changes before then. It keeps the current diff visible while refreshing. Cold checkouts keep the loading state visible while the Gateway computes one shared diff; reads that exceed two seconds return a pending response and the panel polls for the completed result. API clients can request this behavior with `poll: true` and retry responses marked `computing: true`; those responses do not indicate an empty diff. Poll callers share completed cold responses for up to one second. Once a versioned diff is cached, subsequent polls use the normal blocking freshness check, as do requests without `poll`.
    - Every Chat pane has a title bar. On desktop, click the session title to rename it. On mobile, the title opens Details; use the session actions to rename the conversation. The workspace control copies the checkout path or branch and can reveal local Gateway workspaces in the host file manager. Remote and exec-node sessions keep copy actions but hide reveal.
    - The **Files** tab in each Chat pane's unified side panel lists thread files, project files, and artifacts. Search at the top covers session files, artifacts, and the project tree. Searches are bounded and may be incomplete even when no matches appear; **Browse files** clears the search and returns to the file browser so you can open folders directly. Surrounding whitespace is ignored while spaces inside the query remain literal; filter chips show changed files, read files, or artifacts, and collapsible groups share one scroll region. **Show in files** from Review clears search and filters so the destination project directory is visible. For an active repository-only session it reads the node checkout. After Stop it exposes retained changed-file previews; unchanged upstream files, editing, and full diffs require the worker to run again. The stopped diff panel explains this limitation. Reopen it with ⇧⌘B or choose **Files** from the **Panels** launcher or its **+** menu.
    - File paths recognized in chat messages read as their basename with a small glyph for the file type in front — a Markdown page, a `package.json` manifest, a TypeScript source, a `.tsx` component, a config or data file, a shell script, and an image each get their own mark, and anything else falls back to a plain document. When two links in the same message share a basename, each keeps just enough of its trailing path to stay distinct. The full path stays on the link: it is what the tooltip shows, what opens in the file panel, and what the message's **Copy** action returns, since copy hands back the original Markdown. Hover or keyboard-focus a file link to copy its path with the tooltip's copy button. Clicking or tapping the filename still opens the file panel directly; touch does not require opening the tooltip first. Labels you write yourself in a `[label](path)` link are never rewritten. The glyph is drawn from the bundled icon set, never fetched from the network, and is decorative only: it is not read by screen readers and is not part of copied text. Text that is not a recognizable path — anything carrying spaces, parentheses, a `#` fragment, or a `?` query — stays plain prose.
    - Clicking a file reference in chat, a file path in an expanded read/edit/write tool card, or a file row in **Files** opens its own filename tab in the shared side-panel header. Reopening the same file from the same owning session selects its existing tab and rereads its content when there is no unsaved draft. Selecting a filename tab keeps its current preview; unsaved drafts are never replaced by a file reopen. On desktop, **Toggle file tree** shows or hides the catalog beside the reader. Choose **Show in files** from the file actions menu to reveal the file without closing its preview. The last opened file stays highlighted in both session and project lists, including after refreshing the file list. A pending listing cannot clear a newer file selection or replace results and errors for a different folder or search. If a folder becomes unavailable, use the remaining desktop tree or the parent-folder control on mobile to continue browsing without reloading or changing sessions. Session file labels show the filename and enough parent folders to distinguish matching names; hovering or copying a path keeps the full path. Closing a filename tab closes only its preview, never the underlying file. Closing or replacing a file preview cancels a delayed copy fallback; an already issued native clipboard write may still finish. Open previews are scoped to the current pane, session, agent, and connection, and are not persisted across reconnects. A forwarded file retains its sending session as its read and edit target; identical paths from different sessions have separate tabs and drafts. HTML files open a sandboxed **Preview**, with **Source** in the same filename tab. Other UTF-8 text files use a CodeMirror-based source view with line numbers, jump-to-line, in-file search, copy actions, and an open-in-external-editor menu. Markdown also offers a formatted preview. On desktop, UTF-8 `.svg` files offer a passive image **Preview**, with the original source and download preserved. On desktop, **Reading mode** or **More file actions** offers **Preview**, **Highlighted source**, and **Plain source** where available; other text files use the **Syntax highlighting** toggle. On mobile, use **Source** or **Preview** where available. The source view includes line-wrapping controls, including in HTML **Source** view. On desktop, code and plain-text previews start with wrapping on; HTML, Markdown, and SVG source views start with it off. Each open desktop preview keeps its own setting. On mobile, wrapping starts off and the browser remembers your choice across files and reloads. Wrapping never changes file contents. Search follows the displayed line numbers for LF, CRLF, and CR line endings; editing preserves the original line endings, including when pasted text uses different line endings. Read-only previews, including files with mixed line endings, do not create unsaved drafts or block interface reloads. Escape closes in-file search and returns keyboard focus to **Search in file** in the toolbar. AVIF, GIF, JPEG, PNG, and WebP images no larger than 256 KiB render inline; other binary files show metadata without lossy text decoding. When the Gateway advertises `sessions.files.set` to an `operator.admin` connection, the text panel provides **Edit file** in its toolbar or, on a narrow desktop panel, **More file actions**, with dirty tracking and Cmd/Ctrl-S save; unsaved drafts survive file, panel, and session navigation in the current browser tab until explicitly saved or discarded. If a server update blocks editing and reloading, choose **Review file drafts** in the reload notification to copy or download the retained edits, then explicitly discard each resolved draft and try **Refresh** again. **Keep drafts** leaves them protected in this tab; recovery never writes files on the disconnected or updated Gateway. An editor opened in a managed or repository workspace also retains that workspace’s identity and any file lookup roots. If a reset replaces the workspace or changes its working directory, saving refuses the changed target even when the filename and bytes match. The old draft stays recoverable; close and reopen the file to edit the current workspace. Older API clients that omit the optional source precondition retain their existing behavior. Saves are compare-and-swap on a content hash returned by `sessions.files.get`: if the file changed on disk since it was loaded (for example because the agent kept working), the panel shows a conflict notice with Reload (take the latest content) and Overwrite (keep the local edit) actions. Writes retain fs-safe workspace guards — path containment, symlink/hardlink rejection, and a 256 KiB UTF-8 cap — and only overwrite existing files; the editor never creates or deletes them. If the editor cannot load, use **Retry**. A missing editor chunk after an update offers **Reload**, which waits for the Gateway to become reachable.
    - In **Review file drafts**, discarding a draft whose row has keyboard focus moves focus to **Keep drafts** when other drafts remain. Focus already in another draft stays there.
    - Open the side panel and select **Subagents** from its **+** menu to follow child sessions, including swarm workers, or select the subagent count or a subagent's name in the transcript. Long names stay compact in the list, keeping the ending visible so you can distinguish children with a shared prefix. Open the child to read its full name above the transcript. If the title needs more room, scroll it without moving Back or Stop. On desktop, a pane too narrow to show the side panel beside the conversation shows **Subagents** in place of the conversation instead of under it, however the panel was opened; closing the panel returns to the conversation, and a wider pane shows the two side by side again. Keyboard focus moves to the panel's tab when it takes the conversation's place, and returns to the control that had it once the panel is closed, or to the first control in the pane's header when that control is gone. On mobile, Subagents opens in the shared sheet. Its docked state keeps the conversation and composer visible; expand the sheet when you need more room. **Running** and **Finished** keep the list compact: titles and Stop controls sit above available call counts and public activity text, with elapsed time on the right. Activity falls back to the tool’s display name when no public description is available; a count is omitted when the bounded history cannot establish an exact total. Working children appear as soon as their page arrives. Each parent initially shows up to 100 working and ten finished children. Use **Show more working agents** or **Show more finished agents** to load the next page. The count shows how many rows are loaded. Follow delegated work in this panel rather than a separate inline task tracker. Selecting a child opens its existing view-only transcript in the panel. **Back to Subagents**, the task title, and the existing **Stop** action appear above the transcript; there is no elapsed-time row, composer, or parent notice in that embedded view. Opening the child directly keeps a compact **View-only subagent** notice naming its parent and an **Open parent session** button. Subagents remain outside left-sidebar navigation. Saved-draft recovery stays in the parent or another ordinary conversation; neither the embedded nor direct subagent view shows its Restore or Delete actions. Message input, reply actions, model and access pickers, microphone, and attachment controls remain unavailable; copy and fork keep their existing behavior. Persistent sessions created with `visible: true` remain ordinary conversations that you can type in and steer.
    - **Processes** is a separate side-panel tab for the conversation's background exec commands. Open it through **Panels → Processes** or the side-panel **+** menu. On desktop, a narrow pane shows it in place of the conversation, as it does **Subagents**. On mobile, it uses the shared sheet, whose docked state keeps the conversation and composer visible. Its **Running** and **Finished** lists show derived command names, status, elapsed time, and available exit codes. Select a row to inspect the retained output tail without consuming the agent's pending output. **Stop** requests termination of that exact process; **Stopping…** remains until the process owner reports completion. Finished records expire under the normal process retention limits. An unavailable worker or failed read is shown as an error, not an empty process list. The panel refreshes only while visible and preserves the parent draft.
    - If a desktop file preview cannot open, choose **Browse files** in the error message to return to the current conversation’s Files catalog and select a file explicitly. Other open readers and unsaved drafts stay intact.
    - Switching to another conversation retires the previous conversation’s file previews. Returning to **Files** shows its catalog with the saved folder, search, and filter; saved files and unsaved drafts remain intact.
    - **Review** and file tabs retain their own content. A pending file or artifact updates only its own open tab: it cannot select itself over a newer tab, reopen a closed preview, or return after you leave the chat page. Switching tabs or hiding the whole side panel preserves the pending preview without changing your chosen layout when it finishes. Text attachments retain their Preview or View raw text mode while switching between open files. Background download-link refreshes keep an unchanged attachment's reader in place, including keyboard focus and code-block controls.
    - Each chat pane has a main view and a unified side panel. When Chat and Desktop are both present, the panel’s **Panel position** menu offers a **Swap** action that exchanges them; Dashboard keeps its own view controls. Expanding or restoring a panel preserves live content and drafts. The header’s **Panels** control hides or reopens the side panel without clearing its tabs, and the browser remembers each session’s arrangement.
    - On desktop, the **Panel position** menu in the panel header places it left, right, or below the main area. Use the adjacent expand/restore control to change how much of the pane it occupies. On mobile, **Panels** opens the shared sheet; its expand/restore control changes the sheet height without changing the saved desktop docking arrangement. Drag the grabber or empty header space to resize it: a slow release keeps the height you chose, a flick moves to the next height (docked, expanded, or full), and a downward flick or a pull past half its minimum height closes it.
    - In **Processes**, **Finished** starts collapsed; click its heading to expand or collapse the list. In the mobile output reader, the process name, status, output, and retention notes scroll together. **Back** and the available **Stop** action stay in view.
    - **Details → Processes** previews only running commands, with their elapsed time and available **Stop** action. Its count includes every running process; the preview shows up to three on desktop and two on mobile. Select a command to open its output, or **View all processes** to open the full list, including finished commands. The Details section disappears when no processes are running; **Panels → Processes** remains available.
    - A new Browser side panel uses the chat pane's available width and the rendered chat column to reclaim unused chat margins. This default applies on web, macOS, and Tauri; saved widths and manual divider adjustments take precedence.
    - The chat header model and thinking pickers patch the active session immediately through `sessions.patch`; they are persistent session overrides, not one-turn-only send options. A confirmed model selection stays visible if the following session refresh fails; later Gateway updates can still change it. For catalog-backed OpenAI models, the effort picker offers **Off** only when the model advertises disabled reasoning. Inheriting the model's default effort does not turn reasoning off.
    - Diff syntax highlighting uses each file's language and the current theme; unknown file types and oversized previews remain plain text. Inline and session diffs do not require the optional [Diffs plugin](/tools/diffs), which creates standalone viewer links and PNG/PDF attachments.
    - **Split view:** open the session actions menu (**⋯**) and select **Open split view**. For an existing pane, use the menu's **View** group to split it right or down for as many panes as fit. Each pane has its own session title, thread, transcript, composer, and tool stream. Titles stay with their conversations when you focus a pane belonging to another agent.
    - Agents with the `screen` tool can request pane, sidebar, terminal, browser, desktop, portal, focus, and navigation changes in the capable Control UI browser that requested the turn. Other connected browsers keep their own layout; see [Screen](/tools/screen).
    - Drag a session from the sidebar into the composer to reference it without opening it. The draft shows the session's name as a [session link](#session-links-in-messages) that looks the same as in chat messages; names too long to fit end in an ellipsis. Adding a reference does not grant access: after you send the message, the agent can read that conversation only if its session tools already allow it.
    - Drag a session from the sidebar elsewhere in the chat to open it in a pane. An animated drop preview glides between zones and labels the outcome — "Split" over the exact half a new pane will occupy, "Open here" over a whole pane — and drops also work from single-pane mode.
    - The active split pane drives the sidebar selection and URL. Selecting another pane or closing the active pane uses the surviving conversation's Chat or Dashboard preference; it does not copy the previous pane's view. Closing a pane that holds keyboard focus returns focus to the surviving pane's header, which is labeled with the session title for assistive technology. On desktop, every split pane has an always-visible **Close pane** (×) button at the right edge of its header, including inactive panes. It closes only that view, without deleting the session or stopping its work, and disappears when one pane remains. The session menu’s **View → Close pane** action remains available. Dividers resize columns and stacked panes, and the browser stores the layout locally across reloads.
    - On narrow screens, split view keeps the layout but renders only the active pane at the full available width and height, including its header with the close control. Widening the window restores the saved column and row proportions without losing drafts.
    - If you send a message while a model picker change for the same session is still saving, the composer waits for that session patch before calling `chat.send` so the send uses the selected model.
    - On the New session page, submitting opens the created conversation automatically. On desktop, **Cmd+Enter** on macOS or **Ctrl+Enter** elsewhere is ordinary submit with either send preference. Use **Cmd/Ctrl+Shift+Enter** to explicitly start in the background without leaving the page; a completion notice offers to open that session. The selected local, cloud-profile, or paired-device placement is preserved. Explicit Draft visibility uses ordinary submission, which opens the conversation instead of starting it in the background. Your opening message is still sent to the agent.
    - Typing `/new` creates and switches to the same fresh dashboard session as New Chat, except when `session.dmScope: "main"` is configured and the current parent is the agent's main session; then it resets the main session in place. Typing `/reset` keeps the Gateway's explicit in-place reset for the current session.
    - The chat model picker requests the Gateway's configured model view. If `agents.defaults.modelPolicy.allow` is non-empty, that policy drives the picker, including `provider/*` entries that keep provider-scoped catalogs dynamic. Otherwise the picker shows the selected primary, fallback, utility and tool models plus providers with usable auth; aliases and settings under `agents.defaults.models` neither restrict nor add picker entries. The full catalog stays available through the debug `models.list` RPC with `view: "all"`.
    - Expand the **Account** category in the model menu to choose a saved account for the selected provider in Chat or **New session**, even when **Automatic** has no eligible models. Opening the model picker starts loading saved accounts without holding up the model list. While the first page loads, the **Account** control keeps the current selection visible and temporarily disables the dropdown. Scroll to the end of the saved accounts to load more automatically. If loading fails, choose **Retry** in **Account**. A New session choice previews eligible models and is attached when the session is created; it does not change the personal new-chat default or saved model preference. See [Per-person model accounts](/concepts/multi-user#per-person-model-accounts).
    - In an existing chat, account choices stay available while its accepted session history refreshes in the background. Initial history loading, active runs, pending model changes, and access restrictions still block account changes.
    - Chat and New session block sending when the Gateway reports missing provider credentials or a confirmed authentication failure. Missing credentials point to **Models → Connect provider**; authentication failures ask you to review the credential or sign-in. An explicit account choice in New session also waits for a successful preview confirming that account and an eligible model; pending or failed previews show why Start is blocked. Otherwise, temporary credential cooldowns and unknown model availability do not block sending or show an authentication banner; run errors remain visible in the transcript. Unavailable model choices stay disabled in the picker.
    - After a config change or a published credential update, connected Chat and New session views re-read model readiness automatically; no page reload or picker action is needed. Chat also re-reads its session projection after a model or auth-profile selection changes. An existing missing-credential or authentication-failure block stays in place while that read is pending or fails, until replacement metadata changes it. Existing chats keep their session's selected auth profile; New session readiness reflects its draft account choice when one is set. This refresh is event-driven, not a timed polling guarantee.
    - The chat composer usage ring follows the selected session and agent, including global sessions. Open it for the current context window, latest-run token counts, and the current provider's account, plan, and quota when reported. Subscription quota replaces dollar estimates; other sessions can show estimated total cost and the latest provider response's input/output/cache cost breakdown. Fresh usage switches to warning styling at high context pressure; stale token snapshots remain visible as approximate usage without that warning. During an agent switch, the previous agent's session row is not reused for the ring.

  </Accordion>
  <Accordion title="Voice dictation">
    Once dictation starts, it keeps recording when you move the pointer away, switch browser tabs or applications, or minimize the browser. You can read reference material while speaking without splitting the recording. Use **Stop and keep text** to finish and keep the transcript in your draft, or **Escape** to discard only the recording, keeping the editor open and any text you had already typed. Switching away does not send a message.

    On mobile, tap the microphone to dictate, even when a reply is running. With an empty composer, **Stop generating** is at the end of the row, separate from the microphone. While you dictate, the microphone becomes **Stop and keep text**. Choose **+ → Microphone options** to select an input. If Talk is available, the same menu offers **Tap to talk**.

    The microphone stays active while the page is in the background. Closing or reloading the page, changing the conversation or draft, and microphone or connection failures can still end capture. Browsers and operating systems may suspend background capture, especially on mobile or when the device locks; OpenClaw does not keep the device awake or restart recording automatically.

    If the connection drops or you close the browser while dictating in an existing chat, the Gateway can finish transcribing audio it already received. Reopen the same conversation in the same browser and account to recover the text into the composer. If the draft has changed, you can insert the recovered text without replacing your edits. Recovery never sends a message. The browser remembers the recording locally; if browser draft storage is unavailable or cleared, reopening cannot recover it. The Gateway can hold the finished text in memory for up to 30 minutes after transcription; it does not survive a Gateway restart. Cancelled and Incognito dictation are not restored this way.

  </Accordion>
  <Accordion title="Talk mode (browser realtime)">
    Talk mode uses a registered realtime voice provider. Configure OpenAI with `talk.realtime.provider: "openai"`. GA `gpt-realtime-*` browser WebRTC uses Platform auth in this order: `talk.realtime.providers.openai.apiKey`, an `openai` API-key profile, then `OPENAI_API_KEY`. The released GPT-Live browser and Gateway-relay WebRTC route tries a ChatGPT OAuth subscription profile first and falls back to Platform API-key access. Unlisted or private GPT-Live browser sessions and the direct Gateway-relay transport require Platform API-key access. Both keep the authenticated GPT-Live control path on the Gateway. GPT-Live has its own voice choices, shown by the model-aware Talk picker; GA Realtime voices do not apply. See [Talk mode](/nodes/talk) for setup and transport details. Configure Google with `talk.realtime.provider: "google"` plus `talk.realtime.providers.google.apiKey`. The browser never receives a standard provider API key or a ChatGPT OAuth token: Platform GA OpenAI receives an ephemeral Realtime client secret, native GPT-Live WebRTC receives a one-use Gateway reservation, and Google Live receives a one-use constrained Live API auth token for a browser WebSocket session. Gateway relay keeps provider credentials and vendor sockets server-side while browser audio moves through authenticated Gateway RPCs. Platform GA sessions use the Gateway's direct-tool prompt, while GPT-Live uses provider delegations. `talk.client.create` does not accept caller-provided instruction overrides.

    Persistent provider, model, voice, transport, reasoning effort, exact VAD threshold, silence duration, and prefix padding defaults live in **Settings → Communications → Talk**; changing them requires `operator.admin` access. Configuring Gateway relay forces the backend relay path; configuring WebRTC keeps the session client-owned and fails instead of silently falling back to relay if the provider cannot create a browser session.

    The microphone button dictates into the draft: click it to start, click again to stop and keep the transcript. In an idle, empty composer, the waveform replaces Send and starts Talk in the configured mode (realtime, or split STT/TTS). Text or an attachment brings Send back. While the agent is working, the microphone menu offers **Tap to talk** without replacing **Stop response** or the follow-up action. During a call, the waveform ends Talk without canceling the agent’s response. Dictation and Talk are mutually exclusive. The microphone caret lists **System default** and every microphone exposed by the browser, including USB, Bluetooth, and virtual inputs; the choice applies to both dictation and Talk. The selected device ID stays browser-local and is never sent to the Gateway; if that exact device disappears or the browser cannot open it, Talk asks you to choose another input instead of silently recording from a different microphone.

    If Talk is unavailable or its provider is still being checked, the waveform button is hidden and the microphone menu shows what is missing, with **Configure** actions. Starting a Talk session still waits for history to load. The microphone no longer starts Talk on tap or dictates on hold; a saved **Hold to dictate** preference is ignored.

    For a selected-microphone constraint failure, click **Use System default for this call** to explicitly retry with the system default. This does not change your saved microphone preference. Until you click, no different microphone opens and no provider session is allocated. Dismissing the error, leaving the chat, disconnecting, or starting another call cancels that recovery action. For dictation, choose another input or **System default** from the existing microphone picker, then start again; dictation never switches microphones automatically.

    While Talk is live, the waveform button shows the live microphone level; clicking it stops voice input. Screen readers announce `Connecting voice input…`, `Listening…`, or `Asking OpenClaw…` while a realtime tool call is consulting the configured larger model through `talk.client.toolCall`. Stopping a running agent response stays a separate square **Stop** control next to the waveform button.

    Browser Talk plays short status chimes: **Listening** when the call is ready for speech, **Call end** when you end a call that reached readiness, and, in speech to text + voice mode, **Ready for reply** when the microphone reopens after a spoken reply. Live calls are always listening, so they never play **Ready for reply**. Errors and voice switches stay silent, and **Listening** and **Ready for reply** play only when the browser reports echo cancellation on the microphone, so the cue is not captured as speech. All three default to on; turn each off under **Settings → Talk → Status chimes**. The choices are stored in this browser.

    **Video Talk** is available for OpenAI Platform Realtime WebRTC and Google Live browser sessions; GPT-Live is audio-only. Click the camera button, allow camera and microphone access, and confirm the local preview. OpenAI sends one bounded JPEG frame over its browser data channel when `describe_view` requests visual context. Google Live sends bounded JPEG frames directly from the browser to the provider at the supported maximum of one frame per second and answers `describe_view` function calls with the camera-stream state. Camera frames never pass through the Gateway. Stopping Talk closes the preview and releases both media tracks. See Google's [Live API capabilities](https://ai.google.dev/gemini-api/docs/live-api/capabilities#video) and [function-calling guide](https://ai.google.dev/gemini-api/docs/live-api/tools) for the provider wire contracts.

  </Accordion>
  <Accordion title="Stop and abort">
    - A signed-in person can stop work they started from another browser or device while they still have permission to control that conversation. Each accepted turn keeps its initiating person, including queued follow-ups. Owning or joining a conversation does not grant Stop over another person's work. Administrator access and existing device-bound, internal-tool, and legacy cancellation rules remain unchanged; work without a retained initiating-person identity uses those existing rules.
    - **Stop** keeps your draft. On Gateways that guarantee queue preservation, it matches `/stop` for authorized sessions: both stop the turn and session sub-agents but keep accepted follow-ups. With a known run ID, **Stop** targets just that run on older Gateways, in child chats, or with Send invitation access. Older Gateways may clear the queue on `/stop` or when **Stop** targets the session because no run ID is known. An advertised queue-preserving session Stop that becomes unavailable is not silently replaced with a narrower request.
    - Stopping a run pauses the messages waiting in the composer queue, so the next one does not start on its own. A **Queue paused** row above the queue offers **Resume**, which sends the paused messages in order, and **Clear**, which removes them. Messages you send after stopping are not paused: they go out as usual, ahead of the paused ones. Retrying, steering, or saving an edit of a paused message sends it. The pause lasts until you resume or clear it or the paused messages are gone; reloading the page or opening the conversation in another tab does not keep it. Follow-ups the Gateway already holds follow its own Stop rules.
    - Exact-run Stop cancels that parent's associated sub-agents and Swarm collectors, including their descendants. Successful cancellation prevents selected queued children from starting while running siblings stop; it leaves unrelated parent turns and session-wide queues alone.
    - If Stop reports incomplete descendant cancellation, inspect the remaining native subagent runs with `/subagents list` and ask the agent to retry their cancellation with `subagents`. Do not treat the parent's stopped state as confirmation that every child stopped or that runtime cleanup was instantaneous. See [Sub-agent stopping](/tools/subagents#stopping) for scope details.
    - While a run is active, normal follow-ups use the Gateway's effective `messages.queue` mode. `steer` injects into the running turn; other modes keep the browser's durable queued delivery. If the Gateway queues an input instead of steering it, the message appears above the composer until consumed or canceled. Reconnecting also recovers queued inputs from older history pages without changing the page you are viewing. Once the Gateway accepts input for an existing session, its database owns the approved input until it reaches the transcript. Collected messages are retired together with their combined transcript entry. At a graceful Gateway restart, accepted queued user inputs follow the session’s single resume input in FIFO order under each sender’s current authority. A sender that cannot be admitted gets an ordinary failed send that can be resent. Crash-left interrupted and ownerless queued rows stay inert and do not add notices or pending counts. An input canceled by an explicit Control UI **Stop** keeps its message without an additional cancellation notice or **Dismiss** button. Other cancelled inputs retain their individual **Dismiss** action; there is no bulk restart dismissal. Dismissing needs permission to send in the conversation and never touches queued or running work. Click **Steer** on a browser-owned queued message to inject it manually; removing a server-owned queued message requests its cancellation. A message you steer moves once from the queue to the bottom of the transcript when delivery starts. It stays there while acknowledgment and history catch up, until its saved copy replaces it. Accepted messages keep their saved transcript positions: earlier saved output stays above the steer and later output appears below it. This order survives history refreshes, reconnects, and reloading a finished run. Unsaved assistant text remains a single live tail after saved rows until its own transcript entries arrive.
    - Type `/steer <message>` to steer explicitly. Once consumed, the message belongs in the transcript, with no separate command chip waiting for the entire run to finish. If the Gateway defers the input, its queued message remains above the composer until consumed or canceled.
    - On desktop, with **Settings → Appearance → Send shortcut** set to **Enter**, **Cmd/Ctrl+Enter** submits the opposite follow-up action while connected to an active run: queue when Enter steers, or steer when Enter queues (including inherited `collect` and `followup` modes). The send button tooltip shows both actions for the current follow-up setting. This affects only that message, not your saved preference. With the **Cmd/Ctrl+Enter** send shortcut selected, modified Enter remains the normal send action and plain Enter inserts a newline. Interrupt mode keeps its normal behavior.
    - Reorder the queue from the handle on the left of a queued message: drag it, or focus it and press the up and down arrow keys. The position is stored with the message, so it survives a reload and decides delivery order, not just what the list looks like. Rows already handed to a run — sending, steering, running a command, awaiting settings, or awaiting acknowledgment — hold their place and split the queue: a message moves only among the rows between two of them, so it can never reach the Gateway ahead of work already handed over.
    - Edit a queued message with the pencil on its row, or by double-clicking the row. The row becomes its own textarea and stays in place while the main composer remains independent, including any separate draft and attachments. Saving the edit keeps your place in the conversation. It replaces the row in the same slot and preserves its attachments and delivery choice, even when the composer currently defaults to Steer or Interrupt; Cancel or Escape discards the row-local draft and restores the queued message. A normal composer send remains a separate queued item even while a row edit is open. The queue behind an edited row waits rather than delivering a message you are still rewriting, so that row splits the queue for reordering the same way an in-flight row does. Queued slash commands keep the discard-and-retype flow.
    - **Settings → Appearance → Chat → Follow-ups while the agent is working** can override that server default for the current browser. The page marks an override explicitly and offers **Reset to server default**. `Steer into the active run` sends follow-ups immediately, while `Queue until the run ends` holds them until the run finishes.
    - Plain text like `stop` or `please stop` is a normal message. While offline, both controls can queue a stop only for a known run, so reconnecting cannot stop a newer turn.
    - `chat.abort` supports `{ sessionKey }` (no `runId`) to abort authorized active runs for that session, including runs admitted or queued without a Gateway chat controller before their runner starts (such as OpenAI-compatible HTTP requests), as well as active channel replies, and cancels the children of the runs it stops. Children that earlier, finished turns started keep running.

  </Accordion>
  <Accordion title="Abort partial retention">
    - When a run is aborted, retained partial assistant replies show **Interrupted** beneath the text. The marker remains after reloading when the reply was saved, and also labels replies recorded as timed out or canceled.
    - Gateway persists aborted partial assistant text into transcript history when buffered output exists.
    - Persisted entries include abort metadata so transcript consumers can tell abort partials from normal completion output.
    - If a reply cannot be saved, stopping still succeeds and the chat shows a save warning. Copy any visible text you want to keep before leaving the chat; it may not be available when you reopen the conversation.

  </Accordion>
</AccordionGroup>

### ClawHub recommendation cards

Ask to find or install a plugin or skill, such as “Find the WhatsApp plugin”, to
let the agent search ClawHub. The agent uses available tools and skills first;
it suggests cards for explicit discovery or installation requests, or when a
needed capability is missing. Routine tasks, tool errors, and permission fixes
do not call for a catalog search. When the `message` tool is available, it can
present up to three matching cards in the conversation.

If you use the `coding` tool profile, include `"message"` in `tools.alsoAllow`
(for example, `tools: { profile: "coding", alsoAllow: ["message"] }`). Existing
deny rules still apply. See [Tool access configuration](/gateway/config-tools).

Select a card to open its listing inside the Control UI: plugins open in
**Plugins**, and skills open in **Skills**. In a narrow chat, the information button
opens the same listing as **Details**. Each line of a card stays on one line: a name,
publisher, or status too long for the card ends in an ellipsis. Hover over a
shortened name to read it in full. On an official plugin card,
**Install** starts the installation in the conversation: the card shows
**Installing**, then the result, and you stay in the chat. On community plugin
and skill cards, **Install** opens the capability details; select **Install**
on the plugin overview to start installation. Configured install-policy
warnings still require an explicit acknowledgment. When an official plugin has
one, the card opens the plugin overview, where you review and acknowledge it;
see [Manage plugins](/web/control-ui/settings#manage-plugins).
**Dismiss** dismisses the card from the current view.

An installed capability shows a green checkmark and **Installed**. This means the
plugin package or linked skill is present. A plugin may still need to be enabled,
configured, or connected to an account before the agent can use it. The card
checks the current installation status; select **Status unavailable · Retry** if
that check fails.

The agent requests cards through `message` with a capability query:

```json
{
  "action": "send",
  "clawhub": { "query": "whatsapp", "kind": "plugin" }
}
```

`query` is required; `kind` can be `app`, `plugin`, or `skill`. Omit `kind` to check plugins
first, then skills if no official plugin matches. Omit `channel` and `target` to
reply to the current Control UI conversation. ClawHub supplies the official
designation, and the Gateway checks installation status; the agent cannot assign
those badges. A search with no official match or an unavailable catalog returns
an explanation in chat.

For a named app, the agent sends `{"query": "Gmail", "kind": "app"}`. Only an
official plugin whose title names the app is offered: **Gmail for OpenClaw**
qualifies, but a mention of Gmail in another plugin's description does not.
If no such title is found in the search results, the chat says so, shows no
card, and suggests searching by capability or naming the exact plugin package.
That outcome appears alongside any message the agent sent with the search.

Only `kind: "app"` selects title matching. A plugin search for a capability
such as **email automation** still includes matches from descriptions, even if
the request starts with “install”.

When the agent already knows the exact plugin, for example one that a Template
declares, it names the ClawHub package instead of searching:

```json
{
  "action": "send",
  "clawhub": { "plugin": "@expediagroup/expedia-openclaw" }
}
```

`plugin` is the exact package name and cannot be combined with `query` or
`kind`. The chat shows only that plugin's card, never a similar search result.
A community plugin is shown without the official badge, and its button reads
**View details** instead of **Install**; install it from the plugin overview.
A name that ClawHub does not know, or that is not a plugin, shows no card and
returns an explanation. Searches still return official plugins and skills only.

### Source previews and copying code

Hover over a `SKILL.md` link in chat to preview the installed skill's current
source, with syntax colors and line numbers. Focus the link to use the keyboard,
or tap/click to keep the card open. Copy the source or choose **Open full file**
to read it in **Review**. The card shows up to 400 lines and rereads the file
each time it opens; the full-file view includes all lines. Press Escape to
dismiss it.

A paste longer than 1,000 characters into a draft that already has text appears
as a file-sized card in the composer. Like any paste, it replaces selected text,
so a paste over the whole draft goes into the text field instead. The card is only a composer view: when you
send, its exact text is appended to your message, as **Show in text field**
would, so the model receives it as your own words with no file upload.

The card label shows the first 30 characters of a plain-text excerpt, with HTML
and Markdown formatting removed. Pasted-text attachments sent by earlier clients
appear as a compact chip in the transcript with the same label. Empty or unavailable excerpts
show **Pasted text**. In the transcript, chips sit above the text bubble alongside
other attachments; multiple chips share a row and wrap when needed. Click the
composer excerpt or icon, or a transcript chip, to open the existing attachment
side panel and copy the original text, preserving markup, line breaks, and
indentation. The excerpt and chip also support keyboard activation. Select
**Show in text field** on the second row inside the composer card to return its
text to the draft without opening the side panel.
Use the **X** at the card's top-right corner to discard the pasted text without
changing your draft or other attachments. The composer side panel also offers
the same action and removal. Messages
containing only comment or pasted-text chips
use a transparent shell.
Newly uploaded text files remain file cards, even when their names resemble
pasted-text attachments. Older history without origin metadata recognizes
`text/plain` attachments named `pasted-text-<digits>.txt` as pasted text.

Uploaded attachments keep their original filenames on download, including spaces and Unicode characters.
Inbound file cards also show readable fallback names when the stored reference
uses percent encoding or a generated UUID suffix. Explicit filenames and the
underlying file links are unchanged.
Document cards show a labeled **Download** action without hovering, both in the
transcript and in the **Files** panel when no preview is available.
Uploaded images also retain their names in accessible transcript image and image-viewer labels after sending and reloading; descriptive alt text takes precedence when provided.
Select **Open** on an uploaded text attachment to read it directly in the **Files** side
panel. Plain-text attachments, CSV, and JSON preserve line breaks and indentation.
CSV attachments open as tables with the first record as column headers. If the
file declares `text/csv; header=absent`, every record appears as a data row.
Use **View raw text** to see the original CSV. Files with malformed quoting or
more than 10,000 cells open directly as raw text.

Markdown attachments render as documents with interactive code blocks. When an
open attachment refreshes with unchanged text, its code blocks keep your
expansion and wrapping choices after loading.
A different attachment or changed text starts with fresh controls. Long previews
scroll inside their file tab; switching tabs preserves your reading position. HTML files
(`.html`, `.htm`, or `text/html`, including MIME parameters) render as a sandboxed
page by default. **Source** and **Preview** share the same filename tab and slim
toolbar. Same-origin HTML attachment previews accept UTF-8 content up to 2 MiB;
other text attachment previews remain limited to 256 KiB. Unsupported, external,
oversized, or unavailable attachments keep their original **Download** action. Cross-origin HTML attachments are download-only.

Relative file links in a chat attachment offer **Browse files** so you can explicitly
choose an accessible file from **Files**. The conversation and attachment tab stay
open. Attachment links do not identify an original folder or automatically select
a matching file; current workspace contents may differ from the delivered attachment.
**Cancel** keeps you in the attachment.

Self-contained HTML can use inline CSS and JavaScript under the default
`scripts` sandbox setting. The page runs on the existing separate-origin sandbox
host, not in the Control UI document. It receives no agent-prompt, tools, or
dashboard APIs. The global `strict` setting disables document JavaScript while
retaining the same sandbox resource policy and descendant-frame restrictions; `trusted` does
not give ordinary HTML files access to the Control UI origin. External resources
remain subject to the sandbox's default content security policy.

Session-file HTML previews load relative images, media, stylesheets, and scripts
from the file's folder through the same session read boundary. This also applies
to unsaved HTML drafts. Each asset request accepts at most 64 references, with a
1 MiB limit per asset and a 4 MiB total before base64 encoding. Stylesheets get one
additional asset request for relative CSS `url(...)` resources; inline styles use
the same resource handling. Cloud repository assets retain their existing 256 KiB
preview limit; stopped repositories expose only retained changed artifacts.
Fonts and CSS `@import` are left untouched, so local
fonts are not loaded. Documents with an authored `<base href>` keep all their
original references. Missing, denied, unsupported, or oversized assets remain
unchanged and produce a compact notice in the preview toolbar. Attachment HTML
previews have no session folder and do not load relative assets.
Loaded classic scripts with `defer` run after parsing, in document order with
non-async module scripts, while retaining classic script globals.

Documents with an authored Content Security Policy use a separate, conservative
relative-resource preview path. Supported documents have one CSP meta element in
an explicit HTML head, before scripts and resource references, with these declarations:

```text
default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'none'; font-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'
```

`img-src` and `media-src` may additionally be `'none'`, `'self'`, or `'self' data:`.
The authored policy is preserved, and **Source** and **Download** retain the
original file bytes. The existing isolated sandbox loads permitted classic
scripts and stylesheets as unchanged external resources, retaining native
`defer` ordering. Its opaque origin still prevents
access to Control UI data and browser storage such as `localStorage`; an app that
requires that storage must use its original downloaded files.

This path admits at most 64 distinct relative resources, including the single
stylesheet resource round, under the same file-read and byte limits above.
Resource URLs belong to the issuing connection and selected preview, expire,
and stop serving bytes when the preview is closed or replaced, the source loses
read authority, or the resource content changes. Reopen Preview if a later load
needs a fresh URL. They provide no general filesystem or network access.

Modules, `crossorigin` or integrity-bearing resources, CSS imports and fonts,
authored base URLs, multiple or ambiguous policies, and other CSP directives or
source expressions are outside this first supported subset. Such documents keep
an explicit preview limitation and their original **Source** and **Download**
recovery; their relative assets are not silently converted to inline content.
The browser enforces CSP at the generated preview URLs. Apps whose behavior or
later policies depend on their original URL or origin should use the downloaded
files. Ordinary documents without an authored CSP retain their existing preview
behavior.

Authored in-page HTML links such as `href="#section"` scroll within the preview, including
in `strict` mode. Fragment navigation does not depend on the relative-resource CSP
subset above. This leaves the original file and **Source** unchanged; authored
base URLs, links targeting another window, and download links keep their behavior.

Workspace file reads and edits retain their existing 256 KiB limit. After a successful save, Files refreshes its metadata and Review refreshes its diff without switching the active panel or clearing the current Files search.
Code previews and editors are named by their filename and reachable with Tab,
including read-only previews. In-file search announces its result count.
For workspace HTML, **Edit**, in-file search, and explicit `file:line` navigation
open **Source**. Switching back to **Preview** renders the latest unsaved editor
text without saving it. Switching views preserves the editor, undo history, and
draft; switching file tabs preserves each file's mode and unchanged page state.
A reopened unsaved draft can be saved directly from **Preview**, including the
same conflict detection and **Reload**/**Overwrite** actions as **Source**.
A preview transport failure shows **Retry** without retrying in a loop, and
**Source** remains available, including when the optional preview cannot load.

**View raw text** opens a **Source** view that keeps Markdown notation literal,
including nested code fences. The raw-text action disappears while that view is open.
Decoded text artifacts use the same literal preview. **Copy code** preserves the
code's leading whitespace and final newline when present. Indented Markdown code
blocks also work at the start of a message and remain literal while streaming,
including blank lines within the block.

Code blocks keep your expansion and wrapping choices when their closing fence
arrives and later paragraphs stream into the same assistant reply. Replacing the
message, correcting earlier content, or changing rendering options starts a fresh
view. References that change earlier Markdown can also reset the view.
Completed lists also stay cached as later blocks arrive; loose or nested list
continuations remain together until the list ends.

Browser tool calls keep their normal expandable results without automatic page-preview cards. Visiting a page, including an X or Twitter post, does not add a card to the conversation. Links, media, and widgets deliberately included in the assistant’s reply remain visible.

If the browser rejects a text clipboard write, starting another text or image
copy cancels its delayed fallback. Code blocks replaced during streaming and
Mermaid diagrams whose source changes also cancel that fallback. This does not
cancel native clipboard writes that the browser has already accepted.

### Markdown tables

Markdown tables wrap headings and cell text to fit the conversation. On wide desktop
panes, top-level assistant tables stay at the reading width when their content fits
and use extra space only as needed, without widening the surrounding prose or
borrowing the space reserved for an open Details panel. Long
cells wrap within the pane limit; genuinely dense tables still scroll horizontally.
Short values such as byte counts stay intact beside long filenames or hashes, including on mobile.
Faded edges indicate hidden columns on that physical side, including in right-to-left locales.
Table controls appear below the table. Wide desktop tables use compact icon-only
controls; mobile and phone-landscape views retain larger touch controls and a visible
**Expand table** label.
Ordinary inline tables grow vertically instead of adding a vertical scrollbar.
**Copy table** copies tab-separated cells, and **Expand table** opens a larger view
with a sticky header. If copying fails, the button clears any earlier success checkmark. In Chat, workspace
file and session links work in either view, including Enter and Space keyboard
activation. Following a link closes the expanded view so you can use its destination.

The **Ask OpenClaw** panel supports table scrolling, copying, expansion, and web
links. Its session links open with a click or Enter. Space does not activate
those links, and workspace-file references do not open a preview.

### Mermaid diagrams

Use a `mermaid` fenced code block in chat. The Control UI renders it as a diagram
automatically:

````markdown
```mermaid
flowchart LR
  accTitle: Message delivery
  accDescr {
    The Gateway sends each accepted message to a Worker.
    The Worker saves the result in State before delivering the reply.
  }
  Gateway --> Worker
  Worker --> State
```
````

When writing diagrams, including agent-authored replies, include a short `accTitle`
and a plain-language `accDescr` explaining the relationships or outcome. Mermaid
supports both `accDescr: A one-line description` and the multiline form above.
The Control UI uses the title as image alternative text and associates the
longer description with both the inline image and expanded image through an
invisible text alternative. No caption is added below the diagram. Metadata is
treated as text, not HTML.

Describe the meaning, not just the shapes. Source code is not a substitute for a
text equivalent. Without `accDescr`, the image keeps its title without an added
notice. For diagram types that do not support Mermaid
accessibility metadata, include the equivalent explanation in the surrounding
message as well.

Click or tap the diagram to open the image viewer with zoom. With keyboard
focus on the diagram, press **Enter** or **Space**. The **Diagram options** menu
in the top-right corner still lets you switch between the diagram and source
or choose **Expand diagram**.
The copy button appears on hover or keyboard focus and stays visible on touch
screens. It copies the original Mermaid text.
Diagram colors and fonts follow the current UI theme. Mermaid source is rendered
by Pele in the Control UI and native apps; its layout can differ from Mermaid.js.

An unfinished streaming fence stays readable as code. Rendering starts when the
closing fence arrives or the response finishes. Invalid or overly complex
diagrams keep their source visible with an error; correct the syntax or simplify
the diagram. Diagram source cannot run scripts or click handlers, load external
images, or add custom CSS to the Control UI.

Renderer loading or timeout errors instead suggest reloading the dashboard and
checking proxy authentication. The dashboard page fetches the renderer's
`assets/pele.min-*.js` and `assets/frame-*.js` itself, with the same cookies and
transport as its other assets, including over OpenClaw ID remote access. It then
runs them inside an isolated frame that makes no network requests. The Gateway's
Content-Security-Policy allows exactly these two scripts by hash. Check the
browser Network panel for those two requests being blocked or redirected to a
login page, including under any configured `gateway.controlUi.basePath`, and
reload after correcting the access rules.

A custom `gateway.controlUi.root` or development server whose `index.html` does
not declare the renderer script hashes loads these scripts from the isolated
frame instead. Those requests do not send `SameSite=Lax` or `SameSite=Strict`
cookies, so behind a cookie-authenticated reverse proxy the two static asset
URLs must be reachable without those cookies. Keep authentication on the
dashboard and Gateway APIs; any proxy exception should cover only these static
renderer assets.

## Hosted embeds

Assistant messages can render hosted web content inline with the `[embed ...]` shortcode. The iframe sandbox policy is controlled by `gateway.controlUi.embedSandbox`:

<Tabs>
  <Tab title="strict">
    Disables script execution inside hosted embeds.
  </Tab>
  <Tab title="scripts (default)">
    Allows interactive embeds while keeping origin isolation; usually enough for self-contained browser games/widgets.
  </Tab>
  <Tab title="trusted">
    Adds `allow-same-origin` on top of `allow-scripts` for same-site documents that intentionally need stronger privileges.
  </Tab>
</Tabs>

```json5
{
  gateway: {
    controlUi: {
      embedSandbox: "scripts",
    },
  },
}
```

<Warning>
Use `trusted` only when the embedded document genuinely needs same-origin behavior. For most agent-generated games and interactive canvases, `scripts` is the safer choice.
</Warning>

Absolute external `http(s)` embed URLs stay blocked by default, except for the dedicated [YouTube video card](/web/control-ui/chat#youtube-videos). To let `[embed url="https://..."]` load other third-party pages, set `gateway.controlUi.allowExternalEmbedUrls: true`.

Widgets created by `show_widget` load through the authenticated Gateway connection in every sandbox mode, including while settings are loading. In `strict` mode, their content remains visible but scripted interactions are disabled. Authenticated conversation readers, including guests, receive the configured sandbox policy without needing general operator read access. Bootstrap does not grant access to plugin modules or configuration settings that their scopes do not allow.

Widgets that are no longer available keep their error visible instead of reloading on later chat
activity or when their chat row remounts. Reload the page or ask the agent to
recreate the widget. Temporary loading failures retry up to five times with exponential
backoff; after that, the error offers a manual **Retry**.

When a live widget moves into the assistant's final reply, Chrome and Edge 133+
and Firefox 144+ preserve its playback and local interaction state. Browsers
without atomic DOM moves, including Safari, reload the widget during that move.

While a widget loads, a subtle shimmer reserves its space without displaying loading text. With reduced motion enabled, the placeholder stays still.

The core [`show_widget`](/tools/show-widget) tool renders self-contained SVG or HTML directly from a tool call. The browser and supported native chat clients advertise the `inline-widgets` Gateway capability, and the resulting Canvas document remains available when chat history reloads. Channel plugins such as Discord Activities can register contextual presenters behind that same tool. Channel-originated runs without an eligible presenter or inline client do not receive it.

### YouTube videos

An assistant can embed a YouTube video directly in its reply:

```text
[embed url="https://www.youtube.com/watch?v=VIDEO_ID" title="Trailer" /]
```

The Control UI shows a thumbnail and **Play** button. The player loads only after
the user presses **Play**; no HTML widget or media download is needed. An **Open
on YouTube** link remains available when a video cannot play inline.

Supported HTTPS links include `youtube.com/watch?v=...`, `youtu.be/...`, YouTube
`shorts`, `live`, and `embed` URLs, and `youtube-nocookie.com/embed/...`. A start
time in `start`, `t`, or `#t` is preserved; unrelated URL parameters are discarded.

The dedicated card recognizes YouTube video URLs independently of
`gateway.controlUi.allowExternalEmbedUrls`. It does not enable arbitrary nested
iframes in `show_widget`. With `gateway.controlUi.embedSandbox: "strict"`, the card
offers the watch link without loading a player. In the iOS transcript, tapping the
cover plays the video in the reply only when the Gateway's Control UI bootstrap
reports `scripts` or `trusted`, checked again before each player starts. Otherwise,
or when the card is narrower than 200 points, the tap opens YouTube. Without a
cover, the title links to YouTube. Other chat surfaces should use a regular
YouTube link. [Public conversation links](/web/urls#public-session-transcripts)
show the video as a plain link without loading the player or thumbnail.

Thumbnails load from `i.ytimg.com`, which contacts Google before playback. After
activation, the player loads from `www.youtube-nocookie.com`. Its frame sends only
the Control UI origin as the referrer, never the chat URL or query string; YouTube
requires that origin to permit embedded playback. The iOS player identifies the
app by its bundle ID instead; it does not send the Gateway address or credentials.
Direct video attachments and HTML widget media keep their existing behavior.

## Session Details

Use the header’s **Panels** control to open session tools such as Files, Terminal,
Browser, and Side chat. Switching panels preserves the conversation and its draft.
Session actions remain in the **⋯** menu.

On desktop, **Details** opens session information beside the current content.
On mobile, tap the conversation title to open **Details**. Details and Panels share
one sheet: use its **Details** and **Panels** controls to switch areas, and **Back**
to return from a nested page. Expand or restore the sheet to change its height.
Closing the sheet hides it without clearing the conversation or its draft.

**Details** brings session context and task progress together beside the conversation.
On wide chat panes it opens automatically as a docked right-hand column, with
the transcript and composer centered in the remaining space. Docking uses the
space left after navigation, split panes, and other panels—not the window width
alone. Details and the Home agent sidebar can both stay open if the remaining
chat pane fits its default reading column and Details. The column scrolls
independently and never covers the conversation. On desktop, when a session has
no details to show, the **Details** button and column stay hidden, leaving the
full chat pane for the conversation.

When the pane becomes too narrow, automatically opened Details collapses. Select
**Details** to open it as an overlay on narrower screens. Closing it explicitly
keeps it closed while that conversation remains open, including through progress
updates, resizing, and temporarily hiding its pane. Selecting **Details** reopens it.
Interacting with a tool panel in the same chat pane, including closing its tab,
leaves Details open. Clicking the conversation or another chat pane still dismisses
undocked Details.

Details groups the available environment, context, people, pull requests,
subagents, automations, outputs, and task progress. Expandable sections keep
independent disclosure choices and use the same actions and data as their panels.
Attached automations appear only when the connected account can read automations;
accounts with session-only access do not request that inventory.
Running and scheduled states update from automation events. If an inventory
refresh is already running, later changes share one follow-up refresh.
Compact activity controls can open related details without duplicating the full
lists above the composer. The mobile **Publish PR** control appears only for an
undismissed branch with publishable work or a retained publication result or
recovery state. An empty workspace or account discovery alone does not show it.

Subagent rows in the panel show elapsed time once the child starts.
Queued rows have no elapsed label; finished work stops at its recorded end time.

The progress header shows the current step, not a completed-step total. On desktop,
its options menu stays available when the card is expanded or collapsed and contains
**Refresh task progress** and **Hide this card**. Hiding the card does not stop
the task. Clearing saved progress for everyone is a separate menu action.

The desktop options also include **Don’t show task progress again**.
This turns off the existing browser-local **Show task progress cards** preference
and offers **Undo**. It hides the chat card without stopping work or deleting saved
progress. The saved progress remains available in Details, dashboard progress
widgets, and session hover previews.
On mobile, open **Details → Task progress**, then use **Show in chat** in the
bottom-right **⋯** menu beside Refresh to hide or restore progress in chat. This
controls the same preference as **Settings → Appearance → Chat → Show task progress
cards**. Hiding it keeps the saved progress available in Details; new activity,
refreshing, and navigation do not turn it back on.

## Chat transcript layout

Use the mouse wheel or trackpad over the composer or its surrounding space to
scroll the conversation while the footer stays pinned. Persistent notices and
the composer reserve their own space below the transcript; session context and
task progress are available in **Details**. Long drafts, Details sections, and
menus keep their own scrolling when their content overflows. At the footer’s
edge, the wheel continues into the conversation. On touch devices, swipe the
transcript or footer to scroll that region.

Scrolling down at the end keeps the final reply above the composer as images
or other message content finish resizing. Scrolling upward
keeps your reading position instead.

Task progress cards are enabled by default. Toggle **Show task progress cards** in
**Settings → Appearance → Chat** to hide or show the card in chat in this browser.
Saved progress remains available in Details. Hiding the chat card does not stop agent work or clear saved progress.

Opening Details does not couple the two sections’ disclosure states. Sending
messages, run completion, and progress updates do not reopen Details after it is
explicitly closed or reopen a card the user collapsed. See
[Task progress cards](/tools/progress-card#where-the-card-appears) for card-lifetime
and preference behavior.

Streaming output and layout adjustments keep reading mode intact. While you are
at or near the end, new messages and replies keep the transcript pinned to the
latest content, including turns started from another browser, device, channel,
or automation. Typing previews preserve this follow state. Scrolling up pauses
following and preserves your reading position as incoming content grows.
Scroll back to the end, select **Latest**, or send a message from this pane to
resume following. Assistant text stays visible as it streams and becomes saved
history, without a reply entry fade or slide. Submitted prompts slide upward once without fading out;
the smooth send scroll starts after the composer and new rows have settled their
layout. Reduced motion disables the prompt slide and smooth scrolling.

Hover an external web link, or focus it with the keyboard, to see its page title,
description, and social image when available. GitHub repository and public
landing-page links use the same card; issue and pull-request links keep their
dedicated previews. The card uses
OpenClaw's theme and includes **Open in your browser**. Press Escape to dismiss it.
Pages without metadata keep the link label and destination. Touch taps open links
normally. GitHub sign-in, account, and profile links do not trigger page previews.
These anonymous previews respect **Automatically Fetch Link Favicons**; see
[the request and privacy details](/web/control-ui/security-model#content-security-policy).

Completed replies can show a compact **Sources** strip when their web links match
recorded `web_search` or `web_fetch` results from the same run. Select a title and
domain card to preview its **Search snippet** or **Page excerpt**, then use
**Open source** to open the recorded page. Previews reuse retrieved content without
fetching pages again. Site icons use the existing **Automatically Fetch Link Favicons**
preference and Gateway icon loader, with a globe when disabled or unavailable.
Session links and GitHub issue or pull-request links keep their dedicated previews
instead of appearing again in the source strip. Citation-only results keep a link
and show **No excerpt available**. Uncited results, failed tools, and results from
other runs are not included. Source cards require run identity in the transcript
and follow tool-activity visibility. They are hidden while a run is active or
transcript search is filtering messages.

In completed dashboard turns answered by OpenAI models, commentary the model labels as
such, reasoning-only messages, and tool activity can share one **Worked for…** disclosure
above the answers. Assistant text without a commentary label, such as text before a
tool call on Chat Completions transports, stays visible below the disclosure.
For other models, mixed-model work, or history that does not identify the model,
there is no turn-wide disclosure: text and tools stay inline. Switching the selected
model does not change earlier turns. Tool names and tool grouping are unchanged.

Expanding **Worked for…** shows the activity in its original order; explicit answer segments and delivered visual
results stay visible below it. Images returned for tool inspection remain inside
that tool's activity instead of splitting the completed response. Browser tab
previews keep their execution order relative to those visible results, so a page
opened after an inline widget appears after that widget.
Speech bubble view keeps commentary in place; contiguous tool activity uses its own
activity disclosure instead of the **Worked for…** rollup.
Failed tool results after the last answer stay visible outside
the disclosure until a later answer follows them. This is display grouping, not a
change to stored history. Live turns, search results, and turns without an answer
stay expanded. So does a turn that handed off with `sessions_yield`, whether it
is waiting, has resumed, or never did: its activity stays in place, and once it
resumes the closing line reports the request. User messages,
forwarded inputs, and structural markers remain boundaries for grouping.
Selecting the author's name on a reply's **Replying to** line scrolls to the
original message and briefly highlights it, first opening its containing
**Worked for…** group when the original sits inside one.

On wide desktop panes, the conversation position rail provides keyboard shortcuts
to messages. In right-to-left interface languages, the rail uses the right gutter
and its previews open toward the conversation. Tab enters at the current message, or the first marker if no message
is current. ArrowUp and ArrowDown move focus; Home and End go to the first and last
markers. Enter or Space jumps to the focused message. Tab or Shift+Tab leaves the
rail in one step, and Escape closes the preview and returns focus to the transcript.
In split view, Escape handles the focused pane before a hovered preview in another pane.
Focusing a marker also shows its preview without jumping to the message.
Changing the draft height or entering Goal mode keeps the rail's scroll position
stable. Navigation and keyboard focus still reveal the selected marker.

The chat transcript uses a centered readable frame aligned with the composer. Assistant and tool output stay left-aligned while your own messages stay right-aligned inside that frame. In multi-user sessions (for example a group chat relayed from a channel plugin), messages from other attributed participants render left-aligned with the author's avatar, name, and a stable per-identity color, so only the signed-in viewer's messages read as "mine". A reply can carry one "Replying to" line with the author's avatar and name, and no message excerpt. Assistant replies show it when they answer an older message, or when the conversation is shared: two or more people appear in the session participants or anywhere in the transcript, including messages hidden by search or not yet loaded. A reply in a one-to-one conversation that answers the prompt of its own turn shows no line. The line appears only once its origin and author are known, from a loaded message, a fetched original, or a reply snapshot that names its sender; until then, or when the author stays unknown, it is omitted rather than guessed. A reply to the current message resolves only through the run that prompt started, so legacy, mirrored, or ambiguous replies without that link show no line. When the original is confirmed deleted or inaccessible, the line shows "Original message unavailable" without an avatar or link, after the sender's name when the snapshot names it. A line whose row is reserved while the original is fetched never changes height: it fills in place, and a lookup that cannot reach the Gateway keeps the row reserved until a new connection retries. One exception is a shared conversation where the fetched original has no sender metadata and no reply snapshot names its sender: the author stays unknown, so the line ends hidden and its reserved row is released when the answer arrives. On desktop, the agent avatar stays at the top of attributed reply groups, with a short curved connector running from behind it to that line. On narrow screens, agent and participant avatars beside messages stay hidden to preserve content width; a small reply arrow introduces the line instead of the connector, while the author's avatar remains visible. Your own replies keep the line inside the bubble. Select the author to scroll to and briefly highlight the original. System entries such as local slash-command output render as centered notice rows without an avatar. A graceful restart appears as the ordinary resume input and resulting turn. It adds no restart-recovery banner or interrupted-input notice. Ordinary failed sends and cancelled delivery keep their explanations.

Images and video previews in your own messages appear above any accompanying text, without a surrounding bubble background. Select **Play** on a video attachment to watch it in chat, or download the original from the attachment card. Compatible QuickTime recordings play from a streaming MP4 copy without re-encoding. Chat shows a preparation status only when the Gateway still needs time to make the video playable. If a preview cannot load, the attachment card remains available. Hovering media leaves that layout unchanged, and the text keeps its normal bubble color, including any per-identity tint. Assistant videos retain their inline player. Expand a video to sweep through assistant videos in the same turn with the previous/next buttons or Left/Right arrow keys. On touch screens, swipe the video picture or surrounding space left/right; the bottom native control strip remains available for seeking. When the video player itself has keyboard focus, its native playback shortcuts take precedence. Navigation stops the previous clip, and closing the viewer stops playback and returns focus to the original control. Videos from another turn or session are not included. Once the selected video is ready, **Open in new tab** opens its playable version; use the attachment card to download the original file.

Images use a plain, lightly tinted shimmer while their availability or preview is loading. An image that needs explicit permission keeps a compact **Allow image** card until you choose to allow it; unavailable images retain their status and retry controls.

Open an image tile to inspect it in the [image viewer](#image-viewing).
When the message contains
multiple images, use **Previous image** / **Next image**, the left and right arrow
keys, or a horizontal swipe to move through that message's images. Navigation
stops at either end and reverses direction in right-to-left layouts. Pinch or use
the zoom controls to inspect details; dragging or holding Shift while pressing
an arrow key pans the zoomed image. The keyboard shortcuts dialog lists these controls.
Press Escape, select **Close image preview**, or click outside the image to close
and return focus to the tile you opened.

Inline audio players support five-second seeking with the arrow keys, including
when the seek slider has focus. The slider announces the current time and duration.

Images attached to assistant progress messages appear inline while the task continues and remain visible after reloading the conversation. Progress attachments are preserved for runs started by any Gateway owner, including chat sends, restart recovery, and internal dispatch. Remote attachment URLs do not need a filename extension: the Gateway detects the media type and serves the preview through the same authenticated media path used for final replies. Documents keep their file cards.

Computer screenshots retained in the session transcript also load as image previews,
including after a reload. Opening a preview shows the saved screenshot in the image
viewer. The Control UI retrieves the pixels through authenticated artifact access;
computer observations are not automatically sent as outgoing attachments. Historical
entries that contain only omission metadata keep the **Omitted from history** card.

In automatic visible-reply mode, this includes standalone `MEDIA:` lines in model-authored commentary committed to the transcript, not just final replies. Only references captured before transcript hooks and retained in that commentary are eligible; hook-added references remain text, and normal media access and live run/session checks still apply. Message-tool-only delivery uses `message(action=send)` with structured attachment fields instead. Tool/plugin output and streamed block payloads must also use structured fields. See [WebChat commentary compatibility](/reference/rich-output-protocol#webchat-commentary-compatibility).

Messages forwarded by `sessions_send` render as left-aligned speech bubbles with a **From** attribution row above the message. Known senders, including the current agent, retain their agent identity. Unknown or unlisted senders show no avatar beside the bubble or in the attribution row, and no empty inline avatar space remains. The message column stays aligned with neighboring messages. Select a linked source to open its session; hover it to see session progress. Each source session has a stable bubble tint. Forwarded messages without a known source session show the source agent when available, or a generic forwarded-message label. The receiving agent's own replies remain flat text.

Your name is hidden beneath your own messages when no other human participant is known in the session. Shared conversations keep sender names, including while searching the transcript. Web messages do not show a "via Web" label; other recorded client sources remain visible.

## Run transcripts

Open a session to inspect its recorded messages and tool calls.

Automation run transcripts stay tied to the recorded run, including after its
temporary continuation session is removed or the automation runs again. If that
recorded transcript is unavailable, the viewer reports an error instead of
showing a newer run. Select **View transcript** under **Automations → Run history**
to read that exact run without opening its temporary session. Selecting **All
automations**, opening another automation, or starting a new automation closes the
run viewer; refreshing the same panel keeps it open.

The automation run viewer displays the supplied transcript. Core session transcripts
are currently capped at 8,000 characters per text block; loading earlier messages
does not recover a capped reply's missing text.

## Conversations stopped for review

When a provider stops a conversation as a misalignment precaution, chat holds
ordinary sends, queued input, and Talk. **Review findings** opens the available
explanation. If the provider and runtime support continuation, the dialog shows
the exact continuation message and asks you to **Acknowledge findings and
continue**. Sending that request keeps the chat paused until the provider accepts
it; a refresh, another session, or newer findings cannot confirm an older review.

Queued messages remain held after continuation. Review and retry each one
separately if it is still needed. Without a supported continuation, the
conversation remains stopped. See [misalignment precautions](/concepts/model-failover#misalignment-precautions)
for runtime support and recovery limits.

## Chat message width

Wide-monitor users can override the transcript width under **Settings → Appearance → Chat →
Message width**. The preference stays in that browser's local storage. Supported
forms include plain lengths and percentages such as `960px` or `82%`, plus
constrained `min(...)`, `max(...)`, `clamp(...)`, `calc(...)`, and
`fit-content(...)` width expressions supported by your browser. Invalid input
shows an error and keeps the last saved width. Select **Reset** or clear the field
to restore the default width.

## Answer an agent question

Agent questions appear above the message box. You can keep writing or queue a
follow-up while a question is open; sending a chat message does not answer it.
Use its choices and **Submit**, or **Skip**.

<a id="edit-a-failed-message" />

## Rewind and fork

To edit a failed or earlier message, hover over it and choose **Rewind**, or
right-click it and choose **Rewind to here**. Confirm to load the message and its
attachments into the composer, replacing any draft. Rewinding does not undo
external actions. Rewinding and switching branches move the conversation's
active branch without copying the transcript; forking copies history into a new
session. If the selected message or history is too large to process safely, the
rewind or fork fails without changing the conversation; export the transcript to
inspect it.

## Take a photo

Choose **Add attachment → Take photo** in chat or New Session to open a camera
preview, then **Capture**, **Retake**, or **Use photo**. The photo becomes a
draft attachment; nothing is sent. The preview needs HTTPS or localhost and
browser camera support, and does not request microphone access. On plain HTTP
LAN addresses, unsupported browsers, or after a failed preview, choose **Use
device camera** for the native capture picker. If access is denied, allow the
site in your browser and operating-system camera settings. With no camera,
choose **Upload photo**.

## Media in the transcript

Transcript images reserve their space before loading. Uploaded videos show a
thumbnail or a **Play** card; the player loads only when you choose **Play**.
Opening an image or expanding a video shows a shared viewer for the media in the
loaded thread. Browse with the previous/next buttons, Left/Right arrow keys, or
swipes. Older unloaded messages are not fetched to fill the viewer.

## Links and color swatches

GitHub item URLs and repository-qualified references such as `owner/repo#126`
render as compact chips with the GitHub mark. Use `PR owner/repo#126` for a pull
request or `issue owner/repo#126` for an issue. A code span that contains only a
GitHub URL is treated like a bare URL. Repository file URLs show the filename.

In assistant messages of sessions whose checkout has a GitHub remote, `PR #123`,
`pull request #123`, `issue #123`, and `fixes`/`closes`/`resolves #123` also
become chips, using the checkout repository. Bare `#N` needs at least four
digits. A registered project name right before the keyword, such as
`Release Tools PR #123`, selects that project's repository. Ambiguous or unknown
names stay plain text. References in code, existing links, and headings are
unchanged.

Hovering or focusing a public GitHub issue or pull request shows its state,
title, author, activity, comments, and change statistics. Chip colors follow
state: open is green, merged is purple, closed pull requests are red. The
Gateway fetches public metadata with the selected agent's GitHub identity, or
anonymously when none is configured; authenticated previews stay limited to
public repositories. Failures show the Gateway's explanation, such as a rate
limit.

If a message contains a six-digit hex color with a letter, such as `#aabbcc`,
standalone six-digit colors in its prose show a swatch.

## Run activity

- **Tool activity** shows kind-aware rows: shell commands with terminal-style
  output, edits with bounded inline diffs and `+added -removed` stats, and
  consecutive calls collapsed into counts such as "13 commands · 6 reads · 9
  edits". Counts are distinct calls, not distinct files or successful changes.
  Rows show the agent's purpose description when available; expand a row for
  arguments and raw output. The retired `gateway.controlUi.toolTitles` option
  is removed by `openclaw doctor --fix`.
- **Commentary** from the model appears inline while the agent works. **Keep
  commentary** in the chat view menu controls whether it stays visible after
  the run. Completed turns collapse activity under **Worked for …**, with
  failures still visible, for example **Worked for 2m 3s · 2 failed**.
- **Steering**: while steering waits for a running tool, the message shows
  "The agent will see this before its next reply" or **Waiting for the current
  step to finish**. Session writers can click **Send now** to interrupt
  supported tools and deliver waiting steers sooner in the same run. Code Mode
  aggregate tools and native or remote backends cannot be interrupted this way.
- An unstarted tool call skipped because of an incoming message shows
  **Skipped**. A failed command with a reported zero exit code still shows
  **failed**.
- Consecutive informational system and model-fallback events collapse into a
  **system events** row. An amber **Updates not delivered** summary stays
  visible when delivery needs attention.
- Inter-session messages appear as **updates from** rows; select the source
  name to open that session.
- Automation inputs appear as collapsed activity rows. The **From** link opens
  that automation's History. An automation turn in a conversation is that
  conversation's run: **Stop** ends it and a message you send steers it.

## Failed replies

A failed reply shows one action: **Open Models** when the provider rejects the
saved key or reports a billing problem, **Start a new session** when the harness
needs an update, and **Try again** otherwise. **Copy error** copies the full
diagnostic; **Details** appears when there is more than the summary. Diagnostic
file paths stay behind **Details**, with credentials masked. Retrying continues
the existing conversation without replaying the original request. An
undelivered background subagent result appears under **Couldn’t deliver
subagent result**. Other Gateway notices, such as a model reverted after a
failure, appear as **System** rows. A previous run's error banner clears when a
newer run starts or succeeds.

## Models, effort, and scrolling

The model picker searches the full catalog, including collapsed providers. Use
Up/Down and Enter to choose. Model and **Effort** are separate composer
controls; changing either does not send your draft. Thinking controls and
`/think` use the selected model's published choices; a model with none offers no
effort control. Thinking, speed, and context-window changes stay in sync across
panes showing the same session.

Scroll up to read earlier messages without following new output. Sending a
message, running a transcript command such as `/help`, or the down-arrow button
returns to the latest message. A chat without saved history opens with up to
eight recent messages; scroll up or choose **Show earlier** for more, and use
**Retry earlier messages** if a read fails.

## Chat RPCs

Chat uses `chat.history`, `chat.send`, `chat.abort`, and `chat.inject` over the
Gateway WebSocket. Archived sessions keep the composer disabled and show
**Unarchive**. Browser Talk uses `talk.client.create` or `talk.session.create`;
configure the realtime provider, model, and voice on **Settings → Talk**
(`talk.catalog`). See [Talk](/nodes/talk) for transports and steering.
