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
- An automation runs as its owner, whoever edits it or starts it. Each run uses the access the owner had when they last changed its task, limited by their current role. If the owner no longer exists, it does not run. See [Who a job runs as](#who-a-job-runs-as).

**While running**

- Edits and config reloads apply to the next run.
- Pressing Stop, or removing or disabling the job from another turn, cancels the active run. So does [lowering the role](/concepts/multi-user#lowering-someones-role) of the person it runs as. A running automation can remove itself and still finish its reply. When a background command or subagent reports back, the agent can also remove an automation it created for you in that conversation.
- Set the time limit with `--timeout-seconds`. The defaults are 60 minutes for isolated agent turns, 10 minutes for commands, and 5 minutes for scripts. The limit covers setup, execution, and delivery. If an isolated agent's message is ready when little time is left, the run can go at most 60 seconds past its limit to send it. A run resumed after a Gateway restart can take up to another minute, once per scheduled run. If a job that reports to a webhook runs out of time, it can stay active for up to 10 more seconds to send that failure. The limit is separate from `agents.defaults.timeoutSeconds` (default 48 hours), which applies to each model attempt.
- An agent task that runs in its own session (`sessionTarget: "isolated"`) can set a token budget under **Advanced → Task → Token budget** in Automations, or with `tokenBudget` on its `agentTurn` payload. Tasks that run in the main session or an existing conversation can't. It's a threshold on the tokens the runtime reports (input, output and cached), counted across fallbacks and continuations. Once they reach it, OpenClaw stops the run at the next point the runtime allows, so the total can end above it. With OpenClaw's own runtime that's before the next model call or tool call, and a reply that finishes on the response that crossed the budget is kept. With the Codex harness it's when the next tool starts, so a run can still finish with one more response. CLI harnesses and the Agents API report tokens when their turn ends, so for them it's the next continuation or fallback. If a runtime or provider reports no usage, the budget can't take effect. A stopped run is recorded as an error that names the budget and the tokens counted so far, raises a failure alert, and is not retried; the automation stays on for its next run or event. Leave it blank for no limit.

**Afterwards**

- Agent, command, and script jobs write their result once into the chat or topic that receives it. See [Automation delivery](/automation/cron-jobs/delivery).
- One-shot jobs (`--at`) are deleted after success by default. Use `--keep-after-run` or set a [job lifetime](/automation/cron-jobs/schedules#job-lifetime) to keep them disabled instead. If a required delivery failed or is unknown, the job stays disabled so you can inspect it.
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

    When an agent run was interrupted before OpenClaw started to send its message, history shows **Not delivered** instead of **Unknown**. This doesn't cover messages the agent posted itself with a shell command.

    Check history and the recipient before you retry an interrupted run yourself.

    Stopping a running isolated job, or deleting or resetting its session, cancels the run. It is recorded as an error with no alert or retry. A recurring job keeps its next run; a one-shot ends.

  </Accordion>
</AccordionGroup>

## Who a job runs as

A job belongs to the person who created it, and runs as them. It does not store their sign-in, so signing out, removing a device, or changing the Gateway token or password does not stop it.

Each run checks the owner's current sign-in, role, and access-policy plugin:

- If the owner's role allows less than before, the next run has less access too.
- Without roles, a job keeps its access even if you change or remove its owner's `gateway.auth.identityScopes` entry later. Its access changes only when its owner changes the task itself (its prompt, tools, or command) or takes over the job; it then gets the access they are signed in with. A new schedule or description, or turning the job on or off, changes nothing. To stop it for certain, turn it off or delete it. With [roles](/concepts/multi-user), access is checked at every run.
- If the owner can no longer sign in, the run is skipped and the job stays on. It works again when their sign-in returns.
- If you create a job in a direct chat and OpenClaw confirms that no bot account on that channel accepts your messages any more, the job waits. It continues by itself when one does again.
- If the owner can sign in but their role no longer includes `operator.write`, repeating jobs that run commands or scripts on the host stay on but do not run. They continue by themselves when access returns.
- To stop a person's jobs, lower their role, delete their profile, or disable the jobs. Removing only their device is not enough.
- If a role limits which models a person may use, that also applies to the jobs they saved while signed in. To choose an allowed model, use `--model`.

People [invited to a session](/gateway/operator-scopes#invited-participation) cannot create new jobs. Jobs they created before that changed keep running, and they can still edit them if their role allows it. Those jobs stay within the limits of the invitation and do not run after it ends.

After an upgrade, existing jobs keep running. Only jobs with no known owner, or guest jobs whose saved limits cannot be read, are switched off and show the reason. An administrator can review the job, choose **Take over**, and turn it on.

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
