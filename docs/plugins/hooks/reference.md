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
order breaking ties. Execution depends on the hook kind:

| Kind             | Execution contract                                                                                                                                  |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Modify           | Sequential; results merge according to the hook's contract below. Returning a rewrite does not generally change the event passed to later handlers. |
| Claim            | Sequential; the first `{ handled: true }` wins and skips remaining handlers.                                                                        |
| Gate             | Sequential; a block stops remaining handlers.                                                                                                       |
| Observe          | Handlers run concurrently; return values are ignored. The emitter may await completion or dispatch fire-and-forget.                                 |
| Sync modify/gate | Synchronous, in priority order; each handler sees the latest message. Promises are ignored with a warning.                                          |
| Evaluate         | Skill evaluators run concurrently and produce separate attributed outcomes.                                                                         |

Observation handlers can overlap with later events, and priority does not change that.
Return modifications instead of editing the event in place.

`api.on(name, handler, opts?)` accepts:

| Option                  | Effect                                                                                                                                                                                                                                                |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `matcher`               | Non-empty list of standard OpenClaw tool ids handled by `before_tool_call` or `after_tool_call`, such as `exec`, `apply_patch`, or `spawn_agent`. Omit to match all tools. Empty lists, wildcards, blanks, and provider-specific aliases are invalid. |
| `priority`              | Ordering; higher runs first.                                                                                                                                                                                                                          |
| `registrationId`        | Stable identity for one registration inside a plugin. Skill evaluators use it as `evaluatorId`; otherwise the plugin id is used.                                                                                                                      |
| `timeoutMs`             | Per-handler asynchronous await budget. Expiry applies the hook's failure policy below; it does not cancel the handler or its side effects. Omit to use the runner's default, if any.                                                                  |
| `eligibleTriggers`      | For `before_agent_reply` only, limits host dispatch to one or more of `cron`, `heartbeat`, or `user`.                                                                                                                                                 |
| `eligibleDispatchKinds` | For `reply_dispatch` only, limits host dispatch to `agent`, `acp`, or both. Omit to handle all dispatch kinds.                                                                                                                                        |
| `requiresToolAuthority` | For `before_prompt_build` only, runs the handler after the host finalizes the current turn's tool surface and supplies ephemeral `ctx.toolAuthority`. Use this for context retrieval that must follow tool policy.                                    |

A hook with `eligibleTriggers: ["heartbeat", "cron"]` does not run for user turns. An
omitted, empty, or invalid list matches every trigger.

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

A timeout does not stop your handler; it keeps running in the background. The
`ctx.abortSignal` in `before_tool_call` follows the tool call, not the hook timeout.
Cancel long-running work yourself.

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

A timeout cannot interrupt synchronous JavaScript. To enforce a policy, use a gate that
blocks on error. Observation and delivery hooks do not block when they fail.

For claim hooks, continuing means trying the next handler. ACP `reply_dispatch` errors
and timeouts end the dispatch instead, because the handler may already have started work.

Channel plugins that use `createReplyDispatcher` can set a longer budget with
`beforeDeliverOptions: { timeoutMs }` or
`dispatcher.appendBeforeDeliver(handler, { timeoutMs })`. The default is 15 seconds.

`before_prompt_build` is the one modifying hook whose losses are reported to the
agent. When a contribution never reaches the prompt — the handler threw, it ran
past its budget, or the dispatch itself rejected before any handler ran —
OpenClaw adds a short `<dropped_plugin_context>` block to the turn's
`appendContext`, naming the plugin and the reason. Without it an agent cannot tell "this plugin had
nothing to add" from "this plugin's context was lost", so it reasons over a
prompt that only looks complete. Both prompt-build phases report, including the
authority-scoped phase that runs after the turn's tool surface is final.

A failure _before_ dispatch — loading session history, assembling the hook
context — is deliberately not marked. Nothing was dispatched, so nothing was
dropped, and telling the agent to re-read context that never existed is the same
misleading instruction the marker exists to prevent. Those failures stay in the
operator log.

