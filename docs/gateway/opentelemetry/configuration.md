---
summary: "Signal toggles, the diagnostics.otel field reference, OTEL_* environment variables, and sampling and flushing"
title: "OpenTelemetry configuration"
sidebarTitle: "Configuration"
read_when:
  - You are wiring traces, metrics, or logs into Grafana, Datadog, Honeycomb, New Relic, Tempo, or another OTLP backend
  - You need the endpoint, protocol, header, prefix, or exporter fields for `diagnostics.otel`
  - You are setting sampling, flush intervals, or the `OTEL_*` environment fallbacks
  - You want one trace from a Control UI click to the Gateway work it started
---

## Signals exported

| Signal      | What goes in it                                                                                                                                                                                              |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Metrics** | Counters/histograms for token usage, cost, run duration, failover, skill usage, message flow, Talk events, queue lanes, session state/recovery, tool execution, exec, memory, liveness, and exporter health. |
| **Traces**  | Spans for model usage, model calls, harness lifecycle, skill usage, tool execution, exec, webhook/message processing, context assembly, and tool loops.                                                      |
| **Logs**    | Structured `logging.file` records exported over OTLP or stdout JSONL when `diagnostics.otel.logs` is enabled; log bodies are withheld unless content capture is explicitly enabled.                          |

Toggle `traces`, `metrics`, and `logs` independently. Traces and metrics
default to on when `diagnostics.otel.enabled` is true; logs default to off
and export only when `diagnostics.otel.logs` is explicitly `true`. Log export
defaults to OTLP; set `diagnostics.otel.logsExporter` to `stdout` for JSONL on
stdout, or `both` for both.

<Note>
The shared `endpoint` and `OTEL_EXPORTER_OTLP_ENDPOINT` are bases for all
enabled signals. OpenClaw appends `/v1/traces`, `/v1/metrics`, or `/v1/logs`
to root and custom collector paths. For compatibility with hosted frontends,
a shared endpoint already ending in one of those signal paths keeps that path
for its matching signal and replaces the terminal segment for the others.

Signal-specific `tracesEndpoint`, `metricsEndpoint`, and `logsEndpoint`
settings, plus their matching `OTEL_EXPORTER_OTLP_*_ENDPOINT` fallbacks, are
passed to the exporter as exact URLs. OpenClaw does not append or rewrite their
paths.
</Note>

## Configuration reference

```json5
{
  diagnostics: {
    enabled: true,
    otel: {
      enabled: true,
      endpoint: "http://otel-collector:4318",
      tracesEndpoint: "http://otel-collector:4318/v1/traces",
      metricsEndpoint: "http://otel-collector:4318/v1/metrics",
      logsEndpoint: "http://otel-collector:4318/v1/logs",
      protocol: "http/protobuf",
      serviceName: "openclaw-gateway", // unset falls back to OTEL_SERVICE_NAME, then "openclaw"
      metricNamePrefix: "acme.", // optional; include the separator
      headers: { "x-collector-token": "..." },
      traces: true,
      metrics: true,
      logs: true,
      logsExporter: "otlp", // otlp | stdout | both
      sampleRate: 0.2, // root-span sampler, 0.0..1.0
      flushIntervalMs: 60000, // metric export interval (min 1000ms)
      captureContent: false, // raw model/tool content + session identity (gen_ai.conversation.id, openclaw.session.id) on spans
      controlUi: false, // trace the Control UI in the browser: clicks, requests, JS errors, web vitals
    },
  },
}
```

`metricNamePrefix` replaces the default `openclaw.` prefix only on
OpenClaw-owned metrics. For example, `"acme."` exports `openclaw.tokens` as
`acme.tokens`; set it to `""` to export `tokens` with no prefix. Non-empty
values must start with an ASCII letter, use only letters, digits, underscores,
dots, hyphens, and slashes, and contain at most 128 characters. Set it to
`"acme.openclaw."` if you want `acme.openclaw.tokens`. Standard
semantic-convention metrics such as
`gen_ai.client.token.usage` and `gen_ai.client.operation.duration` keep their
original names. Leave the option unset to preserve every current metric name.
Enabling or changing this option renames the affected metric series, so update
dashboards, alerts, and recording rules that query the old names.

### Environment variables

