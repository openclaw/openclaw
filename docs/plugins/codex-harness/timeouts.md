---
summary: "Dynamic tool timeout order, turn execution budgets, and local settlement"
read_when:
  - You need the dynamic tool timeout order
  - You are changing the turn execution budget
  - You are debugging a turn that never settles
title: "Codex timeouts and turn settlement"
sidebarTitle: "Timeouts"
---

The timeout budgets around a Codex turn, and how OpenClaw settles a completed turn. Part of the [Codex harness](/plugins/codex-harness) guide.

## Timeouts

Client startup and app-server control-request budgets measure elapsed time, so
system-clock adjustments do not shorten or extend them.

Shared app-server startup has its own budget of ten times
`appServer.requestTimeoutMs` (ten minutes by default). A shared discovery or
control scope starts its request budget once the client is ready. A caller
that cancels or exhausts a separate acquisition deadline stops waiting without
closing the initializing client. Later calls can join that startup, including
after all earlier waiters have left. The five-minute idle grace starts after the client is ready.
Isolated clients remain owned by their caller's deadline, and Gateway shutdown
still cancels shared startup.

OpenClaw-owned dynamic tool calls are bounded independently from
`appServer.requestTimeoutMs`. Ordinary Codex `item/tool/call` requests use the
first available timeout in this order (a tool whose schema allows no extra
properties and does not declare the timeout argument does not receive it):

- A positive per-call `timeoutMs` argument. For `browser`, that value is the
  browser's own navigation or action wait, so the watchdog adds 30000 ms for the
  browser to return its result.
- A positive integer per-call `timeoutSeconds` argument, plus 30000 ms for setup
  and completion.
- For `image_generate`, `agents.defaults.mediaModels.image.timeoutMs`.
- For `image_generate` without a configured timeout, the 120 second
  image-generation default.
- For the media-understanding `view_image` tool, the selected image-capable `tools.media.models[]` entry's `timeoutSeconds`
  converted to milliseconds, or the 60 second media default. For image
  understanding, this applies to the request itself and is not reduced by
  earlier preparation work.
- For the `message` tool, a fixed 600 second outer budget that covers Gateway delivery and bounded same-key reconciliation.
- The 90 second dynamic-tool default.

This watchdog is the outer dynamic `item/tool/call` budget. Provider-specific
request timeouts run inside that call and keep their own timeout semantics.
Ordinary dynamic tool budgets are capped at 600000 ms. `agents_wait` adds 30000 ms
of outer completion grace. Human-interaction tools use the validated question
wait plus 30000 ms: `ask_user` and `secrets` credential requests honor their question
timeout, while delegated `openclaw` calls use the fixed 930000 ms default. That
budget covers the ten-minute approval window plus staging and application;
model-authored arguments cannot override it. The app-server request watchdog
leaves another 30000 ms beyond the applicable tool budget for the result to reach
Codex.

For `github_publish`, the tool's deadline takes precedence over the ordinary
timeout order and cap. It allows 180 seconds for `upload_evidence` and 600
seconds for other actions. With 30 seconds of completion grace, the dynamic
tool watchdog allows 210 seconds for uploads and 630 seconds for other
actions. Stop and turn deadlines still apply.

Crabbox creation, shutdown and remote commands use their existing operation
budgets instead of the ordinary 90 second watchdog. Creation allows its initial
status read plus the 20 minute creation request. Shutdown allows ten minutes;
remote commands allow their preparation and command budgets. The watchdog adds
30 seconds for completion. Stop and authority cancellation still apply.

Foreground `node_exec` uses the exec tool's resolved command and node transport
budget instead of the ordinary 90 second default or 600 second cap. An omitted
`timeoutSeconds` inherits the exec tool's runtime, per-agent, or global default
(1800 seconds when unconfigured). A positive override controls the command
budget. Before node selection, the watchdog reserves time for a possible
[Mac companion approval](/platforms/mac/xpc). Only nodes that report app
execution use that extra time for the invocation.
Per-call `timeoutSeconds: 0` disables the command timer while preserving
the node transport's bounded wait based on the exec default. The dynamic-tool
watchdog adds 30000 ms for setup and completion; the app-server watchdog receives
that same resolved budget and adds another 30000 ms for response delivery.
Stop, turn deadlines, lifecycle cancellation, and expired approval authority
still end the affected work.

`autoreview` follows the admitted initiating run's execution lifetime for its
whole preparation, planned passes, and report completion. Its per-pass timeout
arguments do not become a whole-call cap. The original parent deadline keeps
running, including when a pending tool request is replayed; a tool call cannot
restart it. An unlimited parent adds no execution or response watchdog, while
Stop and authority revocation still cancel the operation. Canonical helper
settings are unchanged; a pass without a helper timeout uses `openclaw agent exec`'s
default deadline (`agents.defaults.timeoutSeconds`). Reviews in `/btw` remain within
that side question's ten-minute deadline.

