---
summary: "CLI reference for Gateway-backed `openclaw agent` turns and isolated `agent exec` runs"
read_when:
  - You want to run one agent turn from scripts (optionally deliver reply)
  - You want a strict, ephemeral one-shot agent run for CI
title: "Agent"
---

# `openclaw agent`

Run one agent turn from a terminal or script.

- `openclaw agent` runs the turn through the Gateway.
- `openclaw agent --local` runs it in the CLI process.
- `openclaw agent exec` runs an isolated turn without a Gateway. Use it for CI.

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

## Options

Pass at least one of `--to`, `--session-key`, `--session-id`, or `--agent`, and exactly one of `--message` or `--message-file`. Omit a selector you do not use; an empty value is rejected.

| Flag                        | Description                                                                                                                 |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `-m`, `--message <text>`    | Message body.                                                                                                               |
| `--message-file <path>`     | Read the message from a UTF-8 file, up to 4 MiB. `-` reads stdin.                                                           |
| `-t`, `--to <dest>`         | Recipient used to choose the session.                                                                                       |
| `--session-key <key>`       | Session key. A bare key belongs to `--agent` or the default agent.                                                          |
| `--session-id <id>`         | Session ID. The Gateway creates the session if it does not exist.                                                           |
| `--agent <id>`              | Agent ID. Overrides routing bindings.                                                                                       |
| `--model <id>`              | Model for this run (`provider/model` or model ID).                                                                          |
| `--thinking <level>`        | `off`, `minimal`, `low`, `medium`, `high`, or a level the model supports, such as `xhigh`, `adaptive`, `max`, or `ultra`.   |
| `--verbose <on\|off>`       | Save the verbose level for the session.                                                                                     |
| `--channel <channel>`       | Delivery channel. Defaults to the main session channel.                                                                     |
| `--deliver`                 | Send the reply to the selected channel or target.                                                                           |
| `--reply-to <target>`       | Delivery target override.                                                                                                   |
| `--reply-channel <channel>` | Delivery channel override. Does not change the session.                                                                     |
| `--reply-account <id>`      | Delivery account override. Does not change the session.                                                                     |
| `--local`                   | Run in the CLI process instead of the Gateway.                                                                              |
| `--timeout <seconds>`       | Time limit for each model attempt. Default: `agents.defaults.timeoutSeconds` (48 hours unless configured). `0` disables it. |
| `--json`                    | Print one JSON response on stdout. Diagnostics go to stderr.                                                                |

If the model does not support the requested thinking level, the run uses a supported one and prints a notice. JSON output reports it in `result.meta.requestShaping.thinking` and `thinkingClamp`.

`--message` does not run chat slash commands. `$skill-name` and a leading `/skill-name` do load the skill. To compact a session, use `openclaw sessions compact <key>`.

## Sessions

- `agent:<agent-id>:<session-key>` names a session in full. If you also pass `--agent`, it must match.
- `--agent ops --session-key incident-42` uses `agent:ops:incident-42`.
- Session IDs are case-sensitive. Resume with the exact ID you used first.
- With `--agent`, `--channel`, and `--to` together, the channel's recipient and `session.dmScope` choose the session.
- The Gateway applies its [idle and daily resets](/concepts/session). `--local --session-id` does not.

