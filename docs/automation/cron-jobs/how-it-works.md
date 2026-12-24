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
- A run-now request that targets the requesting conversation starts after that turn ends. Removing or disabling the job before launch stops it. Skipped runs and failures before agent execution add a notice with the reason and next step to the owning conversation.
- A job targeting `session:<key>` waits for that conversation to be idle before it starts. While waiting it holds no run slot or condition check.
- A started run finishes under the configuration it started with; reloads apply to the next run.
- A main-session system event runs until its turn settles. A restart before the turn starts records one interrupted failure and does not replay the reminder.
- An automation with a recorded requester uses that person's current Gateway access. With named roles, an older automation without one is capped by its owner's current role. An automation whose owner no longer exists does not run.
- A running automation can remove itself and still finish its final reply. Removing or disabling it from another turn, or pressing Stop, cancels the active run. So does [lowering the role](/concepts/multi-user#lowering-someones-role) of the person it runs as.
- Agent, command, and script jobs write their result once into the chat or topic that receives it. See [Automation delivery](/automation/cron-jobs/delivery).
- One-shot jobs (`--at`) auto-delete after success when delivery is confirmed, not requested, intentionally suppressed, or best-effort. Failed or unknown required delivery keeps the job disabled for inspection. Pass `--keep-after-run` to keep successful jobs too.
- When webhook notices are overdue, each run takes the oldest notices that fit and repeating jobs pick up the rest. A one-shot or run-once watcher stays disabled with notices left; change it to a repeating schedule and enable it to receive them. Disabling or removing a job discards its waiting notices.
- Per-run runtime budget: `--timeout-seconds` when set. Otherwise isolated agent-turn jobs get a 60-minute watchdog, command jobs 10 minutes, and script payloads 5 minutes. This deadline covers setup, execution, and delivery, is separate from the per-model-attempt `agents.defaults.timeoutSeconds` (default 48 hours), and is not reset by a fallback. Waiting for session or lane capacity pauses it. If a job that reports to a webhook runs out of time, it can stay active for up to 10 more seconds to send that failure.
- On Gateway startup, overdue jobs that need agent execution are rescheduled instead of replayed immediately. Startup does not wait for catch-up command or script runs. Catch-up results appear in run history.
- Cron slots that pass during a successful or skipped scheduled run are not replayed at restart; slots missed after it finishes can catch up. Set `cron.skipMissedJobs` to skip missed recurring slots.
- Jobs whose agents are still preparing stay queued without blocking other agents.
- Up to eight jobs run at once. When all eight are busy and more are due, one more starts per queue drain if at least 1 GiB of memory is free (container limits count), up to 16. Condition checks do not use these slots.
- A provider rate limit or overload can withhold the extra slots for that provider. Its jobs then wait without holding a slot; other providers and command or script jobs can still run. Each quiet minute restores one slot, a Gateway warning records each reduction, and a restart clears the backoff.
- A timed job deferred before execution keeps its occurrence and retries after 30 seconds, doubling up to five minutes. Job state records the reason and next retry; the Automations page warns after five deferred attempts. The wait survives restarts.
- If you drive `openclaw agent` from system cron or another external scheduler, add a hard-kill escalation, for example `timeout -k 60 600 openclaw agent ...`, or a systemd `SIGTERM` stop signal with `TimeoutStopSec`. Reusing a `--run-id` while the original run is active reports it as in-flight instead of starting a second run.

<AccordionGroup>
  <Accordion title="Isolated run hardening">
    - Isolated runs close tracked browser tabs and processes for their `cron:<jobId>` session and dispose bundled MCP runtimes on completion. Cleanup failures do not change the result.
    - An isolated run waits for its spawned subagents and receives authorized `github_publish` results in the same turn. It receives a background command's result only through `sessions_yield`. Commands still running at the end are listed in run diagnostics (read them with `process log`); `deleteAfterRun` stops them. After the run ends, new turns on its session are refused with `cron run has ended; inspect the result in its run record`.
    - Isolated runs with the self-cleanup grant can read scheduler status, their own job and its run history, and remove only their own job.
    - If the first result is only an interim status (`on it`, `pulling everything together`) and no subagent owns the final answer, OpenClaw re-prompts once for the real result. Run totals include both prompts.
    - Execution denials (including node-host `UNAVAILABLE` wrappers around `SYSTEM_RUN_DENIED` or `INVALID_REQUEST`) are reported as failures, not green runs. Agent failures with no reply payload count as job errors.
    - On `timeoutSeconds`, the scheduler aborts the run, allows a short cleanup window, then force-clears the run's session ownership so queued chat work is not stuck.
    - For jobs with a time limit, isolated agent setup times out after 60 seconds, extended a minute at a time (up to four minutes) while the Gateway main thread is CPU-bound. A shorter job timeout wins. Memory checkpoints and compaction count as active work.
    - A setup timeout starts with `cron: agent setup timed out before runner start`; a stall after runner entry starts with `cron: agent run stalled before execution start`. Check run history for a later attempt and use `openclaw logs --follow` for the last phase.

  </Accordion>
  <Accordion title="Run reconciliation">
    <a id="task-reconciliation" />

    An empty client process is not evidence that a Gateway run has stopped. Execution and primary-delivery outcomes are recorded with job state and history; a later notification failure cannot undo them.

    After a restart, a recorded terminal result is restored without rerunning the payload or delivery. Otherwise the run becomes interrupted with delivery **Unknown**. An enabled, unchanged, time-scheduled agent-turn job interrupted before delivery gets one automatic retry (one-shots too). A detached run interrupted by a graceful restart resumes its recorded session once, with the same run record, authority, and remaining timeout. If compaction moved the work to a new transcript, the run resumes there. History marks the run as resumed after restart. If the recorded session is unavailable, the run ends instead of starting over. Abrupt crashes get a fresh retry. The agent is asked to reconcile prior work first, and tool effects are not guaranteed exactly once. Possible prior delivery, command/script payloads, and event or process-exit schedules are not replayed; check history and the recipient before retrying manually. An interrupted manual run is not retried, but its job's scheduled occurrence is kept. A graceful restart resume keeps the next scheduled occurrence; other recurring retries keep error backoff. Neither increases the failure streak.

    Stopping a running isolated job (Stop or `sessions.abort`) or deleting or resetting its session cancels the run. It is recorded as an error naming the stop, with no failure streak, alert, or retry. A recurring job keeps its next run; a one-shot ends.

    Queued timed requests resume after restart. Queued manual or event requests whose payload was lost record a skipped outcome. A terminal result with `deleteAfterRun` deletes the job only when completion is `succeeded`. Interrupted runs appear once as failures in run history.

  </Accordion>
</AccordionGroup>

## Promoting a repeated job into an automation

Most automations should start as work the agent already did. When you ask for substantially the same job several times, the agent offers to turn it into a schedule. You already know what the output looks like before it starts arriving.

The agent recognizes the repeat from the conversation and checks `automations(action: "list")` for an existing job first, so it does not duplicate one. It offers promotion only when its automations tool includes `list`, `add`, `run`, and `remove`. This is model guidance; tool policy and approvals still govern the actions.

The confirmation restates the schedule and task in plain words, for example: "Every weekday at 07:00 Europe/Vienna, I summarize overnight updates and post them here." Confirm that sentence, not a cron expression.

On confirmation the agent:

1. Creates the job, delivering to the conversation where you asked: its channel and thread, or a conversation commit when there is no external route.
2. Runs it once with `run` in `force` mode as a visible test in that conversation.
3. Removes the job and tells you if the test fails.

The job is created **enabled**. The scheduler supervises enabled jobs: a failing one records the error and notifies its owner. A disabled job waiting for a confirmation would be hidden from the default `automations list` and never fire or explain itself.
