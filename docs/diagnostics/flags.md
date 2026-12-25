---
summary: "Diagnostics flags for targeted debug logs"
read_when:
  - You need targeted debug logs without raising global logging levels
  - You need to capture subsystem-specific logs for support
title: "Diagnostics flags"
---

Diagnostics flags turn on extra logging for one subsystem without raising
`logging.level` globally.

## How it works

- Set flags in `diagnostics.flags` or the `OPENCLAW_DIAGNOSTICS` environment variable. OpenClaw combines both lists and ignores case.
- `name.*` matches `name` and anything under it. For example, `telegram.*` matches `telegram.http`.
- `*` or `all` enables every flag.
- Changes to `diagnostics.flags` apply without a restart. A flag set in the environment needs one.

<a id="sqlite-worker-timing" />

## Known flags

| Flag                   | Enables                                                              |
| ---------------------- | -------------------------------------------------------------------- |
| `telegram.http`        | Telegram Bot API HTTP error logging                                  |
| `brave.http`           | Brave Search request, response, and cache logging                    |
| `profiler`             | Both the reply profiler and the Codex profiler                       |
| `reply.profiler`       | Reply-stage profiler only                                            |
| `codex.profiler`       | Codex app-server profiler only                                       |
| `health`               | Gateway health check, account, and binding details                   |
| `ingress.timing`       | Session load, model selection, and model catalog timings             |
| `plugin.load-profile`  | Plugin module load timings (environment only)                        |
| `sqlite.worker-timing` | SQLite write request timings in diagnostic events (environment only) |
| `timeline`             | JSONL timeline file (see [below](#timeline-artifacts))               |

## Enable via config

```json
{
  "diagnostics": {
    "flags": ["telegram.http", "brave.http", "health"]
  }
}
```

## Env override (one-off)

```bash
OPENCLAW_DIAGNOSTICS=telegram.http,brave.http
```

Values split on commas or whitespace. Special values:

| Value                       | Effect                                   |
| --------------------------- | ---------------------------------------- |
| `0`, `false`, `off`, `none` | Disable all flags, overriding config too |
| `1`, `true`, `all`, `*`     | Enable every flag                        |

## Profiler flags

OpenClaw always warns about slow replies and slow Codex startup: 5 seconds or more in one stage, or 10 seconds in total. Profiler flags lower these limits to 500 milliseconds and 1 second, and add detail.

```bash
OPENCLAW_DIAGNOSTICS=profiler openclaw gateway run
```

Use `reply.profiler` or `codex.profiler` to enable just one.

## Timeline artifacts

The `timeline` flag writes startup and runtime timing events to a JSONL file:

```bash
OPENCLAW_DIAGNOSTICS=timeline \
OPENCLAW_DIAGNOSTICS_TIMELINE_PATH=/tmp/openclaw-timeline.jsonl \
openclaw gateway run
```

You can also enable `timeline` in `diagnostics.flags`, but the first startup events are then missing. The output path always comes from `OPENCLAW_DIAGNOSTICS_TIMELINE_PATH`; there is no config key for it.

To add event-loop delay samples, also set `OPENCLAW_DIAGNOSTICS_EVENT_LOOP=1`.

Read the file after the process exits, because a killed process can lose the last events. Do not add `model.usage` events to the usage in `provider.request` events; they can repeat the same call.

The timeline contains no prompts or replies. It does contain process ids, plugin ids, provider operation names, and startup error messages, so review it before sharing.

## Where logs go

Flags write to the standard log file. By default:

```
~/.openclaw/logs/openclaw-YYYY-MM-DD.log
```

Named profiles use `~/.openclaw-<profile>/logs/openclaw-<profile>-YYYY-MM-DD.log`. Redaction always applies. See [Logging](/gateway/logging) to change the location, level, or rotation.

## Extract logs

Read the active profile's latest log file:

```bash
openclaw logs --plain
# Named profile example:
openclaw --profile work logs --plain
```

Filter for Telegram HTTP diagnostics:

```bash
openclaw logs --plain --limit 5000 | rg "telegram http error"
```

For Brave Search, filter for `brave http`. Add `--follow` to watch the log while you reproduce the problem. This also works with a [remote Gateway](/cli/logs).

## Notes

- If `logging.level` is `error`, `fatal`, or `silent`, flag output may be hidden. The default `info` is fine.
- `brave.http` logs your search queries, which can be sensitive. It does not log the API key or response bodies.

## Related

- [Gateway diagnostics](/gateway/diagnostics)
- [Gateway troubleshooting](/gateway/troubleshooting)
