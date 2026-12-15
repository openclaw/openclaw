---
doc-schema-version: 1
summary: "Automation runtime model, run lifecycle, and promoting a repeated job into a schedule"
read_when:
  - Deciding whether automations fit a scheduled workload
  - Debugging run lifecycle, catch-up, or task reconciliation
  - Turning a repeated request into a stored schedule
title: "How automations work"
sidebarTitle: "How they work"
---

How the Gateway scheduler runs a job, what it keeps between runs, and how a repeated request becomes a stored schedule. Part of the [Automations](/automation/cron-jobs) guide.

## How automations work

- Automations run **inside the Gateway process**, not inside the model. The Gateway must be running for schedules to fire.
- Job definitions, runtime state, and run history persist in OpenClaw's shared SQLite state database, so restarts do not lose schedules.
- Automation runs are recorded in cron run history.
- A run-now request is authorized when it is queued. If it targets the requesting conversation, it starts after that turn ends, using the job's current scheduled authority. Removing or disabling the job before launch still stops it. Skipped runs and failures before agent execution add a notice to the owning conversation with the reason and the next step.
- A scheduled job targeting `session:<key>` waits for that conversation to be idle before it starts, regardless of how the job was created.
- A started scheduled run finishes under the configuration it started with; configuration reloads apply to the next run. A relevant policy change before execution can re-admit the same occurrence up to twice with a short backoff and fresh authority. Cancellation and revoked job or source authority still end a run, and are not replayed by this policy retry. Registered bootstrap hooks count as the start of execution even when bootstrap is later skipped.
- An automation with a recorded requester uses that person's current Gateway access. Older automations retain verifiable owner, admin, or named-role access. Without named roles, an older automation runs with the access its owner last signed in with on that agent, checked again against what that sign-in allows now; an owner who is a configured channel owner or the OpenClaw ID owner keeps owner access. A saved sign-in that no longer works is not replaced by another one. If no such access exists, the automation still runs, with only the basic access needed to chat and manage its own automations; anything beyond that is refused when the automation tries it. While signed in, pause it on the **Automations** page and resume it to record your current access. Asking the agent in the owner's chat to enable it does the same. Older operator automations with no recorded requester keep their existing behavior.
- Main-session system events use ordinary session admission and remain running until the exact turn settles. A restart before adoption records one interrupted failure; it does not report success or replay the reminder.
- A running automation can remove itself through its scoped automation tool and still finish its final reply. Removing or disabling it from another turn, or pressing Stop, still cancels the active run. Explicitly disabling an already-paused job also cancels a manually forced run; unrelated edits leave that run alone.
- Agent, command, and script jobs write their result once into the chat or topic that receives it, including jobs without a creating conversation. A different delivery destination gets the result instead of the creating chat; without an external route, the creating conversation receives it. Execution context remains separate. See [Automation delivery](/automation/cron-jobs/delivery).
- One-shot jobs (`--at`) normally auto-delete after successful completion when delivery is confirmed, not requested, intentionally suppressed, or explicitly best-effort. Failed or unknown required delivery retains the job disabled for inspection without replaying the payload. Pass `--keep-after-run` to keep successful jobs too.
- When webhook notices from different checks are overdue, each run takes the oldest notices that fit. Repeating jobs pick up the rest automatically. A one-shot or run-once watcher stays disabled if overdue notices remain. Change it to a repeating schedule and enable it to receive those notices at the next check. Disabling an active job or removing it discards its waiting notices.
- Per-run runtime budget: `--timeout-seconds` when set. Otherwise, isolated/detached agent-turn jobs are bounded by the scheduler's own 60-minute watchdog; command jobs default to 10 minutes, and script payloads default to 5 minutes. This scheduler deadline is independent of the per-model-attempt budget (`agents.defaults.timeoutSeconds`, default 48 hours): starting a fallback does not reset it. Setup, execution, and delivery count toward this deadline, including stalls that never report runner startup. Explicit waits for session or execution lane capacity pause the budget; admission resumes the remaining time.
- On Gateway startup, overdue jobs that require agent execution are rescheduled instead of replayed immediately, keeping model/tool execution out of scheduler startup. This includes migrated monitors and main-session system events. Startup catch-up delays survive label or payload-content reconciliation and another restart; changing the schedule starts a new scheduling decision.
- Startup does not wait for catch-up command or script runs to finish. Manual runs can be admitted while catch-up runs are active, subject to the normal run-slot limits. Catch-up results and failures still appear in run history.
- Jobs whose agents are still preparing remain queued without blocking healthy agents. They resume when their Gateway's preparation finishes.
- Up to eight jobs run at once. While all eight are busy and more are due, each time the queue is drained (when a run ends or a job comes due) it starts one more job if at least 1 GiB of memory is free, up to 16. The reading is Node's available memory, which counts a container's memory limit. Running jobs are never stopped, and condition checks do not use these slots.
- A provider rate limit or overload can pause extra runs for that provider when automation and hook turns sharing its budget hold more than eight agent sessions. The eight default slots stay available. When a job resolves to a provider in backoff and needs an extra slot, its occurrence waits without holding a slot or repeating a completed condition check. Jobs using other providers and command or script jobs can use the free slot. Running jobs continue, and an extra run that falls back to another provider counts against that provider from then on. Running jobs fill freed default slots first, so only work above that floor uses extra slots. Each quiet minute restores one extra slot for the provider at the next queue drain. A Gateway warning records each reduction, and a restart clears the backoff.
- A scheduled occurrence of a job that runs inside the conversation that created it (`session:<key>`) waits until that conversation is idle. While it waits it stays queued and holds neither a run slot nor a condition check, so other jobs keep running.
- A timed job deferred before execution retains its pending occurrence and retries after 30 seconds, doubling the delay up to five minutes. Waiting does not occupy a running slot or change the previous run's outcome. Job state records the reason, when waiting began, the attempt count, and the next retry; the Automations page shows a warning after five deferred attempts. Retries replace the episode's unstarted receipt instead of appending skipped receipts. A restart preserves the wait, and completion (including a condition check that does not fire), cancellation, or a scheduling change clears it.
- Cron slots that pass during a successful or skipped scheduled run are not replayed at restart. Slots missed after that run finishes remain eligible for catch-up. Forced runs still leave their scheduled occurrence pending.
- On a normal scheduler tick, cron jobs can recover a missed slot even if their stored next-run time is in the future, unless `cron.skipMissedJobs` is enabled. This recovery does not wake an otherwise idle scheduler before its stored deadline.
- When a running Gateway wakes after a deadline, the cron worker coalesces missed timer ticks using its stored deadlines and run requests. The worker owns scheduling, queue capacity, and durable results; the Gateway launches committed requests and joins the worker during shutdown.
- If you drive `openclaw agent` from system cron or another external scheduler, wrap it with a hard-kill escalation even though the CLI already handles `SIGTERM`/`SIGINT`. Gateway-backed runs ask the Gateway to abort accepted runs; `--local` runs get the same abort signal. For GNU `timeout`, prefer `timeout -k 60 600 openclaw agent ...` over plain `timeout 600 ...` — the `-k` value is the backstop if the process cannot drain in time. For systemd units, use a `SIGTERM` stop signal with a grace window (`TimeoutStopSec`) before the final kill. Reusing a `--run-id` while the original Gateway run is still active reports the duplicate as in-flight instead of starting a second run.

