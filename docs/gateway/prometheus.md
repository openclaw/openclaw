---
summary: "Expose OpenClaw diagnostics as Prometheus text metrics through the diagnostics-prometheus plugin"
title: "Prometheus metrics"
sidebarTitle: "Prometheus"
read_when:
  - You want Prometheus, Grafana, VictoriaMetrics, or another scraper to collect OpenClaw Gateway metrics
  - You need the Prometheus metric names and label policy for dashboards or alerts
  - You want metrics without running an OpenTelemetry collector
---

The official `diagnostics-prometheus` plugin serves OpenClaw metrics in the Prometheus text format at:

```text
GET /api/diagnostics/prometheus
```

<Warning>
The route uses Gateway authentication and requires `operator.read`. Do not expose it as a public `/metrics` endpoint.
</Warning>

For traces, logs or OTLP push, see [OpenTelemetry export](/gateway/opentelemetry). You can run both plugins at the same time.

## Quick start

<Steps>
  <Step title="Install the plugin">
    ```bash
    openclaw plugins install @openclaw/diagnostics-prometheus
    ```
  </Step>
  <Step title="Enable the plugin">
    <Tabs>
      <Tab title="Config">
        ```json5
        {
          plugins: {
            entries: {
              "diagnostics-prometheus": { enabled: true },
            },
          },
          diagnostics: {
            enabled: true,
          },
        }
        ```
      </Tab>
      <Tab title="CLI">
        ```bash
        openclaw plugins enable diagnostics-prometheus
        ```
      </Tab>
    </Tabs>

    Non-empty `plugins.allow` lists need `diagnostics-prometheus`.

  </Step>
  <Step title="Restart the Gateway">
    ```bash
    openclaw gateway restart
    ```

  </Step>
  <Step title="Scrape the protected route">
    Use your Gateway token:

    ```bash
    curl -H "Authorization: Bearer $OPENCLAW_GATEWAY_TOKEN" \
      http://127.0.0.1:18789/api/diagnostics/prometheus
    ```

  </Step>
  <Step title="Wire Prometheus">
    ```yaml
    # prometheus.yml
    scrape_configs:
      - job_name: openclaw
        scrape_interval: 30s
        metrics_path: /api/diagnostics/prometheus
        authorization:
          credentials_file: /etc/prometheus/openclaw-gateway-token
        static_configs:
          - targets: ["openclaw-gateway:18789"]
    ```
  </Step>
</Steps>

Keep `diagnostics.enabled` at its default, `true`. With `false`, the response is empty.

## Key metrics

These are the metrics most dashboards and alerts use. For every metric, see the [Prometheus metric catalog](/gateway/prometheus-metrics).

