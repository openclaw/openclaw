---
doc-schema-version: 1
summary: "Session goals: one objective per session, /goal controls, model goal tools, token budgets, and TUI status"
read_when:
  - You want OpenClaw to keep one objective visible across a long session
  - You need to pause, resume, block, complete, or clear a session goal
  - You want to understand the get_goal, create_goal, and update_goal tools
  - You want to use the Goal composer in the Control UI or see goals in the TUI
title: "Goal"
---

<a id="goal" />

A **goal** is one objective attached to the current OpenClaw session. While a goal
is active, OpenClaw starts another turn after each one finishes, until the agent
completes the goal or reports a blocker. Goals survive restarts.

A goal is not a reminder, cron job, or standing order. Scheduled automations in the
same conversation can work on an active goal, but finishing one does not start a
goal turn. To continue in chat, send a message or resume the goal.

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

<a id="what-goals-are-for" />

Use a goal for a concrete outcome that takes many turns, such as closing out a PR,
debugging a failure, or finishing a docs pass. For work that should run detached or
repeat on a schedule, use [subagents](/tools/subagents),
[cron jobs](/automation/cron-jobs), or
[standing orders](/automation/standing-orders).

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
| `/goal edit <objective>`                            | Reword the current objective. Status and token use stay the same.        |
| `/goal pause [note]`                                | Pause an active goal.                                                    |
| `/goal resume [note]`                               | Resume a paused, blocked, limited, completed, or stalled active goal.    |
| `/goal complete [note]`                             | Mark the goal achieved.                                                  |
| `/goal done [note]`                                 | Alias for `complete`.                                                    |
| `/goal block [note]`                                | Mark the goal blocked.                                                   |
| `/goal blocked [note]`                              | Alias for `block`.                                                       |
| `/goal clear`                                       | Remove the goal from the session.                                        |

A session has one goal at a time. Starting a new goal after the current one is
complete replaces it. If the current goal is unfinished:

- In the Control UI, OpenClaw asks whether to replace the objective. Confirming keeps
  the goal's status, token use, and budget. It does not reset an exhausted budget.
- In text CLI and TUI commands, it fails with `Goal error: goal already exists`.
  Resume, edit, or clear the goal first.

Completed goals cannot be edited.

## Statuses

| Status           | Meaning                                                                                                                                                                                                     |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `active`         | The session is pursuing the goal. If a turn fails, times out, or is stopped, the goal stays active and continues after your next message. When the session is idle, `/goal resume` continues it right away. |
| `paused`         | You paused the goal. A normal message does not resume it.                                                                                                                                                   |
| `blocked`        | The agent or you reported a blocker.                                                                                                                                                                        |
| `budget_limited` | The goal reached its token budget. Resuming starts a fresh budget.                                                                                                                                          |
| `usage_limited`  | OpenClaw could not read token usage for the goal, for example after a provider failure. Check the provider or CLI result before you resume.                                                                 |
| `complete`       | The goal was achieved. Resuming pursues the same objective again.                                                                                                                                           |

`/goal resume` makes any inactive goal active again. An inactive goal only stops
automatic turns. The agent can still do work you ask for.

`/new` and `/reset` clear the session goal.

## Token budgets

A goal can have an optional token budget. To set one, ask the agent to create the goal with
a budget (the `token_budget` parameter of `create_goal`). `/goal start` has no budget flag. The budget counts tokens for
turns that start with the goal active.

When usage reaches the budget, the goal becomes `budget_limited` and automatic turns
stop. If usage for a turn is unavailable, a goal with a budget stops with
`usage_limited`. A budget is a guardrail for the goal, not a billing cap.

## Model tools

Agents have three goal tools:

| Tool          | Purpose                                                                                                      |
| ------------- | ------------------------------------------------------------------------------------------------------------ |
| `get_goal`    | Read the current session goal: status, objective, token usage, and token budget.                             |
| `create_goal` | Create a goal only when explicitly requested. Replaces a completed goal; fails if an unfinished goal exists. |
| `update_goal` | Mark the goal `complete` or `blocked`, or explicitly `resume` or `clear` it.                                 |

You can ask the agent in chat to resume or clear the goal. It passes the goal's ID as
`goal_id`, so it cannot change another goal by mistake. Clearing does not mark the
goal achieved or delete the conversation.

The agent marks a goal `complete` only when it has verified the full objective. It
marks a goal `blocked` immediately when an authorization limit stops the remaining
work. For other blockers, the same blocker must occur on three goal turns in a row.

<a id="goal-context-on-every-turn" />

## Automatic continuation

After a turn finishes normally with the goal still active, OpenClaw queues another
turn. Your queued messages go first. Automatic turns use normal permissions and do
not appear as human messages.

