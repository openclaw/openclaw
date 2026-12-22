---
summary: "Expose OpenClaw diagnostics as Prometheus text metrics through the diagnostics-prometheus plugin"
title: "Prometheus metrics"
sidebarTitle: "Prometheus"
read_when:
  - You want Prometheus, Grafana, VictoriaMetrics, or another scraper to collect OpenClaw Gateway metrics
  - You need the Prometheus metric names and label policy for dashboards or alerts
  - You want metrics without running an OpenTelemetry collector
---

OpenClaw can expose diagnostics metrics through the official
`diagnostics-prometheus` plugin. The plugin renders a Prometheus text endpoint
at:

```text
GET /api/diagnostics/prometheus
```

Content type is `text/plain; version=0.0.4; charset=utf-8`, the standard
Prometheus exposition format.

<Warning>
The route uses Gateway authentication (operator scope, trusted-operator surface) and requires the caller's effective scopes to include `operator.read` (implied by `operator.write` or `operator.admin`). Do not expose it as a public unauthenticated `/metrics` endpoint. Scrape it through the same auth path you use for other operator APIs.
</Warning>

For traces, logs, OTLP push, and OpenTelemetry GenAI semantic attributes, see [OpenTelemetry export](/gateway/opentelemetry).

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
            allow: ["diagnostics-prometheus"],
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
  </Step>
  <Step title="Restart the Gateway">
    The HTTP route is registered at plugin startup, so reload after enabling.

    ```bash
    openclaw gateway restart
    ```

  </Step>
  <Step title="Scrape the protected route">
    Send the same gateway auth your operator clients use:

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

<Note>
`diagnostics.enabled` defaults to `true`; set it to `false` only in tightly constrained environments. When it is `false` at exporter startup, the plugin still registers the HTTP route, but no diagnostic events or runtime identity are recorded, so the response is empty.
</Note>

## Key metrics

These are the metrics most dashboards and alerts use. The
[Prometheus metric catalog](/gateway/prometheus-metrics) lists every core metric
family, its type, its label-set ceiling, and its description; it is generated
from the plugin source.

| Metric                                          | Type      | Labels                                                                                   | Use                                                                     |
| ----------------------------------------------- | --------- | ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `openclaw_gateway_build_info`                   | gauge     | `process_instance_id`, optional `build_id`                                               | Identify the process and build serving the scrape.                      |
| `openclaw_run_completed_total`                  | counter   | `channel`, `model`, `outcome`, `provider`, `trigger`                                     | Agent runs completed, by outcome.                                       |
| `openclaw_run_duration_seconds`                 | histogram | `channel`, `model`, `outcome`, `provider`, `trigger`                                     | Agent run latency.                                                      |
| `openclaw_model_call_total`                     | counter   | `api`, `error_category`, `model`, `observation_unit`, `outcome`, `provider`, `transport` | Model requests or synthetic agent turns, by outcome.                    |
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

### Sessions and active work

`openclaw_sessions_active` counts running and queued sessions with the same
live-run projection as `sessions.list` with `activeOnly: true`. It covers the
full operator roster, including global and unknown sessions, before pagination.

`openclaw_gateway_active_work` reports:

| `kind`        | Meaning                                                                                |
| ------------- | -------------------------------------------------------------------------------------- |
| `agentRuns`   | Admitted agent run contexts, including work that is not visible in the session roster. |
| `chatRuns`    | Registered chat runs that have not been aborted or requested registration cleanup.     |
| `queuedTurns` | Queued chat turns that have not been aborted.                                          |

Do not sum these categories. Zero does not by itself mean the Gateway can
suspend. Before the Gateway projection is ready, and after it stops, the series
are absent.

`openclaw_session_state_total` is a cumulative counter of state observations
since exporter start, not a current session count. Use `rate()` on it.
`openclaw_session_queue_depth` is the latest observed queue depth of one
session, not total queued work.

