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

A scheduled automation in the same conversation can work on an active goal, but completing that
automation does not start a separate Goal turn. Recurring jobs keep their schedule, and one-shot
jobs can explicitly [rearm themselves](/automation/cron-jobs/payloads). To continue in chat instead,
send a message or resume the Goal.

Background command completions from an automation also do not start a separate Goal turn when
handled without a Gateway restart. After a restart, stored completions still wake the conversation,
but because their records do not distinguish scheduled runs from chat, they can start a separate
Goal turn.

Local Codex sessions also support explicit Resume of an existing goal. Resume
retains the goal identity, objective, and conversation history. If current work is
still active, wait for it to settle before retrying Resume.

An interrupted chat does not prevent you from starting a new goal. Once the
stopped turn has settled, submit the objective in the same session; its history
stays intact.

Goals are session state: they move with the session key, survive process
restarts, and appear in `/goal`, the model-facing goal tools, and the TUI
footer.

Detached command completions return to the originating user-facing thread, so
the next turn continues to see the same goal even when command execution used
a separate sandbox policy session.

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

`start` is optional: `/goal get CI green for PR 87469` also creates a goal,
OpenClaw treats any text after `/goal` that is not a known action word as a
new objective.

Explicit actions such as `start` and `edit` preserve line breaks, indentation,
and repeated spaces inside the objective. Leading and trailing whitespace is
trimmed.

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

The count increases when an automatic turn settles. An unchanged count can mean
a worker is running or a turn is queued. The last status note can survive
a resume. If progress stops, check pending turns, worker results, and any
actions already taken before resuming the same goal.

Only one goal can exist on a session at a time. Starting a new goal after the
current goal is complete replaces it with a fresh active goal, a new identity,
and fresh token accounting. The conversation history stays intact; no manual
clear or resume is needed. This applies to the Goal composer, `/goal` creation
commands, and an explicitly requested `create_goal` call.

For an unfinished goal, submitting a new objective through `/goal <objective>`
or the Goal composer asks whether to replace the current objective. Confirming
writes the new objective in one step and preserves the goal's status, identity,
token accounting, budget, and history; replacement does not reset an exhausted
budget. An executing turn keeps running, and the next automatic turn reads the
new objective. Canceling keeps the proposed objective in the composer. Completed
goals cannot be edited.

The decision is bound to the displayed goal revision. If the goal changes before
you confirm, review the current goal and confirm again.

In textual CLI/TUI commands, starting a second goal while the current one is
unfinished still fails with `Goal error: goal already exists`. Resume, edit, or
clear that goal explicitly; completion allows the next goal to start.

`/goal start` does not take a token-budget flag. Only the model-facing `create_goal` tool can set a budget.

## Statuses

- `active`: the session is pursuing the goal. A turn that fails, times out, or
  is stopped does not change the status; it only does not queue the next
  automatic turn. Your next message runs normally, and when it ends normally the
  goal continues. When the session is idle, **Resume** (or `/goal resume`) starts
  the next turn right away.
- `paused`: you paused the goal with `/goal pause` or the pause button.
  `/goal resume` makes it active again. Sending an ordinary message does not
  automatically resume a paused goal.
- `blocked`: the agent or operator reported a real blocker. `/goal resume`
  makes it active again when new information or state is available.
- `budget_limited`: the configured token budget was reached. `/goal resume`
  restarts pursuit from the same objective with a fresh budget window.
- `usage_limited`: reserved for a future usage-limit stop state. `/goal
  resume` restarts pursuit the same way.
- `complete`: the goal was achieved. It stays complete until you explicitly use
  `/goal resume` or **Resume** in the Control UI to pursue the same objective again.
  Resuming preserves its identity, creation time, and conversation history. Token
  accounting continues unless the budget was reached, in which case resume starts
  a fresh budget window. A later completion records a new completion time; repeating
  completion without resuming preserves the original time, including when you add
  a status note. Starting a new goal instead replaces the completed goal with a
  fresh objective and accounting; it does not resume the old one.

