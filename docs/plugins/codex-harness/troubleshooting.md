---
summary: "Symptoms and fixes for Codex harness selection, app-server, and memory problems"
read_when:
  - Codex is not selected when you expect it
  - The Codex app-server fails to start or connect
  - Codex native tools are blocked or use too much memory
title: "Codex harness troubleshooting"
sidebarTitle: "Troubleshooting"
---

Symptoms, causes, and fixes for the Codex app-server harness. Part of the [Codex harness](/plugins/codex-harness) guide.

## Troubleshooting

### Codex isn't used

**Codex isn't listed as a `/model` provider.** This is expected. Select an `openai/gpt-*` model, set `plugins.entries.codex.enabled`, and check that `plugins.allow` includes `codex` if you use it.

**OpenClaw uses the built-in harness.** Check that the plugin is installed and enabled, and that the route is an official HTTPS OpenAI route without request overrides. Neither the `openai/` prefix nor `agentRuntime.id: "codex"` proves that Codex ran; check the harness in the completed result. See [Routing](/plugins/codex-harness/routing) and [Runtime selection](/concepts/agent-runtimes#runtime-selection).

**A non-OpenAI model uses the built-in harness.** This is expected unless the provider or model selects another runtime.

**Legacy Codex model refs remain in config.** Run `openclaw doctor --fix`. It rewrites them to `openai/*`, removes old runtime pins, and keeps your auth profile overrides.

**The turn uses the API key instead of the ChatGPT login.** Collect a redacted excerpt on the OpenClaw host. For recent failures, the [`openclaw logs`](/cli/logs) command below reads up to 2,000 lines from the last 1,000,000 bytes of the active log (local file if the Gateway is unavailable). Use the Gateway's `OPENCLAW_STATE_DIR` if set and `openclaw --profile <name> logs` for a named profile. For older failures or without Gateway credentials, set `log_file` to the [Gateway log file](/gateway/logging#where-logs-live) covering the failure.

If only the Linux service journal captured the failure, replace the `if` through `fi` block with `journalctl --user -u openclaw-gateway.service --no-pager`. Use the affected unit (`openclaw-gateway-<profile>.service` for a named profile). Keep the pipe to `grep`, redaction, and 200-line limit.

```bash
(
  log_file=''
  pattern='openai/gpt-|openai[-]codex|agentRuntime(\.id)?|harnessRuntime|Runtime: OpenAI Codex|legacy OpenAI Codex prefix|candidateProvider[": ]+openai|status[": ]+401|Incorrect API key|No API key|api-key path|API-key path|OAuth'

  if [ -n "$log_file" ]; then
    cat "$log_file"
  else
    openclaw logs --json --limit 2000 --max-bytes 1000000 | node -e '
      require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
        const { raw } = JSON.parse(line);
        if (typeof raw === "string") console.log(raw);
      });
    '
  fi | grep -E -i "$pattern" || true
) | sed -E \
    -e 's/(Authorization: Bearer )[A-Za-z0-9._~+\/-]+/\1[REDACTED]/Ig' \
    -e 's/(Bearer )[A-Za-z0-9._~+\/-]+/\1[REDACTED]/Ig' \
    -e 's/(api[_ -]?key[=: ]+)[^ ,}"]+/\1[REDACTED]/Ig' \
    -e 's/(OPENAI_API_KEY[=: ]+)[^ ,}"]+/\1[REDACTED]/Ig' \
    -e 's/sk-[A-Za-z0-9_-]{12,}/sk-[REDACTED]/g' \
    -e 's/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/[EMAIL-REDACTED]/g' \
  | tail -200
```

Look for the model, `Runtime: OpenAI Codex`, `agentRuntime.id` or `harnessRuntime`, `candidateProvider: "openai"`, and `401`, `Incorrect API key`, or `No API key`. After the fix, the log shows the OpenAI OAuth path.

### Codex doesn't start or connect

**The app-server version is rejected.** Use Codex `0.149.0` or newer. Update or remove the custom, remote, or desktop binary override that selects an older one.

**`/codex status` can't connect.** Check that the plugin is enabled and allowed, and that any custom `appServer.command`, `url`, `authToken`, or headers are correct.

**WebSocket fails immediately.** Check `appServer.url`, `authToken`, and headers, and that the remote app-server uses a compatible version. WebSocket is experimental; prefer managed stdio or the local Unix socket.

**The session catalog reports a spawn failure.** The Codex executable is missing (`ENOENT`), not executable (`EACCES`), or built for another CPU (`EBADARCH`, or errno `-86` on macOS). OpenClaw stops retrying. Repair the installation, then restart the Gateway. To find the binary, set the log level to debug and look for `Codex app-server spawn`; on macOS, `file <path>` shows its architecture. Then check it:

```bash
openclaw doctor --lint --only codex/managed-app-server --json
```

**"Cannot inspect Codex processes", or a turn fails during cleanup after a restart.** See [Process recovery](/plugins/codex-harness/recovery). Don't delete process registrations to get past it.

**Model discovery is slow.** Check that the app-server can reach its model catalog. Keep `discovery.timeoutMs` at 10 seconds or more. See [Model discovery](/plugins/codex-harness/model-discovery#model-discovery).

### Tools are blocked

**Native shell or patch tools fail with `Native hook relay unavailable`.** The thread uses a hook connection that no longer exists. Start a new session with `/new` or `/reset` and retry a harmless command. If it fails again, restart the Codex app-server or the Gateway, then continue in a new session.

**Computer Use is installed but its tools don't run.** Check `/codex computer-use status` in a new session. See [Codex Computer Use](/plugins/codex-computer-use#troubleshooting).

**`appServer.loopDetectionPreToolUseRelay` is in your config.** The setting does nothing. Run `openclaw doctor --fix` to remove it.

### Codex uses too much memory

Codex runs as a separate process from the Gateway. `NODE_OPTIONS=--max-old-space-size=...` changes only the Gateway's memory, and a larger value leaves less for Codex. For the Gateway, see [high memory use](/gateway/troubleshooting#gateway-exits-during-high-memory-use).

OpenClaw keeps up to 64 idle conversations loaded on each app-server for 30 minutes. When one is unloaded, session approvals can be asked again. Codex has no memory limit of its own, and a hard OS limit can kill it.

On a small host, first limit native subagents:

```json5
{
  plugins: {
    entries: {
      codex: {
        config: {
          appServer: {
            args: ["-c", "agents.max_threads=3", "app-server", "--listen", "stdio://"],
          },
        },
      },
    },
  },
}
```

If you enabled Codex multi-agent v2, use `features.multi_agent_v2.max_concurrent_threads_per_session=3` instead. It counts the main thread and can't be combined with `agents.max_threads`. Otherwise give the host or container more memory.

### Storage limits

**Codex plugin state reached its row limit.** Run `openclaw doctor` to find bindings from deleted sessions. Stop the Gateway and run `openclaw doctor --fix` to remove them. This doesn't delete Codex history.

**Directories named `openclaw-model-catalog-*` remain.** They are copies of plugin source, not Codex sessions. Doctor reports old ones with a cleanup command to run while the Gateway is stopped.

### Image-heavy conversations exceed the request-size limit

`request_too_large` with `Request exceeds the maximum size accepted by the Codex inference relay (33554432 bytes)` means that the request is over **32 MiB**, measured uncompressed. Images take many bytes but few tokens, so this can happen before automatic compaction, and compaction can fail for the same reason.

Retrying, restarting the Gateway, or deleting image files doesn't help: the images are already in the conversation. `maxActiveTranscriptBytes` doesn't limit request size.

To continue:

1. Save the text results and checkpoints you need.
2. Try `/compact`, if it is available for this route.
3. If it fails with the same error, let background work finish or stop it, because a reset can cancel it. Then use `/new` and give the agent a text summary, without the old images.
4. Check which tool actions and deliveries already finished before you continue.

To avoid it, keep originals as files and send smaller previews or crops.

## Worker-hosted app-server

`plugins.entries.codex.config.appServer.workerHostedCloud` runs the Codex app-server on an enrolled cloud worker instead of the Gateway. If the worker can't start, there is no local fallback.

### Requirements

- A Full `remote-exec` placement.
- The exact node command `codex.app-server.stdio.v1.<version>`, allowed in the Gateway's node command policy.
- For native hooks, a [remote hook callback](/plugins/codex-harness/hooks#remote-native-hook-callbacks) (`appServer.nativeHookRelay`).
- No selected Gateway auth profile and no supervision binding. Clear them first; the worker uses its own login, which must match the selected Platform or subscription route.

### Provision the worker

Put these files under the Gateway's state directory while the Gateway is stopped:

| File                                         | Content                                                                                                                                                     |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `worker-provisioning/codex/config.toml`      | Codex configuration. The provider must use Responses with `command = "node"` and the helper's absolute path as its only argument, and no other credentials. |
| One `.mjs` auth helper in the same directory | Node script that supplies the token.                                                                                                                        |

On macOS and Linux, use mode `0700` for the directory and `0600` for the files. Each file can be up to 16 KiB, and symlinks are rejected. On Windows, OpenClaw doesn't check these permissions. An incomplete bundle stops the setup; no bundle means that the feature is off.

When you change either file, stop the Gateway, replace both, restart, and provision the workers again.

### Limits

- The worker gets no Gateway auth profiles or GitHub credentials. Only dedicated, non-container workers keep their platform identity.
- A thread can resume only while its workspace exists. If you lose the worker, you lose its Codex history.
