---
doc-schema-version: 1
summary: "Session goals: durable per-session objectives, /goal controls, model goal tools, token budgets, and TUI status"
read_when:
  - You want OpenClaw to keep one objective visible across a long session
  - You need to pause, resume, block, complete, or clear a session goal
  - You want to understand the get_goal, create_goal, and update_goal tools
  - You want to use the Goal composer in the Control UI or see goals in the TUI
title: "Goal"
---

<a id="goal" />

A **goal** is one durable objective attached to the current OpenClaw session.
It gives the agent and the operator a shared target for long-running work.
In built-in chat runs and supported local or cloud-worker Codex sessions, OpenClaw continues
pursuing an active goal after a normal turn finishes, even when the model ends with a final reply instead of calling
another tool. A goal is not a reminder, cron job, or standing order.

A scheduled automation in the same conversation can work on an active goal, but
finishing the automation does not start a Goal turn. One-shot jobs can
[rearm themselves](/automation/cron-jobs/payloads); to continue in chat, send a
message or resume the Goal. Background command completions from an automation
do not start a Goal turn either, except stored completions replayed after a
Gateway restart, which can.

Goals are session state: they move with the session key, survive process
restarts, and appear in `/goal`, the model-facing goal tools, and the TUI
footer.

## Quick start

```text
/goal start get CI green for PR 87469 and push the fix
/goal
/goal edit get CI green for PR 87469, push the fix, and update docs
/goal pause waiting for CI
/goal resume
/goal complete pushed and verified
/goal clear
```

`start` is optional: any text after `/goal` that is not an action word creates a
goal. `start` and `edit` keep line breaks and spacing inside the objective; leading
and trailing whitespace is trimmed.

## What goals are for

Use a goal when a session has a concrete outcome that should stay visible
across many turns:

- A PR closeout: fix, verify, autoreview, push, and open or update the PR.
- A debug run: reproduce the bug, identify the owning surface, patch, and
  prove the fix.
- A docs pass: read the relevant docs, write the new page, cross-link it, and
  verify the docs build.
- A maintenance task: inspect current state, make bounded changes, run the
  right checks, and report what changed.

A goal is not a task queue. Use [subagents](/tools/subagents), [cron jobs](/automation/cron-jobs), or
[standing orders](/automation/standing-orders) when work should run detached,
repeat on a schedule, fan out into managed sub-work, or persist as a policy.

## Command reference

`/goal` with no arguments prints the current goal summary:

```text
Goal
Status: active
Objective: get CI green for PR 87469 and push the fix
Tokens used: 12k
Token budget: 12k/50k
Settled automatic turns: 3

Commands: /goal edit <objective>, /goal pause, /goal complete, /goal clear
If progress stops, check queued inputs and worker results. When the session is idle, use /goal resume.
```

| Command                                             | Effect                                                                   |
| --------------------------------------------------- | ------------------------------------------------------------------------ |
| `/goal` or `/goal status`                           | Show the current goal.                                                   |
| `/goal start <objective>`                           | Create a new goal for the current session.                               |
| `/goal set <objective>`, `/goal create <objective>` | Aliases for `start`.                                                     |
| `/goal <objective>`                                 | Also creates a new goal (any text that is not a recognized action word). |
| `/goal edit <objective>`                            | Reword the current objective; status and token accounting stay put.      |
| `/goal pause [note]`                                | Pause an active goal.                                                    |
| `/goal resume [note]`                               | Resume a paused, blocked, limited, completed, or stalled active goal.    |
| `/goal complete [note]`                             | Mark the goal achieved.                                                  |
| `/goal done [note]`                                 | Alias for `complete`.                                                    |
| `/goal block [note]`                                | Mark the goal blocked.                                                   |
| `/goal blocked [note]`                              | Alias for `block`.                                                       |
| `/goal clear`                                       | Remove the goal from the session.                                        |

`Settled automatic turns` increases when an automatic turn settles; an
unchanged count can mean a worker is running or a turn is queued.

A session has at most one goal. Starting a new goal after the current one is
complete replaces it with a fresh goal and token accounting; history stays
intact. For an unfinished goal, submitting a new objective through
`/goal <objective>` or the Goal composer asks whether to replace the objective.
Confirming keeps the goal's status, identity, token accounting, and budget (an
exhausted budget is not reset); the next automatic turn reads the new objective.
If the goal changes before you confirm, confirm again. Completed goals cannot be
edited.

In text CLI/TUI commands, starting a second goal while one is unfinished fails
with `Goal error: goal already exists`. Resume, edit, or clear it first.

## Statuses

- `active`: the session is pursuing the goal. A turn that fails, times out, or
  is stopped does not queue the next automatic turn, but the goal stays active
  and continues after your next message. When the session is idle, **Resume**
  (or `/goal resume`) starts the next turn right away.
- `paused`: you paused the goal with `/goal pause` or the pause button.
  `/goal resume` makes it active again. Sending an ordinary message does not
  automatically resume a paused goal.
