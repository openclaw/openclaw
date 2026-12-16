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

- `everyMinutes` (default `20`): review after this many minutes of work in a run,
  scheduled while that run is active. `0` turns it off.
- `everyToolCalls` (default `0`, off): also review after this many tool calls.
- `reviewInstructions`: optional guidance that replaces the built-in definition
  of "off course". Changes apply to the next review.

Advisor starts timing at user admission but schedules the review only when the run emits an event or a linked exec wake resumes work. It does not
need another tool event to become due. Each review attempt, including a failed
one, starts a new interval. A completion or a still-running notice from a quiet command can resume the same work. Advisor keeps the deadline from the initiating run. A launch ID alone does not mean the command exited. Waiting counts toward the interval,
but no review runs while idle. A new user request starts a fresh interval.
The chain is in memory and ends on abort, reset, plugin stop or Gateway restart.
This can use more model calls during event-free active work than event-only checks.

A due review waits until every running tool call has its result, so the fork never
sees a missing or synthetic tool outcome. User-triggered runs are reviewed,
including subagent runs (also those a cron run spawns), each in its own session.
A later review in the same run is told the correction it already gave and does
not repeat it. Each conversation has at most one review in flight; the run
ending or a new user message cancels it. Gateway info logs record review token
usage, whether a correction was steered, and each cancelled review with its
reason and running time.

Docs: https://docs.openclaw.ai/plugins/reference/advisor
