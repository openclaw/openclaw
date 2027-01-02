---
summary: "Metric names, types and attributes exported over OpenTelemetry, and what a model-call span measures"
title: "Model calls and exported metrics"
sidebarTitle: "Metrics"
read_when:
  - You need the exact metric names and attribute shapes to build dashboards or alerts
  - You are comparing request-level and turn-level model-call observations
  - You are reading Claude Code CLI byte, timing, or usage numbers
---

## Model-call observation units

`openclaw.model_call.observation_unit` on each model-call span and metric tells you what was measured:

| Value     | Measures                                                                                                              | `gen_ai.operation.name`                         |
| --------- | --------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| `request` | One model request. Used by the built-in runtime, session titles, Activity recaps and plugin completions.              | `chat`, `generate_content` or `text_completion` |
| `turn`    | One whole agent CLI turn, which can contain several model requests and tool calls. Used by Claude Code CLI and Codex. | `invoke_agent`                                  |

Do not compare the latency of the two. Filter by this attribute, or by the operation name in `gen_ai.client.operation.duration`.

For requests, `generate_content` covers Gemini generateContent calls on Google AI Studio and Vertex, `text_completion` covers only the legacy Completions API, and every other model API, including OpenAI-compatible Chat Completions, uses `chat`.

For Codex, each provider response inside the turn also appears as an `openclaw.model.response.observed` event on the turn's span, with the token counts Codex reported. These events can be incomplete. Use `openclaw.tokens` for accounting.

## Request timing

