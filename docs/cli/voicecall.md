---
summary: "CLI reference for `openclaw voicecall` (voice-call plugin command surface)"
read_when:
  - You use the voice-call plugin and want every CLI entry point
  - You need flags and defaults for a voicecall subcommand
title: "Voicecall"
---

# `openclaw voicecall`

Place and control phone calls. This command comes from the voice-call plugin.
Install and enable it on the Gateway host first:

```bash
openclaw plugins install @openclaw/voice-call
openclaw plugins enable voice-call
```

See [Voice call plugin](/plugins/voice-call) for provider credentials and webhook
configuration.

Call commands use the running Gateway. If no Gateway is reachable, all except
`steer` run standalone. If the Gateway rejects the request or does not answer in
time, the command fails; check `openclaw gateway status`.

## Subcommands

```bash
openclaw voicecall setup    [--json]
openclaw voicecall smoke    [-t <phone>] [--message <text>] [--mode <m>] [--yes] [--json]
openclaw voicecall call     -m <text> [-t <phone>] [--mode <m>] [--brief <text-or-json> | --brief-file <path>]
openclaw voicecall start    --to <phone> [--message <text>] [--mode <m>] [--brief <text-or-json> | --brief-file <path>]
openclaw voicecall continue --call-id <id> --message <text>
openclaw voicecall speak    --call-id <id> --message <text>
openclaw voicecall steer    --call-id <id> --message <text> [--mode say|guidance]
openclaw voicecall dtmf     --call-id <id> --digits <digits>
openclaw voicecall end      --call-id <id>
openclaw voicecall status   [--call-id <id>] [--json]
openclaw voicecall tail     [--file <path>] [--since <n>] [--poll <ms>]
openclaw voicecall latency  [--file <path>] [--last <n>]
openclaw voicecall expose   [--mode <m>] [--path <p>] [--port <port>] [--serve-path <p>]
```

| Subcommand | Description                                                     |
| ---------- | --------------------------------------------------------------- |
| `setup`    | Show provider and webhook readiness checks.                     |
| `smoke`    | Run readiness checks; place a live test call only with `--yes`. |
| `call`     | Initiate an outbound voice call.                                |
| `start`    | Alias for `call` with `--to` required and `--message` optional. |
| `continue` | Speak a message and wait for the next response.                 |
| `speak`    | Speak a message without waiting for a response.                 |
| `steer`    | Give the agent on an active realtime call a new instruction.    |
| `dtmf`     | Send DTMF digits to an active call.                             |
| `end`      | Hang up an active call.                                         |
| `status`   | Inspect active calls (or one by `--call-id`).                   |
| `tail`     | Tail persisted call records or an explicit custom JSONL log.    |
| `latency`  | Summarize turn latency from call history or a custom JSONL log. |
| `expose`   | Toggle Tailscale serve/funnel for the webhook endpoint.         |

## Setup and smoke

### `setup`

Show readiness checks.

```bash
openclaw voicecall setup
openclaw voicecall setup --json
```

### `smoke`

Runs the same readiness checks. Places a real phone call only when both
`--to` and `--yes` are present.

| Flag               | Default                           | Description                             |
| ------------------ | --------------------------------- | --------------------------------------- |
| `-t, --to <phone>` | (none)                            | Phone number to call for a live smoke.  |
| `--message <text>` | `OpenClaw voice call smoke test.` | Message to speak during the smoke call. |
| `--mode <mode>`    | `notify`                          | Call mode: `notify` or `conversation`.  |
| `--yes`            | `false`                           | Actually place the live outbound call.  |
| `--json`           | `false`                           | Print machine-readable JSON.            |

```bash
openclaw voicecall smoke
openclaw voicecall smoke --to "+15555550123"        # dry run
openclaw voicecall smoke --to "+15555550123" --yes  # live notify call
```

<Note>
For external providers (`plivo`, `telnyx`, `twilio`), `setup` and `smoke` require a public webhook URL from `publicUrl`, a tunnel, or Tailscale exposure. A loopback or private serve fallback is rejected because carriers cannot reach it.
</Note>

## Call lifecycle

### `call`

Initiate an outbound voice call.

| Flag                     | Required | Default           | Description                                                                |
| ------------------------ | -------- | ----------------- | -------------------------------------------------------------------------- |
| `-m, --message <text>`   | yes      | (none)            | Message to speak when the call connects.                                   |
| `-t, --to <phone>`       | no       | config `toNumber` | E.164 phone number to call.                                                |
| `--mode <mode>`          | no       | `conversation`    | Call mode: `notify` (hang up after message) or `conversation` (stay open). |
| `--brief <text-or-json>` | no       | (none)            | Task for the agent, as text or a JSON object.                              |
| `--brief-file <path>`    | no       | (none)            | Task from a UTF-8 JSON file. Not with `--brief`.                           |

