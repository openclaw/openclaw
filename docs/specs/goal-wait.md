# ADR: `goal_wait` — an explicit, durable wait for session goals (fork, opt-in)

Status: proposed · Scope: fork `OpenClaw-Pro`, branch `feat/goal-wait` (base `pro/main` @ a251dc43aec) · Default: off (`agents.defaults.experimental.goalWait`)

## Context (measured on this line)

- The goal loop advances only at turn end: `enqueueGoalContinuation` is called from the agent result path and the follow-up runner. There is no timer and no scanner for goals; the pending nudge lives in the in-process follow-up queue, nothing about it is persisted.
- Heartbeat, cron/system-event and exec-completion wakes do not resume a goal turn; a saved active goal does not restart work after a shutdown (see docs/tools/goal.md, "Automatic continuation").
- Result: an agent that must wait for an external condition either spins (burns tokens) or stalls silently (upstream failure class openclaw/openclaw#204319).

## Decision

Add a model-facing tool `goal_wait` together with a persisted wait state on the session goal, and make the goal continuation gate wait-aware. Waiting is explicit, visible, budgeted, durable, and ends in exactly one wake.

### Semantics (normative)

1. **Input**: exactly one of `until` (ISO-8601 with UTC offset) or `seconds` (positive integer, <= 86400); `reason` (required, 1..200 chars, no newlines); optional `max_wait` (duration like "4h"; default from config; hard cap 24h — the wait is clamped to it); optional `expect` (free text <= 200 chars, the condition being awaited, echoed in the wake prompt).
2. **Effect**: goal status stays `active`, objective and revision unchanged; the goal gains `wait = { untilMs, reason, expect?, kind: "until"|"duration", setAtMs, waitCount, totalWaitMs }` plus the goal-level counters `waitCount`/`totalWaitMs` of the current automation window, written through the existing goal write path so it survives restarts (goals are session state in the store). Both counter fields are optional in `SessionGoalSchema` so goals and goal-operation receipts persisted before this feature stay readable; absent counters count as `0`.
3. **Suppression**: while the wait has not expired and the switch is on, the goal continuation gate must not enqueue a continuation turn for that goal, and that must not be recorded as a failure/stall outcome.
4. **Exactly one wake**: when the wait has expired, exactly one continuation turn is enqueued for that goal with the wait-aware prompt (5), and the wait is cleared in the same write. Reconciliation is idempotent: a second pass sees no wait, so a restart cannot double-wake.
5. **Wake prompt**: objective verbatim + "You waited on purpose via goal_wait (reason: ..., expected: ...); this is not a stall. Check whether the awaited condition holds now and finish the remaining work. Call goal_wait again only for a NEW reason with new evidence; waits are counted and budgeted." + the existing completion/verification requirement.
6. **Cancellation**: a user turn admitted _after_ the wait was armed clears the wait and cancels the armed wake (the turn that armed the wait and the internal wake turn do not); `update_goal complete|blocked`, operator `paused`/`budget_limited`/`usage_limited` and `/goal` clear it. A wait never revives a non-active goal. `/goal resume` clears the wait and resets `waitCount`/`totalWaitMs` (fresh automation window).
7. **Budget / anti-chain**: `waitCount` (per wait) and `totalWaitMs` (sum) live on the goal and are returned by `get_goal`. Defaults: `maxWaitCount: 3`, `maxTotalWaitMs: 12h`. Beyond a limit the tool fails loudly (error names the limit) and the goal gets the existing one-time attention marker (`kind: "wait-budget"`). Because a stored wait is what carries the wake, no wake is enqueued: the goal stops its automatic continuation and the marker surfaces as `Needs attention` on `/goal status` until `/goal resume`, which also starts a fresh wait budget. A wait whose `reason` equals the immediately preceding wait's reason is rejected (no chained wait without new evidence).
8. **Durable wake (restart)**: the persisted goal is the anchor. While the process runs, one in-process timer targets the earliest due wait; after a restart (or when the deadline was missed) a reconciliation pass finds due waits and enqueues exactly one continuation through the same follow-up queue (queue custody unchanged, no second scheduler). Reconciliation runs at gateway startup (one scan per admitted session store, `reconcileGoalWaitsForStore` in `src/auto-reply/reply/goal-wait-startup.ts`, wired into `runGatewaySessionStartupMaintenance`) and on every admitted turn that reaches the continuation gate.
9. **Failure**: if the wait cannot be persisted, `goal_wait` fails loudly (never a silent no-op); likewise if no wake path can be armed or reconciled.
10. **Audit / visibility**: `goal_changed` session-state event on set and clear (existing recorder, summary `goal waiting until <ISO>` / `goal wait cleared`), `get_goal` returns `wait`, and the operator surfaces show "waiting until X — reason" plus "waited: Nx / total". The wait text never carries the objective.

### Measured boundary on this base (unchanged by this change)

The wake mechanics in 4 and 8 are the base's (`pro/main`); this change does not touch them.
Four independent review rounds measured that a wait can be delayed or lost while overlapping
reads/writes race around the in-process timer (probes and raw evidence:
`reports/2026-12-13-goal-wait-sol-review{,2,3,4,5}.md`): the newer wait can keep its stored
state yet receive no wake until the next reconciliation (an admitted turn or a restart), and a
stale pass can deliver late. Consequences kept honest: "exactly one wake" holds on the ordinary
path; "no double wake" was verified for serial scans only. Reaching more sessions exposes that
weakness - fix the wake path before relying on waits in production.

### Config

`agents.defaults.experimental.goalWait` (boolean, default **false**) gates whether a run's agent-facing tool surface advertises `goal_wait` (same pattern as the existing `verify_completion` opt-in in goal-tools.ts) and the gate behavior. With the switch off the tool is absent from the agent-facing surface; the static `tools.catalog` inventory still lists the id. With the switch off a stored `wait` is inert: no suppression, no wake, nothing changes for existing goals - with one measured exception on this base: a timer that was already armed while the switch was on resolves its switch when it is armed, not when it fires, so it can still deliver once after the switch is turned off (probe in `reports/2026-12-13-goal-wait-sol-pr91.md`).

## Touched surfaces (verify each on this base)

| Surface                                                                                          | Change                                                                                                        |
| ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| `src/agents/tools/goal-tools.ts`                                                                 | new `goal_wait` tool builder, catalog-visible only with the switch on                                         |
| goal tool registration / descriptor / tool catalog                                               | register next to the existing goal tools (name the exact file on this line)                                   |
| `packages/gateway-protocol/src/schema/sessions-goal.ts`                                          | optional `wait` shape, goal-level wait counters, attention kind                                               |
| config schema (experimental flags owner)                                                         | `goalWait`                                                                                                    |
| `src/config/sessions/goals.ts` + goal transitions                                                | persist/clear `wait`; clear on complete/blocked/pause/resume                                                  |
| `src/auto-reply/reply/goal-continuation.ts`                                                      | wait-aware eligibility (3), prompt (5), one-wake (4)                                                          |
| `src/auto-reply/reply/agent-runner-result.ts`, `followup-runner.ts`                              | call sites stay; wait logic lives in the coordinator, no duplicate owner                                      |
| new `src/auto-reply/reply/goal-wait.ts`                                                          | wait state, wake prompt, process timer + reconciliation pass                                                  |
| new `src/auto-reply/reply/goal-wait-startup.ts`                                                  | startup scan of a store's persisted waits (re-arm / wake)                                                     |
| new `src/agents/goal-wait-invocation.ts`                                                         | host binding of the goal-owning session, store and wait limits for `goal_wait`                                |
| `src/agents/embedded-agent-runner/run/attempt-tool-prepare.ts`                                   | resolves that host binding once per attempt from the admitted attempt session                                 |
| `src/agents/core-tool-facts.ts`, `src/agents/tool-catalog.ts`, `src/agents/sandbox/constants.ts` | reachability: catalog fact + description, sandbox default allow                                               |
| `src/gateway/server-startup-session-migration.ts`                                                | calls the startup scan per admitted store when the switch is on                                               |
| `src/auto-reply/reply/queue/state.ts`                                                            | unchanged (wake uses the existing queue)                                                                      |
| `docs/tools/goal.md`, `docs/specs/goal-wait.md`                                                  | new section / this ADR                                                                                        |
| tests                                                                                            | goal tools, goal continuation (wait suppression/cancel), wait unit tests, startup restart reconciliation test |

## Regression guard

Switch off by default and inert when off; the tool schema is built statically from config (prompt-prefix stability must stay green); no new owner beside the follow-up queue; the existing goal, goal-operation receipt and verification suites stay green with the switch off (`goals-operations.test.ts`), and `pnpm tsgo:core` stays green.

## Reachability, host binding and one wait per goal

This round makes `goal_wait` reachable and binds its target and store to the host.
The wake path keeps its timer, reconciliation and follow-up queue; it only adds
the ended-cron-run continuation permit and the retention rules described under
"Retention and continuation policy". `goal-wait-startup.ts` and
`goal-continuation.ts` stay as on `pro/main`.

**Reachability.** Three facts must agree before a run can call the tool: the opt-in
switch (unchanged), `goal_wait` in the `agents` core-tool catalog facts (shared
`coding` profile, like `update_goal`), and admission in the sandbox default
allowlist. With the switch off the tool is absent from the run's agent-facing
surface; the static `tools.catalog` inventory still lists the id.

**One wait per goal.** While a wait is stored, a second `goal_wait` is refused
inside the same transaction that would have written it
(`code: goal-wait-already-armed`), with the standing wait named back (its deadline
and reason). Nothing changes: no wait, no counter, no attention marker, no wait
budget. The model clears the standing wait first (a user turn, `update_goal`, an
operator `/goal pause|complete|block` or `/goal resume`) and may then wait again.

**Host binding, no run-origin restriction.** There is no run-origin or
session-key-shape restriction for `goal_wait`. The host binds the session that
owns the goal once per attempt from host-authored facts (`resolveGoalWaitBinding`,
`src/agents/goal-wait-invocation.ts`), together with the session store and wait
limits from the host's own config. The embedded runner (`attempt.sessionKey`),
the native harness host (`createToolSurfaceAsync`) and the Gateway loopback for
CLI backends (`originSessionKey`, present only when the CLI run has its own
session) all set it, after any plugin-supplied options, so a plugin's config,
session option or binding cannot move the wait to another store, session or
limit. The public plugin SDK tool factories never carry a binding, so a wait
through them is refused.

Every admitted run may wait on the goal-owning session the host binds: a user
turn, a goal continuation, a session-event wake, a heartbeat or other in-session
automation, a scheduled-origin successor, an isolated cron run, any spawned run
(hidden, nested, incognito, visible or scheduled spawn, bound child), a memory
flush, a compaction/overflow run, a manual internal run, and a run missing its
trigger. Cron trigger scripts get no binding and are refused. The tool writes the wait, arms the timer and wakes only that bound
session, independent of the run that armed it. If a trusted host binds a distinct
goal owner, that owner is the target; the tool never infers a different goal via
`spawnedBy` or tool session options, and every other session's goal stays
untouched. A run with no trusted session binding (a public SDK caller, an
unadmitted external Gateway or loopback call, or a sessionless run) is refused
with `code: goal-wait-unwakeable-run` before any state change and never falls
back to `main` or a caller-supplied session.

## Retention and continuation policy

- An isolated cron `:run:` continuation row and a subagent child session stay
  retained while their active goal holds a stored wait, pending or due, until
  the wake clears it or the retention bound `wait.untilMs + 24h` passes. Child
  cleanup also defers while the wake turn has active or queued session work;
  retries are bounded (at least 30s from the check).
- A goal-wait wake on an ended isolated cron run session runs under the exact
  continuation policy stored on that run row (`toolsAllow` with its pinned exec
  envelope, `scheduledToolPolicy` and exec target). The host issues this only
  through the private continuation permit bound to that session and the stored
  wait; after acceptance the permit checks the lifecycle generation, session id,
  continuation marker and the same active goal id, not the cleared wait. A
  missing marker or a policy that cannot be normalized fails closed with no
  wake turn and the wait stays stored. The pinned exec grant is not restored
  unless the scheduled-tool policy context can enforce its exec target.
- Cron trigger scripts are not model runs and get no host session binding:
  `goal_wait` is refused there before any state change.
- Known gap: lifecycle events of a wake turn on a ready exact cron row are
  dropped by `acceptsCronRunContinuationLifecycleEvent`
  (`src/config/sessions/session-run-lifecycle-projection.ts`). Token usage and
  goal accounting still apply through the separate usage patch, but the wake
  turn's session status, timestamps and `lastRunError` are not recorded. No
  production writer claims the `continuing` marker (`ownerRunId`) yet.

## Non-goals

Condition scripts/watchers (`expect` is text only), replacing cron/standing orders, and any behavior change for goals while the switch is off.