Inactive status stops automatic goal pursuit; it is not a permission gate on a
new user-requested turn. The agent can still do work authorized by that request
within its actual tool permissions, without changing or resuming the goal. Real
approval, sign-in, and access requirements still apply. The agent must not open a
blocking question asking you to resume a goal: native session controls may require
the current run to finish first.

`/new` and `/reset` clear the current session goal, since they intentionally
start fresh session context.

## Token budgets

Goals can have an optional positive token budget, set through the
`create_goal` tool's `token_budget` parameter. The budget is measured from the
session's fresh token count at goal-creation time. If the session only has a
stale or unknown token snapshot when the goal starts, OpenClaw waits for the
next fresh snapshot and uses that as the baseline, so tokens spent before the
goal existed are not charged to it.

The model should omit `token_budget` unless you explicitly request a budget.
Transports that require every tool argument can pass `null` for no budget.

When usage reaches the budget, the goal moves to `budget_limited`. This does
not delete the goal or erase the objective. It tells the operator and the
agent that the goal is no longer actively being pursued until it is resumed or
cleared. Resuming starts a new budget window at the current fresh token
count.

Token budgets are a session-goal guardrail, not a billing cap. Provider
quota, cost reporting, and context-window behavior still use the normal
OpenClaw usage and model controls.

## Model tools

OpenClaw exposes three goal tools to agent harnesses:

| Tool          | Purpose                                                                                                      |
| ------------- | ------------------------------------------------------------------------------------------------------------ |
| `get_goal`    | Read the current session goal: status, objective, token usage, and token budget.                             |
| `create_goal` | Create a goal only when explicitly requested. Replaces a completed goal; fails if an unfinished goal exists. |
| `update_goal` | Mark the goal `complete` or `blocked`.                                                                       |

The model cannot pause, resume, clear, or replace an unfinished goal. Those stay
operator/session controls through `/goal` and reset commands, so the agent
cannot quietly move an unfinished target. An explicitly requested `create_goal`
can replace a completed goal; it must not be used to invent more work after
achievement.

`update_goal` should mark a goal `complete` only when the objective is
verified against the full objective with no required work remaining. A nearly
exhausted budget does not justify marking unfinished work complete. If the goal
changes while a turn runs (for example, you edit or replace its objective), that
turn cannot complete or block it; the next turn works on the current goal.

The agent keeps working while it can make meaningful progress within the
session's authorization. If a confirmed authorization limit prevents a required
action and no meaningful authorized work remains, it marks the goal `blocked`
on that turn. A failed capability check alone leaves authorization for the
required action unknown. A pending approval follows its normal flow.

For other blockers, the same condition must recur for at least three consecutive
goal turns, with no meaningful progress possible without user input or an
external change. Resuming starts a fresh count for these blockers. Keep working
through ordinary difficulty.

After updating the goal, the agent provides the requested visible final response.
If the goal is blocked, it explains what would unblock it.

## Goal context on every turn

Every user/chat turn with an active goal includes this user-role context line:

```text
Active goal: <objective> — Advance until fully achieved. Block immediately when a confirmed authorization limit prevents a required action and no meaningful authorized work remains. For other blockers, require the same blocker on 3 consecutive turns with no meaningful progress possible. After update_goal, give the requested visible final.
```

OpenClaw keeps the line compact by truncating long objectives. Paused,
blocked, budget-limited, usage-limited, and complete goals are not injected.

## Automatic continuation

After a built-in chat or auto-reply turn finishes normally, OpenClaw checks the
current goal and its token usage. If the same goal is still active, it queues a
hidden internal nudge: **Advance the active goal; keep it active until fully
achieved.** Each successfully settled continuation makes the same check; this
is not a one-shot retry or a fixed number of extra turns. A turn that ends with
an error, a timeout, a provider refusal, or Stop does not queue a nudge. An
automatic turn that calls no tools does not queue another one either; the nudge
asks the model to call `update_goal` when no work remains.