- `blocked`: the agent or operator reported a real blocker. `/goal resume`
  makes it active again when new information or state is available.
- `budget_limited`: the configured token budget was reached. `/goal resume`
  restarts pursuit from the same objective with a fresh budget window.
- `usage_limited`: settled token usage is unavailable for the Goal, for example
  after a CLI turn that reports no usage or a provider failure before usage arrives.
  Check the provider or CLI result before explicitly resuming it.
- `complete`: the goal was achieved. `/goal resume` or **Resume** pursues the
  same objective again, keeping its identity and token accounting (with a fresh
  window if the budget was reached).

An inactive status only stops automatic pursuit. The agent can still do work you
request within its tool permissions without changing the goal.

`/new` and `/reset` clear the current session goal, since they intentionally
start fresh session context.

## Token budgets

Goals can have an optional positive token budget, set only through the
`create_goal` tool's `token_budget` parameter (`/goal start` has no budget
flag). The model omits it unless you ask for a budget; transports that require
every argument can pass `null`. Goals count settled model tokens for turns that
start with the Goal active, including CLI backend usage, but not the turn that
called `create_goal`. If a turn's usage is unavailable, a budgeted goal stops
with `usage_limited` instead of assuming zero.

When usage reaches the budget, the goal moves to `budget_limited`; the objective
is kept. Resuming starts a new budget window. Budgets are a goal guardrail, not a
billing cap.

## Model tools

OpenClaw exposes three goal tools to agent harnesses:

| Tool          | Purpose                                                                                                      |
| ------------- | ------------------------------------------------------------------------------------------------------------ |
| `get_goal`    | Read the current session goal: status, objective, token usage, and token budget.                             |
| `create_goal` | Create a goal only when explicitly requested. Replaces a completed goal; fails if an unfinished goal exists. |
| `update_goal` | Mark the goal `complete` or `blocked`, or explicitly `resume` or `clear` it.                                 |