<AccordionGroup>
  <Accordion title="Isolated run hardening">
    - Scheduled runs have their own execution lifetime from admission through result persistence and cleanup. Timer ticks, startup catch-up, and event-source watchers do not inherit the request state of the conversation that created or updated them. Manual run requests require current caller authority through durable enqueue; accepted runs launch under the job's scheduled authority and final eligibility checks.
    - Isolated runs best-effort close tracked browser tabs/processes for their `cron:<jobId>` session on completion, and dispose any bundled MCP runtime instances created for the job through the same shared teardown path used by main-session and custom-session runs. Cleanup failures are ignored so the run result still wins.
    - A run's continuation session stays available while descendant subagents are running or their completion delivery is pending, including during retention sweeps, so cleanup cannot strand their results.
    - An isolated run is one-shot. It waits for its spawned subagents, because their output is the run's output, and it receives a background command's result only when it calls `sessions_yield` on that command. The run does not wait for commands still running when it ends. The run history names them in its diagnostics, and their later exit starts no turn (use `process log` to read it). Deleting the run session after the run (`deleteAfterRun`) stops them. After the run ends, the Gateway refuses any new turn on its run session with `cron run has ended; inspect the result in its run record`.
    - Isolated runs with the narrow automation self-cleanup grant can read scheduler status, a self-filtered list containing only their own job, and that job's run history, and may remove only their own job.
    - Isolated runs guard against stale acknowledgement replies: if the first result is only an interim status update (`on it`, `pulling everything together`, and similar hints) and no descendant subagent is still responsible for the final answer, OpenClaw re-prompts once for the actual result before delivery. Run totals include both completed prompts, priced by their respective models; session context usage still reflects the final model request.
    - Structured execution-denial metadata (including node-host `UNAVAILABLE` wrappers whose nested error starts with `SYSTEM_RUN_DENIED` or `INVALID_REQUEST`) is recognized so a blocked command is not reported as a green run, while ordinary assistant prose is not mistaken for a denial.
    - Run-level agent failures count as job errors even with no reply payload, so model/provider failures increment error counters and trigger failure notifications instead of clearing the job as successful.
    - When a job hits `timeoutSeconds`, the scheduler aborts the run and gives it a short cleanup window. If it does not drain, Gateway-owned cleanup force-clears that run's session ownership before the scheduler records the timeout, so queued chat work is not stuck behind a stale processing session.
    - Required preflight memory checkpoints and compaction count as active work, not stalled runner setup. They keep the same per-run wall-clock deadline.
    - For jobs with a time limit, isolated agent setup normally times out after 60 seconds. If the Gateway's main thread spends at least 90% of that minute on CPU work, setup gets up to another minute. OpenClaw checks each additional minute separately and allows at most four minutes of uninterrupted setup. A shorter job timeout still wins.
    - Agent runs use the same phase-specific diagnostics across session targets. A setup timeout begins with `cron: agent setup timed out before runner start`. A stall after runner entry begins with `cron: agent run stalled before execution start` and can include the last phase. Before retrying, check the job's run history for a later attempt. Operators can inspect Gateway setup errors and the last reported phase with `openclaw logs --follow`. These watchdogs cover embedded and CLI-backed providers even before their external CLI process starts, and are capped independently of long `timeoutSeconds` values so cold-start/auth/context failures surface quickly.

  </Accordion>
  <Accordion title="Run reconciliation">
    <a id="task-reconciliation" />

    Cron owns recovery and history for its own runs; an empty client process is not evidence that a Gateway run has stopped.

    The cron worker records execution and primary-delivery outcomes together with job state and history. Post-run notifications happen afterward; a notification failure cannot undo the recorded result.

    Restart recovery matches a recorded terminal result to the exact run identity and restores it without running the payload or delivery again. Without a recorded terminal result, an active run becomes interrupted with delivery **Unknown**. An enabled, unchanged, time-scheduled agent-turn job interrupted before delivery gets one fresh retry, including one-shot jobs. The retry restores current job authority and asks the agent to reconcile prior work before continuing; arbitrary interrupted tool effects are not guaranteed exactly once. Possible prior delivery, command/script payloads, and event or process-exit schedules are not automatically replayed. Inspect their history and recipient before retrying manually. An early manual run preserves its separate scheduled occurrence, including a pending retry, even if it waited past that deadline before starting. The interrupted manual run is still failed and is not retried. A separately rescheduled one-shot keeps its new occurrence.

    Recurring restart retries retain the existing error-backoff floor, and their saved next-run time includes that delay. The interruption does not increase the failure streak. One-shot restart retries retain their short refire delay. Startup pacing can delay admission while preserving the pending retry's scheduled time.

    Stopping a running isolated job (Stop or `sessions.abort`), or deleting or resetting its session, cancels the run; it is not a restart. The run is recorded as an error that names the stop, does not increase the failure streak or send a failure alert, and is not retried. A recurring job keeps its next scheduled run; a one-shot job ends.

    Queued timed requests can resume after restart. Queued manual or event requests whose transient payload was lost record a skipped outcome instead of reconstructing the payload. Catch-up limits and delays still pace overdue scheduling. A terminal result with `deleteAfterRun` deletes the job only when completion is `succeeded`.

    If a completed run's history was saved but its job update failed, a later acknowledged schedule or pacing edit keeps its next check through recovery. Recovery retains the completed history and settles the old run without executing its payload again. Saving an unchanged schedule does not change how that completed run is recovered.

    Interrupted runs appear as failures in run history. Recovering the same interruption again does not add another history entry.

  </Accordion>
