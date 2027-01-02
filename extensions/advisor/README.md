# Advisor (plugin)

Off by default. Advisor watches user-directed work and steps
in while the agent goes off course: repeating failing steps, waiting on
finished work, working around a blocker it could fix, drifting beyond the
request, or claiming results the tools do not show.

A review forks the conversation on the session's own model and asks whether the
agent is on track. The reply is `NO_CHANGE` or `CORRECTION` followed by one
short correction, which steers the active run under its own permissions. If the
run already ended, the correction is dropped. Reviews run when a trigger is due:

```json
{
  "plugins": {
    "entries": {
      "advisor": {
        "enabled": true,
        "config": { "everyMinutes": 20, "everyToolCalls": 0 }
      }
    }
  }
}
```

- `everyMinutes` (default `20`): review after this many minutes of a task, the
  work since the user's last message. `0` turns it off.
- `everyToolCalls` (default `0`, off): also review after this many top-level tool
  calls. A Code Mode `exec` counts once, even if it calls several tools.
- `reviewInstructions`: optional guidance that replaces the built-in definition
  of "off course". Changes apply to the next review.

A task includes every run that continues it: the agent resuming after a background
command, a subagent or another internal event finishes. Waiting counts toward the
interval, but a review only runs while a run is active; an overdue task is reviewed
when work resumes. Heartbeat and cron runs are skipped without ending the task.
Each review attempt, including a failed one, starts a new interval; a review
cancelled because the run ended is retried on the next run. The task is kept in
memory and ends on reset, abort, plugin stop or Gateway restart.

When the embedded model cannot fit the chat, Advisor reviews recent work. If
that context is still too large, reviews pause until the chat compacts, resets,
or moves to a different point in its history.

A due review waits until every running tool call has its result, so the fork never
sees a missing or synthetic tool outcome. User-triggered runs are reviewed,
including subagent runs (also those a cron run spawns), each in its own session.
A later review in the same task is told the correction it already gave and does
not repeat it. Advisor reviews one conversation at a time. If another review is
in progress, Advisor skips the due review. Later eligible activity can trigger a
review. The run ending or a new user message cancels its review. Gateway info
logs record review token usage, whether a correction was steered, and each
cancelled review with its reason and running time.

Docs: https://docs.openclaw.ai/plugins/reference/advisor
