---
summary: "Maintain one durable plan and status card for a session"
title: "Progress card"
sidebarTitle: "Progress card"
read_when:
  - You want an agent to publish durable at-a-glance progress for its current session
  - You need the progress_card input, limits, rendering, or clearing contract
---

`progress_card` is the single agent status tool for a session. It stores an ordered step plan, a compact Markdown note, or both. Each call replaces the whole card, so the latest write is the source of truth for someone following the work without reading the transcript.

The card belongs to the parent session the user is talking to and its agent. Spawned sub-agents never receive `progress_card` or its prompt reminder, including visible dashboard children and resumed children. Their results return to the parent, which owns progress updates. The tool binds the session and agent from the running session; the model only supplies `markdown` and `plan`.

The card is durable session state. A reconnect or page reload reads the latest card from the Gateway instead of reconstructing it from tool events or transcript history. The transcript keeps only a short update receipt, not another full copy of the card.

## Adoption

Create a card only for substantial work with at least two meaningful sequential steps. Skip greetings, quick questions, and single-step requests; do not invent steps to justify a card. For sequential work, keep the remaining actionable steps in `plan` on every replacement. A progress bar measures work; it does not replace the checklist. Existing cards can still be updated when progress meaningfully changes or cleared when requested.

OpenClaw adds a short progress-card reminder only for non-main, non-sub-agent sessions when a web, iOS, Android, or macOS card renderer is paired with the Gateway and the run is not using the agent's utility model. Channel-only deployments such as a WhatsApp-only Gateway do not receive the reminder.

The reminder says:

> Create a card with progress_card only for substantial work with at least two meaningful sequential steps, never for greetings, quick questions, or single-step requests. For measurable work with a known total, prefer a leading progress bar labeled with what is measured and observed completed/total counts; never invent percentages. Include remaining actionable steps in plan on every update, even with a bar. If nothing can proceed, record the blocker and resume condition in markdown without a plan.

The reminder does not override tool policy. `tools.updatePlan: false` or a matching `tools.deny` entry still removes `progress_card` from the run entirely.

## Update a card

Both input fields are optional:

- `plan`: up to 50 ordered steps. Each step has non-empty `step` text and a `status` of `pending`, `in_progress`, or `completed`. Mark every step that is running now as `in_progress`; parallel work can have several. Views that show a single current step use the first `in_progress` step.
- `markdown`: a compact narrative about what happened, what is blocked, or what comes next. Use it when a glanceable note says more than the step list; do not repeat the plan in Markdown.

For batch work with a known total, prefer a leading progress bar:

```json
{
  "markdown": "<progress aria-label=\"PRs reviewed · 12/30\" value=\"12\" max=\"30\"></progress>\n\nTwo obsolete PRs closed.",
  "plan": [
    { "step": "Review the remaining PRs", "status": "in_progress" },
    { "step": "Verify the fixes", "status": "pending" }
  ]
}
```

For genuinely sequential work, a checklist can show the current phase:

```json
{
  "plan": [
    { "step": "Inspect the failing route", "status": "completed" },
    { "step": "Repair the session owner", "status": "in_progress" },
    { "step": "Run focused verification", "status": "pending" }
  ],
  "markdown": "The failure is isolated to session ownership. No blocker."
}
```

Every call is a replacement, not a patch. Omitting `markdown` removes the previous note; omitting `plan` removes the previous checklist.

The tool returns a short receipt such as `Progress card updated (rev 4, 1/3 done)` or, for a note without a plan, a reminder to include any actionable steps and continue. Its structured result contains the revision and completed/total step counts, or `null` without a plan. Successful writes also update channel previews from the complete plan state. Failed or blocked writes leave the previous plan in place. Active channel previews retain a safe failure notice.

## After an answer with unfinished steps

When a chat turn that owes a visible reply successfully saves an unfinished
checklist and then ends with a normal final answer, that answer is delivered as
usual. The built-in agent runtime then queues one follow-up turn in the same
session. In it, the agent rechecks the latest user instructions: continue feasible,
already-authorized work, reconcile completed steps, or explain the concrete reason
it cannot continue. When its previous reply already explained that reason, or
nothing can advance, the follow-up ends silently and the person sees nothing more.
When it does work or reports something new, that is its own reply after the
answer. This may add one model turn; it does not guarantee that the model finishes
every task.

The follow-up reads the existing transcript and completed tool results. It does not
replay earlier actions or restart the original request, and it checks its
authority again when it starts. A follow-up turn never queues another one.

