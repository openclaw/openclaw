---
doc-schema-version: 1
summary: "Automation runtime model, run lifecycle, and promoting a repeated job into a schedule"
read_when:
  - Deciding whether automations fit a scheduled workload
  - Debugging run lifecycle, catch-up, or restarts
  - Turning a repeated request into a stored schedule
title: "How automations work"
sidebarTitle: "How they work"
---

How the Gateway runs a scheduled job, what happens after a restart, and how a repeated request becomes a schedule. Part of the [Automations](/automation/cron-jobs) guide.

## How automations work

Automations run inside the Gateway, so the Gateway must be running for schedules to fire. Jobs and run history survive restarts.

**Starting**

- A run-now request that targets the requesting conversation starts after that turn ends.
- A job targeting `session:<key>` waits until that conversation is idle.
- Up to eight jobs run at once, or up to 16 if at least 1 GiB of memory is free. More due jobs wait. A provider rate limit or overload can lower the limit for that provider's jobs until it recovers.
- A job that cannot start yet retries after 30 seconds, then at growing intervals up to five minutes. The Automations page shows the reason and next retry, and warns after five attempts.
- An automation uses the current Gateway access of the person who requested it. If its owner no longer exists, it does not run.

**While running**

- Edits and config reloads apply to the next run.
- Pressing Stop, or removing or disabling the job from another turn, cancels the active run. So does [lowering the role](/concepts/multi-user#lowering-someones-role) of the person it runs as. A running automation can remove itself and still finish its reply.
- An agent task that runs in its own session (`sessionTarget: "isolated"`) can set a token budget under **Advanced → Task → Token budget** in Automations, or with `tokenBudget` on its `agentTurn` payload. Tasks that run in the main session or an existing conversation can't. It's a threshold on the tokens the runtime reports (input, output and cached), counted across fallbacks and continuations. Once they reach it, OpenClaw stops the run at the next point the runtime allows, so the total can end above it. With OpenClaw's own runtime that's before the next model call or tool call, and a reply that finishes on the response that crossed the budget is kept. With the Codex harness it's when the next tool starts, so a run can still finish with one more response. CLI harnesses and the Agents API report tokens when their turn ends, so for them it's the next continuation or fallback. If a runtime or provider reports no usage, the budget can't take effect. A stopped run is recorded as an error that names the budget and the tokens counted so far, raises a failure alert, and is not retried; the automation stays on for its next run or event. Leave it blank for no limit.
- The job time limit covers setup, execution, and delivery. If a job that reports to a webhook runs out of time, it can stay active for up to 10 more seconds to send that failure. Each model attempt still has its own `agents.defaults.timeoutSeconds` limit (default 48 hours).

| Setting                   | Type    | Default            | Applies when the job has no explicit timeout  |
| ------------------------- | ------- | ------------------ | --------------------------------------------- |
| `cron.jobTimeoutMs`       | integer | `600000` (10 min)  | Commands and other non-agent, non-script jobs |
| `cron.agentTurnTimeoutMs` | integer | `3600000` (60 min) | Agent turns                                   |

Both settings take milliseconds from `1` to `2147000000` (OpenClaw’s timer-safe maximum). Use `--timeout-seconds` to override the default for one command or agent turn; `0` disables its scheduler deadline. Scripts keep their own `--script-timeout-seconds` (default 300 seconds, maximum 900).

**Afterwards**

- Agent, command, and script jobs write their result once into the chat or topic that receives it. See [Automation delivery](/automation/cron-jobs/delivery).
- One-shot jobs (`--at`) are deleted after success. If a required delivery failed or is unknown, the job stays, disabled, so you can inspect it. Pass `--keep-after-run` to keep successful jobs too.
- When the Gateway starts, overdue agent jobs are rescheduled instead of run at once. Set `cron.skipMissedJobs` to skip missed recurring slots.
- When webhook notices are overdue, each run takes the oldest ones that fit. A one-shot watcher stays disabled with notices left; change it to a repeating schedule and enable it to receive them. Disabling or removing a job discards its waiting notices.

If you drive `openclaw agent` from system cron or another external scheduler, add a hard-kill escalation, for example `timeout -k 60 600 openclaw agent ...`, or a systemd `SIGTERM` stop signal with `TimeoutStopSec`. Reusing a `--run-id` while the original run is active reports it as in-flight instead of starting a second run.

<AccordionGroup>
  <Accordion title="Isolated run hardening">
    - Browser tabs, processes, and MCP servers opened by an isolated run are closed when it ends.
    - An isolated run waits for its spawned subagents. It receives a background command's result only through `sessions_yield`. Read commands still running at the end with `process log`; `deleteAfterRun` stops them. If the run times out, the Gateway also tries to stop its commands. The timeout is recorded without waiting long for that stop, and a stop that can't be confirmed can leave a command running. Before retrying work that writes, check the automation chat's [Processes](/gateway/background-process) panel and the destination itself. After the run ends, new turns on its session are refused with `cron run has ended; inspect the result in its run record`.
    - An isolated run can read the scheduler status, its own job, and its own history, and can remove only its own job.
    - If the first result is only an interim status such as `on it`, OpenClaw asks once more for the real result. Usage totals include both prompts.
    - A denied command (`SYSTEM_RUN_DENIED` or `INVALID_REQUEST`) or an agent failure with no reply is reported as a failed run.
    - `cron: agent setup timed out before runner start` means the agent did not finish preparing in time. `cron: agent run stalled before execution start` means it stalled just after. Check run history for a later attempt and use `openclaw logs --follow` for the last phase.

  </Accordion>
  <Accordion title="Run reconciliation">
    <a id="task-reconciliation" />

    After a Gateway restart:

    | Interrupted run                                                          | What happens                                                                                                  |
    | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
    | It had already finished                                                  | The result is restored. Nothing runs or sends again.                                                         |
    | Detached agent run, graceful restart                                     | It resumes its session once, with its remaining time.                                                        |
    | Scheduled agent turn, crash before delivery                              | It gets one automatic retry, one-shots included. Tool actions from the first attempt can happen twice.       |
    | Command, script, event, or process-exit job, or delivery may have started | It is not retried. History shows it as interrupted with delivery **Unknown**.                                |
    | Manual run                                                               | It is not retried. The job's next scheduled run is kept.                                                     |

    Check history and the recipient before you retry an interrupted run yourself.

    Stopping a running isolated job, or deleting or resetting its session, cancels the run. It is recorded as an error with no alert or retry. A recurring job keeps its next run; a one-shot ends.

  </Accordion>
</AccordionGroup>

## Suggested reminders

When you mention a trip, a deadline, or a price worth watching, the agent answers you and may then offer reminders or checks that would help. Tick the ones you want and choose **Submit**. Only those are saved, and nothing is saved before you choose. **Skip** saves nothing.

If you don't want these offers in a chat, tell the agent there. Offers appear only after messages you type in the Control UI, WebChat, the TUI connected to a Gateway, or the iOS, macOS, Android, and Linux apps. They do not appear in Talk, in incognito chats, in messaging apps such as Telegram, or after requests sent from elsewhere, such as Voice Wake, the API, or `openclaw agent`. You also won't get them from agents that run through Codex, Copilot, Muse, or a CLI such as Claude Code. Everywhere else, you can still ask for a reminder.

## Promoting a repeated job into an automation

When you ask for much the same job several times, the agent offers to turn it into a schedule. You already know what the output looks like before it starts arriving. The agent checks for an existing job first. It makes the offer only when its automations tool includes `list`, `add`, `run`, and `remove`.

The confirmation restates the schedule and task in plain words, for example: "Every weekday at 07:00 Europe/Vienna, I summarize overnight updates and post them here." Confirm that sentence, not a cron expression.

On confirmation the agent:

1. Creates the job, enabled, delivering to the conversation where you asked.
2. Runs it once as a visible test in that conversation.
3. Removes the job and tells you if the test fails.