The normal follow-up queue owns these turns. They wait for the previous turn's
execution and delivery to settle, use normal session admission and permissions,
and do not appear as new human messages. Queued user input and existing
child/tool continuations take precedence; the nudge does not run alongside them.
Children collected within the turn do not block continuation merely because they
were spawned.
When a chat Goal yields to children, the selected harness or CLI receives the
current Goal context on their return. After the child completion batch commits,
a successful parent turn can continue pursuit through the same queue.
If a detached Codex result arrives just as the next Goal turn would be queued,
the child result takes priority. After a normal parent reply and confirmed
delivery, the delayed turn can proceed under the original caller's permissions.
This also applies when the parent handles a child's failure. Cancellation and
independent command runs cannot start automatic pursuit.
The goal and session are checked again at admission, so a stale queued nudge
cannot pursue a cleared, replaced, completed, blocked, paused, or limited goal.

**Stop** cancels the current work and pending follow-ups. It does not change the
goal: the stopped turn does not continue, and the next turn that ends normally,
such as your correction, continues the goal. Only `/goal pause` and the pause
button pause a goal. Resuming a paused or limited goal remains an explicit
operator action, not something the continuation does. Goals that an earlier
version paused after an error or Stop stay paused until you resume them.

Each settled automatic Goal turn increments `continuationTurns` once, including
the turn that completes the Goal. Human Start and Resume turns do not increment it.

Automatic nudges apply to built-in chat/auto-reply execution, including OpenClaw
cloud-worker turns, and supported local and cloud-worker Codex sessions. They use
the existing queue and run lifecycle rather than a periodic background scanner.
Other external runtimes, heartbeat turns, and independent scheduled work do not
start automatic Goal turns. A saved active goal alone does not start a new process or create a
schedule after shutdown; normal session recovery or another admitted turn
provides the next execution opportunity.

## Completion verification (opt-in)

A goal can require an independent, adversarial verifier before it is allowed to
complete. The feature is **off by default**; with the opt-in absent, goal
behavior is unchanged.

Two switches must both be on:

- `agents.defaults.experimental.goalCompletionVerification: true` arms the gate
  for the agent fleet.
- The goal itself carries `verifyCompletion: true`, captured when the goal is
  created (`create_goal` with `verify_completion: true`). A goal created without
  the flag is never opted in by a later global switch.

With both on, a goal stays `active` until an independent verifier passes its
objective. Completion is checked at two points:

- **Turn end**: when a turn's final text claims the objective is complete, a
  cheap typed decision call first asks whether a completion claim is present at
  all. Only then does one fresh, tool-free model call run the adversarial check.
  It receives the objective verbatim, the claim, and the executor's own evidence
  account — labelled as a claim, never as an independent observation. No
  transcript dump and no secrets are sent.
- **`update_goal`**: `complete` is refused unless a passing verdict exists for
  the goal's current state, and the refusal returns the missing points instead.
  `blocked` is unchanged.

Outcomes are `pass`, `fail`, `unknown`, and `unverified` (malformed output,
timeout, provider error, or a verifier that would be the executing model). Only
`pass` opens completion; errors and timeouts fail open for the session (the turn
ends normally) but never authorize completion. A failed or unknown verdict
keeps the goal open and the automatic continuation carries the verbatim
objective plus the missing points.

The verifier model is configurable with
`agents.defaults.experimental.goalVerificationModel` and falls back to the
owner agent's primary model. It is never the executing model.

### Loop protection

`continuationTurns` is the automatic-turn budget
(`goalVerificationMaxContinuationTurns`, default 12), and a separate counter
bounds verifier attempts (`goalVerificationMaxAttempts`, default 6), including
errors. A short cooldown (`goalVerificationCooldownMs`, default 15000) keeps the
same unchanged state from being re-verified in a tight loop.

When either budget is spent, OpenClaw stops queueing automatic goal turns,
records a "needs attention" marker on the goal, and surfaces the unresolved
criteria and the latest verdict or error **once** as a visible message. The goal
stays `active` and incomplete — exhaustion never reports `complete` and never
silently becomes `blocked`. Resuming is an explicit operator action: `/goal
resume` clears the marker and starts a fresh automation window.

See the [Goal completion verification spec](/specs/goal-completion-verification)
for the trigger gates and the full truth table.

## Explicit waits (`goal_wait`, experimental)