A session created with `--session-id` has no chat type, so it cannot use [owner-private or conversation memory](/plugins/sdk-overview/memory-and-context#memory-audience). To start work that needs it, run `openclaw gateway call sessions.create --params '{"agentId":"<agent-id>"}'` and pass the returned `key` to `--session-key`.

### ACP agents

If the agent sets `agents.entries.<id>.runtime.type: "acp"`, the Gateway runs its turns through ACP with that agent's [runtime defaults](/tools/acp-agents/bindings#runtime-defaults-per-agent). You need an ACP policy that allows the turn and the harness, and a loaded backend such as `acpx`. You do not need `agents.defaults.model`.

These sessions use the built-in runtime instead:

- sandboxed sessions, and sessions with `read-only`, `guarded`, or `workspace` permissions
- sessions with a different model, or that already ran on the built-in runtime
- new sessions started with `--local` or `--model`

To move a session that already ran, use a new `--session-id` or `/acp spawn`.

## Local runs

`--local` refuses to start while a Gateway or another `--local` run uses the same state directory. Drop `--local` to use the Gateway, or stop it with `openclaw gateway stop`.

If the model answers while a command it started in the background is still running, the run waits for the command and gives the model its result. When the time limit expires, OpenClaw stops the command if it is still running, prints the answer with a note that the result is missing, and exits `1`.

If a `--local` error points to logs, use the file it names. `openclaw logs --follow` shows the Gateway log.

## Exit status and output

| Exit          | Meaning                                                                                                        |
| ------------- | -------------------------------------------------------------------------------------------------------------- |
| `0`           | The turn completed. A tool can still have failed; check stderr for warnings.                                   |
| `1`           | Error, timeout, or cancellation.                                                                               |
| `75`          | The CLI stopped waiting for the follow-up turn. The work keeps running and its result is added to the session. |
| `130` / `143` | Stopped by `SIGINT` / `SIGTERM`.                                                                               |

### Subagent handoff

When the agent hands work to subagents and yields, the command waits for the follow-up turn. Plain output prints both replies. JSON output adds [`followUpPayloads`](#json-follow-up-payloads).

On the Gateway, the command also waits when the agent yields to wait for a background command it started. It prints the reply of the turn that the finished command resumes, even if other turns run in the session meanwhile. When the agent yields for anything else, such as a message, the command returns after the agent's waiting note and the reply is added to the session.

- Without `--timeout`, there is no limit on this wait. Pass `--timeout` in unattended scripts.
- On the Gateway, `--timeout` counts from the yield. When it expires the command exits `75` and the work continues.
- With `--local`, unfinished subagents are cancelled at the deadline or when the turn fails. Each one is named on stderr and the command exits `1`.
- A `--local` run cannot start threads, visible sessions, `mode: "session"` subagents, ACP subagents, or subagents that do not report back. Use a Gateway session or a cron job.

<a id="signals-and-connection-loss" />

### Interruptions and retries

- If the connection drops or the CLI is killed, a run the Gateway accepted continues. Check `openclaw gateway status` and the session transcript before you retry, or the work can run twice.
- `SIGINT` and `SIGTERM` also cancel the Gateway run.
- While the Gateway restarts, the CLI retries the connection for about 18 seconds.
- `reason: "input_withdrawn_before_turn"` means the message waited in the queue until `--timeout` and was not delivered. Raise `--timeout` and retry.
- `status: "in_flight"` means the session is already running the same request.
- In cron or systemd wrappers, add a hard stop such as `timeout -k 60 600 openclaw agent ...`.

## `agent exec`

`openclaw agent exec` runs one turn without a Gateway and cleans up after itself. Use it for CI and coding automation.

```bash
openclaw agent exec "Run the focused tests and fix failures"
openclaw agent exec --message-file task.md --cwd ./repo
cat task.md | openclaw agent exec --message-file - --json
```

By default it uses your OpenClaw config and credentials, and temporary state that is deleted afterward. It never changes your config.

Where your config has no setting, exec uses these defaults: sandbox off, `coding` tool profile, file tools restricted to `--cwd`, and full execution policy. Commands run without approval prompts, so run untrusted prompts only in an isolated environment.

Existing workspace files such as `AGENTS.md` are still read. To skip them, set [`agents.defaults.contextInjection: "never"`](/gateway/config-agents/workspace-and-bootstrap#agents.defaults.contextinjection).

### `agent exec` options

| Flag                          | Description                                                                                                                                                                                      |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `[message]`                   | Prompt text.                                                                                                                                                                                     |
| `--message-file <path>`       | Read a UTF-8 prompt from a file. `-` reads stdin.                                                                                                                                                |
| `--cwd <dir>`                 | Workspace and tool working directory. Default: the current directory.                                                                                                                            |
| `--state-dir <dir>`           | Keep sessions and run state in this existing directory.                                                                                                                                          |
| `--config <path>`             | Use only this config file. JSON5 and `$include` are supported.                                                                                                                                   |
| `--config-override <json>`    | Merge a JSON object over the config for this run. Repeatable.                                                                                                                                    |
| `--isolated`                  | Ignore your config and use only the exec defaults.                                                                                                                                               |
| `--model <provider/model>`    | Primary model.                                                                                                                                                                                   |
| `--fallback <provider/model>` | Fallback model, tried in order. Repeatable. Requires `--model`.                                                                                                                                  |
| `--thinking <level>`          | Thinking level for this run.                                                                                                                                                                     |
| `--code-mode <mode>`          | [Code Mode](/tools/code-mode): `direct` turns it off, `auto` follows the model, `code` forces it on.                                                                                             |
| `--local-model-lean`          | Offer fewer tools, for small local models.                                                                                                                                                       |
| `--auth-env-only`             | Use only provider keys from the environment. Skips stored credentials and config. Commands that the agent runs do not get these keys. Cannot be combined with `--config` or `--config-override`. |
| `--no-auth-env-only`          | Allow stored and external CLI credentials (default).                                                                                                                                             |
| `--timeout <seconds>`         | Time limit for each model attempt. Default: `agents.defaults.timeoutSeconds` (48 hours unless configured). `0` disables it.                                                                      |
| `--json`                      | Print the JSON result below.                                                                                                                                                                     |

### State

`--state-dir` must exist and is never deleted. Exec refuses to start while a Gateway or another local run uses it; run `openclaw gateway stop` first.

Temporary and `--isolated` runs always use SQLite. Runs with `--state-dir` use your [configured database](/gateway/postgresql).

### Config

For reproducible runs, use `--config` or `--isolated`. A missing or invalid config file fails the run.

Change single settings with `--config-override`:

```bash
openclaw agent exec "Inspect this repository" \
  --config-override '{"tools":{"deny":["exec"]}}'
```

Objects merge. Arrays and single values replace. Per-agent settings still win over defaults, so target `agents.entries.<id>` to change one agent. Flags such as `--model` win over overrides.

### Models and tools

```bash
openclaw agent exec "Implement the change" \
  --model openai/gpt-6-astra \
  --fallback anthropic/claude-sonnet-4-6 \
  --fallback google/gemini-3.1-pro-preview

openclaw agent exec "Inspect this repository" \
  --model ollama/qwen3.5:9b \
  --code-mode code \
  --local-model-lean \
  --json
```

If tool policy allows `browser`, local browser control works without a Gateway.

### Exit status

| Outcome                                        | Exit          |
| ---------------------------------------------- | ------------- |
| Success                                        | `0`           |
| Model or result error, or an incomplete answer | `1`           |
| Timeout                                        | `2`           |
| `SIGINT` / `SIGTERM`                           | `130` / `143` |

If cleanup fails after a successful run, the command exits `1` with `error.kind: "cleanup"` and still returns the answer. Temporary state is then kept for inspection.

### JSON envelope

Without `--json`, stdout has only the final text. With `--json`:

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

`status` is `ok`, `error`, or `timeout`. Failures add `error: { message, kind }`. `model` and `provider` are `null` if the run failed before choosing a model. These fields are optional:

| Field             | Meaning                                                                                       |
| ----------------- | --------------------------------------------------------------------------------------------- |
| `usage`           | Token counts. Omitted when unavailable.                                                       |
| `costUsd`         | Recorded or estimated cost in USD. Omitted when unknown.                                      |
| `codeModeEngaged` | `true` only when Code Mode controlled the model's tools.                                      |
| `assistantTurns`  | Completed model round trips.                                                                  |
| `bridgeCalls`     | Tool Search and Code Mode calls. They can overlap `toolSummary`, so do not add them together. |
| `toolSummary`     | Tool calls, names, failures, and total tool time.                                             |

`openclaw agent --json` returns a different shape. It reports the same statistics in `result.meta.agentMeta` (`meta.agentMeta` with `--local`), with `toolSummary` beside it. `agentMeta.sessionFile` is not a file path; to export a session, use [`openclaw sessions export-trajectory`](/cli/sessions#export-a-trajectory-bundle).

### Reuse a local Docker sandbox

With a writable agent or shared sandbox, temporary runs can reuse a local Docker container without retaining sessions. The container mounts a skills directory read-only. OpenClaw refreshes its contents for the run and clears them on normal exit. If another run is using the directory, retry when it finishes.

This requires a known local daemon and no sandbox browser. If your workspace or a writable bind exposes the generated directory under the operator's state root, the run uses its own temporary copy. For repeated runs in that layout, choose a separate `--state-dir` outside the writable mounts. This also retains session state.

#### Recover a retained container

If you see `Sandbox mounts changed` or `Sandbox config changed`, inspect the container on the same Docker daemon. The temporary registry may already be gone, so `openclaw sandbox recreate` can miss it. Set `container_name` to the name in the error.

```bash
docker inspect --type container --format '{{.Id}} {{.State.Status}} {{index .Config.Labels "openclaw.sandbox"}} {{json .Mounts}}' "$container_name"
```

Confirm the sandbox label is `1`, the workspace source is yours, and the mount at `<workdir>/.openclaw/sandbox-skills/skills` is read-only. The default workdir is `/workspace`. Check its **source** on the Docker host. If you cannot verify the container and its mounts, leave it in place.

- **Changed configuration, including network or root filesystem settings.** A matching skills source does not guarantee the requested isolation. OpenClaw leaves the old container in place and refuses the new run. Set `verified_id` to the full ID from the inspection above. If the container is running, wait for it to be idle, save files on temporary mounts, then run `docker stop "$verified_id"`. If it is already stopped, leave it stopped. You can copy files from its writable layer without starting it. Set `file_in_container` to a needed file and `backup_dir` to an empty directory on the host.

  ```bash
  docker cp "$verified_id:$file_in_container" "$backup_dir/"
  ```

  Repeat for each file you need. Verify your backups before proceeding. Removal discards the writable layer. Once you can discard it, run `docker rm "$verified_id"` and retry the original command with your current settings. Docker creates a new container.

- **Existing source without write access.** Keep the container running. Restore the CLI user's read, write, and search access to the original directory and its lock-file parent. For example, if you own the generated `skills` directory and only its owner write bit was lost, set `skills_source` to that verified path and run `chmod u+w "$skills_source"`. Leave the Docker mount read-only. Retry the original command.
- **Deleted reusable source.** A running container can still see the deleted directory even if the path exists again. Once idle, save any files on temporary mounts such as `/tmp`. Set `verified_id` to the full inspected ID, run `docker stop "$verified_id"`, and retry the same command with unchanged settings. Docker rebinds the source on start and keeps the container's writable layer.
- **Deleted legacy temporary source or access cannot be restored.** If the container is idle, copy out and verify any files you need from its writable layer and temporary mounts before stopping it. Removal discards the writable layer. Only if you can discard that container, set `verified_id` to its full inspected ID and run the commands below. Retry the original command. If the reusable directory remains inaccessible, use a separate writable `--state-dir` outside writable mounts for repeated runs.

  ```bash
  docker stop "$verified_id"
  docker rm "$verified_id"
  ```

## JSON follow-up payloads

When the agent yields to subagents, `openclaw agent --json` adds a top-level `followUpPayloads` field with the follow-up turn's replies, in the same shape as `result.payloads`. The other fields describe the first turn, which has `result.meta.yielded: true` (`meta.yielded` with `--local`).

- With `--local`, the field also appears when the agent answers while its subagents are still running.
- If the follow-up fails or times out, the command prints the [failure envelope](#json-failures) instead.
- When the agent yielded to a background command, the field holds the reply of the turn that the finished command resumed.
- If the field is missing after exit `0` on a yielded turn, read the reply in the session.
- The first turn after a subagent ends counts as the follow-up, even if it is a heartbeat or an inbound message.

## JSON failures

Failures use the [CLI error envelope](/cli#json-failures): `ok: false` and `error.type: "cli_error"`. If the Gateway accepted the run, the envelope also has `runId` and `origin: "gateway"`.

These fields do not prove that the run stopped, and their absence does not prove that nothing ran. Check the session transcript before you retry.

## JSON delivery status

With `--json --deliver`, the response includes `deliveryStatus`. Gateway runs also return it at `result.deliveryStatus`.

Without `--json`, a Gateway run with best-effort delivery prints `Reply not delivered to <channel>: <reason>` on stderr when the send fails. The command still exits `0`, or `1` if the Gateway could not record the delivery and did not send the reply.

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

| Status           | Meaning                                                                                    |
| ---------------- | ------------------------------------------------------------------------------------------ |
| `sent`           | Delivery completed.                                                                        |
| `suppressed`     | Not sent on purpose, for example because a hook cancelled it or there was nothing to send. |
| `partial_failed` | At least one payload was sent before another failed. Resending everything duplicates it.   |
| `failed`         | Nothing was confirmed as sent, or the target was invalid.                                  |

| Field             | Meaning                                                                                                                                                                                                                                                                                        |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `requested`       | Always `true` when the object is present.                                                                                                                                                                                                                                                      |
| `attempted`       | `false` when delivery stopped before sending.                                                                                                                                                                                                                                                  |
| `succeeded`       | `true`, `false`, or `"partial"`.                                                                                                                                                                                                                                                               |
| `reason`          | Known values include `cancelled_by_message_sending_hook`, `no_visible_payload`, `no_visible_result`, `channel_resolved_to_internal`, `unknown_channel`, `invalid_delivery_target`, `no_delivery_target`, `delivery_pending`, `delivery_unknown`, and `delivery_failed`. Accept unknown values. |
| `resultCount`     | Number of channel send results, when available.                                                                                                                                                                                                                                                |
| `sentBeforeError` | `true` when a partial failure sent at least one payload.                                                                                                                                                                                                                                       |
| `error`           | `true` for failed and partly failed sends.                                                                                                                                                                                                                                                     |
| `errorMessage`    | Delivery error text, when available.                                                                                                                                                                                                                                                           |
| `payloadOutcomes` | Optional per-payload results: `index`, `status`, `reason`, `resultCount`, `error`, `stage`, `sentBeforeError`, or hook metadata.                                                                                                                                                               |

When a request arrives again with the same key, for example because a client resends it after a lost connection, the Gateway returns the saved reply instead of running the turn twice. Running the command yourself a second time creates a new key and a new turn. With `--deliver`, the Gateway also checks the first delivery:

- If the reply was sent, `status` is `sent` and nothing is sent again.
- If a plain text reply was surely not sent, the Gateway sends it once.
- With `delivery_pending`, the send is not confirmed yet and the Gateway is still working on it. The command exits `1`. It waits up to 30 seconds for the confirmation, or as long as `--timeout` allows.
- With `delivery_failed`, the reply was not sent, and `errorMessage` says why. The command exits `1`.
- With `delivery_unknown`, the Gateway cannot tell whether the reply arrived. It is not sent again, and the command exits `1`. Check the channel before you send the reply yourself.

## Related

- [CLI reference](/cli)
- [Agent runtime](/concepts/agent)
- [Agent send tool](/tools/agent-send)
