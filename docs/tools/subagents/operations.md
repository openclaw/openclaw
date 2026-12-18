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

Each spawning session has its own in-process queue for ordinary sub-agents. The setting
`agents.defaults.subagents.maxConcurrent` limits concurrent child runs for that
session (default `8`). Independent sessions have independent budgets, so one
busy session does not consume another session's sub-agent slots. A nested
orchestrator's children use that orchestrator's budget, not its parent's.

The budget belongs to the child's immediate spawning/controller session.
Changing where a child's completion is delivered does not move its execution
to another session's budget. Accepted runs above the execution limit queue until
a slot is available.

[Swarm](/tools/swarm) collector children (`collect: true`) instead use a dedicated
`subagent:swarm:<schedulerGroupKey>` lane. Its cap is the group's resolved
`tools.swarm.maxConcurrent` (default `32`), independent of the parent's ordinary
`subagent:<immediate session>` lane. An ordinary spawn from the same parent can
start while its Swarm lane is full. Ordinary children spawned by a collector use
that collector's own session lane. Each running collector costs one model stream
and one Code Mode worker isolate; tune the Swarm cap for the Gateway's resources.

`maxChildrenPerAgent` is a separate admission limit on active children per
session (default `5`); increasing execution concurrency does not raise that
limit. Collector admission instead uses Swarm's `maxChildrenPerGroup` (default
`50`) and `maxTotalPerGroup` (default `200`); raising execution concurrency does
not raise either group limit. [Codex-native subagents](/plugins/codex-harness) use Codex's own scheduler
and limits independently of these OpenClaw queues.

When a session reaches its active subagent limit, web chat shows the count on
the launch row and tells you to wait for a subagent to finish before retrying.

Suspended completion deliveries do not block new work. Native subagents, ACP
sessions, and visible sessions retain their normal active-run limits and
authorization checks independently of the delivery backlog.

If a completed child's ownership changes while a reply reactivates it, that
continuation ends with a normal error before the model starts. Your message stays
in the child session's history, and the current child owner remains unchanged.
Inspect the session before sending another instruction.

OpenClaw warns when the delivery backlog reaches 25. Within a Gateway process,
unchanged backlog counts do not repeat the warning every sweep. A count change
at or above 25, or a return to that threshold after recovery, produces a new
warning. The backlog size does not discard results or change their retention.

When completion delivery expires while the requester is busy, OpenClaw hands
the result to a later requester wake. If that wake also ends without delivering
it, the delivery is recorded as failed right away instead of staying suspended;
the result and the earlier blocked-delivery notice are kept.

A suspended delivery expires after seven days. The warning records its run and
session identifiers, original delivery error, and suspension time. Expiry ends
automatic delivery; it does not turn a successful child execution into a failure.
A required parent completion that expires also records the visible failure notice
in the requester conversation, so ending delivery is never silent.
For a retained run, `/subagents info <runId>` shows the captured result, discarded
delivery status, and original error, even after the run leaves the recent list.
Inspect that result or available child session history and ask the requester to
continue. Cleanup and retention still apply: `cleanup: "delete"` can remove the
run, and hidden session cleanup can remove its transcript. Expiry does not promise
that deleted results remain recoverable.

## Liveness and recovery

OpenClaw does not treat `endedAt` absence as permanent proof that a
sub-agent is still alive. When the reading process can verify a current
execution owner or an exact queued collector reservation, an unended run keeps
counting regardless of age. Persisted metadata alone does not establish that
ownership in another process. Other unended runs stop counting as active/pending
after the stale-run window
(2 hours, or the configured run timeout plus a short grace period,
whichever is longer). These retained counts govern `/subagents list`,
status summaries, descendant completion gating, and per-session concurrency
checks; they are not proof that an executor is live.

Normal completion uses that execution's wait or lifecycle result, then follows
completion delivery and retry. A collector that yields retains its terminal timing
and reply even if a later turn advances the child session. Retained routing
metadata does not keep the child running.

When a hidden sub-agent's task ends (it finishes, fails, times out or is stopped),
OpenClaw stops the processes it still runs: `yieldMs` commands, `background: true`
services and processes its commands left running. A sub-agent waiting in
`sessions_yield` keeps the commands it waits on. Start the service from the parent
session to keep it after the sub-agent ends.
Visible spawned sessions keep their processes until reset, delete or archive.

