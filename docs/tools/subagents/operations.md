---
doc-schema-version: 1
summary: "The subagent queue lane, restart recovery, stop scope, and the standing limitations"
title: "Sub-agent concurrency, recovery, and stopping"
read_when:
  - You are tuning sub-agent concurrency or investigating a delivery backlog
  - A Gateway restart interrupted a sub-agent run
  - You need the exact scope of Stop and /stop
---

## Concurrency

Each spawning session has its own queue for ordinary sub-agents. The budget
belongs to the child's immediate spawning session: independent sessions do not
share slots, a nested orchestrator's children use that orchestrator's budget,
and changing where a completion is delivered does not move the child to another
budget. Accepted runs above the limit wait for a free slot.

| Key                                             | Default | Limit                                                                             |
| ----------------------------------------------- | ------- | --------------------------------------------------------------------------------- |
| `agents.defaults.subagents.maxConcurrent`       | `8`     | Concurrent ordinary child runs per spawning session.                              |
| `agents.defaults.subagents.maxChildrenPerAgent` | `5`     | Active children per session (range `1-100`). Separate from execution concurrency. |
| `agents.defaults.subagents.maxSpawnDepth`       | `5`     | Recursive spawn depth (range `1-5`).                                              |
| `tools.swarm.maxConcurrent`                     | `32`    | Concurrent [Swarm](/tools/swarm) collectors per group.                            |
| `tools.swarm.maxChildrenPerGroup`               | `50`    | Live collector children per group.                                                |
| `tools.swarm.maxTotalPerGroup`                  | `200`   | Lifetime collector spawns per group.                                              |

Swarm collector children (`collect: true`) run in a dedicated
`subagent:swarm:<schedulerGroupKey>` lane, separate from the parent's ordinary
`subagent:<immediate session>` lane, so an ordinary spawn can start while the
Swarm lane is full. Ordinary children spawned by a collector use the collector's
own lane. Each running collector costs one model stream and one Code Mode worker
isolate, so size the Swarm cap for the Gateway's resources. Raising execution
concurrency does not raise any admission limit.
[Codex-native subagents](/plugins/codex-harness) use Codex's own scheduler and
limits.

When a session reaches its active sub-agent limit, web chat shows the count on
the launch row and asks you to wait for a sub-agent to finish.

### Delivery backlog

If the model runtime changes during initial preparation of a parent continuation,
OpenClaw can make up to three preparation attempts. These attempts keep the
original timeout and respect Stop. They do not repeat a turn that has started.

Suspended completion deliveries do not block new work or change active-run
limits. OpenClaw warns when the delivery backlog reaches 25, and again when the
count changes at or above that threshold. The backlog never discards results.

When delivery fails because the requester is busy, the result is handed to a
later requester wake; if that wake also fails, the delivery is marked failed and
the result is kept. A suspended delivery expires after seven days. Expiry ends
automatic delivery, logs the run and session ids, the original error, and the
suspension time, and posts a visible failure notice in the requester
conversation for required completions. The child's run still counts as
successful.

For a retained run, `/subagents info <runId>` shows the captured result,
delivery status, and original error, even after the run leaves the recent list.
`cleanup: "delete"` and hidden session cleanup can still remove the run or its
transcript.

If a completed child's ownership changes while a reply reactivates it, that turn
ends with an error before the model starts. Your message stays in the child's
history. Inspect the session before sending another instruction.

## Liveness and recovery

A run without `endedAt` is not assumed to be alive forever. Unless OpenClaw can
verify a current execution owner, an unended run stops counting as active after
the stale-run window: 2 hours, or the run timeout plus a short grace period,
whichever is longer. These counts drive `/subagents list`, status summaries,
descendant completion gating, and concurrency checks.

When a hidden sub-agent's task ends (finishes, fails, times out, or is stopped),
OpenClaw stops its remaining processes: `yieldMs` commands, `background: true`
services, and processes its commands left running. A sub-agent waiting in
`sessions_yield` keeps the commands it waits on. Start a service from the parent
session to keep it after the sub-agent ends. Visible spawned sessions keep their
processes until reset, delete, or archive.