OpenClaw does not queue another turn after an error, timeout, provider refusal, or
Stop, or after an automatic turn that called no tools.

**Stop** cancels current work but does not pause the goal. The next turn that ends
normally continues it. To stop automatic turns, use `/goal pause` or the pause
button.

Automatic turns work in built-in chat runs and in supported local and cloud-worker
Codex sessions. Other external runtimes, heartbeat turns, and scheduled work do not
start them.

## Control UI

Select **Goal** from the command picker, type the objective, and choose
**Start goal**. Typing `/goal` followed by an objective also opens Goal mode. There,
all text is part of the objective, so `clear` or `/stop` do not run as commands.
Escape or Cancel keeps the text as a normal chat draft.

If sending fails, your draft stays. If the goal was saved but no turn started, use
**Resume** or send again. You can start goals in direct chat sessions, including
visible spawned work sessions, but not in hidden subagents.

You can start a goal while a reply is running. OpenClaw saves it immediately and
sends the objective into the current reply as a [steering message](/tools/steer).
If the reply can't be steered, the objective normally waits for the next turn. If
your Gateway [rejects steering into another person's turn](/concepts/queue-steering#another-persons-turn),
the goal is saved and paused, and the objective isn't queued. Use **Resume** when the session
is idle. Starting a goal doesn't stop the current reply or answer a pending question.

The goal appears above the composer with its status, objective, and elapsed time.
Hover a paused or blocked label to read its note. For an active goal:

- **Continuing** means a turn is queued or running.
- **Waiting** names the hold: subagents that still owe a result (with a count),
  a background command, a message, your answer, or approval. Provider review shows
  **Session paused as a precaution** or **Session stopped as a precaution**.
- **Paused until next reply** means no automatic turn is scheduled. Send a message or
  select **Resume** to continue. The goal is still active.

The goal bar has these controls:

- **Pencil** edits the objective.
- **Pause / resume** pauses the goal, or resumes it and starts a turn. For a blocked
  goal, **Resume** shows the last note and offers **Keep blocked** or **Retry goal**.
- **Trash** clears the goal.
- **Chevron** shows the full objective, latest note, token usage, and elapsed time.

Resume is disabled while the session is busy. The buttons need a connection and a
Gateway that supports goal controls. Text `/goal` commands work without them.

### Gateway requests and retries

To start a goal, call `chat.send` with the objective as `message` and
`intent: { kind: "session-goal-start", version: 1, issuedAtMs }`, plus the normal
`idempotencyKey`, attachment, and reply fields. The objective must contain
non-whitespace text, up to 16,000 characters. Runtime and delivery-route overrides
are rejected.

To change a goal, use these methods. Both need `operator.write` scope and access to
the session.

| Method                 | Effect                                                                                                                                                            |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sessions.goal.update` | `action` is `edit` (with `objective`), `replace` (see below), or `pause`, `resume`, `block`, or `complete` (with an optional `note` of at most 2,000 characters). |
| `sessions.goal.clear`  | Removes the goal.                                                                                                                                                 |

Both require `sessionKey`, `goalId`, `operationId`, and `issuedAtMs`. `agentId` and
`sessionId` can pin the target. `replace` changes the objective while a goal run is
executing. It needs `objective`, `sessionId`, `expectedGoalUpdatedAt`, and
`expectedRunId`.

Retries are safe. A `chat.send` retry with the same `idempotencyKey` returns the
original goal and run, but using the key for a different objective is rejected. An
update that is already applied succeeds without change. Updates to a cleared or
replaced goal are rejected.

Results include `operationId`, `action`, `sessionId`, `goalId`, `status`
(`started`, `updated`, or `cleared`), the current `goal` when present, and `runId`
when Resume started a run. Resume starts a run only when the session is idle.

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

`/goal` works in the TUI and in chat surfaces that permit text commands. Surfaces that
share a session see the same goal.

## Troubleshooting

| Message                                | Meaning                                                                                                                                             |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Goal error: goal already exists`      | The session has an unfinished goal. Inspect it with `/goal`, complete it if achieved, or explicitly clear it before starting a different objective. |
| `Goal error: goal not found`           | The session has no goal yet. Start one with `/goal start <objective>`.                                                                              |
| `Goal error: goal is already complete` | The goal must be explicitly resumed before editing, pausing, or blocking it. Start a new goal to pursue a different objective.                      |

If token usage shows `0` or looks stale, it refreshes after the next recorded usage.

## Related

- [Slash commands](/tools/slash-commands)
- [TUI](/web/tui)
- [Session tool](/concepts/session-tool)
- [Compaction](/concepts/compaction)
- [Standing orders](/automation/standing-orders)