Archiving a session also archives its supervised sub-agents and their descendants,
including children in another agent's session store. Independent sessions opened
with `sessions_create` do not cascade, even if they show the archived session as
their parent. Restoring a session restores only that session, not its descendants.

Automatic archiving leaves running or otherwise protected sub-agents alone. The
Gateway periodically revisits them and repairs previously missed cascades in
small batches; this does not depend on the session retention mode. Doctor reports
active sub-agents whose parent cannot be found and does not archive them. Completed
sub-agents of an active parent are not affected by this rule.

A graceful Gateway shutdown writes a resume marker for each running child, then
cancels it through the ordinary abort path. The child's run stays open. At startup
the child receives the standard resume input under its saved requester's current
authority, the resumed run takes over the open run record, and its parent is woken
once when that run ends. If the resume is refused (for example, the requester's
sign-in was not saved) or fails, the run settles once as interrupted and the parent
is woken once. Background commands follow the usual restart rules: an ordinary
background command reports that it was lost, and a durable `background: true` service
can still be polled by id. A sub-agent waiting in `sessions_yield` on a durable service
is not resumed by the restart; the service's exit resumes it once.

Shutdown alone is not a requester cancellation. Shutdown clears a live child's
pending Stop and records the child as killed, unless its run deadline expired before
Stop. In that case it records a timeout. Root requesters with interrupted work of
their own receive the standard resume input.
Recorded spawn ancestry includes visible spawned coordinators and workers: their
running descendants contribute to the original root even after its own turn ends.
An ordinary conversation contacted through `sessions_send` keeps its own restart
recovery; receiving a message does not make it a spawned child.

Startup also repairs pending `Gateway stopped` completions written by older
Gateways as quiet kills. These interrupted runs retain an error notice for the
requester; an explicit Stop or an already delivered outcome is not reopened.

Completion turns retain processing receipts so a transient failure before the
requester consumes the outcome can retry. An intentional Stop or a completed
receipt still prevents replay.

A retained private child can also finish after its parent has already reviewed a
watchdog failure. If the command's automatic continuation saves a successful answer
for that same task, OpenClaw delivers one separate correction to the original
parent. The original failure and its processing receipt stay unchanged. The
correction survives a Gateway restart and uses the requester's current access;
a temporary access-policy outage leaves it pending. Stop, replaced session
identities, revoked access, or a newer assignment prevent the old correction.
OpenClaw follows further automatic command continuations from that original task
until the correction is saved, without choosing an unrelated latest reply.
Saved corrections keep the report's network-source provenance during recovery.

The parent reviews that correction privately. In OpenClaw chat, it may send its
own final reply through an already-permitted message tool. The raw child report
is not published, and missing message permission does not redirect it elsewhere.
Only an exact linked continuation observed within the existing delivery window
can produce a correction; older unlinked failures are not reconstructed.

The parent uses its transcript and the existing sub-agent tools to inspect prior
work, then can send a fresh instruction to a retained child or spawn a replacement.
Check whether files or external actions already changed before repeating work.
New execution uses current authority and the session's current tool policy.

Finished results route to the current requester agent and session key, even if the
recorded session store path changed. Delivery retains live same-source operator
custody when available; missing, revoked, or mixed custody uses the System
write-only baseline instead of refusing the result. A temporary Gateway
access-policy outage still leaves delivery owed for retry. Explicit Stop and
requester deletion still retire the selected completion obligations.

If a requester wake is refused because the child's completion owner changed,
that attempt yields to the current owner. The completion stays owed and the registry
re-evaluates its retained wake. The same requester and wake generation can still
record a result already delivered after child cleanup. A yielded
child's pause notice also settles if a resumed sibling changes the batch's run IDs;
the notice belongs to that child, while the batch still waits for final results.
The registry owns recovery of unconsumed requester-settle results, including markers
for an earlier cohort or retry. Startup clears those restart markers instead of
starting a competing requester turn under the old run's operator authority. Once
the result is committed to the requester transcript, the Gateway owns restarting
that interrupted turn from its saved conversation; the registry does not replay
the completion input.
Completions from different operator invocations use separate settle wakes, each
with its own retained authority. Sandbox setup failures and an unavailable Gateway
leave uncommitted results owed for retry. Results already committed to the
requester transcript are not replayed.

