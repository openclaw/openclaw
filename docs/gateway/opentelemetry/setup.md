---
summary: "Install and enable diagnostics-otel, see which processes export, check exporter health, and turn export off"
title: "Set up OpenTelemetry export"
sidebarTitle: "Setup"
read_when:
  - You want to send OpenClaw model usage, message flow, or session metrics to an OpenTelemetry collector
  - You need to know whether a Gateway run, a one-shot local run, or `openclaw agent exec` exports telemetry
  - You are checking exporter health, or turning the export pipeline off
---

## Quick start

```bash
openclaw plugins install @openclaw/diagnostics-otel
```

```json5
{
  plugins: {
    entries: {
      "diagnostics-otel": { enabled: true },
    },
  },
  diagnostics: {
    enabled: true,
    otel: {
      enabled: true,
      endpoint: "http://otel-collector:4318",
      protocol: "http/protobuf",
      serviceName: "openclaw-gateway",
      traces: true,
      metrics: true,
      logs: true,
      sampleRate: 0.2,
      flushIntervalMs: 60000,
    },
  },
}
```

Or enable the plugin from the CLI: `openclaw plugins enable diagnostics-otel`.

If you have a non-empty `plugins.allow` list, add `diagnostics-otel` to it.

With the plugin loaded, changes to `diagnostics.enabled` and `diagnostics.otel` apply without a restart.

<Note>
`diagnostics.otel.protocol` accepts only `http/protobuf`. If your config still has the retired `grpc` value, run [`openclaw doctor --fix`](/cli/doctor). If Doctor cannot tell which included file to change, it lists the files for you to edit.
</Note>

## Which processes export

| Command                                           | Exports?                                                                                   |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Gateway, including `openclaw agent` turns it runs | Yes                                                                                        |
| `openclaw agent --local`                          | Yes. With JSON output, stdout JSONL logs are suppressed so stdout holds only the response. |
| `openclaw agent exec`                             | No. Use one of the commands above when you need telemetry.                                 |

A slow or unreachable collector delays the exit of a `--local` run by at most a few seconds. The plugin then warns that unsent telemetry may be lost.

## Exporter health

`openclaw doctor` and `openclaw status --all` show the running Gateway's latest exporter state for each signal and transport. They show whether an endpoint was configured, whether logs go to stdout, and whether a preloaded OpenTelemetry SDK owns the export. Failures appear as fixed reason categories. Endpoints, headers and raw errors are never shown.

## Without an exporter

Plugins can use diagnostic events without `diagnostics-otel`:

```json5
{
  diagnostics: { enabled: true },
}
```

For targeted debug output, use diagnostics flags. They ignore case and support wildcards such as `telegram.*` and `*`:

```json5
{
  diagnostics: { flags: ["telegram.http"] },
}
```

Or as a one-off env override:

```bash
OPENCLAW_DIAGNOSTICS=telegram.http,telegram.payload openclaw gateway
```

Output goes to the standard log file, redacted. See [Diagnostics flags](/diagnostics/flags).

## Disable

```json5
{
  diagnostics: { otel: { enabled: false } },
}
```

You can also run `openclaw plugins disable diagnostics-otel`.

To turn off all plugin-owned export for one process and keep trace propagation, set an environment variable:

```bash
OTEL_SDK_DISABLED=true openclaw gateway
```