| Variable                                                                                                                                                                                                                               | Purpose                                                                                                                                                                                                                                                                                                                                                                          |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OTEL_EXPORTER_OTLP_ENDPOINT`                                                                                                                                                                                                          | Fallback for `diagnostics.otel.endpoint` when the config key is unset.                                                                                                                                                                                                                                                                                                           |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` / `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` / `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT`                                                                                                                      | Signal-specific endpoint fallbacks used when the matching `diagnostics.otel.*Endpoint` config key is unset. Signal-specific config wins over signal-specific env, which wins over the shared endpoint.                                                                                                                                                                           |
| `OTEL_SERVICE_NAME`                                                                                                                                                                                                                    | Fallback for `diagnostics.otel.serviceName` when the config key is unset. Default service name is `openclaw`.                                                                                                                                                                                                                                                                    |
| `OTEL_EXPORTER_OTLP_PROTOCOL`                                                                                                                                                                                                          | Shared process-environment fallback used when `diagnostics.otel.protocol` and the signal-specific protocol variable are unset. Only `http/protobuf` enables a plugin-owned OTLP exporter.                                                                                                                                                                                        |
| `OTEL_EXPORTER_OTLP_TRACES_PROTOCOL` / `OTEL_EXPORTER_OTLP_METRICS_PROTOCOL` / `OTEL_EXPORTER_OTLP_LOGS_PROTOCOL`                                                                                                                      | Signal-specific protocol fallbacks used when `diagnostics.otel.protocol` is unset. A nonblank signal-specific value wins over the shared protocol value. Unsupported values disable only that plugin-owned OTLP signal.                                                                                                                                                          |
| `OTEL_PROPAGATORS`                                                                                                                                                                                                                     | Propagators registered for each plugin-owned generation, including when `OTEL_SDK_DISABLED=true`. Defaults to `tracecontext,baggage`; `none` disables automatic propagation. Values are case-insensitive. Unavailable values and deprecated `jaeger` usage emit a plugin warning.                                                                                                |
| `OTEL_SDK_DISABLED`                                                                                                                                                                                                                    | A case-insensitive `true` disables all plugin-owned trace, metric, log, and stdout routes before endpoint, protocol, or TLS setup. Any other value leaves the SDK enabled; unrecognized values emit a plugin warning and fall back to `false`. Async context and `OTEL_PROPAGATORS` remain active.                                                                               |
| `OTEL_NODE_RESOURCE_DETECTORS`                                                                                                                                                                                                         | Selects resource detectors for plugin-owned trace and metric providers. Supported tokens are `env`, `host`, `os`, `process`, and `serviceinstance`; `all` runs them in host, OS, service-instance, process, environment order, while `none` disables detection. The default is environment, process, then host. Explicit OpenClaw service config wins detector attributes.       |
| `OTEL_TRACES_SAMPLER` / `OTEL_TRACES_SAMPLER_ARG`                                                                                                                                                                                      | Standard OpenTelemetry sampler selection used when `diagnostics.otel.sampleRate` is unset. An explicit `sampleRate` remains the higher-precedence OpenClaw sampler.                                                                                                                                                                                                              |
| `OTEL_SPAN_ATTRIBUTE_COUNT_LIMIT` / `OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT` / `OTEL_SPAN_EVENT_COUNT_LIMIT` / `OTEL_SPAN_LINK_COUNT_LIMIT` / `OTEL_SPAN_ATTRIBUTE_PER_EVENT_COUNT_LIMIT` / `OTEL_SPAN_ATTRIBUTE_PER_LINK_COUNT_LIMIT` | Standard OpenTelemetry span limits applied by each plugin-owned tracer provider.                                                                                                                                                                                                                                                                                                 |
| `OTEL_BSP_MAX_QUEUE_SIZE` / `OTEL_BSP_MAX_EXPORT_BATCH_SIZE` / `OTEL_BSP_SCHEDULE_DELAY` / `OTEL_BSP_EXPORT_TIMEOUT`                                                                                                                   | Batch span processor settings for plugin-owned trace export. Values must be positive; invalid values use OpenTelemetry defaults. Export batch size is capped at queue size.                                                                                                                                                                                                      |
| `OTEL_METRIC_EXPORT_INTERVAL` / `OTEL_METRIC_EXPORT_TIMEOUT`                                                                                                                                                                           | Periodic metric export interval and timeout for plugin-owned metrics. Values must be positive; invalid values use OpenTelemetry defaults, and timeout is capped at the active interval. `diagnostics.otel.flushIntervalMs` overrides the interval.                                                                                                                               |
| `OTEL_NODE_EXPERIMENTAL_SDK_METRICS`                                                                                                                                                                                                   | Enables OpenTelemetry SDK self-observation metrics for the private meter, tracer, and batch span processor when set to `true`.                                                                                                                                                                                                                                                   |
| `OTEL_LOG_LEVEL`                                                                                                                                                                                                                       | Owned mode does not replace the process-global OpenTelemetry diagnostic logger because the public SDK APIs expose no generation-private equivalent. A preload or host may configure this variable before OpenClaw starts; the plugin preserves that external diagnostic owner.                                                                                                   |
| `OTEL_SEMCONV_STABILITY_OPT_IN`                                                                                                                                                                                                        | Set to `gen_ai_latest_experimental` to emit the latest GenAI inference span shape: `{gen_ai.operation.name} {gen_ai.request.model}` span names, `CLIENT` span kind, and `gen_ai.provider.name` instead of the legacy `gen_ai.system`. GenAI metrics always use bounded, low-cardinality attributes regardless.                                                                   |
| `OPENCLAW_OTEL_PRELOADED`                                                                                                                                                                                                              | Set to `1` when another preload or host process already registered global OpenTelemetry providers. The plugin consumes external trace, metric, context, propagation, and logger ownership without registering, replacing, disabling, unregistering, or shutting it down. With `OTEL_SDK_DISABLED=true`, external ownership remains active while plugin-owned logs stay disabled. |

