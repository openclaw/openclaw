---
doc-schema-version: 1
summary: "Sub-agent concurrency limits, restart recovery, stop scope, and the standing limitations"
title: "Sub-agent concurrency, recovery, and stopping"
read_when:
  - You are tuning sub-agent concurrency or investigating a delivery backlog
  - A Gateway restart interrupted a sub-agent run
  - You need the exact scope of Stop and /stop
---

## Concurrency

Each spawning session has its own `maxConcurrent` limit. You can also limit how
many ordinary sub-agents one task runs across all levels of its tree.

| Key                                              | Default | Limit                                                                             |
| ------------------------------------------------ | ------- | --------------------------------------------------------------------------------- |
| `agents.defaults.subagents.maxConcurrent`        | `8`     | Concurrent ordinary child runs per spawning session.                              |
| `agents.defaults.subagents.maxConcurrentPerTask` | unset   | Concurrent ordinary descendants of one task. Use a positive integer.              |
| `agents.defaults.subagents.maxChildrenPerAgent`  | `5`     | Active children per session (range `1-100`). Separate from execution concurrency. |
| `agents.defaults.subagents.maxSpawnDepth`        | `5`     | Recursive spawn depth (range `1-5`).                                              |
| `tools.swarm.maxConcurrent`                      | `32`    | Concurrent [Swarm](/tools/swarm) collectors per group.                            |
| `tools.swarm.maxChildrenPerGroup`                | `50`    | Live collector children per group.                                                |
| `tools.swarm.maxTotalPerGroup`                   | `200`   | Lifetime collector spawns per group.                                              |

Swarm collectors and ordinary children do not use each other's slots.
[Codex-native subagents](/plugins/codex-harness) use Codex's own limits.

### Limit a whole task

With `maxConcurrent: 2`, two child orchestrators can each run two helpers at once.
Add `maxConcurrentPerTask: 2` to let the task run at most two sub-agents in total,
including the orchestrators while they execute. The initiating turn doesn't use a
slot. Both limits apply. Waiting for a slot doesn't consume one, and finishing a
run makes its slot available for more work. This isn't a limit on total launches.

