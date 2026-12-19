---
summary: "How plugin hooks register and execute, plus the complete typed hook catalog"
read_when:
  - You are wiring a typed handler and need the ordering, timeout, and failure rules
  - You want to know which typed hook exists for a surface
  - You are registering a skill lifecycle or pairing observer
title: "Hook reference"
sidebarTitle: "Hook reference"
---

Registration rules, execution contracts, per-handler budgets, and the
complete typed hook catalog. Part of the [Plugin hooks](/plugins/hooks) guide.

## Registration and execution

Keep `register(api)` synchronous and register handlers there. The handlers
themselves may be asynchronous except for the two synchronous persistence hooks.

Handlers default to priority `0`; higher priorities run first, with registration
order breaking ties. Positive infinity still runs before finite priorities and
negative infinity after them. Registration warns on `NaN` and uses priority
`0` instead. Execution depends on the hook kind:

| Kind             | Execution contract                                                                                                                                  |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Modify           | Sequential; results merge according to the hook's contract below. Returning a rewrite does not generally change the event passed to later handlers. |
| Claim            | Sequential; the first `{ handled: true }` wins and skips remaining handlers.                                                                        |
| Gate             | Sequential; a block stops remaining handlers.                                                                                                       |
| Observe          | Handlers run concurrently; return values are ignored. The emitter may await completion or dispatch fire-and-forget.                                 |
| Sync modify/gate | Synchronous, in priority order; each handler sees the latest message. Promises are ignored with a warning.                                          |
| Evaluate         | Skill evaluators run concurrently and produce separate attributed outcomes.                                                                         |

Priority does not serialize observation side effects. Fire-and-forget events
can overlap later events, and callbacks are not a durable event queue. Return
modifications explicitly instead of relying on in-place mutation.

`api.on(name, handler, opts?)` accepts:

| Option                  | Effect                                                                                                                                                                                                                                                |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `matcher`               | Non-empty list of standard OpenClaw tool ids handled by `before_tool_call` or `after_tool_call`, such as `exec`, `apply_patch`, or `spawn_agent`. Omit to match all tools. Empty lists, wildcards, blanks, and provider-specific aliases are invalid. |
| `priority`              | Ordering; higher runs first.                                                                                                                                                                                                                          |
| `registrationId`        | Stable identity for one registration inside a plugin. Skill evaluators use it as `evaluatorId`; otherwise the plugin id is used.                                                                                                                      |
| `timeoutMs`             | Per-handler asynchronous await budget. Expiry applies the hook's failure policy below; it does not cancel the handler or its side effects. Omit to use the runner's default, if any.                                                                  |
| `failurePolicy`         | Per-handler `"fail-open"` or `"fail-closed"` override. Overridden by operator config; see [Failure policy](#failure-policy) below.                                                                                                                    |
| `eligibleTriggers`      | For `before_agent_reply` only, limits host dispatch to one or more of `cron`, `heartbeat`, or `user`.                                                                                                                                                 |
| `eligibleDispatchKinds` | For `reply_dispatch` only, limits host dispatch to `agent`, `acp`, or both. Omit to handle all dispatch kinds.                                                                                                                                        |
| `requiresToolAuthority` | For `before_prompt_build` only, runs the handler after the host finalizes the current turn's tool surface and supplies ephemeral `ctx.toolAuthority`. Use this for context retrieval that must follow tool policy.                                    |

Trigger eligibility is enforced by the host before it invokes the handler. A
hook registered with `eligibleTriggers: ["heartbeat", "cron"]` is therefore
inactive for user turns, including a recovered user turn. Omitted, empty,
malformed, or partly unknown lists remain unrestricted, so the hook runs for
those turns. Other hook kinds do not accept this option.

Operators can set hook budgets without patching plugin code:

```json
{
  "plugins": {
    "entries": {
      "my-plugin": {
        "hooks": {
          "timeoutMs": 30000,
          "timeouts": {
            "before_prompt_build": 90000,
            "agent_end": 60000
          }
        }
      }
    }
  }
}
```

`hooks.timeouts.<hookName>` overrides `hooks.timeoutMs`, which overrides the
plugin-authored `api.on(..., { timeoutMs })` value. The two operator config
fields accept positive integers up to 600000 ms. Prefer per-hook overrides for
known-slow hooks so one plugin does not get a longer budget everywhere.

## Failure policy

Each registration runs under a failure policy that decides what happens when a
handler throws or exceeds its timeout.

| Policy        | Effect                                                                                        |
| ------------- | --------------------------------------------------------------------------------------------- |
| `fail-open`   | Log the failure and continue. The guarded operation proceeds without that handler's decision. |
| `fail-closed` | Abort the guarded operation instead of proceeding without the handler's decision.             |

Fail-open is the default for every hook except the Gate hooks listed above. That
is the right default for optional enrichment: one wedged plugin must not stall
unrelated delivery or finalization.

It is the wrong default for a policy guard. An outbound guard registered on
`message_sending` or `reply_payload_sending` that times out under fail-open lets
the message leave the Gateway without the guard's verdict. Set the policy per
hook when the operation must be denied on guard failure:

```json
{
  "plugins": {
    "entries": {
      "my-guard": {
        "hooks": {
          "failurePolicies": {
            "message_sending": "fail-closed",
            "reply_payload_sending": "fail-closed"
          }
        }
      }
    }
  }
}
```

Precedence, highest first:

1. `plugins.entries.<id>.hooks.failurePolicies.<hookName>`
2. `plugins.entries.<id>.hooks.failurePolicy`
3. `api.on(name, handler, { failurePolicy })`
4. The Gateway's per-hook default (`fail-closed` for `before_agent_run`,
   `before_install`, and `before_tool_call`)