</AccordionGroup>

## Promoting a repeated job into an automation

Most automations should start as work the agent already did. When you ask for
substantially the same job several times, the agent offers to turn it into a
schedule instead of only running it once more. Promotion is preferred over
building a job from scratch because the proposal inherits a run you already
read: you know what the output looks like before it starts arriving on a
schedule.

There is no repetition-detection engine and no new stored history. The agent
recognizes the repeat from the conversation itself and checks
`automations(action: "list")` for an existing job before proposing a new one,
so a routine you already created is not duplicated. The prompt includes this
guidance when the automations tool is available and tells the agent to offer
promotion only when its current actions include `list`, `add`, `run`, and
`remove`. Read-only recovery and other restricted tool variants do not support
this workflow. This is model guidance; tool policy and approvals still govern
the actions.

The confirmation restates the schedule and the task in plain words before
anything is created, for example: "Every weekday at 07:00 Europe/Vienna, I
summarize overnight updates and post them here." Confirm that sentence, not a
cron expression.

On confirmation the agent:

1. Creates the job, with delivery defaulting to the conversation where you asked:
   its channel and thread, or a conversation commit when there is no external route.
2. Immediately runs it once with `run` in `force` mode as a visible test,
   delivered to that same conversation, so you see real output well before the first
   scheduled occurrence.
3. Removes the job and tells you if that test fails.

The job is created **enabled**, not disabled-pending-approval, and that is a
deliberate safety choice. The scheduler supervises enabled jobs: a failing one
stays scheduled, records the error, and notifies its owner. Nothing supervises a disabled job.
A job left disabled waiting for a confirmation that never arrives is invisible
to every guard, hidden from the default `automations list`, and will never fire
or explain itself — a silent non-outcome, which is a worse failure than a job
that runs and visibly complains.

Your confirmation still gates creation, so nothing is scheduled behind your
back, and the test run is a real run with real delivery rather than a rendered
preview: what you approve is exactly what the schedule will produce.
