---
summary: "Show one plan and status card for a session"
title: "Progress card"
sidebarTitle: "Progress card"
read_when:
  - You want an agent to publish durable at-a-glance progress for its current session
  - You need the progress_card input, limits, display settings, or how to clear a card
---

`progress_card` keeps one status card per session, with a step plan, a short Markdown note, or both. The card is saved with the session.

The card belongs to the conversation you are in. Sub-agents cannot update it.

<a id="adoption" />

The agent creates a card only for work with at least two meaningful steps. In sessions other than the main session, OpenClaw reminds it to do so when a web, iOS, Android, or macOS client is paired with the Gateway.

To remove the tool, set `tools.updatePlan: false` or add `progress_card` to `tools.deny`.

## Update a card

Each call replaces the whole card. Both fields are optional, and an omitted field is removed:

- `plan`: ordered steps, each with `step` text and a `status` of `pending`, `in_progress`, or `completed`. Several steps can be `in_progress`.
- `markdown`: a short note about what happened, what is blocked, or what comes next.

```json
{
  "markdown": "<progress aria-label=\"PRs reviewed · 12/30\" value=\"12\" max=\"30\"></progress>\n\nTwo obsolete PRs closed.",
  "plan": [
    { "step": "Review the remaining PRs", "status": "in_progress" },
    { "step": "Verify the fixes", "status": "pending" }
  ]
}
```

## After an answer with unfinished steps

When a chat turn ends with unfinished steps, OpenClaw's built-in agent queues one follow-up turn. The agent continues work you already authorized, updates the steps, or explains why it cannot continue. This can use one extra model turn.

There is no follow-up when:

- you send a new message, stop the session, or reset it;
- the session has an active Goal or is waiting for a sub-agent or command;
- the card is completed, cleared, or has only a note;
- the run is a scheduled turn, `openclaw agent`, a session fork, Talk, or a subagent.

## Pause without marking work complete

If no step can proceed, the agent replaces the plan with a note that says what is unfinished, what blocks it, and when to resume. A card with only a note does not cause a follow-up turn.

```json
{
  "markdown": "Update paused. Waiting for the source owner to publish the reviewed repair."
}
```

## Format the note

When the total is known, put one progress bar first, with an `aria-label` that says what is counted. Use real counts, not estimated percentages.

```md
<progress aria-label="Checks finished · 3/7" value="3" max="7"></progress>

Tests are running.

- Unit tests: passed.
- Live flow: running.
```

Markdown accepts ordinary formatting, links, and progress bars. Other raw HTML is removed.

## Limits

- Markdown: at most 8,192 UTF-8 bytes.
- Plan: at most 50 steps.
- Step text: at most 512 UTF-8 bytes per step.

## Clear a card

| Action                                                                                                                          | Who sees the change                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| **Dismiss progress card** (×)                                                                                                   | Only that chat pane. Reloading the page or changing Gateway connections brings it back. |
| **Clear saved progress for everyone** in the task progress options menu in Details, or the trash action in an embedded composer | Everyone. Needs write access.                                                           |
| Agent calls `progress_card` with `{}` or empty fields                                                                           | Everyone. Returns `Progress card cleared`.                                              |
| Full conversation reset (`/reset` without `soft`, or `sessions.reset`)                                                          | Everyone. Transcript history and dashboard layout are kept.                             |

Automatic resets that keep prior context do not clear the card.

## Where the card appears

- **Control UI chat and Details:** open **Details** from the desktop header, or tap the conversation title on mobile.
- **Android chat:** if the chat is idle and no helper is active, an in-progress step shows a paused marker. Pending steps keep their dots. The saved checklist stays unchanged.
- **Dashboard widget and session hovercard:** read-only. Hover a session row or link to see the current step and the note.
- **Channels:** live previews show the plan or note, subject to preview settings. Telegram uses native checkboxes with `channels.telegram.richMessages: true`. See [Streaming and chunking](/concepts/streaming#progress-draft-rendering).

In the Control UI, an `in_progress` step stays active while the conversation's agent or a helper is working. A queued conversation without helper activity shows **Queued** without spinning until its run starts. When no work remains, it appears paused without changing its saved status. Later work in the same conversation can make it active again. Pending steps stay pending.

Helper activity includes queued helpers, so a conversation waiting only on a queued helper may still show an active step.

An unfinished step also stays active while the session waits for a background command to resume it. The card counts detached background commands without marking an unrelated step active.

Each browser stores its own display preferences:

| Setting                                                     | Effect                                                                                                                                                              |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Settings → Appearance → Chat → Show task progress cards** | Shows the chat card. On by default. On desktop, **Don’t show task progress again** in the card’s **Task progress options** menu turns it off; **Undo** reverses it. |
| **Collapse task progress by default on desktop**            | Starts new cards collapsed on desktop.                                                                                                                              |
| **Details → Task progress → ⋯ → Show in chat** (mobile)     | Same preference as Show task progress cards.                                                                                                                        |

Hiding the card does not stop agent work or clear saved progress. The card stays available in Details.

<a id="embedded-composer-placements" />

On mobile, the card starts collapsed. To open or close it, click the header, or focus it and press Enter or Space. Drag the header to set its height. Dragging also pauses the transcript, so select **Latest** to follow it again.

## Refresh current work status

In the Control UI composer, select **Refresh task progress** beside the card’s timestamp to ask the agent to update the card. This needs write access and does not post a chat message.

A refresh does not interrupt running work or resume stopped work. If it fails or times out, use the retry action.

## Gateway requests

`progressCard.get`, `progressCard.put`, and `progressCard.refresh` need the operator read or write scope and access to the session.

| Parameter        | Methods              | Notes                                                                                                              |
| ---------------- | -------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `sessionKey`     | All (required)       | Session to read or change.                                                                                         |
| `agentId`        | All (optional)       | Agent that owns the session. Use it with shared keys such as `global`. Unknown or conflicting agents are rejected. |
| `idempotencyKey` | `refresh` (required) | Makes retries safe.                                                                                                |

- `progressCard.refresh` needs an existing card. Its `{ runId, status: "accepted", revision }` response means that the request was accepted, not that the card changed.
- After a `progressCard.changed` notification, read the card to get the change.
- Before a client sends `agentId`, it must check for `progress-card-agent-scope-v1` in `hello.features.capabilities`.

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

Omit `props.sessionKey` to follow the dashboard's session. To show another session that you can access, add `"props": { "sessionKey": "agent:main:release" }`.

## Related

- [Tools overview](/tools)
- [`openclaw dashboard`](/cli/dashboard) — open the Control UI from the CLI
- [Control UI URLs](/web/urls) — reaching the Control UI in a browser