```bash
openclaw voicecall call --to "+15555550123" --message "Hello"
openclaw voicecall call -m "Heads up" --mode notify
```

A brief can have up to 16,000 characters. The opening message is still spoken
word for word first. See
[Per-call briefs](/plugins/voice-call/realtime-and-streaming#per-call-briefs-and-errands)
for the schema.

### `start`

Same as `call`, but `--to` is required and `--message` is optional. It also accepts
`--brief` and `--brief-file`.

| Flag               | Required | Default        | Description                              |
| ------------------ | -------- | -------------- | ---------------------------------------- |
| `--to <phone>`     | yes      | (none)         | Phone number to call.                    |
| `--message <text>` | no       | (none)         | Message to speak when the call connects. |
| `--mode <mode>`    | no       | `conversation` | Call mode: `notify` or `conversation`.   |

### `continue`

Speak a message and wait for a response.

Ctrl-C stops waiting. It does not end the call.

| Flag               | Required | Description       |
| ------------------ | -------- | ----------------- |
| `--call-id <id>`   | yes      | Call ID.          |
| `--message <text>` | yes      | Message to speak. |

### `speak`

Speak a message without waiting for a response.

| Flag               | Required | Description       |
| ------------------ | -------- | ----------------- |
| `--call-id <id>`   | yes      | Call ID.          |
| `--message <text>` | yes      | Message to speak. |

### `steer`

Send a new owner instruction to an active realtime call:

```bash
openclaw voicecall steer --call-id "<call-id>" --message "Ask for Tuesday morning"
openclaw voicecall steer --call-id "<call-id>" --mode say --message "Tuesday morning works for us."
```

`guidance` is the default mode. `say` speaks the exact words now. Messages are
limited to 500 characters. A running Gateway is required.

### `dtmf`

Send DTMF digits to an active call.

| Flag                | Required | Description                                      |
| ------------------- | -------- | ------------------------------------------------ |
| `--call-id <id>`    | yes      | Call ID.                                         |
| `--digits <digits>` | yes      | DTMF digits (for example `ww123456#` for waits). |

### `end`

Hang up an active call.

| Flag             | Required | Description |
| ---------------- | -------- | ----------- |
| `--call-id <id>` | yes      | Call ID.    |

### `status`

Inspect active calls.

| Flag             | Default | Description                  |
| ---------------- | ------- | ---------------------------- |
| `--call-id <id>` | (none)  | Restrict output to one call. |
| `--json`         | `false` | Print machine-readable JSON. |

```bash
openclaw voicecall status
openclaw voicecall status --json
openclaw voicecall status --call-id <id>
```

## Logs and metrics

### `tail`

Print the latest call records, then new ones as they arrive. Stop with Ctrl-C.

| Flag            | Default             | Description                                      |
| --------------- | ------------------- | ------------------------------------------------ |
| `--file <path>` | stored call history | Read a custom JSONL log instead.                 |
| `--since <n>`   | `25`                | Records to print first. `0` shows only new ones. |
| `--poll <ms>`   | `250` (minimum 50)  | Poll interval in milliseconds.                   |

### `latency`

Print turn latency and listen wait as JSON: `recordsScanned`, `turnLatency`, and
`listenWait`.

| Flag            | Default             | Description                                |
| --------------- | ------------------- | ------------------------------------------ |
| `--file <path>` | stored call history | Read an existing custom JSONL log instead. |
| `--last <n>`    | `200` (minimum 1)   | Number of recent records to analyze.       |

## Exposing webhooks

### `expose`

Turn Tailscale exposure of the voice webhook on or off, including the audio stream
path when streaming is enabled. The public HTTPS port comes from `tailscale.port`
(default `443`). Funnel supports `443`, `8443`, or `10000`.

| Flag                  | Default                                   | Description                                     |
| --------------------- | ----------------------------------------- | ----------------------------------------------- |
| `--mode <mode>`       | `funnel`                                  | `off`, `serve` (tailnet), or `funnel` (public). |
| `--path <path>`       | config `tailscale.path` or `--serve-path` | Tailscale path to expose.                       |
| `--port <port>`       | config `serve.port` or `3334`             | Local webhook port.                             |
| `--serve-path <path>` | config `serve.path` or `/voice/webhook`   | Local webhook path.                             |

```bash
openclaw voicecall expose --mode serve
openclaw voicecall expose --mode funnel
openclaw voicecall expose --mode off
```

<Warning>
Only expose the webhook endpoint to networks you trust. Prefer Tailscale Serve over Funnel when possible.
</Warning>

## Related

- [CLI reference](/cli)
- [Voice call plugin](/plugins/voice-call)