A crash or `SIGKILL` cannot write a shutdown marker. Startup can still resume an
eligible root requester from its persisted run identity in the immediately preceding
Gateway lifetime. A running child is not resumed after a crash. If the worker marked a
saved answer as final for that run before the crash, the Gateway marks the run
complete and delivers the answer to its waiting parent. If reading the child's
transcript fails, the Gateway retries the read once.

Without a confirmed answer, the Gateway closes its local run and wakes the parent
with an interruption notice. The parent's status line shows
`status=interrupted; execution=unknown`. For a collector, `agents_wait` returns
`interrupted`. The parent chat identifies the affected child even when the tool
output is truncated.

The retry does not rerun the child, send a second completion, or deliver partial
output. Recovery preserves the visible transcript it checked. An explicit
`cleanup: "delete"` still applies to the child session. An ordinary steer still
cleans up the previous run's recorded transcript target when the replacement no
longer uses it.
The terminal notice waits for fresh requester authority after startup; it cannot
use the previous Gateway's retired custody.

An external worker can keep running or finish while the Gateway is down.
In the parent chat, check `/subagents info <runId>` and
`/subagents log <runId> 20`. If the result is missing, check the original
worker and any changes it made before repeating the task. A stopped
execution is not a yielded pause, and a replacement does not inherit workspace or
publication ownership. If the root cannot resume, send a new message to continue.
Reversible suspension does not mark or cancel children.
See [Restart recovery](/gateway/restart-recovery).

Registry hydration, resource cleanup, and normal retention remain separate from
execution resumption. Persisted records alone do not prove a live executor, grant
permissions, or launch another model turn. Already-produced outbound messages and
media keep their delivery queue.

When shutdown begins, an active retention sweep finishes its current cleanup
instead of draining the entire expired backlog. Remaining run records stay saved
for cleanup after restart, including partially cleaned collector groups.

Large eligible backlogs yield to other Gateway work between batches of runs.
Each run's ownership is rechecked before acting; completion, cancellation, and
retention decisions keep their normal order and deadlines.

When a detached cleanup attempt logs `subagent cleanup finalize failed`, its
retries use bounded backoff in the current Gateway process. If those retries are
exhausted, the run remains recorded with incomplete cleanup; inspect the warning
to identify the failing operation. Unrelated
sub-agent completions do not restart failed cleanup or reset its retry budget.
Descendant completion still wakes the current requester ancestors waiting on that
work. These cleanup retries are separate from [completion delivery](/tools/subagents/announce).

When required registration has an unknown outcome or retained registry state
forbids deleting the child session, a Gateway-hosted ordinary spawn's error keeps
the child's session and run identifiers. If the first cancellation attempt also
fails, the error reports unconfirmed termination and whether Gateway cleanup was
scheduled. The Gateway makes at most one tracked follow-up cancellation attempt,
rechecking the exact run owner before dispatch. If termination still cannot be
confirmed, it logs a warning and keeps the child's admission slot until the
child controller retires or Gateway shutdown takes over. The child session stays
intact. Provisional cleanup runs once; a failed collector launch keeps its FIFO
slot when its failure cannot be settled, until shutdown.
Cleanup already in progress remains joined. Inspect the retained child and
cleanup error before retrying the spawn.

<Note>
If a sub-agent spawn fails with Gateway `PAIRING_REQUIRED` /
`scope-upgrade`, check the RPC caller before editing pairing state.
Internal `sessions_spawn` coordination dispatches in process when the
caller is already running inside the gateway request context, so it does
not open a loopback WebSocket or depend on the CLI's paired-device scope
baseline. Callers outside the gateway process still use the WebSocket
fallback as `client.id: "gateway-client"` with `client.mode: "backend"`
over direct loopback shared-token/password auth. Remote callers, explicit
`deviceIdentity`, explicit device-token paths, and browser/node clients
still need normal device approval for scope upgrades.
</Note>

## Stopping

