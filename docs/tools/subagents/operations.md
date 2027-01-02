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

Limits apply to each spawning session, not to the whole Gateway. Runs above
`maxConcurrent` wait for a free slot.

| Key                                             | Default | Limit                                                                             |
| ----------------------------------------------- | ------- | --------------------------------------------------------------------------------- |
| `agents.defaults.subagents.maxConcurrent`       | `8`     | Concurrent ordinary child runs per spawning session.                              |
| `agents.defaults.subagents.maxChildrenPerAgent` | `5`     | Active children per session (range `1-100`). Separate from execution concurrency. |
| `agents.defaults.subagents.maxSpawnDepth`       | `5`     | Recursive spawn depth (range `1-5`).                                              |
| `tools.swarm.maxConcurrent`                     | `32`    | Concurrent [Swarm](/tools/swarm) collectors per group.                            |
| `tools.swarm.maxChildrenPerGroup`               | `50`    | Live collector children per group.                                                |
| `tools.swarm.maxTotalPerGroup`                  | `200`   | Lifetime collector spawns per group.                                              |

Swarm collectors and ordinary children do not use each other's slots.
[Codex-native subagents](/plugins/codex-harness) use Codex's own limits.

### Delivery backlog

If the model runtime changes during initial preparation of a native child,
OpenClaw can make up to three preparation attempts. These attempts keep the
original timeout and respect Stop. They do not repeat a turn that has started.

If the parent's turn can't start, OpenClaw keeps the saved result and tries again,
waiting up to a minute between attempts. It also continues after a Gateway
restart. New work is not blocked. If the turn starts but ends without an answer,
the chat is told that the helper has finished and that you can ask for its
result, unless the result was only meant for the parent.

Use `/subagents info <runId>` to check the result and any error.
`Completion handling: settled` means OpenClaw finished handling the child’s
result. It doesn't tell you whether a reply reached the chat. `cleanup: "delete"`
and session cleanup can remove the run or its transcript.

## Liveness and recovery

In the original chat, open **Panels** → **Subagents** and select the helper.
OpenClaw checks the selected run before offering an action. For a local native
helper, you may see:

- **Resume** continues in the same conversation from the recorded pause. It does
  not send the original task again or grant any missing approval.
- **Retry** is available once if the model runtime changed repeatedly before a
  continuation started. It can also start a retained quiet task if the runtime
  changed before the first model request and the original input is still unread.
  A timeout alone never enables Retry.
- **Parent takeover** returns the helper's saved progress to the parent as
  unfinished work without running the helper again.

**Resume** and **Retry** use the original model and runtime. If that model fails,
OpenClaw doesn’t send the recovered task to a fallback model.

If no action is available, inspect the transcript before deciding what to do
next. A stopped run, an older run without a verified checkpoint, or a run whose
access, model, or execution location changed can’t be restarted from this panel.
If a reply is lost, use **Check again** to check earlier requests without
repeating them. You can do this even after the helper pauses again or finishes.
If the helper is still finishing a failed run, **Check again** checks whether
**Retry** is available. It doesn’t start the helper.

A run that never reports an end stops counting as active after 2 hours, or after
its run timeout plus a short grace period if that is longer.

When a hidden sub-agent ends, OpenClaw stops the processes it started, including
`background: true` services. To keep a service running, start it from the parent
session. Visible sessions keep their processes until reset, delete, or archive.

Archiving a session also archives its hidden sub-agents. Visible child sessions
stay active, including those in other sidebar groups. Choose **Archive all** to
include nested sessions. Restoring a session restores only that session and the
[side chats](/web/control-ui/chat#side-chat) archived with it.

### Gateway restart

After a graceful restart, a crash, or `SIGKILL`, a running sub-agent can resume
and report back to its parent. If it cannot resume, the parent gets the saved
result or a notice that the run was interrupted. The chat of an interrupted local
sub-agent is saved, so a message to it continues the work. ACP runs are not
resumed.

An interruption notice shows `status=interrupted`. For a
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
