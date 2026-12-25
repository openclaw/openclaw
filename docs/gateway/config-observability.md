---
summary: "Observability config: audit, logging, diagnostics, and telemetry keys"
read_when:
  - Turning on audit or diagnostics capture
  - Tuning log level, rotation, or redaction
  - Configuring telemetry export
title: "Configuration — audit, logging, diagnostics, and telemetry"
---

Settings for audit history, logs, diagnostics export, and usage statistics. For other keys, see [Configuration reference](/gateway/configuration-reference).

## Audit

```json5
{
  logging: {
    audit: {
      enabled: true,
      executionIdentity: false,
      messages: "off", // off | direct | all
      profileChanges: false,
    },
  },
}
```

The Gateway records which agent runs and tool calls happened, when, and how they ended. It never records prompts, messages, tool arguments, results, or raw errors. Session keys in the records can contain account or contact IDs.

Records are kept for 30 days, up to 100,000 rows. Read them with [`openclaw audit`](/cli/audit) or the [`audit.activity.list`](/gateway/protocol/ledgers#audit-ledger-rpc) RPC. See [Audit history](/gateway/audit) for what is covered. It is best-effort, not a compliance archive.

Keys under `logging.audit`:

| Key                 | Default | Description                                                                                                                                                                                       |
| ------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enabled`           | `true`  | Record new events. The other keys require it. Existing records stay readable when it is off.                                                                                                      |
| `executionIdentity` | `false` | Record who started each run. Privacy-sensitive.                                                                                                                                                   |
| `messages`          | `"off"` | `"direct"` records direct messages. `"all"` also records groups and channels. Identifiers are replaced with codes that can still link records, so this is not anonymous. Content is never stored. |
| `profileChanges`    | `false` | Record display-name changes in the [admin-only change history](/cli/openclaw#change-history), without the names.                                                                                  |

Changes apply to new activity only.

The old top-level `audit` block is rejected. Run [`openclaw doctor --fix`](/cli/doctor) to move it to `logging.audit`.

---

## Logging

```json5
{
  logging: {
    level: "info",
    file: "~/.openclaw/logs/openclaw.log",
    consoleLevel: "info",
    consoleStyle: "pretty", // pretty | json
    redactPatterns: ["\\bTOKEN\\b\\s*[=:]\\s*([\"']?)([^\\s\"']+)\\1"],
  },
}
```

| Key              | Default                                   | Description                                                                                       |
| ---------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `level`          | `"info"`                                  | File log level.                                                                                   |
| `file`           | `<stateDir>/logs/openclaw-YYYY-MM-DD.log` | Set it for a fixed path. See [log locations](/gateway/logging#where-logs-live).                   |
| `maxFileBytes`   | `104857600` (100 MiB)                      | Size at which the file rotates. Up to five older files are kept.                                  |
| `consoleLevel`   | `"info"`                                  | Console log level. `--verbose` sets it to `debug`.                                                |
| `consoleStyle`   | `"pretty"`                                | `"pretty"` or `"json"`.                                                                           |
| `redactPatterns` | built-in list                             | Patterns to mask in console output, log tails, and exports. Setting it replaces the default list. |

- Dated log files are deleted after 24 hours. Named profiles use `openclaw-<profile>-YYYY-MM-DD.log`.
- On Windows, or when `logs/` cannot be used safely, logs go to a folder under `<stateDir>/tmp/`.
- Log files on disk are not redacted. Protect them like the agent databases.
- Tool arguments, tool results, and session transcripts are not masked either.
- Built-in masking of auth headers, form bodies, and AWS keys cannot be turned off.
- [`openclaw doctor --fix`](/cli/doctor) changes the retired `"compact"` style to `"pretty"` and removes the retired redaction switch.

---

## Diagnostics

```json5
{
  diagnostics: {
    enabled: true,
    flags: ["telegram.*"],

    otel: {
      enabled: false,
      endpoint: "https://otel-collector.example.com:4318",
      tracesEndpoint: "https://traces.example.com/v1/traces",
      metricsEndpoint: "https://metrics.example.com/v1/metrics",
      logsEndpoint: "https://logs.example.com/v1/logs",
      protocol: "http/protobuf",
      headers: { "x-tenant-id": "my-org" },
      serviceName: "openclaw-gateway",
      traces: true,
      metrics: true,
      logs: false,
      logsExporter: "otlp",
      sampleRate: 1.0,
      flushIntervalMs: 5000,
      captureContent: false,
    },

    cacheTrace: {
      enabled: false,
    },
  },
}
```

| Key                                                                | Default                              | Description                                                                             |
| ------------------------------------------------------------------ | ------------------------------------ | --------------------------------------------------------------------------------------- |
| `enabled`                                                          | `true`                               | Turn all diagnostics on or off.                                                         |
| `flags`                                                            | unset                                | Extra log output by area, such as `"telegram.*"` or `"*"`.                              |
| `cacheTrace.enabled`                                               | `false`                              | Log prompt cache traces for embedded runs.                                              |
| `otel.enabled`                                                     | `false`                              | Export OpenTelemetry data. See [OpenTelemetry export](/gateway/opentelemetry).          |
| `otel.endpoint`                                                    | unset                                | Collector URL.                                                                          |
| `otel.tracesEndpoint`, `otel.metricsEndpoint`, `otel.logsEndpoint` | `otel.endpoint`                      | Separate URL for one signal.                                                            |
| `otel.protocol`                                                    | `"http/protobuf"`                    | The only supported protocol. Run `openclaw doctor --fix` to repair an old gRPC setting. |
| `otel.headers`                                                     | unset                                | Extra request headers.                                                                  |
| `otel.serviceName`                                                 | `OTEL_SERVICE_NAME`, then `openclaw` | Service name in exported data.                                                          |
| `otel.traces`, `otel.metrics`, `otel.logs`                         | `true`, `true`, `false`              | Signals to export.                                                                      |
| `otel.logsExporter`                                                | `"otlp"`                             | `"otlp"`, `"stdout"` (one JSON object per line), or `"both"`.                           |
| `otel.sampleRate`                                                  | unset (keeps all)                    | Share of traces to keep, from `0` to `1`.                                               |
| `otel.flushIntervalMs`                                             | SDK default                          | How often data is sent.                                                                 |
| `otel.captureContent`                                              | `false`                              | Include message and tool content. Thinking content is never included.                   |

Environment variables:

| Variable                                                                                                                                       | Effect                                                                                                                              |
| ---------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT`, `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT`                                | Endpoint for one signal when its config key is unset.                                                                               |
| `OTEL_EXPORTER_OTLP_PROTOCOL`, `OTEL_EXPORTER_OTLP_TRACES_PROTOCOL`, `OTEL_EXPORTER_OTLP_METRICS_PROTOCOL`, `OTEL_EXPORTER_OTLP_LOGS_PROTOCOL` | Protocol when `otel.protocol` is unset. The variable for one signal wins. A value other than `http/protobuf` turns off that signal. |
| `OTEL_SEMCONV_STABILITY_OPT_IN=gen_ai_latest_experimental`                                                                                     | Use the newest experimental GenAI span names and attributes.                                                                        |
| `OPENCLAW_OTEL_PRELOADED=1`                                                                                                                    | The host already runs an OpenTelemetry SDK, so OpenClaw does not start its own.                                                     |

---

## Telemetry

```json5
{
  telemetry: {
    enabled: false,
    consentedAt: "2026-08-02T12:00:00.000Z",
  },
}
```

| Key           | Default | Description                                                                                                                       |
| ------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `enabled`     | `false` | Add feature statistics to the daily update check: public channel, provider, and plugin names, and counts of plugins and sessions. |
| `consentedAt` | unset   | When you accepted or declined. Setup does not ask again.                                                                          |

- Change it with `openclaw telemetry on` or `openclaw telemetry off`. `openclaw telemetry show` previews the request.
- `DO_NOT_TRACK=1` turns off feature statistics, but not the update check.
- To stop update checks and update outcome reports too, set `update.checkOnStart: false` or `OPENCLAW_NO_AUTO_UPDATE=1`.
- `OPENCLAW_TELEMETRY_ENDPOINT` sends requests to another URL. The default is `https://telemetry.openclaw.ai/api/latest-version`.

See [Usage telemetry and update checks](/gateway/telemetry) for the full payload and all opt-outs.
