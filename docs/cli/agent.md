---
summary: "CLI reference for Gateway-backed `openclaw agent` turns and isolated `agent exec` runs"
read_when:
  - You want to run one agent turn from scripts (optionally deliver reply)
  - You want a strict, ephemeral one-shot agent run for CI
title: "Agent"
---

# `openclaw agent`

Run one agent turn through the Gateway. The explicit `--local` flag and `agent exec` are the embedded execution paths.

When a `--local` error points you to logs, the terminal names the local log file or says file logging is off or unavailable. `openclaw logs --follow` follows the Gateway instead.

Pass at least one session selector: `--to`, `--session-key`, `--session-id`, or `--agent`. Blank or whitespace-only selector values are rejected, even when another selector is valid. Omit an unused selector instead of passing an empty value.

## Sessions

- An existing `--session-id` keeps the agent whose storage holds it, even when `session.store` uses one fixed JSON locator and the stored key is `global` or `unknown`.
- For a new `--session-id`, the session key is normalized but the transcript ID keeps its original spelling. Resume mixed-case IDs with the same `--session-id`, including through `--local`.
- Configured idle and daily resets append a reset boundary and keep the transcript ID. Earlier messages stay available for transcript recall and session-memory indexing. `--local --session-id` resume bypasses automatic expiry; the Gateway still applies its reset policy.
- For Gateway-backed turns, the Gateway resolves `--session-id`. If the ID does not exist, the Gateway creates a resumable session under the selected agent. This requires a Gateway that advertises named-session creation; update and restart an older Gateway first.