| Metric                                          | Type      | Labels                                                                                   | Use                                                                     |
| ----------------------------------------------- | --------- | ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `openclaw_gateway_build_info`                   | gauge     | `process_instance_id`, optional `build_id`                                               | Identify the process and build serving the scrape.                      |
| `openclaw_run_completed_total`                  | counter   | `channel`, `model`, `outcome`, `provider`, `trigger`                                     | Agent runs completed, by outcome.                                       |
| `openclaw_run_duration_seconds`                 | histogram | `channel`, `model`, `outcome`, `provider`, `trigger`                                     | Agent run latency.                                                      |
| `openclaw_model_call_total`                     | counter   | `api`, `error_category`, `model`, `observation_unit`, `outcome`, `provider`, `transport` | Requests or turns by outcome, with optional [purpose](#model-calls).    |
| `openclaw_model_call_duration_seconds`          | histogram | same as `openclaw_model_call_total`                                                      | Model request or synthetic turn latency.                                |
| `openclaw_model_failover_total`                 | counter   | `from_model`, `from_provider`, `lane`, `reason`, `suspended`, `to_model`, `to_provider`  | Model failovers.                                                        |
| `openclaw_model_tokens_total`                   | counter   | `agent`, `channel`, `model`, `provider`, `token_type`                                    | Reported token usage.                                                   |
| `openclaw_gen_ai_client_token_usage`            | histogram | `model`, `provider`, `token_type`                                                        | Token usage per call, following the OpenTelemetry GenAI conventions.    |
| `openclaw_model_cost_usd_total`                 | counter   | `agent`, `channel`, `model`, `provider`                                                  | Estimated model spend in USD.                                           |
| `openclaw_tool_execution_total`                 | counter   | `error_category`, `outcome`, `params_kind`, `tool`, `tool_owner`, `tool_source`          | Tool executions, by outcome.                                            |
| `openclaw_tool_execution_duration_seconds`      | histogram | same as `openclaw_tool_execution_total`                                                  | Tool execution latency.                                                 |
| `openclaw_message_received_total`               | counter   | `channel`, `source`                                                                      | Inbound messages received.                                              |
| `openclaw_message_delivery_total`               | counter   | `channel`, `delivery_kind`, `error_category`, `outcome`                                  | Outbound message deliveries, by outcome.                                |
| `openclaw_webhook_error_total`                  | counter   | `channel`, `webhook`                                                                     | Webhook processing errors.                                              |
| `openclaw_sessions_active`                      | gauge     | `state` (`running`, `queued`)                                                            | Current session load.                                                   |
| `openclaw_gateway_active_work`                  | gauge     | `kind` (`agentRuns`, `chatRuns`, `queuedTurns`)                                          | Current Gateway work. Categories overlap.                               |
| `openclaw_queue_lane_wait_seconds`              | histogram | `lane`                                                                                   | Time work waits in a command lane.                                      |
| `openclaw_gateway_rpc_requests_total`           | counter   | `method`                                                                                 | Authenticated Gateway WebSocket requests.                               |
| `openclaw_gateway_rpc_first_response_seconds`   | histogram | `method`                                                                                 | Time until the first response frame for a request.                      |
| `openclaw_gateway_event_loop_delay_max_seconds` | histogram | none                                                                                     | Maximum event-loop delay per Gateway health-monitor window.             |
| `openclaw_liveness_warning_total`               | counter   | `reason`                                                                                 | Diagnostic liveness warnings.                                           |
| `openclaw_memory_bytes`                         | gauge     | `kind`                                                                                   | Process and main-isolate memory.                                        |
| `openclaw_heap_old_generation_after_gc_ratio`   | gauge     | `thread`                                                                                 | Retained V8 heap as a share of its limit. Use for heap-pressure alerts. |
| `openclaw_session_stuck_total`                  | counter   | `reason`, `state`                                                                        | Stale session bookkeeping with no active work.                          |
| `openclaw_prometheus_series_dropped_total`      | counter   | none                                                                                     | New series refused because a series budget is full.                     |
| `openclaw_diagnostic_async_queue_dropped_total` | counter   | `drop_class`                                                                             | Diagnostic observations dropped because the async queue was full.       |
| `openclaw_control_ui_interaction_seconds`       | histogram | `interaction`, `outcome`                                                                 | Control UI click-to-visible-paint latency from real browsers.           |

### Audit health

The internal `audit.health` snapshot supplies the following metadata-only metrics:

- `openclaw_audit_writer_rows_total{outcome}`: cumulative writer row units.
- `openclaw_audit_writer_retries_total`,
  `openclaw_audit_writer_unknown_outcomes_total`,
  `openclaw_audit_writer_maintenance_errors_total`: cumulative backoff schedules,
  unknown worker outcomes, and maintenance errors.
- `openclaw_audit_writers`, `openclaw_audit_writer_retrying`: writer counts.
- `openclaw_audit_writer_pending_requests`,
  `openclaw_audit_writer_pending_rows`,
  `openclaw_audit_writer_in_flight_rows`: current backlog.
- `openclaw_audit_buffered_run_starts`,
  `openclaw_audit_pending_run_terminals`: recorder buffers outside that queue.
- `openclaw_audit_writer_oldest_pending_seconds`,
  `openclaw_audit_oldest_buffered_start_seconds`: monotonic backlog ages.

The fixed `outcome` values and reset/uncertainty rules are defined in
[audit health](/gateway/audit#detecting-audit-degradation).
Repeated snapshots do not increment these counters again. Queue acceptance,
acknowledgement, and abandonment are not counts of newly persisted or confirmed
lost database rows. All metrics except the row-unit counter have no labels.

### Sessions and active work

`openclaw_sessions_active` counts all running and queued sessions.

`openclaw_gateway_active_work` counts work by `kind`: `agentRuns` (all agent runs, including ones without a visible session), `chatRuns` and `queuedTurns`. The kinds overlap, so do not add them. Zero does not prove that the Gateway is idle.

- `openclaw_session_state_total` is a counter of state changes, not a session count. Use `rate()`.
- `openclaw_session_queue_depth` and `openclaw_queue_lane_size` show the last observed value of one session or lane, not a total.
- `lane` is one of `main`, `system-agent`, `system-agent-inference`, `cron`, `cron-nested`, `hook-dispatch`, `background`, `restart-recovery`, `subagent`, `active-memory`, `nested`, `session`, `cli`, `context-engine-turn-maintenance`, `voice`, `talk`, `workboard`, `facetime` or `unknown`.

### Model calls

The counter and duration histogram include `purpose` when a call reports a known utility task, such as `session-activity-summary` for Activity recaps or `conversation-label` for titles.

To exclude Activity recaps from an error rate, add `purpose!="session-activity-summary"` to both the error count and the total. This keeps calls without a purpose, including older samples. A missing label does not prove a user was waiting.

`observation_unit="request"` is one provider request. `observation_unit="turn"` is a whole Claude Code or Codex turn that can contain several requests. Do not mix them when you compare latency.

Errors include requests that a user stopped, so `outcome="error"` is not a provider failure count. OpenTelemetry can separate them with [`openclaw.failureKind="aborted"`](/gateway/opentelemetry/model-calls-and-metrics#model-usage).

### Runtime identity

`openclaw_gateway_build_info` always has the value `1`. `process_instance_id` changes when the Gateway restarts and matches `system.info`. `build_id` matches `hello.server.buildId`.

### Gateway RPC timing

These cover signed-in WebSocket requests, including rejected ones. `method` is the method name, or `other` or `unknown` for unrecognized ones.

| Histogram                                     | Measures                                          |
| --------------------------------------------- | ------------------------------------------------- |
| `openclaw_gateway_rpc_first_response_seconds` | Request received until the first response is sent |
| `openclaw_gateway_rpc_admission_seconds`      | Request received until its handler starts         |
| `openclaw_gateway_rpc_handler_seconds`        | Time in the handler                               |
| `openclaw_gateway_rpc_queue_wait_seconds`     | Time in the start queue, not in command lanes     |

These are elapsed times. They do not include connecting, signing in or CLI startup. A request that has not finished has no handler sample yet.

`openclaw_gateway_rpc_failures_total{method,error_code}` counts the error responses that Gateway RPC diagnostics record. Unlike `openclaw_gateway_rpc_outcomes_total`, it also counts an error frame sent after a first reply, such as the real failure of a long operation that first answered `accepted`. `method` follows the same rule as above. `error_code` is a protocol code such as `UNAVAILABLE` or `INVALID_REQUEST`, or `other`. Rank methods by their rate of error responses, here filtered to `UNAVAILABLE`:

```promql
topk(10, sum by (method) (rate(openclaw_gateway_rpc_failures_total{error_code="UNAVAILABLE"}[5m])))
```

The counter counts error responses when they are sent, and `openclaw_gateway_rpc_requests_total` counts requests when they arrive. A long operation can fail in a later window than the one it started in, so treat the two as independent rates, not as a failure ratio. `UNAVAILABLE` covers both failed work and expected refusals. The counter includes `connect` refusals on the validated connect paths, such as during startup, a suspension or a restart. It does not include a dedicated worker's refused hello, or a first frame that is not a valid `connect` request: those replies have no RPC diagnostics event.

### Control UI interaction timing

`openclaw_control_ui_interaction_seconds{interaction,outcome}` measures the time from a click to the visible result, in real browsers. It is recorded when the plugin is enabled.

- `interaction`: `app_open`, `reconnect`, `switch_session`, `send`, `stop`, `search_palette`, `search_session`, `session_edit`, `settings_open` or `approval_resolve`.
- `outcome`: `ok`, `error`, `timeout` or `abandoned` (the tab was hidden first).

Browsers send only these two values and the duration.

### Request attribution

`openclaw_gateway_rpc_client_requests_total{method,client_kind}` shows which clients call which methods. `client_kind` is `control-ui`, `macos`, `ios`, `android`, `cli`, `node` or `other`, as declared by the client.

These counters explain frequent reads. `source="wire"` is a client request, and `source="internal"` is one the Gateway made itself.

| Metric                                        | Labels                                                                                                                                                                                                                 |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `openclaw_models_list_requests_total`         | `source`; `view` (`default`, `configured`, `provider-config`, `all`, `other`); `scope` (`session`, `auth-profile`, `agent`, `global`)                                                                                  |
| `openclaw_sessions_list_requests_total`       | `client_kind`, `source`; `caller_source` (UI caller tag or `unspecified`); `row_mode` (`full`, `compact`, `dashboard`, `sidebar`, `other`); `filter` (`search`, `children`, `owner`, `involving`, `active`, `general`) |
| `openclaw_sessions_list_response_bytes_total` | Same labels plus `rows_outcome` (`unchanged`, `delta`, `full-no-base`, `full-with-base`, `not-sidebar`)                                                                                                                |
| `openclaw_chat_history_requests_total`        | `client_kind`, `source`; `shape` (`receipt`, `pending`, `older`, `cursor`, `anchor`, `tail`); `limit_bucket` (`<=20`, `<=80`, `<=200`, `>200`; default 200); `outcome` (`delta`, `reset`, `page`)                      |
| `openclaw_chat_history_resets_total`          | `shape`; `reason` (`transcript-edit`, `invalid-cursor`, `missing-transcript`, `unsupported`, `too-large`, `history-marker`, `display-refresh`, `pending-error`, `unknown`)                                             |
| `openclaw_cron_list_requests_total`           | `source`; `scope` (`session`, `agent`, `global`); `compact` (`true`, `false`); `page` (`first`, `append`)                                                                                                              |

When several `scope`, `shape` or `filter` values apply, the first one listed is used. The history counters include only successful replies.

### WebSocket events

These counters have an `event` label and count once per connection, so a broadcast to ten clients counts ten times. They do not prove that a client received the event.

| Metric                                       | Measures                                                                                                               |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `openclaw_gateway_ws_events_total`           | Events sent                                                                                                            |
| `openclaw_gateway_ws_event_bytes_total`      | Uncompressed bytes                                                                                                     |
| `openclaw_gateway_ws_event_wire_bytes_total` | Bytes after compression                                                                                                |
| `openclaw_gateway_ws_event_frame_bytes`      | Counts by size, with `le` from `256` to `65536` and `+Inf`. Use it in `histogram_quantile` without a `_bucket` suffix. |

The presence counters (`openclaw_gateway_ws_presence_*`) have `mode`: `delta`, `reset` or `legacy`. The session event counters (`openclaw_gateway_ws_session_event_*`) have `event`, `reason` and `delivery`: `subscribed` for clients subscribed to that session, otherwise `roster`.

### Worktree preparation

`openclaw_worktree_preparation_seconds` measures how long it takes to prepare a checkout or sandbox:

- `kind`: `managed` or `sandbox`
- `template`: `warm`, `cold`, `unavailable` or `reused`
- `outcome`: `returned` or `threw`
- `phase`: `total`, `allocate`, `checkout`, `setup`, `templatePrepare`, `templateApply`, `snapshot`, `synchronizeCanonical`, `synchronizeProjection`, `workspaceLayout` or `containerStart`

Phases can contain each other, so do not add them.

### Stage timings

These break one operation into stages. Stages can overlap, so use `total` or the RPC handler time for the whole.

<a id="control-ui-documents" />
<a id="session-diff-stages" />
<a id="chat-startup-stages" />
<a id="catalog-list-stages" />

| Operation                                   | Metric                                                                                        | Stages                                                                                                                       |
| ------------------------------------------- | --------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Control UI page                             | `openclaw_control_ui_document_duration_seconds{stage}`                                        | `auth_grants`, `identity_avatar`, `plugin_catalog`, `git_branch`, `preferences`, `render`, `total`                           |
| Session and checkout diffs under one second | `openclaw_diff_stage_seconds{method,outcome,stage}`; `outcome` is `cache-hit` or `cache-miss` | `admission`, `checkout-resolve`, `cache-validate`, `worker-queue`, `git-wall`, `encode`                                      |
| Opening a chat                              | `openclaw_gateway_rpc_stage_seconds{method="chat.startup",phase}`                             | `session_entry`, `pending_inputs`, `history_page`, `startup_projection`, `projection_final`, `session_info`                  |
| Session catalog                             | `openclaw_gateway_rpc_stage_seconds{method="sessions.catalog.list",phase}`                    | `projection_initial`, `planning`, `provider`, `coalesced` (waiting for an identical request), `projection_final`, `delivery` |

`openclaw_diff_cache_misses_total{reason}` explains diff cache misses. `openclaw_gateway_rpc_stage_thread_cpu_seconds` has the CPU time of the catalog's `planning` and `delivery` stages.

### Event-loop observation windows

The Gateway measures event-loop delay in windows of about one second.

| Metric                                               | Measures                                                                            |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `openclaw_gateway_event_loop_delay_max_seconds`      | Longest delay in each window. Its count is a number of windows, not of stalls.      |
| `openclaw_gateway_event_loop_observed_seconds_total` | Time the windows cover                                                              |
| `openclaw_gateway_main_thread_stall_seconds{task}`   | Tasks that blocked the main thread for 250 ms or more. Missing until the first one. |
| `openclaw_liveness_cpu_core_ratio`                   | CPU cores used by the whole process. Can exceed `1`.                                |

See [CPU pressure and event-loop delay](/gateway/health#cpu-pressure-and-event-loop-delay).

### Garbage collection duration

`openclaw_gc_duration_seconds` measures elapsed garbage-collection time, not CPU time or a full pause:

- `kind`: `scavenge` (minor), `mark_sweep_compact` (major), `incremental` or `weak_processing`
- `thread`: `main`, a worker script name, or `other`
- `reason`: Node's reason, or `other`
- `slot`: `1` to `64`, for Code Mode workers

It is missing until the first collection, and always missing on Bun.

To look for a memory leak, compare `openclaw_heap_used_after_major_gc_bytes` over time. `openclaw_heap_used_after_major_gc_timestamp_seconds` tells you how old the sample is.

### Memory and workers

`openclaw_memory_bytes` has `kind` `rss`, `heap_total`, `heap_used`, `external`, `array_buffers`, `worker_heap_total` and `worker_heap_used`. `external` already includes `array_buffers`. On Linux, `openclaw_process_anonymous_memory_bytes` adds `kind` `rss` and `swap`.

If `openclaw_worker_heap_sampled_count` is lower than `openclaw_worker_count`, the worker totals are partial. Both also have one series per `script`; select `{script!=""}` when you add those.

For worker pools, run `openclaw gateway call diagnostics.lanes --json`.

### Heap headroom and a sustained-pressure alert

With `thread="main"` or a worker script name. For workers, each metric shows the one closest to its limit. Not available on Bun.

| Metric                                        | Meaning                                             |
| --------------------------------------------- | --------------------------------------------------- |
| `openclaw_heap_size_limit_bytes`              | V8 heap limit                                       |
| `openclaw_heap_used_ratio`                    | Used heap divided by the limit                      |
| `openclaw_heap_old_generation_after_gc_bytes` | Memory still in use after the last major collection |
| `openclaw_heap_old_generation_after_gc_ratio` | The same, divided by the limit                      |

Use the exported ratios, not your own division, because the byte values can come from different workers. A starting alert rule:

```yaml
groups:
  - name: openclaw-heap
    rules:
      - alert: OpenClawSustainedHeapPressure
        expr: openclaw_heap_old_generation_after_gc_ratio > 0.70
        for: 10m
        labels:
          severity: warning
        annotations:
          summary: "OpenClaw retained heap exceeds 70% of its V8 limit"
          description: "Inspect heap headroom, worker coverage, GC duration, and external memory before reducing the heap limit."
```

## Plugin metric families

Plugins can publish their own metrics. They are exported only when you set `plugins.entries.<id>.allowMetrics: true` for that plugin (default `false`):

```json5
{
  plugins: {
    entries: {
      "diagnostics-prometheus": { enabled: true },
      "my-plugin": { enabled: true, allowMetrics: true },
    },
  },
}
```

Everyone who can scrape sees these metrics.

### Publish metrics from a plugin

`api.metrics` is undefined unless `allowMetrics` is on:

```ts
const metrics = api.metrics?.register({
  families: [
    { name: "retain_total", type: "counter", help: "Retains by outcome", labels: ["outcome"] },
    {
      name: "recall_seconds",
      type: "histogram",
      help: "Recall latency",
      buckets: [0.05, 0.1, 0.5, 1, 5],
    },
  ],
});
metrics?.counter("retain_total").inc({ outcome: "ok" });
metrics?.histogram("recall_seconds").observe({}, 0.12);
```

- Families get the prefix `openclaw_plugin_<plugin id>_`, with other characters in the ID replaced by `_`. The example exports `openclaw_plugin_my_plugin_retain_total`.
- Names match `[a-z][a-z0-9_]*` and must be unique. Counters end in `_total`. Histogram buckets must be finite and ascending. `register()` throws on an invalid declaration.
- Send exactly the declared labels, or the sample is dropped with a warning. Values that do not match `[A-Za-z0-9_.:-]` or exceed 120 characters become `other`. Never put secrets or personal data in labels.
- Each family can have 128 label sets. `openclaw_prometheus_family_series_dropped_total` counts the refused ones.
- `inc(labels, 0)` creates a series at 0, so `rate()` and `absent()` work before the first event.
- Samples count only while the exporter runs. Record them from routes, services or hooks, not while the plugin loads.
- Calling `register()` again replaces all of the plugin's families.
- The TypeScript type is `NonNullable<OpenClawPluginApi["metrics"]>`.

## Label policy

Metrics never contain prompts, replies, tool inputs or outputs, transcripts, audio, session keys, any run, session, call, message, chat or request IDs, hostnames, file paths or secrets. A label value that could identify something is replaced by `unknown`, `other` or `none`.

### Series cap and overflow

The exporter has **16,576 shared label sets** and the per-family limits in the [metric catalog](/gateway/prometheus-metrics). Model calls with a `purpose` label have a separate allowance of 128 label sets for the counter and 128 for the histogram, shared across utility tasks. They cannot use up ordinary call capacity. This brings the maximum to 16,832 label sets.

When a limit is reached, existing series keep updating and new ones are refused. `openclaw_prometheus_series_dropped_total` and `openclaw_prometheus_family_series_dropped_total{family}` count refused samples, and the Gateway log names the family once.

## PromQL recipes

```promql
# Gateway RPC requests per second by method
sum by (method) (rate(openclaw_gateway_rpc_requests_total[5m]))

# 95th percentile first-response latency by method
histogram_quantile(
  0.95,
  sum by (le, method) (rate(openclaw_gateway_rpc_first_response_seconds_bucket[5m]))
)

# Polling attribution by client
sum by (method, client_kind) (
  rate(openclaw_gateway_rpc_client_requests_total{method=~"cron.list|models.list"}[5m])
)

# Reported total tokens per second by provider (5-minute average, not engine throughput)
sum by (provider) (rate(openclaw_model_tokens_total{token_type="total"}[5m]))

# Spend (USD) over the last hour, by model
sum by (model) (increase(openclaw_model_cost_usd_total[1h]))

# 95th percentile model run duration
histogram_quantile(
  0.95,
  sum by (le, provider, model)
    (rate(openclaw_run_duration_seconds_bucket[5m]))
)

# Queue wait time SLO (95p under 2s)
histogram_quantile(
  0.95,
  sum by (le, lane) (rate(openclaw_queue_lane_wait_seconds_bucket[5m]))
) < 2

# Current session load
sum(openclaw_sessions_active)

# p50 raw event frame size by event; use 0.90 for p90
histogram_quantile(0.50,
  sum by (event, le) (rate(openclaw_gateway_ws_event_frame_bytes[5m])))

# Skill usage, split by bounded source
sum by (skill, source) (increase(openclaw_skill_used_total[24h]))

# Dropped Prometheus series (cardinality alarm)
increase(openclaw_prometheus_series_dropped_total[15m]) > 0

# Families losing new label sets (do not sum this with the aggregate counter)
sum by (family) (increase(openclaw_prometheus_family_series_dropped_total[15m])) > 0

# Completed windows whose maximum delay exceeded one second
increase(openclaw_gateway_event_loop_delay_max_seconds_count[5m])
  - increase(openclaw_gateway_event_loop_delay_max_seconds_bucket{le="1"}[5m])

# GC collections and elapsed GC seconds per second, by kind and thread
sum by (kind, thread) (rate(openclaw_gc_duration_seconds_count[5m]))
sum by (kind, thread) (rate(openclaw_gc_duration_seconds_sum[5m]))
```

<Tip>
Prefer `openclaw_gen_ai_client_token_usage` for cross-provider dashboards: it follows the OpenTelemetry GenAI semantic conventions and is consistent with metrics from non-OpenClaw GenAI services.
</Tip>

<a id="choosing-between-prometheus-and-opentelemetry-export" />

## Troubleshooting

| Problem                                          | Fix                                                                                                                                                     |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Empty response                                   | Check that `diagnostics.enabled` is not `false` and that `openclaw plugins list --enabled` shows the plugin. Metrics appear only after the first event. |
| `401`                                            | Send a valid Gateway token or password. There is no unauthenticated mode.                                                                               |
| `403 missing scope: operator.read`               | The scraper's [role](/gateway/operator-scopes) does not allow reads. Give it `operator.read`.                                                           |
| `openclaw_prometheus_series_dropped_total` rises | A [limit](#series-cap-and-overflow) is full. Find the family in `openclaw_prometheus_family_series_dropped_total`.                                      |
| Counters drop to zero                            | The Gateway restarted. Use `rate()` and `increase()`.                                                                                                   |

## Related

- [Prometheus metric catalog](/gateway/prometheus-metrics) — every core metric family, generated from source
- [Diagnostics export](/gateway/diagnostics) — local diagnostics zip for support bundles
- [Health and readiness](/gateway/health) — `/healthz` and `/readyz` checks
- [Logging](/gateway/logging) — file-based logging
- [OpenTelemetry export](/gateway/opentelemetry) — OTLP push for traces, metrics, and logs