The follow-up is skipped when the person sends a new message first, stops the
session, or resets it, and when the session has an active Goal (the Goal's own
continuation takes the next turn). Scheduled and cron turns, `openclaw agent`,
session forks, Talk, and subagent runs do not queue a follow-up. A pending child
result or an explicit yield to wait for a command takes precedence. A running
service alone does not block a check: verification may need that service alive.
Old cards do not restart idle work. Completed, cleared, and note-only replacements
do not request a follow-up. Other agent harnesses retain their own finalization policies.

## Pause without marking work complete

If no authorized step can proceed because of an explicit pause, required approval,
or an external dependency, replace the checklist with a Markdown-only card. Keep
the unfinished work, blocker, responsible owner, and resume condition visible.
Do not mark blocked steps completed or imply that the request is finished.

```json
{
  "markdown": "Update remains open and paused. Waiting for the source owner to publish the reviewed repair. No deployment is authorized; reconcile the new packet and current instructions before resuming."
}
```

Omitting `plan` removes the checklist, not the note or the task’s unresolved work.
A note-only replacement does not request a follow-up. Re-saving an
unfinished checklist during a later ordinary turn can request another follow-up, even
when the same blocker remains. Restore a checklist when authorized work can
proceed; keep any other unresolved dependencies in the note.

## Format the note

For eligible multi-step work with a known total, prefer a leading progress bar using observed completed/total counts: PRs reviewed, tests finished, files processed, or other meaningful work units. Prefer those counts over coarse phase counts such as "1 of 3 steps." Label exactly what the count measures: reviewed PRs are not merged PRs, and finished tests are not necessarily passing tests. Never invent percentages or infer completion from elapsed time. When the total is unknown, use a compact status note instead.

Follow the bar with a short result, blocker, or next action. Keep actionable steps in the checklist alongside the bar. Use Markdown for context rather than repeating those steps. Update after meaningful batches or state changes, keeping the bar and its label current in every replacement. Markdown accepts ordinary formatting, links, and progress bars:

```md
<progress aria-label="Checks finished · 3/7" value="3" max="7"></progress>

Tests are running.

- Unit tests: passed.
- Live flow: running.
```

Put one progress bar first and give it a short `aria-label` with its purpose and current/total values. The session hovercard shows a compact note and the current step; it omits progress bars. Other raw HTML is stripped by the Markdown sanitizer.

## Limits

- Markdown: at most 8,192 UTF-8 bytes.
- Plan: at most 50 steps.
- Step text: non-empty and at most 512 UTF-8 bytes per step.

The Gateway removes invisible Unicode and bidirectional control characters from Markdown and step text before storing the card.

## Clear a card

Call `progress_card` with both parts absent or empty to remove the current card:

```json
{}
```

An empty plan plus empty or whitespace-only Markdown also clears it. A successful clear returns `Progress card cleared`. Channel previews remove the checklist and its status, keep other activity, and delete an otherwise empty draft. A later card update can create a new draft.

In the Control UI, **Dismiss progress card** (×) hides the card only in the chat pane where it was clicked, whether expanded or collapsed. Anyone who can view the card can hide it, including for unfinished, paused, completed, and note-only cards.

The click does not write to the Gateway or change the saved card, other clients, dashboard widgets, the conversation, or the active run. Updates to the same card stay hidden in that pane, including when switching away and back between sessions. A newly created card appears again after the Gateway confirms the previous card was cleared. Reloading the page or changing Gateway connections restores the saved card.

Users with write access can instead select **Clear saved progress for everyone** in the task progress options menu in Details, or use the trash action in an embedded composer. The selected revision disappears immediately in that browser. Other clients see the clear after the Gateway confirms it. If the write fails, the browser shows the saved card again unless access was lost. A newer revision is kept rather than erased. Agents can also clear saved progress with the `progress_card` tool and both fields empty.

A full in-place conversation reset (`/reset` without `soft`, or `sessions.reset`) also clears the previous task’s card. The clear commits with the reset boundary and refreshes subscribed clients; a fresh page load also sees no old card. Writes admitted before that reset cannot restore it. Reset preserves transcript history and dashboard layout. Automatic continuity resets that preserve prior context do not clear the card.

## Where the card appears