Request spans keep the requested and returned model names in `gen_ai.request.model` and
`gen_ai.response.model`, and reported token counts in `gen_ai.usage.input_tokens` and
`gen_ai.usage.output_tokens`. Set `diagnostics.otel.captureModelServerAddress: true` to
include the hostname or IP selected by the transport in `server.address` on
request spans only. Native Bedrock requests can report the host selected by the
AWS SDK, including when a connection fails before headers arrive. Transports
that do not report an endpoint omit the attribute. The catalog URL is not a fallback.
This is off by default. See [privacy and content capture](/gateway/opentelemetry/privacy-and-trace-context#privacy-and-content-capture).

For streaming requests, `openclaw.model_call.time_to_first_token_ms` measures from
the start of the client call to its first nonempty text, reasoning or tool-argument
delta. An empty delta or stream-start notification does not count. This is the
arrival of the first output fragment, not an individual tokenizer token or a raw
network chunk. The built-in stream timestamps output before it queues events for
the reader. Custom iterators without those timestamps use delivery time, which
can include time spent waiting for the reader. Reasoning separators do not count.

`openclaw.model_call.time_to_first_text_delta_ms` measures from the same start to
the first nonblank live text delta. Reasoning and tool arguments do not count.
The field is absent if no live text delta arrives. Compare it with first-token
time to see how long output precedes text. Neither measures when a channel
delivers the reply or a browser displays it.

Older provider plugins can emit a completed reply as unmarked deltas. OpenClaw
treats these as live fragments for compatibility, so the first-output time can
be too high and generation can look nearly instantaneous. The HTTP content type
alone does not identify replay. See the [provider stream contract](/plugins/sdk-provider-plugins/runtime-hooks).

`openclaw.model_call.generation_duration_ms` measures from that fragment to the
last observed provider activity, excluding later result settlement. Only a
confirmed successful end yields a generation duration. If the call fails or the
reader closes early, the span keeps the request duration and any known first-output
time or bound. These client-side measurements include network and client overhead.
TTFT includes any observed backoff, queueing and prefill; it cannot separate those
without server timing.

A non-streaming response does not expose its first-token time. Buffered JSON
responses, result-only providers and first output replayed from a complete
response (including tool arguments and recovered text) instead get
`openclaw.model_call.time_to_first_token_upper_bound_ms`, with no generation-duration
estimate. The same bound applies when a provider starts with a text or reasoning
snapshot, or when an output rewrite removes the first of several queued fragments
and the surviving text has no exact start time. If a replacement can depend on
text that has not arrived yet, the span keeps the earlier snapshot bound. A
literal replacement that unconditionally removes the snapshot lets the next
live fragment set the first-output time.

When the provider reports processing time, including compatible local servers,
`openclaw.model_call.provider_processing_ms` and
`openclaw.model_call.provider_wait_estimate_ms` expose that report and the remaining
client-call time. The remainder is not a pure server-queue measurement.

Request spans retain up to 16 retry/backoff events. `openclaw.model.backoff` records
an observed rate-limit wait with `openclaw.backoff.delay_ms`.
`openclaw.model.retry` records a subsequent HTTP response after a failed response
within the same call, with the preceding `http.response.status_code`. Its timestamp
is when that subsequent response was observed, not when it was sent. Retries hidden
inside a provider SDK without callbacks are not observable here. A new model call
has its own span.

These attributes do not change existing metrics or whole-turn CLI observations.
For chat streams, time to first byte measures the first stream event. For isolated
completions such as titles and Activity recaps, the first-byte and response-byte
histograms still measure when the result arrives and the size of that message.
A trace can show earlier output. If a provider recovers after a stream error, the
span keeps the first output but omits generation duration without a successful
producer stop.

## Claude Code CLI model-call fidelity

Claude Code hides its Anthropic requests, so OpenClaw measures the CLI turn instead. These spans have `openclaw.api = claude-code`. `openclaw.transport` is `stdio` (one-shot process), `stdio-live` (persistent session) or `paired-node-cli` (run on a paired node).

| Attribute                                   | What it means for Claude Code CLI                                                                                                                      |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `openclaw.model_call.request_bytes`         | Size of the prompt sent to the CLI, not of the Anthropic request                                                                                       |
| `openclaw.model_call.response_bytes`        | Size of CLI stdout, not of the HTTP response                                                                                                           |
| `openclaw.model_call.time_to_first_byte_ms` | Time to the first CLI output, not network latency                                                                                                      |
| Token usage                                 | The turn's total when Claude reports one, cache tokens included. It can be higher than the reply's own usage, which covers the last assistant message. |

The span ends when the turn does, including background agents that Claude waits for.

With `captureContent` on, the span has the prompt and the visible reply, each limited to 128 KiB. Tool arguments and results, thinking, system prompts and tool definitions are not included.

## Exported metrics

Metrics carry no session, request, connection or user IDs. Diagnostic events can be dropped under heavy load. Check `openclaw.diagnostic.async_queue.dropped` before you treat counts as complete.

### Gateway RPC

WebSocket requests to the Gateway. The connection handshake, malformed frames and HTTP routes are not counted.

| Metric                                   | Type      | Measurement                                                              |
| ---------------------------------------- | --------- | ------------------------------------------------------------------------ |
| `openclaw.gateway.rpc.requests`          | counter   | Valid requests received, including rejected ones                         |
| `openclaw.gateway.rpc.first_response_ms` | histogram | Time to the first response sent. An early acknowledgment counts.         |
| `openclaw.gateway.rpc.handler_ms`        | histogram | Time in the method handler                                               |
| `openclaw.gateway.rpc.admission_ms`      | histogram | Time before the handler starts, queue wait included                      |
| `openclaw.gateway.rpc.queue_wait_ms`     | histogram | Time in the start queue                                                  |
| `openclaw.gateway.rpc.outcomes`          | counter   | Count by `openclaw.gateway.rpc.phase` and `openclaw.gateway.rpc.outcome` |

All but `outcomes` have one attribute, `openclaw.gateway.rpc.method`: the method name, or `other` or `unknown` for unrecognized ones.

Times are elapsed time, not CPU time. Agent work can continue after a handler returns.

### Session-list retention

Three gauges without attributes report the memory used to keep session lists: `openclaw.sessions.list.retained_views`, `openclaw.sessions.list.retained_refs` and `openclaw.sessions.list.retained_bytes` (an estimate).

### Gateway WebSocket events

| Metric                                                                                | Type    | Measurement                                                                                                  |
| ------------------------------------------------------------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------ |
| `openclaw.gateway.ws.events`                                                          | counter | Events sent, once per connection                                                                             |
| `openclaw.gateway.ws.event_bytes`                                                     | counter | Uncompressed bytes                                                                                           |
| `openclaw.gateway.ws.event_wire_bytes`                                                | counter | Bytes after compression, without WebSocket, TLS and TCP headers                                              |
| `openclaw.gateway.ws.event_frame_bytes`                                               | counter | Cumulative counts by size. `le` is `256`, `512`, `1024`, `2048`, `4096`, `8192`, `16384`, `65536` or `+Inf`. |
| `openclaw.gateway.ws.operator_connections`                                            | gauge   | Connected operator clients. No attributes.                                                                   |
| `openclaw.gateway.ws.presence_frames`, `openclaw.gateway.ws.presence_bytes`           | counter | Presence traffic. `openclaw.gateway.ws.mode` is `delta`, `reset` or `legacy`.                                |
| `openclaw.gateway.ws.session_event_frames`, `openclaw.gateway.ws.session_event_bytes` | counter | Session event traffic by `event`, `reason` and `delivery`                                                    |

The event counters have `openclaw.gateway.ws.event`: the protocol event name, or `other`. A sent event is not proof that the client received it.

Attributes of the session event counters, each with the prefix `openclaw.gateway.ws.`:

| Attribute  | Values                                                                                                                                                                                                                                                 |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `event`    | `sessions.changed` or `session.message`                                                                                                                                                                                                                |
| `reason`   | Why a session changed, such as `create`, `patch`, `archive`, `send`, `start` or `end`. For `session.message`, the role: `user`, `assistant`, `system`, `developer`, `tool`, `toolResult`, or `message` when there is none. Unknown values are `other`. |
| `delivery` | `subscribed` for clients subscribed to that session, `roster` for all others                                                                                                                                                                           |

### Model usage

- `openclaw.tokens` (counter, attrs: `openclaw.token`, `openclaw.channel`, `openclaw.provider`, `openclaw.model`, `openclaw.agent`)
- `openclaw.cost.usd` (counter, attrs: `openclaw.channel`, `openclaw.provider`, `openclaw.model`)
- `openclaw.run.duration_ms` (histogram, attrs: `openclaw.channel`, `openclaw.provider`, `openclaw.model`)
- `openclaw.context.tokens` (histogram, attrs: `openclaw.context`, `openclaw.channel`, `openclaw.provider`, `openclaw.model`)
- `gen_ai.client.token.usage` (histogram, GenAI semantic-conventions metric, attrs: `gen_ai.token.type` = `input`/`output`, `gen_ai.provider.name`, `gen_ai.operation.name`, `gen_ai.request.model`; `input` counts the full prompt, including cache-read and cache-write tokens, matching `gen_ai.usage.input_tokens` on the usage span)
- `gen_ai.client.operation.duration` (histogram, seconds, GenAI semantic-conventions metric for model requests and synthetic agent turns; attrs: `gen_ai.provider.name`, `gen_ai.operation.name`, `gen_ai.request.model`, optional `error.type`; turn observations use `gen_ai.operation.name = invoke_agent`)
- `openclaw.model_call.duration_ms` (histogram, attrs: `openclaw.provider`, `openclaw.model`, `openclaw.api`, `openclaw.transport`, `openclaw.model_call.observation_unit`, plus `openclaw.errorCategory` and `openclaw.failureKind` on classified errors)
- `openclaw.model_call.request_bytes` (histogram, size of the model request)
- `openclaw.model_call.response_bytes` (histogram, size of the streamed response)
- `openclaw.model_call.time_to_first_byte_ms` (histogram, time to the first streamed event)
- `openclaw.model.failover` (counter, attrs: `openclaw.provider`, `openclaw.model`, `openclaw.failover.to_provider`, `openclaw.failover.to_model`, `openclaw.failover.reason`, `openclaw.failover.suspended`, `openclaw.lane`)
- `openclaw.skill.used` (counter, attrs: `openclaw.skill.name`, `openclaw.skill.source`, `openclaw.skill.activation`, optional `openclaw.agent`, optional `openclaw.toolName`)

### Message flow

- `openclaw.webhook.received` (counter, attrs: `openclaw.channel`, `openclaw.webhook`)
- `openclaw.webhook.error` (counter, attrs: `openclaw.channel`, `openclaw.webhook`)
- `openclaw.webhook.duration_ms` (histogram, attrs: `openclaw.channel`, `openclaw.webhook`)
- `openclaw.message.queued` (counter, attrs: `openclaw.channel`, `openclaw.source`)
- `openclaw.message.received` (counter, attrs: `openclaw.channel`, `openclaw.source`)
- `openclaw.message.dispatch.started` (counter, attrs: `openclaw.channel`, `openclaw.source`)
- `openclaw.message.dispatch.completed` (counter, attrs: `openclaw.channel`, `openclaw.outcome`, `openclaw.reason`, `openclaw.source`)
- `openclaw.message.dispatch.duration_ms` (histogram, attrs: `openclaw.channel`, `openclaw.outcome`, `openclaw.reason`, `openclaw.source`)
- `openclaw.message.processed` (counter, attrs: `openclaw.channel`, `openclaw.outcome`)
- `openclaw.message.duration_ms` (histogram, attrs: `openclaw.channel`, `openclaw.outcome`)
- `openclaw.message.delivery.started` (counter, attrs: `openclaw.channel`, `openclaw.delivery.kind`)
- `openclaw.message.delivery.duration_ms` (histogram, attrs: `openclaw.channel`, `openclaw.delivery.kind`, `openclaw.outcome`, `openclaw.errorCategory`)

### Talk

- `openclaw.talk.event` (counter, attrs: `openclaw.talk.event_type`, `openclaw.talk.mode`, `openclaw.talk.transport`, `openclaw.talk.brain`, `openclaw.talk.provider`)
- `openclaw.talk.event.duration_ms` (histogram, attrs: same as `openclaw.talk.event`; emitted when a Talk event reports duration)
- `openclaw.talk.audio.bytes` (histogram, attrs: same as `openclaw.talk.event`; emitted for Talk audio frame events that report byte length)

### Queues and sessions

- `openclaw.queue.lane.enqueue` (counter, attrs: `openclaw.lane`)
- `openclaw.queue.lane.dequeue` (counter, attrs: `openclaw.lane`)
- `openclaw.queue.depth` (histogram, attrs: `openclaw.lane` or `openclaw.channel=heartbeat`)
- `openclaw.queue.wait_ms` (histogram, attrs: `openclaw.lane`)
- `openclaw.session.state` (counter, attrs: `openclaw.state`, `openclaw.reason`)
- `openclaw.session.stuck` (counter, attrs: `openclaw.state`)
- `openclaw.session.stuck_age_ms` (histogram, attrs: `openclaw.state`)
- `openclaw.session.turn.created` (counter, attrs: `openclaw.agent`, `openclaw.channel`, `openclaw.trigger`)
- `openclaw.session.recovery.requested` (counter, attrs: `openclaw.state`, `openclaw.action`, `openclaw.active_work_kind`, `openclaw.reason`)
- `openclaw.session.recovery.completed` (counter, attrs: `openclaw.state`, `openclaw.action`, `openclaw.status`, `openclaw.active_work_kind`, `openclaw.reason`)
- `openclaw.session.recovery.age_ms` (histogram, attrs: same as the matching recovery counter)
- `openclaw.run.attempt` (counter, attrs: `openclaw.attempt`)

### Session liveness telemetry

OpenClaw watches `processing` sessions for progress: replies, tools, status updates, blocks and ACP output. Typing indicators do not count.

| Event                  | Meaning                                                                                 | What OpenClaw does                                                             |
| ---------------------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `session.long_running` | Work is active and progressing, or a slow model call is still below the abort threshold | Nothing                                                                        |
| `session.stalled`      | Work is active, but shows no recent progress                                            | Waits, then aborts the run at the abort threshold so queued turns can continue |
| `session.stuck`        | The session is marked busy, but nothing is running                                      | Releases the session                                                           |

Only `session.stuck` emits `openclaw.session.stuck` and `openclaw.session.stuck_age_ms`. It repeats while the session stays stuck, so alert on a sustained increase, not on single events. For the thresholds, see [Configuration reference](/gateway/config-observability#diagnostics).

Slow or overloaded Gateways also emit these, each with `openclaw.liveness.reason`:

- `openclaw.liveness.warning` (counter)
- `openclaw.liveness.event_loop_delay_p99_ms` (histogram)
- `openclaw.liveness.event_loop_delay_max_ms` (histogram)
- `openclaw.liveness.event_loop_utilization` (histogram)
- `openclaw.liveness.cpu_core_ratio` (histogram; CPU cores used by the whole process, can exceed `1`)

See [CPU pressure and event-loop delay](/gateway/health#cpu-pressure-and-event-loop-delay).

### Gateway event-loop observation windows

- `openclaw.gateway.event_loop.delay_max_ms` (histogram, no attrs; longest delay in each observation window of about one second)
- `openclaw.gateway.event_loop.observed_ms` (counter, no attrs; time covered by those windows)

The delay values are maximums per window, not a distribution of all delays. Compare `observed_ms` with elapsed time to see how much was covered. For example queries, see [Prometheus event-loop windows](/gateway/prometheus#event-loop-observation-windows).

### Harness lifecycle

- `openclaw.harness.duration_ms` (histogram, attrs: `openclaw.harness.id`, `openclaw.harness.plugin`, `openclaw.outcome`, `openclaw.harness.phase` on errors)

### Tool execution and loop detection

- `openclaw.tool.execution.duration_ms` (histogram, attrs: `gen_ai.tool.name`, `openclaw.toolName`, `openclaw.tool.source`, `openclaw.tool.owner`, `openclaw.tool.params.kind`, plus `openclaw.errorCategory` on errors)
- `openclaw.tool.execution.blocked` (counter, attrs: `gen_ai.tool.name`, `openclaw.toolName`, `openclaw.tool.source`, `openclaw.tool.owner`, `openclaw.tool.params.kind`, `openclaw.deniedReason`)
- `openclaw.tool.loop` (counter, attrs: `openclaw.toolName`, `openclaw.loop.level`, `openclaw.loop.action`, `openclaw.loop.detector`, `openclaw.loop.count`, optional `openclaw.loop.paired_tool`; emitted when a repetitive tool-call loop is detected)

Parameter lengths are on tool spans, not on metrics.

### Exec

- `openclaw.exec.duration_ms` (histogram, attrs: `openclaw.exec.target`, `openclaw.exec.mode`, `openclaw.outcome`, `openclaw.failureKind`)

### Audit health

The internal `audit.health` snapshot exports metadata-only, process-wide metrics.
Read [audit accounting and limitations](/gateway/audit#detecting-audit-degradation)
before interpreting them as evidence.

- `openclaw.audit.writer.rows`: cumulative queue row units, attribute `outcome`
  (`accepted`, `rejected_full`, `rejected_stopped`, `rejected_invalid`,
  `acknowledged`, `failed`, `unconfirmed`, `shutdown`).
- `openclaw.audit.writer.retries`, `openclaw.audit.writer.unknown_outcomes`,
  `openclaw.audit.writer.maintenance_errors`: cumulative backoff schedules,
  unknown worker outcomes, and maintenance errors respectively.
- `openclaw.audit.writers`, `openclaw.audit.writer.retrying`: current writer
  and retrying-writer gauges.
- `openclaw.audit.writer.pending_requests`,
  `openclaw.audit.writer.pending_rows`,
  `openclaw.audit.writer.in_flight_rows`: current backlog gauges.
- `openclaw.audit.buffered_run_starts`,
  `openclaw.audit.pending_run_terminals`: recorder-buffer gauges.
- `openclaw.audit.writer.oldest_pending_ms`,
  `openclaw.audit.oldest_buffered_start_ms`: oldest current backlog ages in
  milliseconds, not commit latency.

Only the row-unit counter has a label; the remaining metrics have none.
A new meter receives the process totals; restarting the service on the same
meter and prefix does not recount earlier snapshots.

### Diagnostics internals (memory, payloads, exporter health)

- `openclaw.gc.duration_ms` (histogram, attrs `openclaw.gc.kind`, `openclaw.gc.thread`, optional `openclaw.gc.worker_slot`; elapsed garbage-collection time, not CPU time or a full pause). See [Garbage-collection duration](/gateway/prometheus#garbage-collection-duration).
- `openclaw.payload.large` (counter, attrs: `openclaw.payload.surface`, `openclaw.payload.action`, `openclaw.channel`, `openclaw.plugin`, `openclaw.reason`)
- `openclaw.payload.large_bytes` (histogram, attrs: same as `openclaw.payload.large`)
- `openclaw.memory.rss_bytes` / `openclaw.memory.heap_used_bytes` / `openclaw.memory.heap_total_bytes` / `openclaw.memory.external_bytes` / `openclaw.memory.array_buffers_bytes` (histograms, no attrs; process memory samples)
- `openclaw.memory.pressure` (counter, attrs: `openclaw.memory.level`, `openclaw.memory.reason`)
- `openclaw.session.row.selections` / `openclaw.session.row.selection.rows` (counters, attrs: `kind`, `task`; session lookups and the rows they returned). `kind` is `broad`, `agent`, `store`, `exact`, `session-id`, `parent` or `running-candidate`.
- `openclaw.session.row.selection.resets` (counter, no attrs)
- `openclaw.diagnostic.async_queue.dropped` (counter, attrs: `openclaw.diagnostic.async_queue.drop_class`; diagnostic events dropped under load)
- `openclaw.telemetry.exporter.events` (counter, attrs: `openclaw.exporter`, `openclaw.signal`, `openclaw.status`, optional `openclaw.reason`, optional `openclaw.errorCategory`; exporter starts, stops and failures)