`create_goal` refuses, and `update_goal` refuses `resume`, on a session whose
runtime does not start automatic Goal turns (see
[Automatic continuation](#automatic-continuation)). The model receives a refusal
it can relay instead of an active goal that nothing would ever pursue. This
restricts the model tools only: `/goal start` and the Control UI Goal start keep
their existing behaviour on every runtime.

You can ask the agent in chat to resume or clear the goal. It passes the
`get_goal` ID as `goal_id` with `status: "resume"` or `status: "clear"`, so it
cannot change a replacement goal by mistake. Clear does not mark the goal
achieved or delete the conversation. An ordinary reply or approval of another
task does not authorize restarting or discarding a goal; if unclear, the agent
asks first.

The agent marks a goal `complete` only when the full objective is verified, never
because the budget is nearly spent. A turn cannot complete or block a goal that
was edited or replaced while it ran.

The agent marks the goal `blocked` immediately when a confirmed authorization
limit prevents a required action and no meaningful authorized work remains. For
other blockers, the same condition must recur on three consecutive goal turns
with no progress possible; resuming resets the count. After updating the goal,
the agent gives its final response and, if blocked, says what would unblock it.

## Goal context on every turn

Every user/chat turn with an active goal includes this user-role context line:

```text
Active goal: <objective> — Advance until fully achieved. Block immediately when a confirmed authorization limit prevents a required action and no meaningful authorized work remains. For other blockers, require the same blocker on 3 consecutive turns with no meaningful progress possible. After update_goal, give the requested visible final.
```

OpenClaw keeps the line compact by truncating long objectives. Paused,
blocked, budget-limited, usage-limited, and complete goals are not injected.

## Automatic continuation

After a turn finishes normally with the goal still active, OpenClaw queues a
hidden nudge: **Advance the active goal; keep it active until fully achieved.**
This repeats after every settled continuation. No nudge follows an error,
timeout, provider refusal, Stop, or an automatic turn that called no tools.

Nudges run through the normal follow-up queue after the previous turn's delivery
settles, with normal permissions, and do not appear as human messages. Queued
user input and child or tool continuations go first. When a turn waits for
children or a detached Codex result, the goal continues from the turn that
receives the result and ends normally. A stale nudge never pursues a goal that
was cleared, replaced, completed, blocked, paused, or limited.

**Stop** cancels current work and pending follow-ups but does not change the
goal; the next turn that ends normally continues it. Only `/goal pause` and the
pause button pause a goal, and only an explicit request resumes it.

Each settled automatic turn increments `continuationTurns`, including the one
that completes the goal.

Automatic nudges apply to built-in chat and auto-reply runs, including
cloud-worker turns, and supported local and cloud-worker Codex sessions. Other
external runtimes, heartbeat turns, and scheduled work do not start automatic
Goal turns. A saved goal does not start a process or schedule after shutdown.

## Control UI

Select **Goal** from the command picker, type the objective, and choose
**Start goal**. Typing `/goal start` and a space (or `set`/`create`), sending bare `/goal`,
or typing anything after `/goal` that cannot be a subcommand (`/goal l` is
enough) also opens Goal mode, with the command prefix removed. Deleting the whole
objective returns to command mode. In Goal mode the text is literal: `clear` or
`/stop` do not become commands. Enter submits; empty objectives are never sent.
Escape or Cancel keeps the text as a normal chat draft.

Starting a Goal saves it and sends the objective as a normal chat turn. A failed
send leaves the draft intact; if the goal saved but the turn did not, use Resume
or send again. Goal start works in direct chat sessions, including visible
spawned work sessions, but not hidden subagents.

Codex worker Goals use the same Goal ID, history, budget, and continuation
queue. Codex's own autonomous Goal engine stays disabled; `get_goal`,
`create_goal`, and `update_goal` remain available when native shell tools are
enabled, under normal tool policy.

The Control UI shows the goal as a pill above the composer: a status icon,
status label (for example `Pursuing goal`), truncated objective, and elapsed
timer (`45s`, `4m`, `2h 5m`, `1d 0h 0m`, `1wk 5d 17h 15m`). Active goals show a
green target, paused goals a neutral pause icon with a frozen timer, blocked or
limited goals an amber warning, and completed goals a green check. Hover a
paused or blocked status label to read its note.

The pill carries inline controls:

- **Pencil** opens an Edit Goal composer with the current objective. Saving
  changes only the objective. Cancelling restores the previous chat draft.
- **Pause / resume** updates the Goal, including resuming an achieved one.
  Resume also starts a turn. For a blocked goal, **Resume** shows the last note
  and offers **Keep blocked** or **Retry goal**.
- **Trash** clears the current Goal.
- **Chevron** expands the pill to show the full objective, the latest status
  note, token usage, and elapsed time.

Resume is disabled while the session is busy; Pause, Edit, and Clear stay
available. Edit, Pause, and Clear add no chat turns. Controls target the
displayed Goal ID, so a stale button cannot change a replacement goal. If Resume
is not acknowledged within 30 seconds, the UI retries once; goal changes are
idempotent, so repeating an unconfirmed action is safe. The buttons are
unavailable without a connection, while history loads, or on a Gateway without
the structured Goal capability; text `/goal` commands still work.

### Gateway requests and retries

Goal start uses `chat.send` with the objective as `message` and
`intent: { kind: "session-goal-start", version: 1, issuedAtMs }`, plus the normal
`idempotencyKey`, attachment, and reply fields. Runtime or delivery-route
overrides are rejected. A retry with the same `idempotencyKey` returns the
original Goal and run; reusing a key for a different objective is rejected.
Objectives must contain non-whitespace text, up to 16,000 characters.

`sessions.goal.update` accepts `replace` with `objective`, the session ID,
`expectedGoalUpdatedAt`, and `expectedRunId` for a confirmed executing-goal
replacement; `edit` with `objective`; or `pause`, `resume`,
`block`, and `complete` with an optional `note` of at most 2,000 characters.
`sessions.goal.clear` removes the Goal. Both methods require `sessionKey`,
`goalId`, `operationId`, and `issuedAtMs`. `agentId` and `sessionId` can pin the
target. They require normal session participation and `operator.write` scope.

Operations apply only while `goalId` still names the session's Goal, and one
whose target state already holds succeeds without change, so retries are safe.
Repeating Clear succeeds; other actions on a cleared or replaced Goal are
rejected. Resume starts a run only when the session is idle.

Results include `operationId`, `action`, `sessionId`, `goalId`, `status`
(`started`, `updated`, or `cleared`), the current `goal` when present, and
`runId` when Resume started a run.

## TUI

The TUI footer shows the session's goal next to the agent, session, and model:

- `Pursuing goal (12k/50k)` for an active goal with a token budget.
- `Goal paused (/goal resume)` for a paused goal.
- `Goal blocked (/goal resume)` for a blocked goal.
- `Goal hit usage limits (/goal resume)` for a usage-limited goal.
- `Goal unmet (50k/50k)` for a budget-limited goal.
- `Goal achieved (42k)` for a completed goal.

Use `/goal` for the full objective, note, and budget.

## Channel behavior

`/goal` works in the TUI and chat surfaces that permit text commands. Goal state
attaches to the session key, so surfaces sharing a session see the same goal. It
does not route replies, approve tools, or create a cron schedule.

## Troubleshooting

| Message                                | Meaning                                                                                                                                             |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Goal error: goal already exists`      | The session has an unfinished goal. Inspect it with `/goal`, complete it if achieved, or explicitly clear it before starting a different objective. |
| `Goal error: goal not found`           | The session has no goal yet. Start one with `/goal start <objective>`.                                                                              |
| `Goal error: goal is already complete` | The goal must be explicitly resumed before editing, pausing, or blocking it. Start a new goal to pursue a different objective.                      |

If token usage shows `0` or looks stale, the session has no fresh usage snapshot
yet; it refreshes as usage is recorded.

## Related

- [Slash commands](/tools/slash-commands)
- [TUI](/web/tui)
- [Session tool](/concepts/session-tool)
- [Compaction](/concepts/compaction)
- [Standing orders](/automation/standing-orders)
