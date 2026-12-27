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

| Signal      | Default | What goes in it                                                                                                        |
| ----------- | ------- | ---------------------------------------------------------------------------------------------------------------------- |
| **Traces**  | on      | Spans for model calls and usage, harness runs, skills, tools, exec, message processing and Gateway requests.           |
| **Metrics** | on      | Token usage, cost, durations, failover, message flow, Talk, queues, sessions, tools, exec, memory and exporter health. |
| **Logs**    | off     | Log records. Bodies are withheld unless content capture is on.                                                         |

Nothing is exported until `diagnostics.otel.enabled` is `true`.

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

| Key                                                 | Type     | Default         | Description                                                                                                                                                                     |
| --------------------------------------------------- | -------- | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `endpoint`                                          | string   | unset           | Base URL for all signals. OpenClaw appends `/v1/traces`, `/v1/metrics` or `/v1/logs`.                                                                                           |
| `tracesEndpoint`, `metricsEndpoint`, `logsEndpoint` | string   | unset           | Exact URL for one signal. Used as is.                                                                                                                                           |
| `protocol`                                          | string   | `http/protobuf` | Only `http/protobuf` is supported.                                                                                                                                              |
| `headers`                                           | object   | unset           | Headers sent to the collector.                                                                                                                                                  |
| `serviceName`                                       | string   | `openclaw`      | Service name on all telemetry.                                                                                                                                                  |
| `traces`, `metrics`                                 | boolean  | `true`          | Turn a signal off.                                                                                                                                                              |
| `logs`                                              | boolean  | `false`         | Turn log export on.                                                                                                                                                             |
| `logsExporter`                                      | string   | `otlp`          | `otlp`, `stdout` or `both`.                                                                                                                                                     |
| `sampleRate`                                        | number   | unset           | Share of root traces to keep, `0.0` to `1.0`. Unset keeps all.                                                                                                                  |
| `flushIntervalMs`                                   | number   | SDK default     | Metric export interval. Minimum `1000`.                                                                                                                                         |
| `metricNamePrefix`                                  | string   | `openclaw.`     | Replaces the prefix of OpenClaw metrics.                                                                                                                                        |
| `captureContent`                                    | boolean  | `false`         | Exports prompt, reply and tool content. Read [Privacy and content capture](/gateway/opentelemetry/privacy-and-trace-context#privacy-and-content-capture) first.                 |
| `captureModelServerAddress`                         | boolean  | `false`         | Adds the selected hostname or IP to model request spans when known. This can disclose private network addresses to trace readers.                                               |
| `controlUi`                                         | boolean  | `false`         | [Traces the Control UI](#trace-the-control-ui) in the browser.                                                                                                                  |
| `httpTraceparentProxies`                            | string[] | unset           | [Continue HTTP traces](/gateway/opentelemetry/privacy-and-trace-context#continue-an-http-or-cli-trace) from these sanitizing proxy IPs or CIDRs if also trusted by the Gateway. |
| `postgresTraceComment`                              | boolean  | `false`         | Adds the [trace parent](/gateway/opentelemetry/spans-and-events#gateway-spans) to sampled PostgreSQL store queries.                                                             |

`metricNamePrefix` includes the separator: `"acme."` exports `openclaw.tokens` as `acme.tokens`, and `""` exports `tokens`. It must start with an ASCII letter, use only letters, digits, underscores, dots, hyphens and slashes, and have at most 128 characters. `gen_ai.*` metrics keep their names. Changing the prefix renames your metric series, so update dashboards and alerts.

### Environment variables

Config keys win over environment variables. A signal-specific variable wins over the shared one.

| Variable                                                                                                                                                                                                                          | Purpose                                                                                                                                                  |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OTEL_EXPORTER_OTLP_ENDPOINT`                                                                                                                                                                                                     | Fallback for `endpoint`.                                                                                                                                 |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT`, `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT`                                                                                                                   | Fallbacks for the matching `*Endpoint` keys.                                                                                                             |
| `OTEL_EXPORTER_OTLP_PROTOCOL`                                                                                                                                                                                                     | Fallback for `protocol`. Any value but `http/protobuf` disables OTLP export.                                                                             |
| `OTEL_EXPORTER_OTLP_TRACES_PROTOCOL`, `OTEL_EXPORTER_OTLP_METRICS_PROTOCOL`, `OTEL_EXPORTER_OTLP_LOGS_PROTOCOL`                                                                                                                   | Same, for one signal. An unsupported value disables only that signal.                                                                                    |
| `OTEL_SERVICE_NAME`                                                                                                                                                                                                               | Fallback for `serviceName`.                                                                                                                              |
| `OTEL_PROPAGATORS`                                                                                                                                                                                                                | Trace header formats. Default `tracecontext,baggage`. `none` turns propagation off. `jaeger` is deprecated.                                              |
| `OTEL_SDK_DISABLED`                                                                                                                                                                                                               | `true` turns off all plugin-owned export, including stdout logs. Trace propagation stays on.                                                             |
| `OTEL_NODE_RESOURCE_DETECTORS`                                                                                                                                                                                                    | Resource detectors: `env`, `host`, `os`, `process`, `serviceinstance`, `all` or `none`. Default: environment, process, host.                             |
| `OTEL_TRACES_SAMPLER`, `OTEL_TRACES_SAMPLER_ARG`                                                                                                                                                                                  | Sampler used when `sampleRate` is unset.                                                                                                                 |
| `OTEL_SPAN_ATTRIBUTE_COUNT_LIMIT`, `OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT`, `OTEL_SPAN_EVENT_COUNT_LIMIT`, `OTEL_SPAN_LINK_COUNT_LIMIT`, `OTEL_SPAN_ATTRIBUTE_PER_EVENT_COUNT_LIMIT`, `OTEL_SPAN_ATTRIBUTE_PER_LINK_COUNT_LIMIT` | Standard span limits.                                                                                                                                    |
| `OTEL_BSP_MAX_QUEUE_SIZE`, `OTEL_BSP_MAX_EXPORT_BATCH_SIZE`, `OTEL_BSP_SCHEDULE_DELAY`, `OTEL_BSP_EXPORT_TIMEOUT`                                                                                                                 | Trace batching. Values must be positive.                                                                                                                 |
| `OTEL_METRIC_EXPORT_INTERVAL`, `OTEL_METRIC_EXPORT_TIMEOUT`                                                                                                                                                                       | Metric export interval and timeout. Values must be positive. `flushIntervalMs` overrides the interval.                                                   |
| `OTEL_NODE_EXPERIMENTAL_SDK_METRICS`                                                                                                                                                                                              | `true` adds the OpenTelemetry SDK's own metrics.                                                                                                         |
| `OTEL_LOG_LEVEL`                                                                                                                                                                                                                  | Not applied by the plugin. A preloaded SDK can use it.                                                                                                   |
| `OTEL_SEMCONV_STABILITY_OPT_IN`                                                                                                                                                                                                   | `gen_ai_latest_experimental` uses the latest GenAI span names, `CLIENT` span kind, and `gen_ai.provider.name` instead of `gen_ai.system`.                |
| `OPENCLAW_OTEL_PRELOADED`                                                                                                                                                                                                         | `1` when another preload or host process already registered OpenTelemetry. The plugin then uses those trace and metric providers and never changes them. |

When several Gateways share a collector, use `service.instance.id` to match Gateway and Control UI spans. By default it identifies the running Gateway process, and `service.version` is the OpenClaw version. For a stable label across restarts, set a unique ID for each Gateway:

```bash
export OTEL_RESOURCE_ATTRIBUTES=service.instance.id=gateway-blue,deployment.environment.name=production
```

`OTEL_RESOURCE_ATTRIBUTES` requires the `env` detector, which is enabled by default. If you customize `OTEL_NODE_RESOURCE_DETECTORS`, keep `env` in the list. Put it after `serviceinstance` if you use both, so your configured ID takes precedence.

### Migrate from Jaeger propagation

Services that read only W3C headers cannot read Jaeger's `uber-trace-id` or `uberctx-*` headers. Switching some services but not others breaks traces.

1. Set `OTEL_PROPAGATORS=jaeger,tracecontext,baggage` on the services that must handle both formats.
2. Check that a request keeps the same trace ID and baggage across each hop.
3. When every service reads W3C headers, set `OTEL_PROPAGATORS=tracecontext,baggage`.

If a preloaded SDK owns propagation, change its configuration instead.

## Sampling and flushing

- **Shutdown and reload:** the plugin waits at most 3 seconds for the collector. If it does not answer, the plugin warns that unsent telemetry may be lost.
- **Log level:** OTLP logs follow `logging.level`. For high volume, sample or filter in your collector.
- **Stdout logs:** set `logsExporter: "stdout"` when your platform already collects stdout. Each line is a JSON object with `ts`, `signal`, `service.name`, severity, body, redacted attributes and trace fields.
- **Matching logs to traces:** JSONL file logs include `traceId`, `spanId`, `parentSpanId` and `traceFlags` when a trace is active.

## Trace the Control UI

Set `diagnostics.otel.controlUi: true` to follow a Control UI click through the Gateway. One trace holds the click, the browser's Gateway requests and the Gateway spans for them. Attachments, avatars and assets are exported as separate traces.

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

- **Who is traced.** Only Control UI clients with `operator.write`. Reload the page to resume tracing after a client switches Gateway, reconnects without that scope, or the option was off.
- **Not available** with `OPENCLAW_OTEL_PRELOADED=1` or `OTEL_SDK_DISABLED=true`.
- **Collector access.** The browser sends its data to the Gateway, which exports it as `<serviceName>-control-ui`. Browser spans inherit the Gateway’s service instance ID, version, namespace, deployment environment name, host name and process ID when available. They do not inherit the machine ID, command arguments or other resource attributes. Browsers never see the collector endpoint.
- **Sampling.** `sampleRate` applies to whole browser sessions. A changed rate applies to new sessions. A sampler that keeps nothing also turns Control UI tracing off.
- **Logs.** With `logs` on and `logsExporter` `otlp` or `both`, JS errors, web vitals and session events become log records with `openclaw.source=control-ui`. Error messages need `captureContent`. See [privacy](/gateway/opentelemetry/privacy-and-trace-context#control-ui-browser-telemetry).

| Browser span                          | What it covers                                                                                                                                                                                                                               |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ui.click`, `ui.keydown`, `ui.submit` | An interaction that starts a Gateway request, including a chat send after preparation. Ends with its last request, or later if the page stays busy. In Chromium it has `ui.longtask.count`, `ui.longtask.total_ms` and `ui.longtask.max_ms`. |
| `gateway.rpc <method>`                | One Gateway request. Failures have `rpc.error_code`. Requests the UI cancels have `rpc.outcome=aborted` and no error status.                                                                                                                 |
| `ui.chat.reply`                       | The wait from sending a chat message until the reply starts. `ui.chat.outcome` is `first_output`, `final`, `error`, `aborted` or `timeout` (after 120 s). An `accepted` event marks when the Gateway accepted the message.                   |
| `ui.gateway.connect`                  | One reconnect, with `ui.gateway.reconnect`, `ui.gateway.retries` and `ui.gateway.error_code`.                                                                                                                                                |

While an interaction still admits requests, requests started within 250 ms of it or its most recent request join that interaction, even when something else triggered them. A newer interaction normally becomes the parent for new requests. An ordinary composer send retains its original submitting interaction through asynchronous preparation for up to 10 seconds, even if you click elsewhere meanwhile. A delayed send does not reopen ordinary request admission. A submission that never sends does not create an interaction span by itself.