The block appears only on turns that actually dropped something, and it is
bounded so a warning cannot distort the prompt it is warning about: identical
plugin/reason pairs collapse, at most five entries are listed with a `+N more`
remainder, the whole marker is capped at 640 bytes, and plugin ids are truncated
and restricted to an identifier charset so plugin-authored text cannot break the
marker's frame or address the model directly. Policy is unchanged — budgets
still expire, fail-open is still fail-open, and surviving handlers'
contributions still land.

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

In a long-running `before_agent_reply` handler, call
`ctx.reportProgress?.("indexed_batch")` after each completed unit of work, so the run is
not stopped as inactive. It does not extend a fixed deadline or the hook's own timeout,
and it is not always available. Do not call it from a timer.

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

`inbound_claim` runs only for the plugin that owns the conversation binding. To stop
an ordinary agent turn without keeping the prompt in the transcript, use
`before_agent_run` on a supported runner. To answer without the model, use
`before_agent_reply`.

The `heartbeatEventQueueSessionKey` context field is no longer supplied. Use
`ctx.sessionKey`.

<a id="sessions-and-compaction" />

**Sessions and compaction**

| Hook                                     | Kind    | Purpose                                                      |
| ---------------------------------------- | ------- | ------------------------------------------------------------ |
| `session_start` / `session_end`          | Observe | Track session lifecycle boundaries                           |
| `before_compaction` / `after_compaction` | Observe | Observe compaction boundaries; no rewrite or veto result     |
| `before_reset`                           | Observe | Observe session-reset events (`/reset`, programmatic resets) |
| `run_stopped`                            | Observe | Observe a user or operator explicitly stopping agent runs    |

A successful compaction emits `after_compaction` even when no history changes, with
`compactedCount: 0`. Failed or aborted attempts do not emit it.

`session_end.reason` is one of `new`, `reset`, `idle`, `daily`, `compaction`,
`deleted`, `shutdown`, `restart`, or `unknown`. `session_start` has no reason
field; it can include `resumedFrom`.

`session_end` context includes `endedTranscript`. It is one of:

- `{ available: true, readTail }` for plugins with
  [conversation access](/plugins/hooks#permissions-and-scope). Call `readTail` with
  positive `maxMessages` and `maxBytes`. It returns
  `{ messages, totalMessages, truncated }`, and works only while your handler runs.
- `{ available: false, reason }` when permission is missing or the transcript cannot be
  read. This does not mean the transcript is empty.

Older hosts omit the field.

At shutdown and restart, all `session_end` handlers together have **2 seconds**. After
that, OpenClaw logs `shutdown session-end drain timed out` and continues, so unfinished
work can be interrupted.

For `sessions.create` calls with `parentSessionKey` and `emitCommandHooks: true`, the child always gets `session_start`. Set `succeedsParent: true` when the child replaces the parent, which also sends `session_end` for the parent. Set `false` for a parallel child. If you omit it, the child replaces the parent. When the parent is idle, `command:new` and `before_reset` fire in both cases. A parallel child created while the parent is active skips them.

### Explicit Stop

`run_stopped` fires once per explicit Stop: a `/stop` message (`source:
"channel"`) or a Gateway client Stop such as the Control UI Stop button or
`chat.abort` (`source: "client"`). A rejected Stop, run timeouts, failures, restarts,
superseded runs, and realtime Talk interruptions do not fire it.

The event lists the covered `sessions` (`agentId` and `sessionKey`; a channel
Stop can cover more than one conversation) and the stopped `runIds`, which can
be empty when the Stop dropped only queued work. The context carries
`agentId` and `sessionKey` only when the Stop covers exactly one session, as
every Gateway client Stop does.

The hook runs before the stopped runs' own `agent_end`, and OpenClaw does not wait for
it. Cancel detached work in the synchronous part of the handler. An error in the handler
is logged and does not block the Stop.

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
request. A slow or failing handler does not delay the pairing reply.

```typescript
api.on("channel_pairing_requested", async (event) => {
  await notifyOperator({
    text: `New ${event.channel} pairing request from ${event.senderId}: ${event.code}`,
  });
});
```

The hook is observation-only. It does not approve, reject, suppress, or rewrite
the pairing reply. The payload includes the channel, optional `accountId`,
channel-scoped `senderId`, pairing `code`, and channel metadata. The pairing code can
approve the sender, so send it only to a trusted operator. The sender controls
`metadata`; do not trust it. The hook does not include the inbound message body or media.