Without `OPENCLAW_OTEL_PRELOADED=1`, trace, metric, and log providers are
generation-private. The plugin publishes only its async context manager and
propagator through the public OpenTelemetry APIs, and removes registrations it
installed when the service stops. Stop the service before replacing these globals
with another host SDK; replacing them while it is running is best effort.

### Migrate from Jaeger propagation

If you set `OTEL_PROPAGATORS=jaeger`, coordinate the change with the services
that send and receive your requests. A W3C-only receiver cannot read the
Jaeger `uber-trace-id` or `uberctx-*` headers. A partial switch can break trace
continuity and drop baggage.

For a staged migration, set `OTEL_PROPAGATORS=jaeger,tracecontext,baggage` on
the services that need to handle both formats. Check that a request keeps the
same trace ID and expected baggage across each hop. Once every peer understands
the W3C headers, switch to `tracecontext,baggage`. If a preload owns
propagation, change its configuration instead.

## Sampling and flushing

- **Traces:** `diagnostics.otel.sampleRate` sets a `TraceIdRatioBasedSampler`
  on the root span only (`0.0` drops all, `1.0` keeps all). Unset uses the
  OpenTelemetry SDK default (always-on).
- **Metrics:** `diagnostics.otel.flushIntervalMs` (clamped to a minimum of
  `1000`); unset uses the SDK's periodic-export default.
- **Shutdown:** when the Gateway stops, a hot reload replaces the exporter, or
  a one-shot run ends, the plugin flushes buffered signals and waits at most 3
  seconds for the collector. A collector that is down or slow can't hold
  shutdown longer than that; the plugin logs a warning that unsent telemetry
  may be lost and lets shutdown continue.
- **Logs:** OTLP logs respect `logging.level` (file log level) and use the
  diagnostic log-record redaction path, not console formatting. High-volume
  installs should prefer OTLP collector sampling/filtering over local
  sampling. Set `diagnostics.otel.logsExporter: "stdout"` when your platform
  already ships stdout/stderr to a log processor and you have no OTLP logs
  collector. Stdout records are one JSON object per line with `ts`, `signal`,
  `service.name`, severity, body, redacted attributes, and trusted trace
  fields when available.
- **File-log correlation:** JSONL file logs include top-level `traceId`,
  `spanId`, `parentSpanId`, and `traceFlags` when the log call carries a valid
  diagnostic trace context, letting log processors join local log lines with
  exported spans.
- **Request correlation:** Gateway HTTP requests and WebSocket frames create
  an internal request trace scope. Logs and diagnostic events inside that
  scope inherit the request trace by default, while agent run and model-call
  spans are created as children so provider `traceparent` headers stay on the
  same trace.
- **Model-call correlation:** `openclaw.model.call` spans include safe prompt
  component sizes by default and per-call token attributes when the provider
  result exposes usage. `openclaw.model.usage` remains the run-level
  accounting span for aggregate cost, context, and channel dashboards, and
  stays on the same diagnostic trace when the emitting runtime has trusted
  trace context.

## Trace the Control UI