On timeout, OpenClaw aborts the tool signal where supported and returns a failed
dynamic-tool response to Codex so the turn can continue instead of leaving the
session in `processing`. These wait budgets never preserve approval authority
after the requesting run or tool closes.

### Session catalog reads

After a session catalog read times out, a later poll can share its pending native
request on the same open connection when the catalog source and query still
match. The earlier caller stays failed; the new caller keeps its own request
budget and current authorization checks. Cached stale pages remain available
while a refresh is pending. A reply with no current waiter is discarded.

After two consecutive local catalog source failures, new page attempts use
bounded backoff before retrying. The delay starts at five seconds and doubles
to at most sixty seconds; successful recovery or a configuration reload clears
it. Existing pending page reads keep their result-sharing lifetime, and cached
stale pages remain available. Backoff does not cancel native work or change the
individual request budget.

Connection closure fails current waiters, and a later independent poll can
reconnect normally. Neither a local timeout nor a lost connection proves that
native work stopped. These budgets apply to individual native reads; a catalog
operation can read several pages and perform additional processing.

### Turn execution and settlement

Native Codex owns provider-stream liveness, network recovery, and native turn
completion. For ordinary turns, OpenClaw waits for `turn/completed` with the
exact thread and turn identity, or an authoritative failure or cancellation.
Silence, completed tool output, and a completed-looking assistant message do
not prove that the turn has finished. Partial output remains available on
failure, but OpenClaw does not upgrade a timeout or lost client into success.

When Stop cannot confirm interruption, the debug log records whether the last
interrupt request was not sent, rejected, acknowledged, or unconfirmed. It
distinguishes a failed request from a missing terminal notification and a closed
client. An acknowledgment alone does not prove that the turn finished. Check
the original work before repeating a tool with side effects.

The existing `agents.defaults.timeoutSeconds` setting supplies one elapsed
execution budget per attempt, defaulting to 48 hours. Progress does not reset
that budget, including during long tool execution. Set it to `0`, or use a
per-run timeout of `0`, for unlimited execution. Native connection recovery
can keep retrying, so a provider-stream timeout is not a whole-turn deadline.
An unlimited native wait ends only on a native terminal outcome, an
authoritative failure, or explicit Stop. Startup, app-server control requests,
approvals, dynamic tools, and cancellation retain their independent deadlines.
`/btw` side questions retain their separate ten-minute completion budget.

When native ownership ends, OpenClaw gives the run its normal six-minute semantic
stall window to finish instead of counting the native wait as inactivity. A run
that remains stuck is still stopped. Explicit execution deadlines and the separate
local-settlement budget below remain in effect.

On receipt of the exact native terminal event, OpenClaw starts an absolute
two-minute local-settlement budget before asynchronous transcript and media
projection. Later notifications do not reset it. Presentation callbacks start
in order and join at settlement without blocking native notification processing.
If the native turn completed successfully with a complete final answer, expiry
preserves that answer as a degraded success. OpenClaw retires unfinished
projection and stale writes, then persists the answer through the existing
transcript owner, preserving write ordering and hooks.
Recovered replies retain native network-result provenance even when the
corresponding tool projection did not settle or a message-write hook replaces
the message.

The `turn.settlement_warning` trajectory event records the pending presentation
callback, transcript/checkpoint write, or media projection stage, together with
the elapsed time and budget. Newly persisted recovered replies also carry the
settlement warning. Final persistence retains its best-effort policy and the
existing five-second drain grace; if the writer remains unavailable, OpenClaw
records `turn.settlement_persistence_unavailable` and delivers the completed
text without leaving a stale write behind. Expiry without a native completed answer remains a timeout.
After separately bounded abort cleanup, queued projection gets a five-second
drain grace. These local bounds also apply to unlimited runs.

Stop and execution-budget expiry interrupt the affected native attempt and
bound cleanup before releasing its lane. A quiet turn or a local settlement
failure does not establish that a shared app-server client is dead; unrelated
thread leases on a healthy client remain isolated. Generic stale-run recovery
also respects the exact active native owner, without exempting expired
OpenClaw requests, tools, cancellation, terminal cleanup, or ownerless state.

Replay-safe stdio app-server failures may be retried once on a fresh attempt.
Assistant, tool, active-item, or side-effect evidence can make replay unsafe;
OpenClaw then reports the failure rather than automatically rerunning the work.
Verify current state before retrying an unsafe failed turn.

The former `appServer.turnCompletionIdleTimeoutMs`,
`appServer.turnAssistantCompletionIdleTimeoutMs`, and
`appServer.postToolRawAssistantCompletionIdleTimeoutMs` settings are retired.
Run `openclaw doctor --fix` to remove them. Doctor preserves unrelated settings
and does not translate idle windows into an elapsed run budget.