Archiving a session also archives its hidden sub-agents and their hidden
descendants, including those in another agent's session store. Visible child
sessions stay active. Choose **Archive all** to include nested sessions. Restoring a session restores only that
session. Automatic archiving skips running or protected sub-agents and retries
missed cascades later. Doctor reports active sub-agents whose parent is missing
but does not archive them.

### Gateway restart

On a graceful shutdown, each running child is cancelled and marked for resume.
At startup it resumes under its requester's current authority, and the parent is
woken once when the run ends. If the resume is refused (for example, the
requester's sign-in was not saved) or fails, the run ends as interrupted and the
parent is woken once. Ordinary background commands report that they were lost; a
durable `background: true` service can still be polled by id, and a sub-agent
waiting on it in `sessions_yield` resumes when the service exits.

A shutdown is not a requester cancellation: a live child is recorded as killed,
or as timed out if its deadline had already passed. Running descendants of
visible spawned coordinators and workers count toward the original root. A
conversation contacted through `sessions_send` keeps its own recovery and is not
a spawned child. Pending `Gateway stopped` completions from older Gateways are
delivered as interrupted-run notices.

After a crash or `SIGKILL`, a running child is not resumed. If it had saved a
final answer, the Gateway marks the run complete and delivers that answer.
Otherwise it closes the run and wakes the parent with an interruption notice:
the status line shows `status=interrupted; execution=unknown`, and for a
collector `agents_wait` returns `interrupted`. The child is not rerun and partial
output is not delivered. An eligible root requester can still resume.

An external worker can keep running or finish while the Gateway is down. Check
`/subagents info <runId>` and `/subagents log <runId> 20`. If the result is
missing, check the worker and any changes it made before repeating the task. A
replacement does not inherit workspace or publication ownership. If the root
cannot resume, send a new message to continue. See
[Restart recovery](/gateway/restart-recovery).

When the parent continues, it can use its transcript and the sub-agent tools to
inspect earlier work, then instruct a retained child or spawn a replacement.
Check whether files or external actions already changed before repeating work.
New execution uses current authority and tool policy.

### Late corrections

A retained private child can finish after its parent already reviewed a watchdog
failure. If the child's automatic continuation saves a successful answer for that
task, OpenClaw delivers one separate correction to the parent, including after a
restart. Stop, a replaced session, revoked access, or a newer assignment cancel
the correction. The parent reviews it privately and may reply through an
already-permitted message tool; the raw child report is not published.

Finished results route to the current requester agent and session, even if the
session store path changed. A temporary Gateway access-policy outage leaves
delivery pending for retry; an explicit Stop or requester deletion cancels it.

### Cleanup and spawn errors

When a detached cleanup logs `subagent cleanup finalize failed`, it retries with
backoff in the current Gateway process. If retries run out, the run stays
recorded with incomplete cleanup; read the warning to find the failing step.
Cleanup retries are separate from [completion delivery](/tools/subagents/announce).

If a spawn's registration outcome is unknown, the error keeps the child's session
and run ids. If cancellation cannot be confirmed, the error says so, the Gateway
tries once more, and the child keeps its admission slot until it ends or the
Gateway shuts down. Inspect the retained child and cleanup error before retrying
the spawn.

<Note>
If a sub-agent spawn fails with Gateway `PAIRING_REQUIRED` /
`scope-upgrade`, check the RPC caller before editing pairing state. In-process
`sessions_spawn` calls inside the Gateway do not open a loopback WebSocket or
depend on the CLI's paired-device scopes. Callers outside the Gateway process
use the WebSocket fallback as `client.id: "gateway-client"` with
`client.mode: "backend"` over direct loopback shared-token/password auth. Remote
callers, explicit `deviceIdentity`, explicit device-token paths, and
browser/node clients need normal device approval for scope upgrades.
</Note>

## Stopping

Stopping a parent cancels its hidden sub-agents and [Swarm](/tools/swarm)
collectors in the selected scope, and keeps queued collectors from starting. The
cascade stops at an interactive child chat (`visible: true`): that chat keeps
working, including its own hidden helpers, and you stop it with Stop in that
chat. A stopped child keeps the text it already streamed (see
[Stop semantics](/concepts/session-controller#stop-semantics)).

| Action                                   | Scope                                                                                                                                                                           |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Stop on a run, `chat.abort` with `runId` | That run and its hidden children. Unrelated turns and queues are untouched. Cancelling a queued follow-up by `runId` removes only that follow-up.                               |
| `sessions.abort` with `runId`            | That run. For a recovered run without a chat controller, children are cancelled only if the active parent accepts Stop.                                                         |
| `chat.abort` without `runId`             | The runs it stops and their children, including an invited participant's runs.                                                                                                  |
| `/stop` in the requester chat            | All requester session work, its queues, and all its hidden sub-agents, including helpers started by earlier finished turns. Work that starts after the Stop needs its own Stop. |
| Session-wide `sessions.abort`            | Same sub-agent scope as `/stop`. Queued follow-ups still run next unless you pass `clearQueued: true`.                                                                          |

All of these keep their normal authorization checks. The caller's authority is
checked once, when Stop selects its runs; after that the Stop finishes even if
the caller loses access. A session reset, rotation, or removal after Stop starts
does not cancel it, and it never stops a successor run.

What Stop does to children:

- A tool call left without a result is answered with a note saying who stopped
  the run, that its commands were ended, and that the agent should not resume
  the work unless a newer message asks. Whether the call took effect is reported
  as unknown. A restart or crash keeps the generic interrupted-call result.
- Pending completion deliveries for the selected work are cancelled, even for
  finished children, so retries cannot restart them. Captured results stay
  available.
- Ordinary commands left by stopped native children are drained. Commands
  started with `background: true` keep running. A `sessions_yield` wait is
  cancelled, and the service's exit cannot restart the stopped task.
- Stopped children never report back, so `/stop`, session-wide
  `sessions.abort`, and exact-run `chat.abort`/`sessions.abort` queue one system
  notice for the parent naming the cancelled sub-agents. The parent reads it on
  its next turn.

Incomplete cancellation is reported as an error. `/stop` reports stopped and
failed child counts. Inspect the remaining runs with `subagents` and retry their
cancellation.

If a run's child ownership cannot be resolved, or its recorded session no longer
matches the current one, Stop returns `found: true`, `killed: false`, and an
explanation without touching the child. Bulk cancellation reports those runs and
continues with the rest. Older records without a saved session identity can
still settle, deliver, resume, and stop under the requester, but OpenClaw does
not delete, reset, or clean up their child sessions. If a visible spawn cannot
record the child's identity, the spawn returns an error with the child and run
ids; inspect that child instead of spawning a replacement.

Accepted children keep running after ordinary parent completion, yield, or
timeout.

## Limitations

- Direct announce attempts are best-effort. Stored task records and results survive, but a completion turn is not replayed after restart. Only a child running at a graceful restart resumes its own execution.
- Sub-agents share the Gateway process resources; concurrency caps apply per spawning session or Swarm group, not to total Gateway concurrency.
- `sessions_spawn` returns `{ status: "accepted", runId, childSessionKey }` when startup is accepted, without waiting for the child task to finish. Cloud-worker spawns can wait for provisioning before returning this receipt.
- OpenClaw sub-agent context only injects `AGENTS.md` (no `SOUL.md`, `IDENTITY.md`, `USER.md`, `MEMORY.md`, or `BOOTSTRAP.md`). Its `## Tools` section carries environment-specific notes. Codex-native subagents can inherit the parent thread's developer instructions, which include shared persona, skills, and memory guidance; a selected personal `users/<profile-id>/USER.md` overlay stays parent-only and is not inherited.
- Recursive spawning is enabled through depth `5` by default. Set `maxSpawnDepth` from `1` through `5` to lower the boundary.
- `maxChildrenPerAgent` caps active children per session (default `5`, range `1-100`).

Sub-agent lifecycle warnings keep the error name, message, code, and full stack
in file logs; the console shows the first six stack lines. Announce and
requester-settle retry warnings include the requester and delivery idempotency
key, without message content.