Stopping a parent cancels its hidden sub-agents and [Swarm](/tools/swarm) collectors
within the selected scope. The cascade stops at an interactive child chat
(`visible: true`). That chat keeps working, including its own hidden helpers,
and you can still message it. Its result does not restart the stopped parent
turn. To stop the child chat, use Stop in that chat.

Successful cancellation keeps selected queued collectors from
starting while running children stop. Exact-run cancellation does not cancel
unrelated turns or clear unrelated session-wide queues. A stopped child keeps the
text it had streamed in its own session history, like any stopped reply (see
[Stop semantics](/concepts/session-controller#stop-semantics)).

A tool call left without a result by the stop is answered with a result that says
who stopped the run (the requester session for `subagents` cancel, or the user for
Stop), that the commands it was still waiting on were ended, and that the agent
should not resume the stopped work unless a newer message asks for it. The child
reads this on its next turn, for example after a follow-up from its requester.
Whether the call took effect is still reported as unknown. A Gateway restart or
crash keeps the generic interrupted-call result.

The caller's authority to stop is checked once, while the Stop selects its runs.
A caller who loses control before then is refused and nothing stops. After that
the Stop finishes, even if the caller loses control or the Stop itself ends the
parent turn that started it. The revocation applies to the caller's next request.
Cancelling a queued follow-up by its `runId` removes only that follow-up; the
active run and other queued follow-ups in the same session continue.

Once Stop records its kill claim, a session reset, rotation, or removal does not cancel that
Stop or require a retry. Stop finishes the claimed original run and joins its
captured execution. It does not stop a successor run or update the replacement
session's status or abort marker. A new Stop selects its own current target.

Every new registration records its selected owning agent as `childAgentId`,
including agent-qualified child keys, and the original child session identity.
If a visible spawn's creation receipt omits that identity, the spawn reports an
error with the child and run identifiers instead of accepting an undeliverable
child. Inspect that retained child before retrying; do not spawn a replacement.

After a completed task, an ordinary human turn in the same retained child starts
a new task using the child identity admitted for that execution, including after
an administrator resets the session. Input acknowledgement alone does not replace the task owner.
Previous tasks retain their original identity; paused and interrupted task
continuations keep their existing task custody.

Historical records with a valid agent-qualified key retain that recorded
ownership without migration. An explicit
owner must agree with the key's namespace. Current defaults and the requester's
agent never supply missing child ownership.

Child-session mutation requires both recorded ownership and the original child
session incarnation. An explicitly selected run whose owner is unresolved or whose
recorded incarnation conflicts with the current session
returns `found: true`, `killed: false`, and an explanation without touching child
work. Bulk cancellation reports unresolved members and continues independently
authorized siblings. Inspect the retained run and original execution evidence;
do not bind it to whichever session currently occupies the same key. Unresolved
child-session cleanup obligations are not guessed after ordinary cleanup deadlines.
Child authority has three states: verified, legacy-unverified, or mismatch.
Legacy-unverified records have resolvable child and requester owners but lack the
original session identity or lifecycle revision. They can settle, deliver,
finish cleanup bookkeeping, resume, and stop under the authorized requester.
Legacy Stop cancels the exact task and its registered execution, when available;
it does not guess which current session or successor to interrupt.
OpenClaw suppresses child-session mutations, including
deletion, reset, and transcript cleanup. Missing historical identity is never
backfilled. A conflicting recorded identity remains a mismatch, not a legacy exception.

Registry child lookups use recorded ownership when agents share a raw key.
Terminal events and session timing updates use that same child owner.
Raw-key lookups require an explicit owner. Unknown records remain inspectable by
run ID but cannot supersede an owned run or authorize child operations.

Explicitly owned raw-key children still deliver completion and wake their
requesters. Their recorded agent also scopes browser cleanup, so successful
cleanup completes the same bookkeeping as an agent-qualified child key.

Stop also retires pending completion continuations for the selected work, even
when a child has already finished. Cancelling a completion turn retires its
matching child batch, so automatic delivery retries cannot start it again under
a new run ID. Captured child results and their execution outcomes remain intact;
you can inspect them or send a new instruction afterward.

A parent Stop also drains ordinary commands retained by its selected native
children, even after their model execution has completed. Completed child results
remain completed; command cleanup does not add canceled model runs to the result.
Commands deliberately started with `background: true` remain independent.
If a child used `sessions_yield` to wait for a command, Stop cancels that wait.
Even if the service keeps running, its exit cannot restart the stopped task.
You can still send a new instruction to the child.
A live command continuation retains the original request's child ownership when
it runs in another session. Stop selects only that request's bound native children,
leaving newer human work and replacement child generations alone.
A fresh session Stop can still select those children after the continuation has
completed and its notification has been consumed. It uses the current original
session's authority and generation; a historical exact-run Stop does not regain
authority after that request's active, process, and event ownership has ended.

For Gateway callers, `chat.abort` with a `runId` uses this exact-parent scope.
`sessions.abort` with a `runId` also targets that run. When it resolves a recovered
native run without a chat controller, it cancels children only if the captured
active parent accepts Stop; a declined or no-active-run result, including an
already-finalizing parent, leaves those children alone.

Sending `/stop` in the requester chat has broader scope: it aborts requester
session work, clears its queues, and cancels its hidden sub-agents. Session-wide
`sessions.abort` has the same sub-agent scope. A `chat.abort` without a
`runId` cancels the children of the runs it stops, including an invited
participant's own runs. Hidden helpers that an earlier, finished turn started keep
running; `sessions.abort` and `/stop` stop those too. Key-only `sessions.abort`
keeps queued follow-ups, which run next, unless the caller passes
`clearQueued: true`. These operations retain their normal authorization checks.

A typed `/stop` sent through `chat.send` stops the work of the chat as it is
when the Gateway receives it. It does not compare the sender's leaf or session id.
Work that starts after the Stop, including a replacement conversation and its
children, is not cancelled and needs its own Stop request.
The cancellation result waits for pending child-session metadata writes before
checking that the original session still owns the outcome.

Stopped children never deliver their own completion, so an explicit Stop that
cancels running children (`/stop`, a session-wide `sessions.abort`, or an
exact-run `chat.abort` / `sessions.abort`) queues one system notice for the
parent session. The notice names the canceled sub-agents and the kind of Stop
that ended them. It does not start a turn; the parent reads it on its next turn,
so the agent knows those sub-agents will not report back and can inspect their
sessions before continuing.

Incomplete cancellation is reported as an error, not a clean success. `/stop`
reports actual stopped and failed child counts. A committed child cancellation
remains in the stopped count if later cleanup fails or the parent is replaced.
The cleanup error remains visible; a replacement run requires its own Stop
request. Inspect the remaining native subagent runs with `subagents` and retry
their cancellation; request acknowledgment does not mean all runtime cleanup is
instantaneous.

Accepted children remain independent after ordinary parent completion, yield, or
timeout. Those events do not automatically cancel them.

## Limitations

- Direct announce attempts are best-effort. Stored task records and results survive, but a completion turn is not replayed after restart. Only a child running at a graceful restart resumes its own execution.
- Sub-agents still share the same Gateway process resources; concurrency caps apply per spawning session or Swarm group, not to total Gateway concurrency.
- `sessions_spawn` returns `{ status: "accepted", runId, childSessionKey }` when startup is accepted, without waiting for the child task to finish. Cloud-worker spawns can wait for provisioning before returning this receipt.
- OpenClaw sub-agent context only injects `AGENTS.md` (no `SOUL.md`, `IDENTITY.md`, `USER.md`, `MEMORY.md`, or `BOOTSTRAP.md`). Its `## Tools` section carries environment-specific notes. Codex-native subagents can inherit the parent thread's developer instructions, which include shared persona, skills, and memory guidance; a selected personal `users/<profile-id>/USER.md` overlay stays parent-only and is not inherited.
- Recursive spawning is enabled through depth `5` by default. Set `maxSpawnDepth` from `1` through `5` to lower the boundary.
- `maxChildrenPerAgent` caps active children per session (default `5`, range `1-100`).

Subagent lifecycle warnings retain the error name, message, code, and full stack
in file logs; console output includes the first six stack lines. Direct announce
and requester-settle retry warnings
also include the requester and delivery idempotency key so retries can be traced
without logging message content.