5. `fail-open`

<Warning>
Operator config outranks the Gateway's Gate defaults. A plugin-level
`hooks.failurePolicy: "fail-open"` also turns fail-open on for that plugin's
`before_tool_call`, `before_install`, and `before_agent_run` handlers, so a
blanket setting meant for outbound hooks can silently weaken tool gating. To
relax only outbound hooks, set them by name under `hooks.failurePolicies`
instead.
</Warning>

A fail-closed timeout cannot cancel the handler; it only denies the operation
while that handler's work may still continue. A fail-closed outbound denial
suppresses only the affected payload, not the rest of the batch. It is recorded
as a suppressed delivery rather than a failed send, with
`hookEffect.cancelReason: "plugin_hook_failed_closed"` and the hook name and
plugin id in its metadata where the delivery lane keeps hook effects; the Gateway
log also names the plugin that failed closed. The plugin's own error handling
remains the first line of defense.

A timed-out handler promise continues running because hook callbacks do not
receive a timeout-owned cancellation signal. `before_tool_call` may receive the
owning tool call's `ctx.abortSignal`, but hook timeout expiry does not abort it.
The hook dispatch can release its Gateway admission while that plugin work is
still in progress. Plugins that own long-running work must provide their own
cancellation and shutdown lifecycle.

Prompt-building handlers can use `ctx.hookInvocation.assertActive()` to reject
side effects after their result becomes ineligible. See
[Handler lifetime](/plugins/hooks/prompt-and-session#handler-lifetime).

The standard runner applies these defaults **per handler**:

| Hooks                                                                                                          | Default timeout                     | On thrown error or timeout                                       |
| -------------------------------------------------------------------------------------------------------------- | ----------------------------------- | ---------------------------------------------------------------- |
| `before_agent_run`, `before_tool_call`, `before_install`                                                       | 15 seconds                          | Block the run, tool call, or install                             |
| `before_model_request`                                                                                         | 10 seconds                          | Fail the model request; the original payload is not sent         |
| `before_channel_ingress`                                                                                       | 15 seconds                          | Refuse durable intake without logging policy exception contents  |
| `before_agent_finalize`, `before_prompt_build`, `message_sending`, `reply_payload_sending`, `resolve_exec_env` | 15 seconds                          | Log and skip the failed handler; retain other successful results |
| `agent_end`, `before_compaction`, `after_compaction`, `skill_changed`                                          | 30 seconds                          | Log and continue                                                 |
| `channel_pairing_requested`                                                                                    | 2 seconds                           | Log and continue                                                 |
| `gateway_stop`                                                                                                 | 5 seconds                           | Log and continue shutdown                                        |
| Other asynchronous hooks, including claim hooks                                                                | No runner timeout unless configured | Log and continue                                                 |
| `tool_result_persist`, `before_message_write`                                                                  | No asynchronous timeout             | Synchronous errors are logged; failed results are ignored        |

An emitter can impose a tighter overall lifecycle budget, such as the
shutdown `session_end` drain below. A timeout only bounds an asynchronous
await; it cannot interrupt synchronous JavaScript. For a policy requirement,
use a gate that blocks the operation on error rather than assuming an observation or delivery hook
will reject the operation on failure.

For claim hooks, continuing means trying the next handler. The caller decides
what happens if nobody claims; a failed `inbound_claim` for a bound
conversation can produce a binding notice instead of an ordinary agent reply.
ACP `reply_dispatch` errors and timeouts instead terminate dispatch, because the
handler may already have started work. They never authorize another runtime to
replay the task. Explicit declines and pre-invocation reload refusals can continue.

Channel plugins that use `createReplyDispatcher` can likewise declare a larger
positive per-stage budget with `beforeDeliverOptions: { timeoutMs }`, or when
appending work with `dispatcher.appendBeforeDeliver(handler, { timeoutMs })`.
Without an owner-declared budget, those callbacks use the same 15-second
default so a hung callback cannot retain the serialized delivery lane.

## Hook catalog

Hooks are grouped by the surface they extend. Kinds refer to the execution
contracts above; a modifying hook is not an observation hook.

**Agent turn**

| Hook                            | Kind    | Purpose                                                                                                                         |
| ------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `before_model_resolve`          | Modify  | Override provider, model, or the run's fallback chain before session messages load                                              |
| `agent_turn_prepare`            | Modify  | Inspect drained plugin turn injections and add context before prompt hooks                                                      |
| `before_prompt_build`           | Modify  | Add prompt context, narrow the current turn's submitted tools, or perform authorized post-policy enrichment                     |
| `before_agent_run`              | Gate    | Inspect prompt and session messages before model submission; node turns gate Gateway input before worker-local context assembly |
| `before_model_request`          | Modify  | Rewrite or withhold the final provider request body, or the prompt text handed to a CLI runtime                                 |
| `before_agent_reply`            | Claim   | Short-circuit the model turn with a synthetic reply or silence                                                                  |
| `before_agent_finalize`         | Modify  | Inspect the natural final answer and request one more model pass                                                                |
| `agent_end`                     | Observe | Observe final messages, success state, and run duration                                                                         |
| `heartbeat_prompt_contribution` | Modify  | Add context for receipt-owned proactive automation jobs; retains its historical public name                                     |

For long-running `before_agent_reply` handlers, the runner can supply optional
`ctx.reportProgress(detail?)` when it binds progress to the active run. Call it
only after a completed unit of work, such as processing a batch or finishing a
phase. An accepted report renews the active watchdog and any rolling lane
inactivity budget. It does not extend a fixed execution deadline or the hook's
configured timeout. Never report from a timer or an empty loop: that would keep a
stalled handler alive.

The callback belongs to one handler invocation. Calls after that handler returns,
fails, or times out, or after the run stops, do not renew the watchdog. Use optional
chaining, such as `ctx.reportProgress?.("indexed_batch")`, because the callback is
not always available. It does not cancel work when a run stops; handlers still own
their cancellation and shutdown lifecycle.

`before_model_request` can also screen injected instructions or leaked credentials before
they reach the provider; see
[Screening the final model request](/gateway/security/prompt-injection#screening-the-final-model-request).

**Conversation observation**

| Hook                                      | Kind    | Purpose                                                                                                            |
| ----------------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------ |
| `model_call_started` / `model_call_ended` | Observe | Sanitized provider/model call metadata: timing, outcome, bounded request-id hashes. No prompt or response content. |
| `llm_input`                               | Observe | Provider input: system prompt, prompt, history                                                                     |
| `llm_output`                              | Observe | Provider output, usage, and the resolved `contextTokenBudget` when available                                       |

**Tools**

| Hook                   | Kind               | Purpose                                                    |
| ---------------------- | ------------------ | ---------------------------------------------------------- |
| `before_tool_call`     | Modify / gate      | Rewrite tool params, block execution, or require approval  |
| `after_tool_call`      | Observe            | Observe tool results, errors, and duration                 |
| `resolve_exec_env`     | Modify             | Contribute plugin-owned environment variables to `exec`    |
| `tool_result_persist`  | Sync modify        | Rewrite a toolResult message before transcript persistence |
| `before_message_write` | Sync modify / gate | Rewrite or block a message before transcript persistence   |

**Messages and delivery**

| Hook                        | Kind          | Purpose                                                                      |
| --------------------------- | ------------- | ---------------------------------------------------------------------------- |
| `before_channel_ingress`    | Modify / gate | Transform a raw channel event before durable storage; failures refuse intake |
| `inbound_claim`             | Claim         | Claim an inbound message for the plugin that owns its conversation binding   |
| `channel_pairing_requested` | Observe       | Observe newly created DM pairing requests                                    |
| `message_received`          | Observe       | Observe inbound content, sender, thread, and metadata                        |
| `message_sending`           | Modify / gate | Rewrite outbound content or cancel delivery                                  |
| `reply_payload_sending`     | Modify / gate | Mutate or cancel normalized reply payloads before delivery                   |
| `message_sent`              | Observe       | Observe outbound delivery success or failure                                 |
| `before_dispatch`           | Claim         | Handle an inbound message before the normal model dispatch                   |
| `reply_dispatch`            | Claim         | Own reply generation and dispatch instead of the default model path          |

`inbound_claim` is not a global pre-routing broadcast. OpenClaw invokes it only
for the plugin that owns the message's core-managed conversation binding. To
suppress an ordinary agent turn before model input without retaining the
original prompt in transcript, use `before_agent_run` on a supported runner.
To short-circuit an agent turn with a synthetic reply or silence, use
`before_agent_reply`.

The retired `heartbeatEventQueueSessionKey` context field is no longer supplied.
Use the admitted `ctx.sessionKey`; do not infer another session by stripping a
`:heartbeat` suffix. Historical session names and the public `heartbeat`
trigger value remain recognizable, but do not select a separate executor or
grant additional access.

<a id="sessions-and-compaction" />

**Sessions and compaction**

| Hook                                     | Kind    | Purpose                                                      |
| ---------------------------------------- | ------- | ------------------------------------------------------------ |
| `session_start` / `session_end`          | Observe | Track session lifecycle boundaries                           |
| `before_compaction` / `after_compaction` | Observe | Observe compaction boundaries; no rewrite or veto result     |
| `before_reset`                           | Observe | Observe session-reset events (`/reset`, programmatic resets) |
| `run_stopped`                            | Observe | Observe a user or operator explicitly stopping agent runs    |

Successful engine-owned and built-in native compaction attempts emit
`after_compaction` even when no history changes, with `compactedCount: 0`.
Native skips include heartbeat-only transcripts and automatic retention-policy
no-ops. Completion means the attempt finished; it does not guarantee a history
rewrite. Failed or aborted attempts do not emit that completion hook.

Queued compaction emits one pair of plugin callbacks even when an owning context
engine delegates to the native runtime. The host owns that plugin lifecycle and
post-compaction refresh; native internal compaction events still run.

`session_end.reason` is one of `new`, `reset`, `idle`, `daily`, `compaction`,
`deleted`, `shutdown`, `restart`, or `unknown`. `session_start` has no reason
field; it can include `resumedFrom`. Shutdown/restart events come from the
Gateway finalizer for active sessions, so plugins can close session state
before the process exits.

On current hosts, `session_end` context includes `endedTranscript`. Plugins
with conversation access receive `{ available: true, readTail }` when OpenClaw
has an immutable ended-session source. Calls must supply positive
`maxMessages` and `maxBytes`; OpenClaw enforces host caps and returns
`{ messages, totalMessages, truncated }`. The reader remains valid while the
admitted handler is active. Retained or still-pending reads reject after the
handler settles, its configured hook timeout, forced retirement of the owning
plugin instance, or the shutdown/restart drain deadline.

When no safe source exists, the value is `{ available: false, reason }`.
Current reasons distinguish missing conversation permission, a lifecycle with
no stable cutoff, deleted incognito state, an unavailable archive, and an
unsupported source. This is an explicit non-result, not an empty transcript.
Plugins compiled against this contract should still treat an absent field as
an older host.

`session_end` itself remains a metadata hook and can register without
conversation access. For non-bundled plugins,
`plugins.entries.<id>.hooks.allowConversationAccess=true` grants only the
bounded ended-transcript reader. Bundled plugins follow the same effective
policy and can be denied with `allowConversationAccess: false`.
Permission changes apply to handlers admitted by a successfully published plugin
runtime replacement. A handler already running retains its generation's grant
while its bounded invocation remains admitted; handler settlement, a hook
timeout, forced instance retirement, or shutdown drain expiry ends that lease.
Predecessor drain and successor publication may overlap.

Shutdown and restart share one **2-second total `session_end` drain budget**
across all active sessions and plugin handlers; the budget is not per handler.
Return quickly or keep finalization bounded and persistence crash-consistent.
If the budget expires, OpenClaw logs `shutdown session-end drain timed out`
and continues shutdown, so unfinished plugin work can be interrupted.

For `sessions.create` calls with `parentSessionKey` and `emitCommandHooks: true`, a distinct child always receives `session_start`. Callers declare whether the parent also receives terminal `session_end` with `succeedsParent`: `true` means successor, `false` means parallel child. Omission preserves the legacy parent-rollover behavior. The `command:new` and `before_reset` hooks still describe the requested `/new` action in both cases when the parent is idle. An ordinary parallel child created while its parent is active skips those parent reset hooks and leaves the parent run alive; forks and worktree creation retain their existing active-parent restrictions.

### Explicit Stop

`run_stopped` fires once per explicit Stop: a `/stop` message (`source:
"channel"`) or a Gateway client Stop such as the Control UI Stop button or
`chat.abort` (`source: "client"`). It fires after the Stop's authority is
confirmed and before the runs commit cancellation, so a rejected Stop fires
nothing. Run timeouts, failures, restarts, superseded runs, and realtime Talk
barge-in do not fire it.

The event lists the covered `sessions` (`agentId` and `sessionKey`; a channel
Stop can cover more than one conversation) and the stopped `runIds`, which can
be empty when the Stop dropped only queued work. The context carries
`agentId` and `sessionKey` only when the Stop covers exactly one session, as
every Gateway client Stop does.

The host calls every handler synchronously before the stopped runs' own
`agent_end` can arrive, then continues the Stop without waiting. Do bookkeeping
such as cancelling or suppressing detached post-turn work in the synchronous
part of the handler. A thrown error or a slow handler is logged and never
blocks or fails the Stop.

```typescript
api.on("run_stopped", (event) => {
  for (const { agentId, sessionKey } of event.sessions) {
    pendingWork.cancel(agentId, sessionKey);
  }
  pendingWork.ignoreRuns(event.runIds);
});
```

**Subagents**

- `subagent_spawned` / `subagent_ended` - observe subagent launch and completion.
- `subagent_progress` - observe portable `started` / `ended` progress for a background child run; includes `runId`, `childSessionKey`, optional requester route, and an outcome on `ended`.
- `subagent_delivery_target` - modifying compatibility hook for completion delivery when no core session binding can project a route. The first returned `origin` wins.
- `subagent_spawned` includes `resolvedModel` and `resolvedProvider` when OpenClaw has resolved the child session's native model before launch.
- `subagent_ended` carries `targetSessionKey` (identity - matches `subagent_spawned.childSessionKey`), `targetKind` (`"subagent"` or `"acp"`), `reason`, optional `outcome` (`"ok"`, `"error"`, `"timeout"`, `"killed"`, `"reset"`, or `"deleted"`), optional `error`, `runId`, `endedAt`, `accountId`, and `sendFarewell`. It does **not** include `agentId` or `childSessionKey`; use `targetSessionKey` to correlate with the matching `subagent_spawned` event.

**Lifecycle**

| Hook                             | Kind          | Purpose                                                                                              |
| -------------------------------- | ------------- | ---------------------------------------------------------------------------------------------------- |
| `gateway_start` / `gateway_stop` | Observe       | Start or stop plugin-owned services with the Gateway                                                 |
| `cron_reconciled`                | Observe       | Reconcile against the complete Gateway cron state after startup or reload                            |
| `cron_changed`                   | Observe       | Observe Gateway-owned cron lifecycle changes (added, updated, removed, started, finished, scheduled) |
| `before_install`                 | Modify / gate | Inspect staged skill or plugin install material from a loaded plugin runtime                         |
| `skill_changed`                  | Observe       | Observe committed live-skill create, update, and removal events                                      |

### Skill lifecycle

`skill_changed` fires after a live skill create, update, or removal commits and
includes optional before/after artifacts with content and tree hashes, plus
declared and source versions when available.

`source` names the writer: `workshop`, `clawhub`, `source-install`, `upload`, or
`plugin`. A `plugin` event comes from a plugin that changed its own skills root
through [skill authoring](/plugins/sdk-entrypoints#skill-authoring); the host sets
`pluginId` to that plugin's id.

### Channel pairing requests

Use `channel_pairing_requested` when a plugin needs to notify an operator or
write an audit record after an unpaired DM sender creates a pending pairing
request. The hook is dispatched when the request is created; channel delivery of
the pairing reply is not delayed by slow or failing hook handlers.

```typescript
api.on("channel_pairing_requested", async (event) => {
  await notifyOperator({
    text: `New ${event.channel} pairing request from ${event.senderId}: ${event.code}`,
  });
});
```

The hook is observation-only. It does not approve, reject, suppress, or rewrite
the pairing reply. The payload includes the channel, optional `accountId`,
channel-scoped `senderId`, pairing `code`, and channel metadata. Treat the
pairing code as a live single-use approval credential and deliver it only to a
trusted operator sink. Treat `metadata` as untrusted sender-supplied identity
text. The hook does not include the inbound message body or media.