Queue metrics use a closed `lane` vocabulary: `main`, `system-agent`,
`system-agent-inference`, `cron`, `cron-nested`, `hook-dispatch`, `background`,
`restart-recovery`, `subagent`, `active-memory`, `nested`, `session`, `cli`,
`context-engine-turn-maintenance`, `voice`, `talk`,
`workboard`, `facetime`, and `unknown`. `openclaw_queue_lane_size` is the last
observed depth of one lane in a class, not the sum of all lanes.

### Model calls

`observation_unit="request"` measures one provider request.
`observation_unit="turn"` measures a synthetic Claude Code or Codex CLI agent
turn that can contain several provider requests. Keep these series separate
when you compare latency.

`openclaw_model_call_total{observation_unit="request",outcome="error"}` includes
requests interrupted by Stop, so it is not a provider failure count. Prometheus
does not expose the failure kind. To count aborts, use the OpenTelemetry
[`openclaw.model_call.duration_ms` histogram](/gateway/opentelemetry/model-calls-and-metrics#model-usage)
with `openclaw.failureKind="aborted"`.

### Runtime identity

`openclaw_gateway_build_info` has value `1`. `process_instance_id` is the same
UUID that `system.info` returns and changes when the process restarts.
`build_id` matches `hello.server.buildId` and is omitted when it is unknown.
Use the sample from the same scrape to split counter intervals at process
changes. Restarting only the exporter resets its counters but keeps the process
identity.

### Gateway RPC timing

Gateway RPC metrics cover valid authenticated WebSocket requests, including
requests that are rejected later. Method labels contain exact core and plugin
method names, `other` for unregistered requests, or `unknown` for unrecognized
dedicated worker RPCs.

| Histogram                                     | Measures                                                        |
| --------------------------------------------- | --------------------------------------------------------------- |
| `openclaw_gateway_rpc_first_response_seconds` | Request receipt until the sender accepts the first frame.       |
| `openclaw_gateway_rpc_admission_seconds`      | Request receipt until handler invocation.                       |
| `openclaw_gateway_rpc_handler_seconds`        | Handler invocation until return or throw.                       |
| `openclaw_gateway_rpc_queue_wait_seconds`     | Operator request start-queue wait only, not command lane waits. |

These are elapsed times, not CPU time. They exclude CLI startup, connection and
authentication setup, and event-loop delay before dispatch. An unfinished
handler has no sample yet: compare request counts, completed timings, and
event-loop windows when you investigate a timeout.

The four RPC timing histograms use these finite upper bounds, in seconds:

```text
0.005, 0.01, 0.0125, 0.015, 0.02, 0.025, 0.03, 0.04, 0.05, 0.06, 0.08,
0.1, 0.125, 0.15, 0.2, 0.25, 0.3, 0.4, 0.5, 0.6, 0.8,
1, 1.25, 1.5, 2, 2.5, 3, 4, 5, 6, 8,
10, 12.5, 15, 20, 25, 30, 60, 120, 300, 600
```

### Control UI interaction timing

When `diagnostics-prometheus` is enabled with `diagnostics.enabled: true`, the Control UI automatically records click-to-visible-paint latency (from the user input event to the `requestAnimationFrame` after the visible state/DOM update) and sends batches every ~10 seconds over the authenticated Gateway WebSocket via `diagnostics.prometheus.controlUi.interactions`.

- **Metric:** `openclaw_control_ui_interaction_seconds{interaction,outcome}` with buckets `0.025, 0.05, 0.1, 0.2, 0.5, 1, 2, 5` seconds.
- **Labels:** fixed low-cardinality enums only — `interaction` (currently recorded by Control UI: `app_open`, `reconnect`, `switch_session`, `send`, `stop`, `search_palette`, `search_session`, `session_edit`, `settings_open`, `approval_resolve`; the exporter allowlist also reserves `create_session`, `sidebar_update`, and `other`) and `outcome` (`ok`, `error`, `timeout`, `abandoned`). In-flight interactions interrupted when the tab hides or detaches are recorded as `abandoned` with their elapsed time so slow tails are never silently dropped.
- **Privacy:** batches contain only `{ interaction, outcome, durationMs }`. No message content, session keys, titles, URLs, or user text are sent or retained.

Run, harness-run, model-call, and message-dispatch duration histograms use the
standard bounds through 600 seconds plus 900, 1800, and 3600 seconds. The
exporter uses classic Prometheus text histograms, not native histograms. During
a rolling upgrade, do not pool targets with different bucket layouts in
`histogram_quantile`.

### Request attribution

`openclaw_gateway_rpc_client_requests_total{method,client_kind}` attributes all
RPC methods by handshake `client_kind`: `control-ui`, `macos`, `ios` (including
watchOS), `android`, `cli` (including TUI), `node`, or `other`. This is
self-identification, never authorization.

The list counters attribute frequent reads. `source="wire"` is a client request
frame; `source="internal"` is a server-dispatched request, such as a
connection's initial model snapshot.

| Metric                                        | Labels                                                                                                                                                                                                                 |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `openclaw_models_list_requests_total`         | `source`; `view` (`default`, `configured`, `provider-config`, `all`, `other`); `scope` (`session`, `auth-profile`, `agent`, `global`)                                                                                  |
| `openclaw_sessions_list_requests_total`       | `client_kind`, `source`; `caller_source` (UI caller tag or `unspecified`); `row_mode` (`full`, `compact`, `dashboard`, `sidebar`, `other`); `filter` (`search`, `children`, `owner`, `involving`, `active`, `general`) |
| `openclaw_sessions_list_response_bytes_total` | Same labels plus `rows_outcome` (`unchanged`, `delta`, `full-no-base`, `full-with-base`, `not-sidebar`)                                                                                                                |
| `openclaw_chat_history_requests_total`        | `client_kind`, `source`; `shape` (`receipt`, `pending`, `older`, `cursor`, `anchor`, `tail`); `limit_bucket` (`<=20`, `<=80`, `<=200`, `>200`; default 200); `outcome` (`delta`, `reset`, `page`)                      |
| `openclaw_cron_list_requests_total`           | `source`; `scope` (`session`, `agent`, `global`); `compact` (`true`, `false`); `page` (`first`, `append`)                                                                                                              |

`scope` records which parameter is present, not the authorized result. When
several `scope`, `shape`, or `filter` values apply, the first one in the listed
order wins. Model, session, and cron list request counters include requests rejected
later; chat history counters include only successful replies.

#### Chat history reset reasons

`openclaw_chat_history_resets_total{shape,reason}` counts replies that told the
client to reload its history instead of sending only what was new:

| `reason`             | The Gateway reset because                                         |
| -------------------- | ----------------------------------------------------------------- |
| `transcript-edit`    | saved history was rewritten after the client last read it         |
| `invalid-cursor`     | the client's position is unreadable or belongs to another session |
| `missing-transcript` | the session has no readable saved history                         |
| `unsupported`        | this session cannot send partial updates in its current state     |
| `too-large`          | there was too much new history for one update                     |
| `history-marker`     | a session reset, compaction, or branch change was recorded        |
| `display-refresh`    | a new entry changes how earlier messages are shown                |
| `pending-error`      | a failed attempt may still be replaced by a retry                 |
| `unknown`            | no reason was recorded                                            |

### WebSocket events

`openclaw_gateway_ws_events_total{event}` counts outbound event frames once per
socket, so a broadcast to ten sockets counts ten frames.
`openclaw_gateway_ws_event_bytes_total{event}` sums encoded JSON frame bytes
before WebSocket framing or compression, and
`openclaw_gateway_ws_event_wire_bytes_total{event}` sums payload bytes after
compression. None of these counters proves client receipt. `event` is a known
protocol event name or `other`.

`openclaw_gateway_ws_event_frame_bytes{event,le}` is a bucket counter, not a
histogram family. Its bounds are `256`, `512`, `1024`, `2048`, `4096`, `8192`,
`16384`, `65536`, and `+Inf` bytes. Use the metric name directly with
`histogram_quantile`, without a `_bucket` suffix.

Presence counters split traffic by `mode`: `delta`, `reset`, or `legacy`.
Session event counters use `event` (`sessions.changed` or `session.message`),
`reason` (the change reason, lifecycle phase, or message role), and `delivery`
(`subscribed` for exact `sessions.messages.subscribe` subscribers, otherwise
`roster`).

### Worktree preparation

`openclaw_worktree_preparation_seconds` records each managed checkout or sandbox
preparation, including failures:

- `kind`: `managed` or `sandbox`.
- `template`: `warm`, `cold`, `unavailable`, or `reused`.
- `outcome`: `returned` or `threw`.
- `phase`: `total`, or one of `allocate`, `checkout`, `setup`,
  `templatePrepare`, `templateApply`, `snapshot`, `synchronizeCanonical`,
  `synchronizeProjection`, `workspaceLayout`, and `containerStart`.

Only entered phases are recorded. Nested phases are inclusive: do not sum them.

### Control UI documents

`openclaw_control_ui_document_duration_seconds` measures the Control UI HTML
handler. Its only label is `stage`: `auth_grants`, `identity_avatar`,
`plugin_catalog`, `git_branch`, `preferences`, `render`, or `total`. Preparation
stages run in parallel: do not add them. `total` starts at handler entry and
includes asset resolution; neither `render` nor `total` includes queueing before
the handler or delivery to the browser. HEAD requests record `render` and
`total`. The JSON bootstrap endpoint and static assets do not contribute samples.

### Session diff stages

`openclaw_diff_stage_seconds` records local `sessions.diff` and `checkout.diff`
reads below the one-second slow-log threshold, with `method`, `outcome`
(`cache-hit` or `cache-miss`), and `stage` (`admission`, `checkout-resolve`,
`cache-validate`, `worker-queue`, `git-wall`, or `encode`). Stages can overlap:
do not add them to estimate request latency. `openclaw_diff_cache_misses_total`
explains misses with a fixed `reason`, such as `cold`, `evicted`, `pending`,
`oversized`, a `no-revision-*` cause, or a `revision-changed-*` component.

### Chat startup stages

`openclaw_gateway_rpc_stage_seconds{method="chat.startup",phase}` records
completed startup work:

| Phase                | Observation                                                            |
| -------------------- | ---------------------------------------------------------------------- |
| `session_entry`      | Exact session row preparation and initial access check                 |
| `pending_inputs`     | Pending-input page and orphaned-input reconciliation                   |
| `history_page`       | Transcript page read and display projection                            |
| `startup_projection` | Command preparation and optional settled model projections             |
| `projection_final`   | Final session row readiness, access revalidation and response assembly |
| `session_info`       | Synchronous session snapshot presentation                              |

Phases can overlap. Use the RPC handler duration for the request total.

### Catalog list stages

For `sessions.catalog.list`, `openclaw_gateway_rpc_stage_seconds` uses these
phases:

| Phase                | Observation                                                                          |
| -------------------- | ------------------------------------------------------------------------------------ |
| `projection_initial` | Initial shared projection readiness, when the request must await it                  |
| `planning`           | Synchronous creation and freezing of the leader's provider-planning snapshot         |
| `provider`           | Leader enumeration, including provider admission, awaited source work and completion |
| `coalesced`          | A follower awaiting the existing enumeration for the same caller and request         |
| `projection_final`   | Shared projection readiness required after enumeration                               |
| `delivery`           | Synchronous final projection, visibility filtering and response callback             |

Each entered phase records one elapsed observation, including when it throws.
`openclaw_gateway_rpc_stage_thread_cpu_seconds` records current-thread CPU for
`planning` and `delivery` only.

### Event-loop observation windows

The Gateway health monitor samples the event loop every 20 milliseconds and
completes a window after at least one second, or sooner for a delay warning.
`openclaw_gateway_event_loop_delay_max_seconds` records each window's maximum
delay, and `openclaw_gateway_event_loop_observed_seconds_total` sums the seconds
those windows cover. Histogram counts are window counts, not stall counts, and
quantiles describe window maxima. Collection starts when the exporter runs and
does not backfill.

`openclaw_gateway_main_thread_stall_seconds{task}` records main-thread tasks
that last at least 250 milliseconds, with buckets at 0.25, 0.5, 1, 2.5, 5, and
10 seconds. `task` comes from code-owned work scopes. The histogram appears
only after the first recorded stall.

`openclaw_liveness_cpu_core_ratio` measures whole-process CPU in core
equivalents and can exceed `1`. See
[CPU pressure and event-loop delay](/gateway/health#cpu-pressure-and-event-loop-delay).

### Garbage collection duration

`openclaw_gc_duration_seconds` records elapsed garbage collection time for the
main isolate and instrumented workers:

- `kind`: `scavenge` (minor), `mark_sweep_compact` (major), `incremental`, or
  `weak_processing`.
- `thread`: `main`, or an allowlisted worker script basename (`other` if
  unknown).
- `reason`: Node's callback flag, such as `all_external_memory`, or `other`.
- `slot`: `1` through `64` for Code Mode Node workers.

Each observation is one GC entry, not CPU time or a guaranteed stop-the-world
pause. The histogram is absent until the first observation, so absence does
not prove zero GC. Bun does not report native GC samples.
OpenTelemetry's `openclaw.gc.duration_ms` uses the matching `openclaw.gc.kind`,
`openclaw.gc.thread`, and optional `openclaw.gc.worker_slot` attributes.

`openclaw_heap_used_after_major_gc_bytes` records used heap after the latest
major collection, and `openclaw_heap_used_after_major_gc_timestamp_seconds`
records when that sample was received. Under a large old-space limit, a minimum
of `heap_used` over a time window is not a leak signal; compare fresh
post-major-GC samples instead.

### Memory and workers

`openclaw_memory_bytes` exposes `rss`, `heap_total`, `heap_used`, `external`,
`array_buffers`, `worker_heap_total`, and `worker_heap_used`. `array_buffers` is
included in `external`; do not add them. On Linux,
`openclaw_process_anonymous_memory_bytes` reports `RssAnon` (`kind="rss"`) and
`VmSwap` (`kind="swap"`); other platforms omit it.

Compare `openclaw_worker_heap_sampled_count` with `openclaw_worker_count` to
detect partial worker samples. Both have an unlabeled aggregate series and
per-`script` series: select `{script!=""}` when you sum script series.
`openclaw gateway call diagnostics.lanes --json` also reports `workerCount`,
`postgresBridgeCount`, `workerPoolCount`, and `workerPools` (the 100 largest live
pools, each with `poolId`, `script`, and `workerCount`). Do not add
`postgresBridgeCount` to `workerCount`: direct bridges are in both.

### Heap headroom and a sustained-pressure alert

On Node, heap headroom gauges use `thread="main"` or a bounded worker script
name:

| Metric                                        | Meaning                                                                                              |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `openclaw_heap_size_limit_bytes`              | V8 heap limit; the smallest limit among fresh workers of a script                                    |
| `openclaw_heap_used_ratio`                    | Used heap divided by its limit; the largest ratio among fresh workers of a script                    |
| `openclaw_heap_old_generation_after_gc_bytes` | `old_space` plus `large_object_space` at the last observed major GC; the largest among fresh workers |
| `openclaw_heap_old_generation_after_gc_ratio` | That post-GC byte count divided by the isolate's limit; the largest ratio among fresh workers        |

The post-GC gauges are absent until a major collection is observed. Bun omits
these V8-specific gauges. Use the exported ratios directly: dividing grouped
bytes by grouped limits can combine different workers. A starting alert rule:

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

Enabling Prometheus alone exports core metrics, not every plugin's metrics. To add a plugin's counters, gauges, and histograms to the same scrape, set `plugins.entries.<id>.allowMetrics` to `true` for **that plugin**. If omitted or `false`, its `api.metrics` is undefined. Other plugins are unaffected.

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

This controls plugin-published metrics, not core measurements or a plugin's own HTTP routes. Anyone who can read the shared scrape can read these metrics; don't put secrets or personal identifiers in labels. The opt-in does not enable the plugin or an exporter. An opted-in plugin can register before Prometheus starts. Samples recorded with no listener are discarded, not buffered. Starting or stopping the exporter does not require the producer to restart. Today only `diagnostics-prometheus` exports these families.

Plugin code can use the optional API:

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

- The host prefixes every family with `openclaw_plugin_<plugin id>_`; non `[a-z0-9_]` characters in the id become `_`. The example above exports `openclaw_plugin_my_plugin_retain_total` for a plugin with id `my-plugin`. Two plugins cannot register the same exported name, and a histogram also reserves its `_bucket`, `_sum` and `_count` names, so no other family (from the same plugin or another) can use them.
- Names match `[a-z][a-z0-9_]*`, counters end in `_total`, label names are declared up front, and histogram buckets are finite and strictly ascending. `register()` throws on an invalid declaration, so the error shows up when the plugin loads.
- Every sample must carry exactly the declared labels. A sample with other labels is dropped and the plugin logger warns once per family. Label values that fail the low-cardinality policy (`[A-Za-z0-9_.:-]`, up to 120 characters) are exported as `other`.
- A counter `inc(labels, 0)` exports that label set at 0 before its first event, so `rate()`, `increase()` and `absent()` can tell an idle label set from a missing one. On an existing label set it changes nothing. The label set counts against the family limit like any other.
- Plugin families use the shared total capacity, each family keeps at most 128 label sets, and drops appear in `openclaw_prometheus_family_series_dropped_total{family="openclaw_plugin_..."}`. All families compete for actual retained entries; unused per-family capacity is not withheld.
- Samples are recorded only while the exporter runs and reset when it stops, like core metrics. Record from runtime paths (routes, services, hooks): the exporter starts after plugins register.
- Samples are accepted only while the recording plugin instance is the published one. During a reload the replacement instance can register the same families without disturbing the live one, but samples it records before the reload commits (from `register()` or a service start) are dropped, and the live instance keeps recording. If the reload fails and the previous instance is restored, its families and recorders keep working without registering again.
- Calling `register()` again from the same instance replaces that instance's families: a family left out disappears from the next scrape, and recorders from the earlier call stop recording. A family whose type, help, labels or buckets changed across a reload starts over under its new shape once the reload commits: when the previous instance is disposed, or at the first new sample, whichever comes first.
- When a plugin instance is disposed (disabled, uninstalled, or replaced by a committed reload), the families no other instance of that plugin still declares are dropped from the scrape and their names are released. Its retained recorders stop recording, and `register()` on its retained `api.metrics` throws.
- The TypeScript type is `NonNullable<OpenClawPluginApi["metrics"]>`; the SDK exports no separate name for it.

## Label policy

Prometheus labels stay bounded and low-cardinality. The exporter does not emit raw diagnostic identifiers such as `runId`, `sessionKey`, `sessionId`, `callId`, `toolCallId`, message IDs, chat IDs, or provider request IDs. Label values that fail OpenClaw's low-cardinality character policy are replaced with `unknown`, `other`, or `none`, depending on the metric. Labels that look like scoped agent session keys are also replaced with `unknown`.

Prometheus output never contains:

- prompt text, response text, tool inputs, tool outputs, system prompts
- Talk transcripts, audio payloads, call ids, room ids, handoff tokens, turn ids, and raw session ids
- raw provider request IDs
- session keys and session IDs
- hostnames, file paths, secret values

### Series cap and overflow

The exporter retains at most **16,576 aggregate label sets** across counters,
gauges, and histograms. Each histogram label set uses one entry, regardless of
its bucket count; each bound of `openclaw_gateway_ws_event_frame_bytes` uses its
own entry. Each family also has its own ceiling, listed in the
[metric catalog](/gateway/prometheus-metrics). Ceilings do not reserve capacity,
so at total saturation a new label set can be refused in any family.

Existing series keep updating when a budget is full. Refused new label sets
increment `openclaw_prometheus_series_dropped_total` and
`openclaw_prometheus_family_series_dropped_total{family="..."}`, and the exporter
logs one warning per affected family per process. These counters count refused
observations, not unique label sets, and reset when the exporter stops. The
exporter never raises its cap automatically.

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
Prefer `gen_ai_client_token_usage` for cross-provider dashboards: it follows the OpenTelemetry GenAI semantic conventions and is consistent with metrics from non-OpenClaw GenAI services.
</Tip>

## Choosing between Prometheus and OpenTelemetry export

OpenClaw supports both surfaces independently. You can run either, both, or neither.

<Tabs>
  <Tab title="diagnostics-prometheus">
    - **Pull** model: Prometheus scrapes `/api/diagnostics/prometheus`.
    - No external collector required.
    - Authenticated through normal Gateway auth.
    - Surface is metrics only (no traces or logs).
    - Best for stacks already standardized on Prometheus + Grafana.

  </Tab>
  <Tab title="diagnostics-otel">
    - **Push** model: OpenClaw sends OTLP/HTTP to a collector or OTLP-compatible backend.
    - Surface includes metrics, traces, and logs.
    - Bridges to Prometheus through an OpenTelemetry Collector (`prometheus` or `prometheusremotewrite` exporter) when you need both.
    - See [OpenTelemetry export](/gateway/opentelemetry) for the full catalog.

  </Tab>
</Tabs>

## Troubleshooting

<AccordionGroup>
  <Accordion title="Empty response body">
    - Check that `diagnostics.enabled` is not set to `false` in config (it defaults to `true`).
    - Confirm the plugin is enabled and loaded with `openclaw plugins list --enabled`.
    - Generate some traffic; counters and histograms only emit lines after at least one event.

  </Accordion>
  <Accordion title="401 / unauthorized">
    The endpoint requires the Gateway operator scope (`auth: "gateway"` with `gatewayRuntimeScopeSurface: "trusted-operator"`). Use the same token or password Prometheus uses for any other Gateway operator route. There is no public unauthenticated mode.
  </Accordion>
  <Accordion title="403 `missing scope: operator.read`">
    The caller authenticated, but its effective operator scopes do not include `operator.read`. This happens when an identity-bearing auth mode such as `trusted-proxy` maps the scraper to a [named role](/gateway/operator-scopes) whose scope ceiling excludes reads. Grant the scraper role `operator.read` (or `operator.write` / `operator.admin`, which imply it).
  </Accordion>
  <Accordion title="`openclaw_prometheus_series_dropped_total` is climbing">
    A family ceiling or the hard total cap is full. Inspect `openclaw_prometheus_family_series_dropped_total` and the once-per-family warning to identify affected metrics. Check the family's label count and the total retained label sets. The exporter drops new label sets without rewriting them; unused capacity in other families does not block admission.
  </Accordion>
  <Accordion title="Prometheus shows stale series after a restart">
    The plugin keeps state in memory only. After a Gateway restart, counters reset to zero and gauges restart at their next reported value. Use PromQL `rate()` and `increase()` to handle resets cleanly.
  </Accordion>
</AccordionGroup>

## Related

- [Prometheus metric catalog](/gateway/prometheus-metrics) — every core metric family, generated from source
- [Diagnostics export](/gateway/diagnostics) — local diagnostics zip for support bundles
- [Health and readiness](/gateway/health) — `/healthz` and `/readyz` checks
- [Logging](/gateway/logging) — file-based logging
- [OpenTelemetry export](/gateway/opentelemetry) — OTLP push for traces, metrics, and logs