Channels with progress drafts show the latest checklist in active `partial`, `block`, and `progress` previews, subject to their preview settings and line limits. Cards with steps supply a completion count. Notes without steps supply readable text with Markdown formatting and authored HTML removed, subject to the existing headline limit. A note without readable text supplies `Progress updated`. The full Markdown remains in the durable card. Telegram uses native checkboxes with `channels.telegram.richMessages: true` and readable HTML checklists otherwise. See [Streaming and chunking](/concepts/streaming#progress-draft-rendering).

In ordinary Control UI conversations, open **Details** from the desktop header, or tap the conversation title on mobile, to see the current task progress card. Details can dock automatically when the desktop pane has enough space; on mobile it shares a sheet with Panels. Expandable sections keep independent disclosure choices. Closing Details explicitly keeps it closed through progress updates and resizing while that conversation remains open. Compact activity controls can open the related details without repeating the full card above the composer.

The progress card retains its disclosure choice for the same Gateway, session, and card lifetime. A newly created card uses the existing collapse-by-default preference; an update to its note or checklist is not a new card. The Details placement uses explicit disclosure controls rather than the composer’s drag-to-resize and transcript-scroll collapse gestures.

**Settings → Appearance → Chat → Show task progress cards** hides or shows the chat card. It is enabled by default and stored in this browser only. On desktop, the card’s **Task progress options** menu also provides **Don’t show task progress again**, which turns that same preference off and offers **Undo**. This does not stop agent work or clear saved progress. The saved card remains available in Details even when the chat card is hidden. The separate **Collapse task progress by default on desktop** preference is preserved while cards are hidden. On desktop, **Task progress settings** opens Appearance with **Show task progress cards** focused and the collapse preference beside it. Clearing a shared saved card remains separate from hiding it locally.

On mobile, open **Details → Task progress** and use **Show in chat** in the bottom-right **⋯** menu beside Refresh. It hides or restores progress in chat using the same preference as Settings, while keeping the saved card available in Details. New activity, refreshing, and navigation do not turn the preference back on.

The dashboard widget and session hovercard remain separate read-only placements. Hover a session row in the sidebar or a session-reference link in chat to see its compact task summary, even when the chat-card preference is off. All placements read the same Gateway-backed state and refresh after `progressCard.changed` notifications. A notification is a refresh hint, including a null revision; clients confirm removal with a read or clear response for that session and agent.

### Embedded composer placements

Compact embedded chats and catalog presentations retain their existing composer contracts. The following gesture behavior applies to composer cards, not the user-opened Details surface.

On mobile, the composer card starts collapsed and sending new messages does not open it. On desktop, a newly created card starts expanded unless **Collapse task progress by default on desktop** is enabled. Mounting the card or switching sessions displays its initial state without a fold animation. While reading earlier messages, automatic collapse requires at least two upward scroll gestures totaling at least 320 pixels, followed by 300 milliseconds without scrolling. Wheel bursts separated by more than 200 milliseconds count separately; each touch drag counts as one gesture, including its inertia. Only upward movement consumed by the transcript counts; scrolling inside tool output, canceled input, and programmatic position adjustments do not. Returning to the bottom resets the counts.

While an expanded question replaces the composer, the task progress card is hidden with it. Answering, skipping, or collapsing the question restores the card with its disclosure state retained. Scrolling the transcript while the question is expanded does not collapse the hidden card.

Sending a new message, completing a run, returning to the bottom, and progress updates never reopen a collapsed card. An open card likewise keeps its selected opening through new messages and completion. A new card gets its initial desktop or mobile default only after the Gateway confirms that the previous card was cleared; changing the note or checklist is an update, not creation. If the client cannot confirm a clear, it preserves the previous choice rather than guessing that a new task started.

Full open, closed, and partial-height choices are remembered for each card in the current Gateway connection until the page reloads. Switching Gateway connections starts with a fresh choice. A manual close prevents automatic reopening. After your first manual reopen during a visit or run, continued upward scrolling can collapse the card again, with a higher threshold: three gestures and 640 pixels, followed by the same 300-millisecond pause. That collapse remembers the closed state. A second manual reopen stops automatic collapse for that visit. Leaving and returning to the chat restores the base thresholds while preserving the card’s remembered opening. New messages and run completion do not reset the choice.

Drag upward on the composer card’s header, or scroll upward while the pointer is over it, to reveal more of the panel. Move downward to close it. Closing it all the way remembers the same full-close choice as clicking the header, including across new messages. The panel follows the distance you move: stopping holds a partial opening, and reversing moves it back without a timed animation or release snap. This also works with a touch drag on the header. The note and checklist keep their normal scrolling and links.

Click the header, or focus it and press Enter or Space, to open or close the whole card. A partial opening expands fully on activation; an opening already showing the entire panel closes on the first activation, including when reached by a gesture.

A partial opening is a pixel-height choice for the current card: new output, card revisions, new runs, and the final response do not finish or undo it. Leaving and returning to that same card in the current Gateway connection retains the height; clearing it and creating a new card discards it. Other sessions and Gateway connections do not inherit it. A smaller viewport clamps the retained height to the available panel space.

Taking over the header clears pending transcript-collapse gestures. Revealing a closed card counts as one manual reopen, not one per movement; subsequent genuine transcript gestures still follow the thresholds above. Direct manipulation also pauses transcript following; use **Latest** or scroll back toward the latest messages to resume. **Latest** does not change the chosen card height.

Transient refresh failures retain the last loaded card. The dashboard widget shows a retry notice until a refresh succeeds. If the Gateway reports that the connection no longer participates in the session, clients hide the card until access is restored and a refresh succeeds.

The Details, composer, and dashboard placements show the local time of the last progress update. The hovercard instead shows the current-or-next plan step and its completed/total count, followed by Markdown in a separate Agent Notepad when a note is present.

The saved checklist and live activity are separate. Ending the parent turn does not complete unfinished steps. The card names the child sessions it is waiting on. It shows failures and stops from the past 24 hours only if they happened after the latest run began and since the card was last updated. This does not clear the child session’s history. Exact child counts appear only after the session’s own child list has loaded. Connection loss or unavailable activity is labeled explicitly; these updates do not request a new agent turn. Without a matching terminal outcome, unfinished steps appear paused when there is no active work or the card predates a later run. The last-update time shows when the agent last revised the card; elapsed time alone does not expire a card belonging to an active run.

Short error details keep their existing redaction and 240-unit display limit.
Truncation preserves UTF-16 surrogate pairs rather than showing a broken glyph.

## Refresh current work status

In the Control UI composer, select **Refresh task progress** beside the card’s timestamp to ask the agent to reconcile the card with its current work. The action remains available when the card is collapsed. It does not send a visible chat message.

While the request is pending, the previous card and its last-update time remain visible. The refresh is confirmed only after the Gateway returns a newer saved card. If the request fails or takes too long, use the retry action; a timeout does not cancel running work.

An active agent receives the request at its next supported steering boundary without interrupting a running tool or answering a pending question. If steering is unavailable, the request waits for a status-only turn. An idle agent can update the card with read-only context tools and `progress_card`; refreshing does not authorize it to resume stopped work or change the task goal. The control request and standalone refresh output remain hidden from chat, including reloaded history. Normal replies from an already-active task remain visible.

Steering targets the current session's own run. If the parent has yielded while subagents continue working, refresh uses a separate status-only turn in the parent session.

The action uses the session’s existing write permissions. Dashboard and hovercard placements remain read-only.

## Gateway requests

`progressCard.get`, `progressCard.put`, and `progressCard.refresh` accept a required `sessionKey` and optional `agentId`. Pass both when selecting an agent explicitly, for example `{ "sessionKey": "global", "agentId": "research" }`. Omitting `agentId` retains the Gateway's existing session-owner resolution. An unknown agent or an agent that conflicts with the session owner is rejected.

Keep the original session and agent together for subsequent reads and clears. The returned card and change event use an agent-qualified display key; that key alone cannot distinguish a retained `global` session from an ordinary session whose key is `agent:<agentId>:global`. All three methods use the selected session’s normal access checks, in addition to their operator read or write scope.

`progressCard.refresh` also requires an `idempotencyKey` and an existing card. It accepts no prompt text. Its `{ runId, status: "accepted", revision }` response acknowledges the request and identifies the baseline revision; it does not mean the card was updated. Clients confirm a newer card through the existing change event and read path.

Retries with the same `idempotencyKey` preserve the original revision baseline and compare completed work with the latest saved card.

The Control UI ships with its Gateway and follows the captured session owner without version negotiation: ordinary agent-qualified keys omit redundant `agentId`, while raw targets retain their explicit owner. Gateways also advertise `progress-card-agent-scope-v1` in `hello.features.capabilities` for independently upgraded clients, such as native apps. Those clients check the capability before sending `agentId`: ordinary agent-qualified keys can omit the field, while a `global` target with an explicit owner requires it. If that capability is missing, the independently upgraded client reports that a Gateway update is needed.

## Pin the card to the dashboard

Use the `dashboard` tool to keep the live card on the current session's dashboard:

```json
{
  "action": "widget_put",
  "name": "session-progress",
  "title": "Session progress",
  "pluginKind": "session:progress",
  "size": "md"
}
```

Omit `props.sessionKey` to follow the dashboard's session. To show another session's card, add `"props": { "sessionKey": "agent:main:release" }`. The current connection must participate in that session; otherwise select an accessible session or change its sharing.

## Related

- [Tools overview](/tools)
- [`openclaw dashboard`](/cli/dashboard) — open the Control UI from the CLI
- [Control UI URLs](/web/urls) — reaching the Control UI in a browser