Visible and hidden native children share the task limit. It doesn't replace the
usual queue limits. For example, the first chat turn of a visible child still
waits for a slot under `agents.defaults.maxConcurrent`. A later independent turn in
the same chat starts a new task. Use [sessions_yield](/tools/subagents/tool-reference#tool-sessions_yield)
to wait for child results: the turn ends, releasing its slot, and its continuation
queues again under the same task. If you yield for a background command whose
exit wakes the conversation, helpers you start on that wake still share the
original task's limit.

A sub-agent with `sessions_send` can steer a running child in place. It can also
wait for a new turn in an authorized sibling session, even if that sibling's
current turn shares its limit. If the sibling needs a slot the sender holds in
the same task or queue, the message queues and the send returns without waiting
for a reply. End the current turn to free the slot. Don't resend the message.

A new turn for the sender's own child needs a slot in the same task. OpenClaw
refuses a synchronous wait for that turn before sending.

Use `timeoutSeconds: 0` and check how the result will arrive:

- `delivery.status: "pending"`: use `sessions_yield` for pending child results.
- `delivery.status: "skipped"`: there is no automatic reply. If the child can
  use `sessions_send`, ask it in your request to send its result back to your
  session. End your turn to free the slot. A supervised child's report doesn't
  start a new turn. Arrange to read it on your next turn, or use
  `sessions_history` later if you have access. Don't repeat an accepted request.

The limit applies within one running Gateway process. It doesn't coordinate
separate processes or carry task budgets across restarts. ACP runs, Swarm
collectors and Codex-native subagents keep their own scheduling.

### Delivery backlog

If the model runtime changes during initial preparation of a parent continuation,
OpenClaw can make up to three preparation attempts. These attempts keep the
original timeout and respect Stop. They do not repeat a turn that has started.

If delivery still fails, OpenClaw saves the result in the requester conversation
when possible instead of scheduling more delivery retries. New work is not blocked.

Use `/subagents info <runId>` to see the captured result, delivery status, and
original error. `cleanup: "delete"` and session cleanup can still remove the run
or its transcript.

## Liveness and recovery

A run that never reports an end stops counting as active after 2 hours, or after
its run timeout plus a short grace period if that is longer.

When a hidden sub-agent ends, OpenClaw stops the processes it started, including
`background: true` services. To keep a service running, start it from the parent
session. Visible sessions keep their processes until reset, delete, or archive.

Archiving a session also archives its hidden sub-agents. Visible child sessions
stay active, including those in other sidebar groups. Choose **Archive all** to
include nested sessions. Restoring a session restores only that session.

### Gateway restart

| What happened      | Result for running children                                                                                                          |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------ |
| Graceful shutdown  | They resume at startup and report to the parent as usual. If a resume is refused or fails, the parent is told they were interrupted. |
| Crash or `SIGKILL` | They are not resumed. A saved final answer is delivered. Otherwise the parent gets an interruption notice.                           |

An interruption notice shows `status=interrupted; execution=unknown`. For a
collector, `agents_wait` returns `interrupted`. Ordinary background commands are
reported as lost, but a `background: true` service can still be polled by id.

<Warning>
An external worker can keep running while the Gateway is down. Before you repeat
interrupted work, run `/subagents info <runId>` and
`/subagents log <runId> 20`, then check which files or external actions already
changed.
</Warning>

If the parent does not continue on its own, send it a new message. See
[Restart recovery](/gateway/restart-recovery).

### Late corrections

A child can finish after its parent was told that it failed. The parent then
receives one correction with the successful answer, unless the work was stopped or
reassigned.

### Cleanup and spawn errors

- **`subagent cleanup finalize failed` in the log:** OpenClaw retries. If retries run out, the warning names the failing step.
- **A spawn error that includes a child session and run id:** the child may have started. Inspect it before you spawn again.
- **`PAIRING_REQUIRED` / `scope-upgrade` on a spawn:** a client outside the Gateway made the call. Remote callers, browsers, nodes, and clients with an explicit device identity need device approval for the wider scope. `sessions_spawn` calls inside the Gateway do not.

## Stopping

Stopping a parent also stops its hidden sub-agents and [Swarm](/tools/swarm)
collectors, including queued ones. It does not stop visible child chats
(`visible: true`). Stop those in their own chat.

| Action                                   | Scope                                                                                                           |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Stop on a run, `chat.abort` with `runId` | That run and its hidden children. Cancelling a queued follow-up by `runId` removes only that follow-up.         |
| `sessions.abort` with `runId`            | That run. For a recovered run, children are cancelled only if the active parent accepts Stop.                   |
| `chat.abort` without `runId`             | The runs it stops and their children, including an invited participant's runs.                                  |
| `/stop` in the requester chat            | All work in the session, its queues, and all its hidden sub-agents, including helpers started by earlier turns. |
| Session-wide `sessions.abort`            | Same sub-agent scope as `/stop`. Queued follow-ups still run next unless you pass `clearQueued: true`.          |

After a Stop:

- Children keep the text they already produced, but do not report back. The parent sees which ones were cancelled on its next turn.
- Results from sub-agents that had already finished, but were not yet added to the chat, are not added. The agent usually learns how many there were on its next turn. If the parent was waiting with `sessions_yield`, the number can be too low or missing. Open a sub-agent's chat to read its result.
- Finished sub-agents whose results were not added, and that would normally be deleted after reporting back, are kept for `agents.defaults.subagents.archiveAfterMinutes` after the Stop, or until you delete the parent chat. A `cleanup: "delete"` sub-agent that finished while its parent was waiting with `sessions_yield` may already have been deleted before the Stop.
- A tool call without a result may or may not have taken effect. Check before repeating it.
- The child's commands are stopped, including `background: true` services.

`/stop` reports how many children were stopped and how many failed. If some
could not be cancelled, list them with `subagents` and retry. A response with
`found: true` and `killed: false` means OpenClaw left the child alone because it
could not confirm that the child belongs to this session.

Deleting, archiving, or resetting a chat also drops results that are still
waiting to be added. If one is being saved at that moment, the action waits for
that save before it finishes.

Children keep running when their parent finishes, yields, or times out.

## Limitations

- Sub-agents share the Gateway's resources. No single setting caps the total across all sessions.
- `sessions_spawn` returns `{ status: "accepted", runId, childSessionKey }` without waiting for the task. Cloud-worker spawns can wait for provisioning first.
- Sub-agents load only `AGENTS.md`, not `SOUL.md`, `IDENTITY.md`, `USER.md`, `MEMORY.md`, or `BOOTSTRAP.md`. Put notes they need in the `## Tools` section of `AGENTS.md`. Codex-native subagents can also inherit the parent thread's shared persona, skills, and memory guidance, but not a personal `users/<profile-id>/USER.md`.