An active goal can wait on purpose for an external condition instead of polling it.
`agents.defaults.experimental.goalWait` (default `false`) arms the feature; with the
switch off the tool is absent from the run's agent-facing surface and a stored wait
is inert - with one measured exception on this base: a timer armed while the switch was on
resolves the switch at arm time, so it can still deliver once after the switch is turned off.
(The static Gateway inventory `tools.catalog` is built from static core
tool sections, so it still lists the `goal_wait` label and profile with the switch
off; the switch governs whether an agent's tool surface advertises it.)

The model calls `goal_wait` with exactly one deadline (`until`, ISO-8601 with a UTC
offset, or `seconds`, a positive integer up to 86400) plus a required `reason`
(1..200 characters, single line), an optional `expect` (the awaited condition) and an
optional `max_wait` duration such as `4h`. The accepted deadline is clamped to the
configured ceiling (`goalWaitDefaultMs`, 4h by default) and to the 24h hard cap; the
tool reports the wait it actually stored.

- Exactly one wait exists per goal. While a wait is stored, a second `goal_wait` is
  refused (`code: "goal-wait-already-armed"`) with the standing wait named back (its
  deadline and reason), and nothing changes: no wait, no counter, no marker, no wait
  budget. Clear it first - a user turn, `update_goal`, an operator
  `/goal pause|complete|block` or `/goal resume` - and wait again after that.
- The goal stays `active`; automatic goal turns are suppressed until the deadline,
  and a wait is never recorded as a failure or a stall.
- At the deadline exactly one wake resumes the goal with the objective, the
  reason and the expectation; the wait is cleared in the same write, so a
  restart cannot wake the same wait twice. After a restart the persisted waits are
  reconciled at gateway startup (one scan per session store) and again on every
  turn that reaches the continuation gate.
- A user turn admitted after the wait was armed, `update_goal complete|blocked`, an
  operator pause or `/goal resume` cancels the wait (the turn that armed the wait and
  the wake turn itself do not). `/goal resume` also resets the wait budget.
- Waits are budgeted: at most 3 waits and 12 hours total per goal and automation
  window, and a wait whose reason repeats the previous one is refused. A refusal
  fails loudly and marks the goal `wait-budget`; no wait is stored, and since a
  stored wait is what carries the wake the automatic goal turns stop until
  `/goal resume` (shown as `Needs attention` on `/goal status`).
- While a wait is pending, `/goal` shows `Waiting until <time> — <reason>` with the
  counts. Setting and clearing the wait each record a `goal_changed` session-state
  event (`goal waiting until <ISO>` / `goal wait cleared`); the objective is never
  part of the wait's text.

```text
goal_wait(seconds: 900, reason: "waiting for the deploy to finish", expect: "deploy green")
```

### Who can wait

A wait belongs to the session that owns the goal, which the host binds for the
run. There is no run-origin or session-key-shape restriction: every admitted run
may wait on its host-bound session. The embedded runner, native harnesses such
as Codex and CLI backends through the Gateway loopback all set that binding once
per attempt from host facts, together with the session store and wait limits
from the host's own config. Plugin-supplied options, config, session keys and
bindings never move the target, store or limits.

The tool writes the wait, arms the timer and wakes only the bound session. If a
trusted host binds a distinct goal owner, that owner is the target; the tool
never infers a different goal from `spawnedBy` or tool session options, and
other sessions' goals stay untouched.

| Run that calls `goal_wait`                                                                                                                             | Result                                                                                                              |
| ------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| A user turn, goal continuation, session-event wake, heartbeat or other in-session automation, or scheduled-origin successor on the goal-owning session | Allowed on the bound session.                                                                                       |
| An isolated cron run (its own `cron:` session) or a scheduled spawn                                                                                    | Allowed on the bound session.                                                                                       |
| Any spawned run (hidden child, nested grandchild, incognito child, visible spawn, or child with an active binding)                                     | Allowed on the bound session; channel bindings do not change the target. A child never waits on its spawner's goal. |
| A memory flush, compaction/overflow run or manual internal run                                                                                         | Allowed on the bound session.                                                                                       |
| A cron trigger script (`:trigger` session; not a model run)                                                                                            | Refused (`code: "goal-wait-unwakeable-run"`). No wait is stored, no timer is armed, no wait budget is spent.        |
| A public plugin SDK caller, an unadmitted external Gateway or loopback call, or a sessionless run                                                      | Refused (`code: "goal-wait-unwakeable-run"`). No wait is stored, no timer is armed, no wait budget is spent.        |

Only an invocation without a trusted host session binding is refused, and it
never falls back to `main` or a caller-supplied session:

```text
goal_wait requires a host-bound session that owns the goal and can take the wait wake. This invocation has no trusted host session binding (for example an external Gateway or plugin SDK call, or a run without its own session), so no wait was stored. Continue without waiting, or report the external condition to the session that owns the goal.
```

Reachability needs three facts to agree: the opt-in switch (unchanged from the base),
`goal_wait` in the `agents` core-tool catalog facts (it carries the shared `coding`
profile, exactly like `update_goal`), and admission in the sandbox default allowlist.
With the switch off the tool is absent from the run's agent-facing surface; the static
`tools.catalog` inventory still lists the id.

A stored wait keeps its session alive until the wake: an isolated cron `:run:`
continuation row and a subagent child session are not cleaned up while the
active goal holds a pending or due wait (bounded to the deadline plus 24h), and
child cleanup waits for an active or queued wake turn before deleting. A wake
on an ended isolated cron run session runs under the job policy stored on that
run row (tool cap, scheduled-tool policy and exec target); a missing or
unnormalizable marker keeps the wait stored and starts no turn. A pinned exec
grant is restored only when the scheduled-tool policy context can enforce its
exec target. Cron trigger scripts get no binding and are refused. The wake
turn's lifecycle start/end projection is not recorded on a ready exact cron row
(token and goal accounting use the separate usage patch); see
`docs/specs/goal-wait.md`.

### Boundary on this base (measured, not fixed here)

Waking is the base's mechanism. The host binding only adds the ended cron run permit and the
retention rules above; the timer and reconciliation stay as they were. Four independent review rounds
measured that overlapping reads/writes around the process timer can delay or lose a wake: the
stored wait survives, but nothing resumes the goal until the next reconciliation (an admitted
turn or a restart). "Exactly one wake" therefore holds on the ordinary path only. Delivering
`goal_wait` to more sessions exposes that weakness - fix the wake path before relying on waits in
production. Evidence: `reports/2026-12-13-goal-wait-sol-review{,2,3,4,5}.md`.

## Control UI

Select **Goal** from the command picker with Enter, Tab, or a click, then type
the objective and choose **Start goal**. Typing `/goal start` followed by a
space (also `set` or `create`), or submitting an empty creation
command, also opens Goal mode. Sending bare `/goal` opens the composer instead
of adding a command to the conversation. An empty objective cannot be submitted.

Shorthand typing opens Goal mode immediately once the objective cannot be a
supported subcommand: `/goal l` is enough. The command prefix is consumed, so
`/goal land it` shows only `land it` in the Goal box. Explicit creation starters
consume the action word too: `/goal start` followed by a space opens an initially
empty Goal box that stays open while you begin typing.

Deleting the entire command-origin objective returns to command mode with
`/goal` and a following space repopulated, with the caret at the end. Backspace or Delete in an
already-empty command-origin Goal box does the same. Valid command prefixes
such as `/goal sta` keep completion; typing an unambiguous objective enters Goal
mode again. Complete pasted creation commands follow the same path. Enter
submits the literal objective immediately, without a timer, and empty objectives
are never submitted. Explicit management commands such as `/goal status` remain
commands.

The composer shows a Goal label and an objective prompt so you can see what
Send will do. Once in Goal mode, the objective is literal text: words such as
`clear` and text such as `/stop` do not become commands. Picker-opened
creation and existing-Goal editing stay in their own modes when emptied.
Escape or Cancel leaves the current objective as a normal chat draft; canceling
an existing-Goal edit restores its borrowed conversation draft.

Starting a Goal saves the Goal and its user turn together with the operation
receipt before acknowledging Send. A failed admission leaves the draft intact and
does not create a Goal. A failed older chat send stays separate from a newly opened
Goal draft instead of filling its empty objective. Start and Resume require an idle
built-in OpenClaw session with recoverable history running locally or on a cloud
worker in `worker-turn` mode, or an idle existing Codex session running locally or
on a cloud worker with remote execution. Runtime-admitted input must pass the
selected runtime's admission before the Gateway commits the Goal, input turn, and
operation receipt together. Cloud-worker setup and the current placement claim
must admit that input; a setup failure leaves the Goal unchanged. Other external
runtimes remain unsupported. Goals are not queued or steered into another run.
The UI reports unsupported or busy sessions rather than creating an inactive Goal.

Visible spawned work sessions support Goal start, Resume, and replacement under
the same runtime and lifecycle requirements. Start and Resume still require an
idle session. Parent links and spawn depths stay intact. Hidden subagents remain
unsupported by these direct chat controls.

Codex worker Goals use the same OpenClaw Goal ID, history, budgets, accounting,
and continuation queue. Codex's separate autonomous Goal engine stays disabled;
the core `get_goal`, `create_goal`, and `update_goal` tools remain available when
native shell tools are enabled, subject to normal tool policy.
Continuation retains the operator's current authority; it does not replay old
input or recreate authority after a Gateway restart.

The web Control UI shows the goal as a compact pill above the chat composer:
a status icon, the status label (for example `Pursuing goal`), the truncated
objective, and a live elapsed timer. Seconds appear only below one minute;
longer durations use whole minutes (`4m`) or hours and minutes (`2h 5m`).
Day and week durations retain the remaining hours and minutes, including zeros
(for example `1d 0h 0m` or `1wk 5d 17h 15m`), so long-running goals stay precise
without a seconds counter.

Active goals use a green target icon. Paused goals use a neutral pause icon,
the normal card surface, and a frozen elapsed timer. Blocked or limited goals
use an amber warning icon and tinted card;
completed goals use a green check. Status labels identify each state without
relying on color. Hover or focus a paused or blocked goal's status label to read
its status note, including the reason for an error pause. The expanded details
also show the full note.

The pill carries inline controls:

- **Pencil** opens an Edit Goal composer with the current objective. Saving
  changes only the objective. Cancelling restores the previous chat draft.
- **Pause / resume** updates the current Goal, including resuming an achieved
  Goal when more work is warranted. Resume also starts a continuation
  through normal chat admission. Its internal input stays in model history
  without appearing as a human chat message. The assistant reply remains visible.
  For a blocked goal, **Resume** opens a confirmation with the last goal note
  if one is available. Choose **Keep blocked** to leave it there, or choose
  **Retry goal** to start a new agent turn. You can tell the agent what changed
  before retrying.
- **Trash** clears the current Goal.
- **Chevron** expands the pill to show the full objective, the latest status
  note, token usage, and elapsed time.

Resume stays visible in the collapsed pill, including on narrow mobile screens.
It is disabled while the session is sending, queued, or running another turn;
Pause, Edit, and Clear remain available. A saved Resume request can still be
checked to reconcile its outcome without starting another turn.
Expand the pill to reveal the other compact labeled controls above the full
objective. Token usage and elapsed time remain below the objective and status note.

Edit, Pause, and Clear do not send slash commands or add chat turns. Controls
target the displayed Goal ID, so a stale button cannot change a replacement
Goal. If a request is interrupted or its acknowledgment does not arrive within
30 seconds, the UI reports an unconfirmed outcome. Resume keeps **Resuming goal…**
in the pill while waiting and retries once after a timeout or unavailable response,
using the same saved request. If it remains unconfirmed, use **Retry resume** in
the pill. Other actions, or requests whose goal changed or was cleared, use
**Check outcome** in the recovery notice. These controls retry the saved action
unchanged to reconcile it with the Gateway receipt. The original request stays
in this browser tab across reconnects and reloads; restoring it never sends it
automatically. The UI does not send goal controls if the connection has no
account-scoped recovery identity or the recovery request cannot be saved; it
immediately shows an error explaining why the action was not sent.
Incognito requests stay in memory only. A successful replay
refreshes the current state instead of restoring an old Goal snapshot or
starting another continuation. Dismissing an error or cancelling an editor
does not cancel a mutation already sent to the Gateway. After 24 hours, the saved
request expires and its literal payload is removed; **Review current goal** refreshes
state before another decision. Forgetting this browser or switching authenticated
accounts removes that Gateway's previous account recovery payloads.

The action buttons are unavailable without a connection or while the initial
chat history loads and confirms the session identity. The expand chevron keeps
working. Concurrent Goal actions are rejected while an operation is
pending. These controls require
a Gateway advertising the structured Goal capability. Text `/goal` commands
remain available for CLI and other command-capable surfaces.

### Gateway requests and retries

Goal start uses `chat.send` with the ordinary `message` as the objective and
`intent: { kind: "session-goal-start", version: 1, issuedAtMs }`. It keeps the
normal `idempotencyKey`, attachment, and reply fields. Per-request runtime or
delivery-route overrides are rejected. Goal work uses the session settings and
local delivery so recovery keeps the same contract. Objectives
must contain non-whitespace text and are limited to 16,000 characters.

`sessions.goal.update` accepts `replace` with `objective`, the session ID,
`expectedGoalUpdatedAt`, and `expectedRunId` for a confirmed executing-goal
replacement; `edit` with `objective`; or `pause`, `resume`,
`block`, and `complete` with an optional `note` of at most 2,000 characters.
`sessions.goal.clear` removes the Goal. Both methods require `sessionKey`,
`goalId`, `operationId`, and `issuedAtMs`. `agentId` and `sessionId` can pin the
target. They require normal session participation and `operator.write` scope.

Keep the original operation ID, timestamp, target, and payload for retries.
Receipts remain valid for 24 hours from `issuedAtMs`. Timestamps more than
five minutes ahead of the Gateway clock are rejected. Reusing an ID with a
different request is rejected. Expired requests cannot recreate a cleared
Goal. The per-session limit is 4,096 unexpired receipts. Hitting it rejects
new operations until receipts expire rather than evicting valid retry state.

Results include `operationId`, `action`, `sessionId`, `goalId`, and `status`
(`started`, `updated`, or `cleared`), plus the resulting `goal` when present
and `runId` for start/resume. A replay adds `replayed: true`: this is the
original operation result, not the current Goal state. Refresh the session
after replay. Receipts prevent duplicate Goal mutations and input turns.
They do not promise exactly-once external tool or provider effects.

## TUI

The TUI footer keeps the active session's goal visible next to the agent,
session, and model fields, before token/mode indicators.

Footer examples:

- `Pursuing goal (12k/50k)` for an active goal with a token budget.
- `Goal paused (/goal resume)` for a paused goal.
- `Goal blocked (/goal resume)` for a blocked goal.
- `Goal hit usage limits (/goal resume)` for a usage-limited goal.
- `Goal unmet (50k/50k)` for a budget-limited goal.
- `Goal achieved (42k)` for a completed goal.

The footer is intentionally compact. Use `/goal` for the full objective,
note, token budget, and available commands.

## Channel behavior

`/goal` works in command-capable OpenClaw sessions, including the TUI and
chat surfaces that permit text commands. Goal state attaches to the
session key, not the transport, so two surfaces sharing a session key see the
same goal.

Goal state is not a delivery directive: it does not force replies through a
channel or approve tools. Automatic continuation uses the ordinary follow-up
queue and its delivery, cancellation, and admission rules; it does not create
a cron schedule or bypass an existing continuation owner.

## Troubleshooting

| Message                                | Meaning                                                                                                                                             |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Goal error: goal already exists`      | The session has an unfinished goal. Inspect it with `/goal`, complete it if achieved, or explicitly clear it before starting a different objective. |
| `Goal error: goal not found`           | The session has no goal yet. Start one with `/goal start <objective>`.                                                                              |
| `Goal error: goal is already complete` | The goal must be explicitly resumed before editing, pausing, or blocking it. Start a new goal to pursue a different objective.                      |

If token usage shows `0` or looks stale, the active session may not have a
fresh token snapshot yet. Usage refreshes as OpenClaw records session usage
and transcript-derived totals.

## Related

- [Slash commands](/tools/slash-commands)
- [TUI](/web/tui)
- [Session tool](/concepts/session-tool)
- [Compaction](/concepts/compaction)
- [Standing orders](/automation/standing-orders)
