---
summary: "Maintain one durable plan and status card for a session"
title: "Progress card"
sidebarTitle: "Progress card"
read_when:
  - You want an agent to publish durable at-a-glance progress for its current session
  - You need the progress_card input, limits, rendering, or clearing contract
---

`progress_card` keeps one status card per session: an ordered step plan, a compact Markdown note, or both. Each call replaces the whole card. The card is saved with the session, so it survives reconnects and page reloads.

The card belongs to the parent session you are talking to. Spawned sub-agents never receive `progress_card`; their results return to the parent, which updates the card.

## Adoption

The agent creates a card only for substantial work with at least two meaningful sequential steps, not for greetings, quick questions, or single-step requests.

OpenClaw adds a short reminder to use the card for non-main, non-sub-agent sessions when a web, iOS, Android, or macOS client that can show cards is paired with the Gateway and the run is not using the agent's utility model. Channel-only deployments do not get the reminder.

To remove the tool entirely, set `tools.updatePlan: false` or add it to `tools.deny`.

## Update a card

Both fields are optional:

- `plan`: ordered steps, each with non-empty `step` text and a `status` of `pending`, `in_progress`, or `completed`. Several steps can be `in_progress` when work runs in parallel; views that show one current step use the first.
- `markdown`: a short note about what happened, what is blocked, or what comes next. Do not repeat the plan.

```json
{
  "markdown": "<progress aria-label=\"PRs reviewed · 12/30\" value=\"12\" max=\"30\"></progress>\n\nTwo obsolete PRs closed.",
  "plan": [
    { "step": "Review the remaining PRs", "status": "in_progress" },
    { "step": "Verify the fixes", "status": "pending" }
  ]
}
```

Every call is a replacement, not a patch. Omitting `markdown` removes the previous note; omitting `plan` removes the previous checklist.

The tool returns a receipt such as `Progress card updated (rev 4, 1/3 done)`. A failed or blocked write keeps the previous plan.

## After an answer with unfinished steps

When a chat turn saves an unfinished checklist and then ends with a normal answer, the built-in agent runtime queues one follow-up turn in the same session. The agent continues work you already authorized, updates completed steps, or explains why it cannot continue. If there is nothing new to say, it ends silently. This can add one model turn and does not guarantee that every task finishes.

The follow-up is skipped when:

- you send a new message, stop the session, or reset it;
- the session has an active Goal, is waiting for a child result, or explicitly yielded to wait for a command;
- the card is completed, cleared, or note-only;
- the run is a scheduled or cron turn, `openclaw agent`, a session fork, Talk, or a subagent.

A follow-up turn never queues another one. Other agent harnesses use their own policies.

## Pause without marking work complete

If no authorized step can proceed, the agent replaces the checklist with a note that names the unfinished work, the blocker, its owner, and the resume condition. A note-only card does not trigger a follow-up.

```json
{
  "markdown": "Update remains open and paused. Waiting for the source owner to publish the reviewed repair. No deployment is authorized; reconcile the new packet and current instructions before resuming."
}
```

Restore the checklist when work can proceed.

## Format the note

Put one progress bar first when the total is known, with an `aria-label` that says what is counted and the current/total values. Use observed counts, never invented percentages. When the total is unknown, use a short status note.

```md
<progress aria-label="Checks finished · 3/7" value="3" max="7"></progress>

Tests are running.

- Unit tests: passed.
- Live flow: running.
```

Markdown accepts ordinary formatting, links, and progress bars. Other raw HTML is removed. The session hovercard omits progress bars.

## Limits

- Markdown: at most 8,192 UTF-8 bytes.
- Plan: at most 50 steps.
- Step text: non-empty and at most 512 UTF-8 bytes per step.

The Gateway removes invisible Unicode and bidirectional control characters.

## Clear a card

| Action                                                                                                                          | Who sees the change                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| **Dismiss progress card** (×)                                                                                                   | Only that chat pane. Reloading the page or changing Gateway connections brings it back. |
| **Clear saved progress for everyone** in the task progress options menu in Details, or the trash action in an embedded composer | Everyone. Needs write access. A newer card revision is kept.                            |
| Agent calls `progress_card` with `{}` or empty fields                                                                           | Everyone. Returns `Progress card cleared`.                                              |
| Full conversation reset (`/reset` without `soft`, or `sessions.reset`)                                                          | Everyone. Transcript history and dashboard layout are kept.                             |

