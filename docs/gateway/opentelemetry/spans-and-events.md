---
summary: "The exported span catalog with its attributes, and the diagnostic event catalog behind the metrics and spans"
title: "Exported spans and diagnostic events"
sidebarTitle: "Spans and events"
read_when:
  - You need the exact span names or attribute shapes to build dashboards or alerts
  - You are subscribing a plugin to public diagnostic events
  - You need session-correlated usage that the exported metrics intentionally omit
---

## Exported spans

Attributes marked "optional" are missing when unknown. Content attributes appear only with `diagnostics.otel.captureContent: true`; see [Privacy and content capture](/gateway/opentelemetry/privacy-and-trace-context#privacy-and-content-capture). With that setting, run-scoped spans also carry the [session ID](/gateway/opentelemetry/privacy-and-trace-context#session-identity).

When a span references a local parent and the exporter cannot find that parent or an eligible exported ancestor, it starts a new trace with `openclaw.parent_missing=true`. Search for that attribute to distinguish broken links from intentional roots. It does not tell you whether a remote parent reached your collector.

### Gateway spans

- HTTP server spans include `http.request.method`, `url.scheme` and, when available, `http.response.status_code`. They omit raw paths, query strings, headers and bodies.
  - For hooks, OpenAI-compatible endpoints and plain plugin paths, the Gateway sets `http.route` only after a successful 2xx response finishes. The span name combines the method and template, for example `POST /hooks/wake` or `GET /v1/models/{id}`. Rejected, unmatched and interrupted requests keep the method alone, even when a handler returns a 404 for a missing resource.
  - Channel webhooks can share a normalized routing key or a legacy port. The plugin decides which callback matches, so even a successful callback can have a method-only span with no `http.route`. WebSocket handshakes and other requests without a stable template also omit it. Unknown methods use `HTTP` and `http.request.method=_OTHER`.
  - To include all POST requests in a dashboard or alert, filter on `http.request.method=POST` instead of the exact span name `POST`. Filter on `http.route` to narrow the results by template. Plugin templates group exact matches under `/{pluginRoute}` and prefix matches under `/{pluginRoute}/{path}`. They cannot identify individual plugins or endpoints because registered paths can contain secrets.
- `openclaw.gateway.rpc.dispatch`, `openclaw.gateway.rpc.handler`, `openclaw.gateway.rpc.response`
  - `node.event`, `health`, `connect` and `system-event` emit these spans only when the request has a caller trace. [RPC metrics](/gateway/opentelemetry/model-calls-and-metrics#gateway-rpc) still count these requests.
  - `openclaw.gateway.rpc.method`, `openclaw.gateway.rpc.phase`, `openclaw.gateway.rpc.outcome`
  - Handler spans add `openclaw.gateway.rpc.admission_ms`. Dispatch spans add `openclaw.gateway.rpc.response`.
  - `chat.history` handler spans add optional `openclaw.gateway.rpc.reply_type` (`page`, `delta`, `reset` or `error`) and `openclaw.gateway.rpc.reply_bytes`
  - The dispatch span covers the whole request and is the parent of its phase and database spans.
- `openclaw.diagnostic.phase`
  - `openclaw.phase` (for example `chat.send.persist`), optional `openclaw.phase.cpu_*`, and `openclaw.phase.detail.*`
  - `chat.send` phases carry `openclaw.phase.detail.stage`: `request`, `startup`, `steer` or `queued`. The last three belong to the run's trace.
  - `session.history.wait_before`, `session.history.read` and `session.history.wait_after` split a traced history read into the wait for the worker, the worker's own time and the wait for the Gateway to pick up the result. `openclaw.phase.detail.read` identifies the read, for example `rpc` (a page), `delta` (changes since the last read) or `transcript-binding` (the ownership check before an older page). `openclaw.phase.detail.outcome` is `ok`, `error` or `unanswered`; an unanswered read has only the `wait_before` span.
  - For a persisted `progressCard.get` read, `openclaw.phase.detail.read` is `session-progress-card`. For `chat.history`, `pending-input` identifies the pending list and `pending-input-receipts` identifies the separate receipt lookup when the client sends `inputRunIds`.
  - `openclaw.phase.detail.intervalsTruncated=true` marks one total span for a phase that ran too many times to export each
  - `gateway.startup`: one root per traced Gateway start. Startup phases such as `sidecars.total` appear as children. The root reports `openclaw.phase.detail.restartKind` (`first_start`, `crash`, `update`, `config` or `manual`) when boot history is available. `previousExit` and `restartReason` use the same prefix and appear only when known. The Gateway log shows the same facts in `gateway boot: kind=… previousExit=… reason=…`.
  - The Gateway buffers up to 512 completed phases before sidecars are ready or the Gateway shuts down. If more finish, `openclaw.phase.detail.phasesDropped` on the root counts the omitted phases. Local stability reports still show completed phases immediately. Reloading the tracing exporter, even at the same URL, discards pending phases and the saved startup parent. If tracing starts or reloads after readiness, later phases start their own traces.
  - `gateway.plugin_reload`: one per plugin hot reload, with `trigger`, `outcome`, `pluginIds`, `generation` and `interruptedCalls` under the same prefix. `gateway.plugin_reload.interrupted_call` marks a plugin call that the reload stopped.
  - Only phases measured as part of startup belong to `gateway.startup`. A phase without an owning operation starts a separate trace, even if it overlaps startup.
- `openclaw.liveness.warning`
  - A warning samples the whole Gateway process, not a startup phase or a run. With tracing on, a warning outside an active trace starts its own trace with `ERROR` status. Filter on `openclaw.liveness.reason` to find the cause. The [liveness metrics](/gateway/opentelemetry/model-calls-and-metrics#session-liveness-telemetry) are separate.
- `openclaw.sqlite.request`
  - `db.system.name` (`sqlite`), `openclaw.sqlite.kind` (`read` or `writer`), `openclaw.sqlite.request_class`
  - Times in milliseconds: `openclaw.sqlite.queue_wait_ms`, `delivery_ms`, `admission_wait_ms`, `lock_wait_ms`, `execute_ms`, `commit_ms`, `native_commit_ms`, `wal_checkpoint_ms`, `wal_checkpoint_overlap_ms`
  - `openclaw.sqlite.lock_holder_operation` names the operation this request waited for
  - Requests shorter than 1 ms are omitted unless the request carries PostgreSQL trace context. For example, a SQLite agent store can update PostgreSQL shared state. The request stays labeled SQLite, and its PostgreSQL statements appear as child spans. SQL text is never exported.
- `openclaw.postgresql.request`
  - On `history-page` and `state-read` requests, `openclaw.postgresql.round_trips` counts matching query replies from the local bridge, including errors. It does not count network trips to PostgreSQL. One bridge call can run several statements or extra validation queries.
  - `openclaw.postgresql.bridge_ms` sums the time from posting each query to receiving its reply. It includes `openclaw.postgresql.statement_ms`, the total client time for traced statements, even those over the span limit. Subtract statement time from bridge time to see the rest of the round-trip cost.
  - Subtract bridge time from request duration to see time outside completed calls, such as decoding rows. A timeout without a reply adds to request duration but not to bridge time or the reply count. Neither difference measures CPU time alone.
  - `db.system.name` is `postgresql`. The same `openclaw.sqlite.*` attributes describe the shared store worker. Requests with traced queries include sub-millisecond calls. A failed request has error status even if the connection failed before the first query. A successful retry keeps the failed attempt on its own statement span. Session database reads use the `history-page` request class. To identify the operation, find the `openclaw.diagnostic.phase` span with `openclaw.phase=session.history.read` in the same trace. That span carries `openclaw.phase.detail.read`, not the PostgreSQL request span. When callers share a queued read, only the first sampled caller gets its query spans. Shared-state reads, such as `voicewake.get`, use the `state-read` request class and `state.read` phase.
  - `openclaw.postgresql.store` identifies the store family on each statement, even under a SQLite request. A PostgreSQL request also reports it when the captured statements share one. The request class stays on the parent.
  - `openclaw.postgresql.backend_pid` is the server process ID on each statement and on PostgreSQL requests whose captured statements share one backend. Match it to `pid` in the same server's logs within the span's time window. Use the log entry's `query_id`, when available, to look up aggregate statistics in `pg_stat_statements`.
  - Each query has a client span with `db.system.name=postgresql` and `db.operation.name`. The span name matches `db.query.summary`, for example `SELECT session_nodes`. Recognized agent and state tables appear in `db.collection.name`. Transaction control, unknown targets and ambiguous batches use the operation alone, such as `BEGIN` or `SELECT`. `db.namespace` identifies the store schema when available. It can include your configured schema prefix and store identifier, but neither appears in the span name.
  - For a batch, durations measure the intervals between command completions reaching the client, not server execution time. Neither SQL text nor parameter values are exported, even with content capture on. A worker request keeps up to 1,024 queries. The diagnostics queue and open RPCs share a limit of 8,192 pending queries so the exporter can send the RPC span first. A request with no queries uses one slot. If a batch does not fit, an open RPC counts the omitted request instead of exporting it. A read request span exported outside that RPC keeps its timing totals without the statement details. `openclaw.postgresql.statements_dropped` on a database request counts queries omitted by the worker or queue. On the RPC, it counts queries from entire batches that did not fit, including their worker omissions. The RPC also counts omitted requests in `openclaw.postgresql.requests_dropped` and the failed subset in `openclaw.postgresql.failed_requests_dropped`, even if no query ran. These counts exclude losses inside the OpenTelemetry SDK.

To include trace IDs in SQL, set `diagnostics.otel.postgresTraceComment: true`. Sampled store queries then start with a `traceparent` comment identifying the enclosing RPC or run span. The comment exposes trace identifiers to database readers and bypasses prepared statement reuse for these queries. Leave it off (the default) to keep reuse.

While a query is running, read the [store session name](/gateway/postgresql#observe-database-work) and trace ID together without returning the SQL text:

```sql
SELECT pid, application_name,
       substring(query FROM '^/[*]traceparent=''00-([0-9a-f]{32})-') AS trace_id
FROM pg_stat_activity
WHERE state = 'active' AND query LIKE '/*traceparent=%';
```

`pid` identifies the PostgreSQL backend. In a default name such as `openclaw:agent:4242`, `4242` is the Gateway process ID. Search your trace viewer for `trace_id` to find the request. For completed queries, use PostgreSQL statement logs. `pg_stat_statements` groups executions by query shape, so its representative text is not a per-execution record.

### Agent and model spans

To find an automation attempt, filter `openclaw.cron.run` by `openclaw.cron.job_id`. Follow its trace to the command, script tools, or scheduled turn. For isolated, main, and named sessions, you can also filter `openclaw.message.processed` and `openclaw.harness.run` by job ID. If the job has an explicit `displayName`, filter by `openclaw.cron.job_name` too. OpenClaw omits the fallback name because it can contain text from a current or previous prompt. Neither attribute appears on metrics.

When a failed automation starts a notice or repair turn, follow its `openclaw.message.processed` span back to the failed attempt. If no message or harness span is available, filter by `openclaw.cron.job_id` on `openclaw.cron.run` for a failed attempt or `openclaw.cron.check` for a check requesting repair. A schedule warning does not mark a previous run as failed. The connection lasts for the current Gateway process.

- `openclaw.session_observer.run`
  - A separate trace for each background completion. `openclaw.purpose` distinguishes `session-observer` from `session-activity-summary`. Its `openclaw.model.usage` spans report usage per attempt.
- `openclaw.conversation_label.run`
  - Conversation label attempts appear under the requesting turn when its span is available. If naming starts before the turn, this span groups the attempts under the `chat.send` dispatch. Without an exported turn or dispatch it starts a separate trace.
- `openclaw.skill_diet.run`
  - One trace for planning, auditing and repairing a skill. Filter by `openclaw.trigger=skill-diet` to see each run and its `openclaw.model.usage` spans.
- `openclaw.skill_workshop_review.run`
  - A background experience review and its `openclaw.harness.run` child carry `openclaw.trigger=skill-workshop-review`.
- `openclaw.message.processed`
  - `openclaw.channel`, `openclaw.outcome`, `openclaw.reason`, optional `openclaw.agent`
  - Content: `input.value`, `output.value`
- `openclaw.harness.run`
  - When the Gateway resumes an interrupted run, follow the span link to the previous harness run. The Gateway must save the context of a sampled, recording span before shutdown. This works with the built-in exporter or a preloaded OpenTelemetry SDK. The previous span is visible only if your exporter sent it to the collector.
  - `openclaw.harness.id`, `openclaw.harness.plugin`, `openclaw.outcome`, `openclaw.provider`, `openclaw.model`, `openclaw.channel`, optional `openclaw.agent`
  - On completion: `openclaw.harness.result_classification`, `openclaw.harness.yield_detected`, `openclaw.harness.items.started`, `openclaw.harness.items.completed`, `openclaw.harness.items.active`
  - On error: `openclaw.harness.phase`, `openclaw.errorCategory`, optional `openclaw.harness.cleanup_failed`
  - Content: `input.value`, `output.value`. Not recorded for the Gemini CLI backend; use `openclaw.message.processed`.
  - Span event `openclaw.agent.commentary` for text the agent writes between tool calls: `openclaw.commentary.sequence`, `openclaw.commentary.text_length`, `openclaw.commentary.content_truncated`
- `openclaw.run`
  - `openclaw.outcome`, `openclaw.channel`, `openclaw.provider`, `openclaw.model`, `openclaw.errorCategory`, optional `openclaw.agent`
- `openclaw.model.usage`
  - Token and cost accounting for the run. Use this span, not `openclaw.model.call`, for totals.
  - `openclaw.channel`, `openclaw.provider`, `openclaw.model`, optional `openclaw.agent`, optional `openclaw.plugin` (for completions a plugin requested)
  - `openclaw.tokens.*` (input/output/cache_read/cache_write/total)
  - `gen_ai.system` by default, or `gen_ai.provider.name` when the latest GenAI semantic conventions are opted in
  - `gen_ai.request.model`, `gen_ai.operation.name`, `gen_ai.usage.*`
- `openclaw.model.call`
  - `gen_ai.system` by default, or `gen_ai.provider.name` when the latest GenAI semantic conventions are opted in
  - `gen_ai.request.model`, `gen_ai.operation.name`, `openclaw.provider`, `openclaw.model`, `openclaw.api`, `openclaw.transport`, `openclaw.model_call.observation_unit` (`request` or `turn`), optional `openclaw.agent`
  - `gen_ai.response.model`: the model that actually answered, when the provider reports it. Useful for routed models such as `openrouter/auto`.
  - Request-only client timing, optional endpoint address and retry/backoff events: see [Request timing](/gateway/opentelemetry/model-calls-and-metrics#request-timing).
  - `openclaw.errorCategory`, `error.type`, and optional `openclaw.failureKind` on errors
  - `openclaw.model_call.request_bytes`, `openclaw.model_call.response_bytes`, `openclaw.model_call.time_to_first_byte_ms`
  - `openclaw.model_call.prompt.input_messages_count`, `openclaw.model_call.prompt.input_messages_chars`, `openclaw.model_call.prompt.system_prompt_chars`, `openclaw.model_call.prompt.tool_definitions_count`, `openclaw.model_call.prompt.tool_definitions_chars`, `openclaw.model_call.prompt.total_chars` (safe component sizes only, no prompt text)
  - `openclaw.model_call.usage.*` and `gen_ai.usage.*` when usage is known
  - `openclaw.model_call.usage.cache_creation_input_tokens_1h` and `openclaw.model_call.usage.cache_creation_input_tokens_5m`: parts of the cache-write total, when the provider reports them. Do not add them to the total.
  - Span event `openclaw.provider.request` with `openclaw.upstreamRequestIdHash` when the provider returns a request ID
  - Codex span event `openclaw.model.response.observed` for each provider response in the turn: `openclaw.upstreamRequestIdHash`, `openclaw.model_response.timestamp_source`, `openclaw.model_response.usage_source`, `openclaw.model_response.usage_scope` and known usage fields. Do not add these to usage totals.
  - With `OTEL_SEMCONV_STABILITY_OPT_IN=gen_ai_latest_experimental`, the span name is `{gen_ai.operation.name} {gen_ai.request.model}`, or `invoke_agent` for turns, with `CLIENT` span kind
- `openclaw.context.assembled`
  - `openclaw.prompt.size`, `openclaw.history.size`, `openclaw.context.tokens`, `openclaw.errorCategory`

### Tool and exec spans

- `openclaw.tool.execution`
  - `gen_ai.tool.name`, `gen_ai.operation.name` (`execute_tool`), `openclaw.toolName`, `openclaw.tool.source`, optional `gen_ai.tool.call.id`, `openclaw.tool.owner`, `openclaw.tool.params.*`, optional `openclaw.agent`
  - On error: `error.type`, optional `openclaw.errorCategory` and `openclaw.errorCode`. When blocked by policy or sandbox: `openclaw.deniedReason` and `openclaw.outcome=blocked`.
- `openclaw.tool.loop`
  - `openclaw.toolName`, `openclaw.loop.level`, `openclaw.loop.action`, `openclaw.loop.detector`, `openclaw.loop.count`, optional `openclaw.loop.paired_tool`, optional `openclaw.agent`
- `openclaw.skill.used`
  - `openclaw.skill.name`, `openclaw.skill.source`, `openclaw.skill.activation`, optional `openclaw.agent` and `openclaw.toolName`
  - Optional `openclaw.skill.fingerprint`: SHA-256 of the skill instructions the agent read
- `openclaw.exec`
  - Host and sandbox processes follow the trace active at launch, even if they finish in the background. If the launch span is unavailable, an exported ancestor may be used. Filter for `openclaw.exec.root=true` to find standalone processes. If no local parent or ancestor is available, the span is marked `openclaw.parent_missing=true` instead.
  - When a background command wakes the agent, look for the follow-up run under the tool that launched it. A result recovered after a Gateway restart can start a new trace, including when a durable command survives the restart. If the Gateway stopped the command and saved the sampled launch context, follow the link on `openclaw.harness.run` back to the tool.
  - `openclaw.exec.target`, `openclaw.exec.mode`, `openclaw.outcome`, `openclaw.failureKind`, `openclaw.exec.command_length`, `openclaw.exec.exit_code`, `openclaw.exec.exit_signal`, `openclaw.exec.timed_out`

### Channel and health spans

- `openclaw.webhook.processed`
  - `openclaw.channel`, `openclaw.webhook`
- `openclaw.webhook.error`
  - `openclaw.channel`, `openclaw.webhook`, `openclaw.error`
- `openclaw.message.delivery`
  - `openclaw.channel`, `openclaw.delivery.kind`, `openclaw.outcome`, `openclaw.errorCategory`, `openclaw.delivery.result_count`
  - Channel replies use the exported turn or run as their parent. Group participants share the upstream trace or an `openclaw.message.group` parent when no upstream span exists. Delivery status is `ERROR` on send failure, `OK` on reported success, and unset when the outcome is unknown.
- `openclaw.session.stuck`
  - `openclaw.state`, `openclaw.ageMs`, `openclaw.queueDepth`
- `openclaw.memory.pressure`
  - `openclaw.memory.level`, `openclaw.memory.reason`, `openclaw.memory.rss_bytes`, `openclaw.memory.heap_used_bytes`, `openclaw.memory.heap_total_bytes`, `openclaw.memory.external_bytes`, `openclaw.memory.array_buffers_bytes`, optional `openclaw.memory.threshold_bytes`/`openclaw.memory.rss_growth_bytes`/`openclaw.memory.window_ms`

### What `output.value` holds

`output.value` is the text of the model's final message, limited to 128 KiB. It is not a record of what was delivered:

- Replies such as `NO_REPLY` appear as written.
- Text the model sent with the `message` tool is a tool argument, not `output.value`. Look in the model-call output messages or, for the built-in runtime, in the tool span.
- Text that OpenClaw or a plugin wrote, such as failure notices, is never included.

## Diagnostic event catalog

Plugins can subscribe to public events directly. Events marked "internal" reach only trusted consumers such as the exporters. New event kinds and phase values can be added, so keep a default branch in your code. Events are not stored for later subscribers and can be dropped under heavy load.

`agent.commentary` records each completed text the agent writes between tool calls.

**Model usage** (internal)

```json
{
  "type": "model.usage",
  "ts": 1735689600000,
  "seq": 42,
  "provider": "openai",
  "model": "gpt-5.4",
  "channel": "webchat",
  "agentId": "main",
  "sessionId": "session-123",
  "sessionKey": "agent:main:main",
  "usage": {
    "input": 120,
    "output": 40,
    "cacheRead": 30,
    "cacheWrite": 10,
    "promptTokens": 160,
    "total": 200
  },
  "lastCallUsage": {
    "input": 120,
    "output": 40,
    "cacheRead": 30,
    "cacheWrite": 10,
    "total": 200
  },
  "context": { "limit": 128000, "used": 160 },
  "costUsd": 0.0012,
  "durationMs": 850,
  "trace": {
    "traceId": "4bf92f3577b34da6a3ce929d0e0e4736",
    "spanId": "00f067aa0ba902b7",
    "traceFlags": "01"
  }
}
```

- `ts` is a Unix timestamp in milliseconds. `seq` counts within one process.
- `usage` covers the turn. `promptTokens` is `input` plus `cacheRead` plus `cacheWrite`. `lastCallUsage` covers the final model call.
- `context.used` is the current prompt size and can be lower than `usage.total`.
- `costUsd` is an estimate, not a bill. It is missing when model pricing is unknown.
- Provider, model, session, usage, cost, duration and `trace` fields are optional.

This event is not written to log files. Exported usage metrics have no session IDs. To get usage per session, query the Gateway with `operator.read`:

```bash
openclaw gateway call sessions.usage --params '{"range":"30d","agentScope":"all"}' --json
openclaw gateway usage-cost --days 30 --all-agents --json
```

Omit `agentScope` or `--all-agents` to report only the default agent. Usage for a session can be `null` for a short time while its cache refreshes. For clients that update continuously, [subscribe to session changes](/gateway/clients#subscribe-instead-of-polling-usage). See [RPC methods](/gateway/protocol/rpc-methods#rpc-method-families) for request options.

**Message flow**

- `webhook.received` / `webhook.processed` / `webhook.error`
- `message.queued` / `message.processed`
- `message.delivery.started` / `message.delivery.completed` / `message.delivery.error`

**Gateway RPC**

- `gateway.rpc` (internal), with these phases:

| Phase      | Outcomes                                     |
| ---------- | -------------------------------------------- |
| `received` |                                              |
| `response` | `ok`, `error`, `unavailable`, `suppressed`   |
| `handler`  | `returned`, `threw`                          |
| `dispatch` | `returned`, `threw`, `rejected`, `cancelled` |

**Queue and session**

- `queue.lane.enqueue` / `queue.lane.dequeue`
- `session.state` / `session.long_running` / `session.stalled` / `session.stuck`
- `run.attempt`
- `run.progress`, `run.execution_phase` (run progress and startup steps; not exported by `diagnostics-otel`)
- `diagnostic.heartbeat` (totals for webhooks, queue and sessions)
- `gateway.event_loop.sample` (internal; `intervalMs`, `delayMaxMs`)

**Harness lifecycle**

- `harness.run.started`, `harness.run.completed`, `harness.run.error`
  - All: `harnessId`, optional `pluginId`, provider, model, channel and run ID
  - Completed: `durationMs`, `outcome`, optional `resultClassification`, `yieldDetected`, `itemLifecycle` counts
  - Error: `phase` (`prepare`, `start`, `send`, `resolve` or `cleanup`), `errorCategory`, optional `cleanupFailed`

**Exec**

- `exec.process.completed`: outcome, duration, target, mode, exit code and failure kind, without the command text or working directory
- `exec.approval.followup_suppressed`: an approval follow-up was dropped because the session changed. Includes `approvalId`, `reason` (`session_rebound`) and `phase` (`direct_delivery` or `gateway_preflight`).