A session created this way has no chat type, so it gets no [memory audience](/plugins/sdk-overview/memory-and-context#memory-audience) for owner-private or conversation memory. For new work on the same Gateway, create a standalone session with `openclaw gateway call sessions.create --params '{"agentId":"<agent-id>"}'` and pass the returned `key` to `openclaw agent --session-key`. `openclaw agent exec` instead starts a separate local session with temporary state by default.

### ACP agents

When the selected agent sets `agents.entries.<id>.runtime.type: "acp"`, the Gateway runs the turn through the ACP runtime with that agent's [ACP runtime defaults](/tools/acp-agents/bindings#runtime-defaults-per-agent). This needs ACP policy to allow the turn and the agent's harness, and a loaded ACP backend such as `acpx`. These turns do not need `agents.defaults.model`.

- A session that still follows the agent's default model becomes an ACP session on its first eligible turn. The harness opens in the session's working directory (its managed worktree when it has one), otherwise in `runtime.acp.cwd`, the agent's `cwd`, or its workspace.
- Sessions with `read-only`, `guarded`, or `workspace` permissions, and sandboxed sessions, stay on the built-in runtime because ACP harnesses run on the Gateway host under their own permissions.
- A session with a different effective model, or with its own saved or previous built-in runtime, stays on the built-in runtime. `/model default` makes a not-yet-run session eligible; for a session that already ran natively, use a new `--session-id` or `/acp spawn`.
- `--local` runs, native subagent runs, and runs with an explicit `--model` do not place new ACP sessions. An existing ACP session keeps running through ACP, even with `--model`; use a new session for a built-in run.

## Exit status and output

A completed turn exits `0`. Error, timeout, and cancellation outcomes exit `1`, after any text or JSON result is written. When the CLI stops waiting for a yielded turn's subagents while they keep running (an explicit `--timeout` or a dropped connection), it exits `75`: the work continues and its result is added to the session. `SIGINT` and `SIGTERM` keep their [signal exit status](#signals-and-connection-loss).

The CLI prints Gateway warnings for the accepted run to stderr, so `--json` keeps stdout machine-readable. A tool can fail even when the turn completes, and a tool-failure warning does not hide a later provider failure. Existing usage-limit and reset details appear before the tool warning.

Related: [Agent send tool](/tools/agent-send)

## `agent exec`

`openclaw agent exec` runs one embedded agent turn without a Gateway. It is the recommended headless entry point for CI and coding automation: it owns setup, cleanup, output, and process status.

```bash
openclaw agent exec "Run the focused tests and fix failures"
openclaw agent exec --message-file task.md --cwd ./repo
cat task.md | openclaw agent exec --message-file - --json
```

By default the command creates a temporary state directory and removes it after cleanup. It uses your ordinary OpenClaw config, so configured providers, credentials, and `agentRuntime` harness selection apply. `--cwd` defaults to the process working directory and sets both the agent workspace and the tool working directory.

Exec builds the run config in memory and never writes it to disk. Its defaults apply only where your config leaves a setting unset: sandbox off, `coding` tool profile, filesystem tools restricted to `--cwd`, and full execution policy for headless exec. A configured sandbox, shell env, or tool profile is never downgraded. The run is always scoped to `--cwd` and sets `skipBootstrap: true`, so no workspace bootstrap files are created.

- With the Codex runtime, `agent exec` uses OpenClaw's shell and filesystem tools instead of Codex-native execution. Gateway-backed Codex turns keep their native tools.
- Existing workspace files such as `AGENTS.md` are still injected. To omit them, set `agents.defaults.contextInjection: "never"` in the pinned config (or per agent). This controls injection, not tool access; see [Workspace and bootstrap](/gateway/config-agents/workspace-and-bootstrap#agents.defaults.contextinjection).
- When your tool policy enables `browser`, local browser control works without a Gateway. Gateway or node routing and sandbox restrictions still apply; see [Node browser proxy](/tools/browser/remote#node-browser-proxy-zero-config-default).
- Installed plugins resolve from your ordinary plugin roots, and plugins such as llama.cpp keep shared model caches and managed binaries there. `--state-dir` controls run state only.

### State

Use `--state-dir <dir>` to retain sessions and other run state. The directory must already exist; the command never creates or deletes it. Exec refuses to start while a Gateway or another embedded writer uses that directory. Omit `--state-dir` for temporary state, or stop the Gateway first with `openclaw gateway stop`.

Temporary and `--isolated` runs always use SQLite, even when config selects PostgreSQL. Retained runs use the effective [database engine configuration](/gateway/postgresql).

### Config

For reproducible runs, pin the config instead of inheriting it:

- `--config <path>` runs against exactly that file, with JSON5 and `$include` resolved relative to it. A missing or invalid file fails the run, as does an ambient config that exists but cannot be parsed.
- `--isolated` ignores the ambient config and uses only the exec defaults.

Use `--config-override '<JSON object>'` to change selected settings for one run:

```bash
openclaw agent exec "Inspect this repository" \
  --config-override '{"tools":{"deny":["exec"]}}'
```

Overrides apply after the ordinary, `--config`, or `--isolated` base, in flag order. Nested objects merge; arrays and scalars replace, including empty arrays. The result is validated and never saved. Per-agent settings keep their precedence over defaults; target `agents.entries.<id>` to change one agent. Explicit flags such as `--model`, `--thinking`, and `--code-mode`, and the workspace/state binding, still win. Overrides use JSON syntax and normal normalization, including `~` paths. Overridden `env` variables apply for the run and are restored during cleanup.

### Credentials

Stored credentials are used by default. `--auth-env-only` restricts the run to provider keys in the process environment: it loads no config, skips OpenClaw auth profiles and external Codex, Claude, or other CLI credential stores, and rejects `--config` and `--config-override`. Provider auth variables stay available to model authentication but are omitted from agent-launched host commands.

Without the Codex plugin, OpenAI API-key runs use the built-in OpenClaw runtime, so `--auth-env-only` does not need a native harness. An explicitly configured Codex runtime or an existing Codex session pin still needs it.

### Models and tools

Select a primary and ordered fallback chain with repeatable flags:

```bash
openclaw agent exec "Implement the change" \
  --model openai/gpt-6-astra \
  --fallback anthropic/claude-sonnet-4-6 \
  --fallback google/gemini-3.1-pro-preview
```

For this command only, `--fallback` values stay active with an explicit `--model`. Other entry points disable configured fallbacks when the user selects a model.

```bash
openclaw agent exec "Inspect this repository" \
  --model ollama/qwen3.5:9b \
  --code-mode code \
  --local-model-lean \
  --json
```

`--code-mode direct` disables [Code Mode](/tools/code-mode), `auto` uses model capability metadata, and `code` forces Code Mode for tool-capable runs. `--local-model-lean` removes high-latency and channel-dependent tools and enables bounded Tool Search defaults, keeping system instructions, skills, and workspace context.

### Timeout, exit status, and cleanup

The timeout defaults to `agents.defaults.timeoutSeconds` (48 hours unless configured) per model attempt, with a fresh budget for each fallback.

| Outcome                                                                                               | Exit          |
| ----------------------------------------------------------------------------------------------------- | ------------- |
| Success                                                                                               | `0`           |
| Model or result error (`meta.error`, abort, exhausted fallbacks, error stop reason, or error payload) | `1`           |
| Timeout                                                                                               | `2`           |
| `SIGINT` / `SIGTERM`                                                                                  | `130` / `143` |

A tool-free recovery summary after an output-limit stop still exits `1`: the summary stays visible, `meta.error.kind` is `incomplete_turn`, and the stop reason is `length`. Summary recovery after a normally completed turn stays successful.

Signals cancel the run and wait for cleanup. Temporary state is removed; an explicit `--state-dir` stays intact and its lock is released. If cleanup fails after an error or timeout, the original exit code is kept and stderr reports the cleanup failure. A cleanup failure after success exits `1` but keeps the final text, payloads, and metadata, with `error.kind: "cleanup"` in the JSON envelope. When cleanup is uncertain, temporary state is kept for inspection; check the reported failure before retrying against retained state.

### JSON envelope

Plain output writes only the final assistant text to stdout; diagnostics use stderr. `agent exec --json` reserves stdout for this envelope:

```json
{
  "ok": true,
  "status": "ok",
  "final": "The focused tests pass.",
  "payloads": [{ "text": "The focused tests pass." }],
  "usage": { "input": 120, "output": 8, "total": 128 },
  "costUsd": 0.0021,
  "codeModeEngaged": false,
  "assistantTurns": 2,
  "bridgeCalls": { "search": 1, "describe": 0, "call": 3 },
  "toolSummary": { "calls": 2, "tools": ["read", "write"], "totalToolTimeMs": 48 },
  "model": "gpt-6-astra",
  "provider": "openai",
  "sessionId": "019..."
}
```

`status` is `ok`, `error`, or `timeout`. `usage` is omitted when unavailable. Failed envelopes add `error: { message, kind }`; `model` and `provider` are `null` when failure happens before model selection.

Run-stat fields are optional:

| Field             | Meaning                                                                                                                                                                                                                                                                 |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `costUsd`         | Sum of recorded per-call USD costs, including cache reads/writes. Incomplete or all-zero per-call costs are estimated from the model's resolved price (an authored `cost: 0` records $0). Tiered prices are estimated only inside the first tier. Omitted when unknown. |
| `codeModeEngaged` | `true` only when Code Mode owned the model tool surface. `tools.codeMode.enabled=true` alone does not guarantee it; harnesses with native tools always report `false`.                                                                                                  |
| `assistantTurns`  | Completed assistant/provider round trips; omitted when none completed.                                                                                                                                                                                                  |
| `bridgeCalls`     | Tool Search/Code Mode bridge counts (`search`/`describe`/`call`). Not provider requests; can overlap `toolSummary`, so do not add them.                                                                                                                                 |
| `toolSummary`     | Observed tool-terminal count, tool names, failures, and reported tool time, including nested tools and retries within the selected model attempt.                                                                                                                       |

`openclaw agent --json` reports the same run stats on `agentMeta` (`result.meta.agentMeta` for Gateway runs, `meta.agentMeta` for `--local`), with `toolSummary` beside it in `meta`. That response is not the `agent exec` envelope. `agentMeta.sessionFile` is an opaque identifier, not a file path; to export a session, use [`openclaw sessions export-trajectory --session-key <key> --json`](/cli/sessions#export-a-trajectory-bundle).

### Reuse a local Docker sandbox

With a writable agent or shared sandbox, temporary runs can reuse a local Docker container without retaining sessions. The container mounts a skills directory read-only. OpenClaw refreshes its contents for the run and clears them on normal exit. If another run is using the directory, retry when it finishes.

This requires a known local daemon and no sandbox browser. If your workspace or a writable bind exposes the generated directory under the operator's state root, the run uses its own temporary copy. For repeated runs in that layout, choose a separate `--state-dir` outside the writable mounts. This also retains session state.

If an upgrade reports `Sandbox mounts changed`, an older container may still point at a deleted temporary directory. Its temporary registry may also be gone, so `openclaw sandbox recreate` can miss it.

1. On the same Docker daemon, set `container_name` to the name in the error and inspect that container.

   ```bash
   docker inspect --type container --format '{{.Id}} {{index .Config.Labels "openclaw.sandbox"}} {{json .Mounts}}' "$container_name"
   ```

2. Confirm the sandbox label is `1`, the workspace source is yours, and the read-only mount at `<workdir>/.openclaw/sandbox-skills/skills` points to a missing temporary source on the Docker host. The default workdir is `/workspace`. If any check fails, leave the container in place.
3. Confirm no job uses it and save any files you need from the container. Removal discards its writable layer. Set `verified_id` to the full ID from the inspection.

   ```bash
   docker stop "$verified_id"
   docker rm "$verified_id"
   ```

4. Run the original `openclaw agent exec` command again.

### `agent exec` options

- `[message]`: positional prompt text
- `--message-file <path>`: read a UTF-8 prompt from a file; `-` reads stdin
- `--cwd <dir>`: set both the agent workspace and tool working directory
- `--state-dir <dir>`: use an existing state directory without deleting it
- `--config <path>`: run against this config file instead of the ambient config (JSON5 and `$include` supported)
- `--config-override <json>`: merge a JSON object over the base config for this run; repeatable
- `--isolated`: ignore the ambient config and use only exec defaults
- `--model <provider/model>`: explicit primary model
- `--code-mode <mode>`: select `direct`, `auto`, or forced `code` tool mode
- `--local-model-lean`: use the reduced local-model tool surface
- `--thinking <level>`: one-run thinking level
- `--fallback <provider/model>`: ordered fallback model; repeatable and requires `--model`
- `--auth-env-only`: use only environment provider keys; skips stored credentials, external CLI credentials, and config entirely
- `--no-auth-env-only`: allow stored and external CLI credentials (default)
- `--timeout <seconds>`: deadline in seconds (default `agents.defaults.timeoutSeconds`, 48 hours unless configured; `0` disables it)
- `--json`: emit the stable JSON envelope

## Options

- `-m, --message <text>`: message body
- `--message-file <path>`: read the message body from a UTF-8 file; `-` reads stdin
- `-t, --to <dest>`: recipient used to derive the session key
- `--session-key <key>`: explicit session key to use for routing
- `--session-id <id>`: explicit session id
- `--agent <id>`: agent id; overrides routing bindings
- `--model <id>`: model override for this run (`provider/model` or model id)
- `--thinking <level>`: agent thinking level (`off`, `minimal`, `low`, `medium`, `high`, plus provider/runtime-supported levels such as `xhigh`, `adaptive`, `max`, or `ultra`)
- `--verbose <on|off>`: persist verbose level for the session
- `--channel <channel>`: delivery channel; omit to use the main session channel
- `--reply-to <target>`: delivery target override
- `--reply-channel <channel>`: delivery channel override
- `--reply-account <id>`: delivery account override
- `--local`: run the embedded agent directly (after plugin registry preload)
- `--deliver`: send the reply back to the selected channel/target
- `--timeout <seconds>`: execution budget for each model attempt (default `agents.defaults.timeoutSeconds`, 48 hours unless configured; `0` disables it). Each fallback gets a fresh budget. The default comes from the Gateway's config, or the local config with `--local`; a turn into a registered subagent session keeps that subagent's timeout. If the CLI is killed with `SIGKILL` or its connection drops, the accepted run continues and its result is added to the session.
- `--json`: output JSON

Model switches keep the session's requested thinking level. If the model cannot support it, the run uses a supported level and prints a clamp notice. JSON output includes the effective level in `result.meta.requestShaping.thinking` and the notice in `thinkingClamp` (`meta` at the top level for `--local`). The saved preference returns when you switch back to a supporting model.

Gateway turns on OpenClaw's managed agent loop return their reply before optional memory flushing and compaction, which then use the command's remaining time. A new turn in the same session cancels that work first. One-shot `--local` commands skip optional post-turn work; required checkpointing and compaction still run before inference. Generic CLI backends compact before the command returns; native backends keep their own compaction policy.

## Examples

```bash
openclaw agent --to +15555550123 --message "status update" --deliver
openclaw agent --agent ops --message "Summarize logs"
openclaw agent --agent ops --message-file ./task.md
cat task.md | openclaw agent --agent ops --message-file -
openclaw agent --agent ops --model openai/gpt-5.4 --message "Summarize logs"
openclaw agent --session-key agent:ops:incident-42 --message "Summarize status"
openclaw agent --agent ops --session-key incident-42 --message "Summarize status"
openclaw agent --session-id 1234 --message "Summarize inbox" --thinking medium
openclaw agent --to +15555550123 --message "Trace logs" --verbose on --json
openclaw agent --agent ops --message "Generate report" --deliver --reply-channel slack --reply-to "#reports"
openclaw agent --agent ops --message "Run locally" --local
```

## Notes

- Pass exactly one of `--message` or `--message-file`. With `--message-file`, exact `-` reads stdin; use `./-` or an absolute path for a file named `-`. Both strip a leading UTF-8 BOM, keep multiline content, and reject invalid UTF-8, empty prompts, or input over 4 MiB. Other file paths are used exactly as supplied, including leading or trailing spaces.
- `--message` does not run the channel slash-command dispatcher. Recognized `$skill-name` references and a leading `/skill-name [input]` expand into instructions to read the skill first. Other slash-prefixed messages are normal turns; `/compact` is rejected with a pointer to `openclaw sessions compact <key>`.
- `--local` runs are one-shot: provider connections, bundled MCP loopback resources, and Claude stdio sessions opened for the run close after the reply. With the built-in runtime, if the model answers while a background command it started is still running, the run waits for it and gives its exit status and output tail to the model (`process log` has the rest while the record is retained). If the attempt budget expires first, OpenClaw stops the command and exits with a timeout. Explicit independent services can outlive the run.
- `--local` refuses to start while a Gateway or another `agent --local` run uses the configured state directory. Run without `--local` to use the active Gateway, or stop it first with `openclaw gateway stop`.
- With `--agent`, `--channel`, and `--to` together, session routing follows the channel's resolved recipient and `session.dmScope`. Channels with a stable outbound-only recipient use a session isolated from the agent's main session. `--reply-channel` and `--reply-account` affect delivery only.
- Agent-prefixed `--session-key` values use `agent:<agent-id>:<session-key>`, and `--agent` must match when both are given. Bare keys scope to `--agent`, or to the default agent; for example `--agent ops --session-key incident-42` routes to `agent:ops:incident-42`. The literal keys `global` and `unknown` stay unscoped only without `--agent`.
- `--json` reserves stdout for the JSON response; Gateway, plugin, and `--local` diagnostics go to stderr.
- When this command regenerates `models.json`, SecretRef-managed provider credentials are written as non-secret markers (for example `secretref-env:ENV_VAR_NAME` or `secretref-managed`), never as plaintext.

### Subagent handoff

When the agent hands work to subagents and yields (`sessions_yield`), the command waits until the follow-up turn settles, on the Gateway route and with `--local`.

- Plain output on the Gateway route prints the yielding turn's acknowledgment, then the follow-up reply. `--json` writes one document with the yielding turn's response (`result.meta.yielded: true` on the Gateway route, `meta.yielded: true` with `--local`) plus [`followUpPayloads`](#json-follow-up-payloads).
- If the follow-up fails or is aborted, the command exits `1`. If the wait ends early (`--timeout` on the Gateway route, or a dropped connection), it exits `75` and the subagents keep running. Both name the session on stderr; `--json` writes the [failure envelope](#json-failures).
- Stopping the CLI wait does not stop the subagents. Stopping the yielded parent session cancels its follow-up; the waiting CLI then exits `1`.
- Without `--timeout`, the wait has no CLI deadline: each subagent follows its own `runTimeoutSeconds` (default `agents.defaults.subagents.runTimeoutSeconds`, `0` = no deadline). On the Gateway route, `--timeout <seconds>` ends the wait that many seconds after the yield. Unattended callers should pass `--timeout`.
- With `--local --json`, the command also follows when the agent answers while subagents it started are still running. The answer stays in `payloads`, the revised reply is in `followUpPayloads`, and the process waits for the remaining subagents before it exits.
- With `--local`, `--timeout` also bounds that wait. Work this run started that is still running at the deadline, or when the turn fails, is cancelled: subagents and a follow-up turn in progress. Each is named on stderr (`Stopped unfinished work this run started: ...`), marked `(cancelled)` or `(still running)` if cancelling failed. `--json` writes the [failure envelope](#json-failures) instead of the reply, and the command exits `1`, never `75`.
- A `--local` run ends when it answers, so `sessions_spawn` refuses children it could not collect: threads, visible sessions, `mode: "session"`, ACP, and children that do not report back. Start that work from a Gateway session or a cron job.
- In a `--local` run, `sessions_yield` with a background command still running waits for the command and returns its output. When the run waits on its own background commands, it closes their input, so a command reading stdin gets end-of-file instead of holding the run open.

### Signals and connection loss

- If a queued input reaches `--timeout` before its turn starts, the Gateway withdraws it and the command returns `reason: "input_withdrawn_before_turn"` and `pendingInputId` with a nonzero exit status. The input was not delivered; raise `--timeout` and retry.
- While the Gateway restarts, a refused connection or `503` WebSocket upgrade is retried after 1 s, 2 s, 5 s, and 10 s (covering a typical update restart), then fails with the connection error after about 18 seconds. Refusals after the turn was sent are not retried.
- A Gateway timeout or closed connection after handshake retries fails the command; the CLI never reruns the turn embedded. The Gateway may still finish the turn, so check `openclaw gateway status` and the session transcript before retrying or using `--local`. If the Gateway accepted the run, the hint names its run ID and `--json` failures include `runId` and `origin: "gateway"`.
- `SIGTERM`/`SIGINT` interrupt a waiting Gateway request and send `chat.abort` for an accepted run. `--local` runs receive the signal but do not send `chat.abort`. On Unix, shells report `SIGINT` and `SIGTERM` as 130 and 143, and a `SIGKILL` after shutdown escalation is preserved. Explicit numeric returns stay numeric, including a handled shutdown returning `0`. Windows keeps its numeric termination behavior.
- If the session already has an active run for the same request, the response reports `status: "in_flight"` and the non-JSON CLI prints a stderr diagnostic.
- For cron or systemd wrappers, keep a hard-kill backstop such as `timeout -k 60 600 openclaw agent ...`.

## JSON follow-up payloads

When the agent yields to subagents, `openclaw agent --json` adds a top-level `followUpPayloads` field: the final payloads of the follow-up turn, in the same shape as `result.payloads`, on both the Gateway route and `--local`. Every other field still describes the yielding turn.

- A turn that does not yield has no `followUpPayloads`, except a `--local` turn that answers while its subagents still run.
- `followUpPayloads` is absent when the follow-up fails, is aborted, or times out: the command prints the [failure envelope](#json-failures) and exits `1`.
- If the follow-up completes but its payloads can no longer be read, the field is absent, the command exits `0`, and stderr says the reply is in the session.
- Known limit: the first turn that starts in the session after a subagent ends counts as the follow-up, even a heartbeat or inbound message.

## JSON failures

Failures use the [CLI error envelope](/cli#json-failures): `ok: false` and `error.type: "cli_error"`. When the Gateway returned a run ID, the envelope also includes top-level `runId` and `origin: "gateway"`, including for cached final errors and for a timeout or lost connection after acceptance.

`origin` identifies Gateway ownership; it does not prove the run failed or stopped. After transport loss, check the session transcript before retrying. Missing `runId` and `origin` mean the CLI saw no Gateway run identity, not that no run happened.

## JSON delivery status

With `--json --deliver`, the CLI JSON response includes top-level `deliveryStatus`:

```json
{
  "payloads": [{ "text": "Report ready", "mediaUrl": null }],
  "meta": { "durationMs": 1200 },
  "deliveryStatus": {
    "requested": true,
    "attempted": true,
    "status": "sent",
    "succeeded": true,
    "resultCount": 1
  }
}
```

Gateway-backed CLI responses also keep the raw Gateway result at `result.deliveryStatus`.

| Status           | Meaning                                                                                                                                    |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `sent`           | Delivery completed.                                                                                                                        |
| `suppressed`     | Delivery was intentionally not sent (for example a message-sending hook cancelled it, or there was no visible result). Terminal, no retry. |
| `partial_failed` | At least one payload sent before a later payload failed.                                                                                   |
| `failed`         | No durable send completed, or delivery preflight failed.                                                                                   |

Fields:

- `requested`: always `true` when the object is present.
- `attempted`: `true` once the durable send path ran; `false` for preflight failures or no visible payloads.
- `succeeded`: `true`, `false`, or `"partial"`; `"partial"` pairs with `status: "partial_failed"`.
- `reason`: lowercase snake-case reason. Known values include `cancelled_by_message_sending_hook`, `no_visible_payload`, `no_visible_result`, `channel_resolved_to_internal`, `unknown_channel`, `invalid_delivery_target`, and `no_delivery_target`; failed sends may also report the failed stage. Treat unknown values as opaque.
- `resultCount`: number of channel send results, when available.
- `sentBeforeError`: `true` when a partial failure sent at least one payload before erroring.
- `error`: `true` for failed or partial-failed sends.
- `errorMessage`: present only when an underlying delivery error message was captured. Preflight failures carry `error`/`reason` but no `errorMessage`.
- `payloadOutcomes`: optional per-payload results with `index`, `status`, `reason`, `resultCount`, `error`, `stage`, `sentBeforeError`, or hook metadata when available.

## Related

- [CLI reference](/cli)
- [Agent runtime](/concepts/agent)