Automatic resets that keep prior context do not clear the card.

## Where the card appears

- **Control UI chat and Details:** open **Details** from the desktop header, or tap the conversation title on mobile. If the checklist stays unfinished after the run ends, its steps show as paused. The card names the child sessions it is waiting on and recent child failures.
- **Dashboard widget and session hovercard:** read-only. Hover a session row or a session link to see the current or next step and the note.
- **Channels:** active `partial`, `block`, and `progress` previews show the checklist or note, subject to preview settings and line limits. Telegram uses native checkboxes with `channels.telegram.richMessages: true` and HTML checklists otherwise. See [Streaming and chunking](/concepts/streaming#progress-draft-rendering).

Each browser stores its own display preferences:

| Setting                                                     | Effect                                                                                                                                                              |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Settings → Appearance → Chat → Show task progress cards** | Shows the chat card. On by default. On desktop, **Don’t show task progress again** in the card’s **Task progress options** menu turns it off; **Undo** reverses it. |
| **Collapse task progress by default on desktop**            | Starts new cards collapsed on desktop.                                                                                                                              |
| **Details → Task progress → ⋯ → Show in chat** (mobile)     | Same preference as Show task progress cards.                                                                                                                        |

Hiding the chat card does not stop agent work or clear saved progress; the card stays available in Details. If a refresh fails, the last loaded card stays visible.

### Embedded composer placements

On mobile, the composer card starts collapsed. On desktop, a new card starts expanded unless **Collapse task progress by default on desktop** is enabled. It can collapse on its own while you scroll up to read earlier messages.

Click the header, or focus it and press Enter or Space, to open or close the card. Drag the header, or scroll while the pointer is over it, to set a partial height. Your choice is kept for that card until the page reloads or the Gateway connection changes. New messages and progress updates never reopen a collapsed card.

Dragging the header pauses transcript following; select **Latest** to resume. An expanded question hides the card until you answer, skip, or collapse it.

## Refresh current work status

In the Control UI composer, select **Refresh task progress** beside the card’s timestamp to ask the agent to bring the card up to date. This needs write access and sends no visible chat message.

The refresh does not interrupt a running tool, answer a pending question, resume stopped work, or change the task goal. The previous card stays visible until a newer one is saved. If the request fails or times out, use the retry action; a timeout does not cancel running work.

## Gateway requests

`progressCard.get`, `progressCard.put`, and `progressCard.refresh` accept a required `sessionKey` and optional `agentId`, for example `{ "sessionKey": "global", "agentId": "research" }`. Omitting `agentId` uses the Gateway's session-owner resolution. An unknown or conflicting agent is rejected. All three use the session’s normal access checks plus the operator read or write scope.

- Keep the original session and agent together for later reads and clears. The display key in responses cannot distinguish a `global` session from a session named `agent:<agentId>:global`.
- `progressCard.refresh` also requires an `idempotencyKey` and an existing card. Its `{ runId, status: "accepted", revision }` response means the request was accepted, not that the card changed. Retries with the same key keep the original revision baseline.
- `progressCard.changed` notifications are refresh hints, including a null revision. Read the card to confirm a change or removal.
- Independently upgraded clients, such as native apps, must check for `progress-card-agent-scope-v1` in `hello.features.capabilities` before they send `agentId`. Without it, a `global` target with an explicit owner needs a Gateway update.

## Pin the card to the dashboard

Use the `dashboard` tool to keep the live card on the session's dashboard:

```json
{
  "action": "widget_put",
  "name": "session-progress",
  "title": "Session progress",
  "pluginKind": "session:progress",
  "size": "md"
}
```

Omit `props.sessionKey` to follow the dashboard's session. To show another session's card, add `"props": { "sessionKey": "agent:main:release" }`. The connection must have access to that session.

## Related

- [Tools overview](/tools)
- [`openclaw dashboard`](/cli/dashboard) — open the Control UI from the CLI
- [Control UI URLs](/web/urls) — reaching the Control UI in a browser