Set `diagnostics.otel.controlUi: true` to follow a Control UI click through the
Gateway. One trace then holds the click, the browser's Gateway requests, and
the Gateway spans for those requests (`openclaw.gateway.rpc.*` and everything
nested under them). Same-origin fetches (attachments, avatars, assets) are
exported as their own traces.

```json5
{
  diagnostics: {
    otel: {
      enabled: true,
      endpoint: "http://otel-collector:4318",
      traces: true,
      logs: true, // needed for browser errors, web vitals and session events
      sampleRate: 0.25,
      controlUi: true,
    },
  },
}
```

- **Off by default.** While the option is off, the Control UI never downloads
  the browser telemetry code and sends no `traceparent` on its requests.
- **Who is traced.** Only Control UI clients with `operator.write` load the
  browser telemetry, because submitting records to your collector is a write.
  Tracing covers the Gateway that served the page. It stops when the Control UI
  switches to another Gateway or credentials, loses `operator.write` on
  reconnect, or when the Gateway turns the option off, and resumes after a page
  reload. With a preloaded OpenTelemetry SDK (`OPENCLAW_OTEL_PRELOADED=1`) or
  `OTEL_SDK_DISABLED=true` the Gateway owns no exporter for browser records, so
  the Control UI stops tracing at its first refused export.
- **How it works.** The Control UI loads [Grafana Faro](https://grafana.com/oss/faro/)
  after it connects. A click, Enter key or form submit becomes a `ui.click`,
  `ui.keydown` or `ui.submit` span when it starts at least one Gateway request
  within 250 ms. Each request becomes a `gateway.rpc <method>` client span whose
  W3C `traceparent` rides on the WebSocket request frame, so the Gateway's
  request spans join the same trace.
- **Browser spans.**
  - `ui.click`, `ui.keydown`, `ui.submit`: the interaction. It ends when its
    last request ends. In Chromium, main-thread long tasks (over 50 ms) that
    run before that or within 250 ms after it extend the span to their end, and
    the span carries `ui.longtask.count`, `ui.longtask.total_ms` and
    `ui.longtask.max_ms`.
  - `gateway.rpc <method>`: one Gateway request. Failures and timeouts have
    error status and `rpc.error_code`. Requests the Control UI cancels itself,
    such as a superseded history load, have `rpc.outcome=aborted` and no error
    status.
  - `ui.chat.reply`: the wait after sending a chat message, in the same trace
    as the send. It ends when the reply starts to stream, or when the run ends
    first, and records `ui.chat.outcome` (`first_output`, `final`, `error`,
    `aborted`, or `timeout` after 120 s). An `accepted` event marks when the
    Gateway accepted the message.
  - `ui.gateway.connect`: one trace per reconnect, from losing the Gateway
    connection to connected again, with `ui.gateway.reconnect`,
    `ui.gateway.retries` (scheduled reconnect attempts) and the last
    `ui.gateway.error_code`.
- **One exporter.** The browser sends its spans and records to the Gateway over
  the authenticated WebSocket (method `diagnostics.otel.controlUi.export`). The
  Gateway exports them through the same OTLP endpoint, headers and batching as
  its own telemetry, under the service name `<serviceName>-control-ui`. No
  collector endpoint is exposed to browsers.
- **Sampling.** The browser samples whole Faro sessions at
  `diagnostics.otel.sampleRate`. Requests from an unsampled session carry no
  trace context, and the Gateway samples them as before. A changed rate applies
  to new browser sessions. Without `sampleRate`, every browser session is
  sampled. A sampler that starts no traces (`sampleRate: 0`, or
  `OTEL_TRACES_SAMPLER` `always_off` or `parentbased_always_off`) keeps Control
  UI tracing off.
- **Logs.** With `diagnostics.otel.logs` enabled, browser JS errors, web vitals
  and session or view events become OTLP log records with
  `openclaw.source=control-ui`, under the Gateway's service name. They use the
  OTLP log exporter (`logsExporter` `otlp` or `both`); stdout JSONL carries
  Gateway logs only. A record raised while a click span is open carries that
  span's trace ID. Error messages are exported only with
  `diagnostics.otel.captureContent`; see
  [privacy](/gateway/opentelemetry/privacy-and-trace-context#control-ui-browser-telemetry).
- **Limits.** Each batch accepts at most 512 spans and 200 log items.
  A Gateway request that starts inside a click's window is attributed to that
  click, even when a push event triggered it.

The JS Self-Profiling API (function-level samples for slow interactions) is not
collected.
