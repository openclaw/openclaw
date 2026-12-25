---
doc-schema-version: 1
summary: "Run OpenClaw embedded agent turns through the official Codex app-server harness"
title: "Codex harness"
read_when:
  - You want to use the official Codex app-server harness
  - You need Codex harness config examples
  - You need explicit Codex runtime policy and fallback rules
---

The official `codex` plugin runs embedded OpenAI agent turns through Codex app-server instead of the built-in OpenClaw harness. Codex owns the low-level agent session: native thread resume, tool continuation, compaction, and execution. OpenClaw still owns chat channels, session files, model selection, OpenClaw dynamic tools, approvals, media delivery, and the visible transcript mirror.

`openai/gpt-6-astra` is the model ref and `codex` is the runtime. See [Agent runtimes](/concepts/agent-runtimes) for how models, providers, and runtimes relate.

Turns without a source conversation, such as operator CLI turns, return their final response to the caller. The `message` tool needs an explicit `target` in these turns.

## Requirements

- The official `@openclaw/codex` plugin installed. Include `codex` in
  `plugins.allow` if your config uses an allowlist.
- The managed Codex binary. The plugin ships `@openai/codex` `0.180.0` and can use a [newer installed Codex](/plugins/codex-harness/app-server-transport#newer-installed-codex) from `PATH`.
- Custom, remote, and macOS desktop-owned app-servers must report version `0.149.0` or newer. Newer versions continue with a compatibility warning.
- Node.js on the remote app-server host when `remoteWorkspaceRoot` is set and workspace attachments must be transferred.
- Codex auth through `openclaw models auth login --provider openai`, an OpenAI API-key auth profile, or [your native Codex login](/plugins/codex-harness/native-features#share-threads-with-codex-desktop-and-cli).

For every setting, see [Codex plugin config fields](/plugins/codex-harness/config-fields).

## Quickstart

Install the official plugin, then sign in with Codex OAuth:

```bash
openclaw plugins install @openclaw/codex
openclaw models auth login --provider openai
```

Enable the `codex` plugin and select an OpenAI agent model:

```json5
{
  plugins: {
    entries: {
      codex: {
        enabled: true,
      },
    },
  },
  agents: {
    defaults: {
      model: "openai/gpt-6-astra",
    },
  },
}
```

Plugin config changes apply automatically in the default hybrid reload mode; see [Apply changes and inspect](/plugins/manage-plugins#apply-changes-and-inspect). In an existing chat, run `/new` or `/reset` so the next turn uses the new config.

Use standard OpenAI model refs, not legacy Codex GPT refs, and put OpenAI agent auth order under `auth.order.openai`. `openclaw doctor --fix` repairs legacy Codex auth profile ids and auth order entries.

## Verify Codex runtime

In the chat where you expect Codex, `/status` shows `Runtime: OpenAI Codex`.

| Command          | Reports                                                                              |
| ---------------- | ------------------------------------------------------------------------------------ |
| `/status`        | The resolved OpenClaw Fast policy (`on`, `off`, or `auto`) and the selected runtime. |
| `/codex binding` | The attached native thread and current model settings.                               |
| `/codex status`  | App-server connectivity, account, rate limits, MCP servers, and skills.              |
| `/codex models`  | The live Codex app-server catalog for the harness and account.                       |

None of these reports the service tier used for a completed request. If `/status` is surprising, see [Troubleshooting](/plugins/codex-harness/troubleshooting).

After installing or updating OpenClaw, verify that the managed binary matches the pinned Codex version. The check skips custom, remote, and macOS desktop-owned app-servers:

```bash
openclaw doctor --lint --only codex/managed-app-server --json
```

## When OpenClaw selects Codex

With the runtime unset or `auto`, OpenClaw selects Codex only for an official HTTPS OpenAI route without a provider request override. The `openai/*` prefix alone isn't enough. `params.fastMode` / `params.fast_mode` don't count as an override. See [Codex routing and deployment](/plugins/codex-harness/routing) and [OpenAI implicit agent runtime](/providers/openai/runtimes#implicit-agent-runtime).

When no native Codex binary is available, such as on Linux RISC-V64, automatic selection uses the built-in harness; an explicitly selected Codex runtime reports an error. To use Codex there, install a native build and set `plugins.entries.codex.config.appServer.command` or `OPENCLAW_CODEX_APP_SERVER_BIN`.

## Native execution and tools

Without an active OpenClaw sandbox, Codex threads start with native code mode enabled, alongside OpenClaw dynamic tools. Code-mode-only stays off by default.

Native tools need a tool profile that allows all native shell and filesystem capabilities: `coding` and `full` do, `messaging` and `minimal` do not. An ordinary OpenClaw sandbox or restricted tool policy also disables them unless you opt into the experimental sandbox exec-server. See [Codex restricted turns](/plugins/codex-harness/restricted-turns) and [Codex approval and sandbox modes](/plugins/codex-harness/approval-and-sandbox).

| Situation                                      | Behavior                                                                                                                                                                                |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Native file edits                              | Limited to the turn cwd. Linked worktrees need OpenClaw file tools or a managed worktree (`worktree: true`).                                                                            |
| Deferred tools                                 | Threads use exact tool names and `tool_search`, or Codex's JavaScript `exec` with the `ALL_TOOLS` and `tools` globals. See [Codex dynamic tools](/plugins/codex-harness/dynamic-tools). |
| Native tools disabled                          | Allowed OpenClaw tools are published directly, and shell commands run through `sandbox_exec`. Denying `process` removes `sandbox_process` and background continuation.                  |
| Runtime tool allowlists                        | Same aliases, groups, and wildcards as the OpenClaw harness, such as `cron`, `group:runtime`, and `web_*`. An explicit empty list disables tools.                                       |
| Managed GitHub Identity selected               | Uses host-owned tools instead of native Code Mode. If the profile is unavailable, reconnect or change GitHub Identity in Settings. Paired-node exec keeps node-local authentication.    |
| `openclaw agent exec`                          | Uses host-owned tools. `--code-mode` and `codeModeEngaged` refer to [OpenClaw Code Mode](/tools/code-mode), not Codex native Code Mode.                                                 |
| `remote-exec` turns and attached Codex threads | Can reject a limited tool profile. Use a Gateway-managed conversation, or `coding` or `full`. See [Run Codex on another machine](/plugins/codex-harness/placement).                     |
| Dedicated cloud worker                         | Native commands keep the prepared workspace and `HOME`. Each connection uses a temporary `CODEX_HOME`.                                                                                  |

### Gateway and node execution

| Tool                              | Use                                                                                                                                                                                                                                                                                                                                            |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Codex native shell                | Ordinary local work.                                                                                                                                                                                                                                                                                                                           |
| `gateway_exec`, `gateway_process` | Commands that need OpenClaw-managed Gateway environment access, such as Secret Store values or protected egress sentinels. They run on the Gateway host and follow OpenClaw exec policy. In an automation's `payload.toolsAllow`, write `exec` and `process`; see [Automation tool policy](/automation/cron-jobs/payloads#agent-turn-options). |
| `node_exec`                       | Commands on a connected node that supports `system.run`. Available with the default `tools.exec.host: "auto"` and no active OpenClaw sandbox. With several nodes, name one. It follows node approval policy and waits for the command to finish; background follow-up is not available.                                                        |

`gateway_exec` is hidden when an OpenClaw sandbox, a node-default execution policy, memory-flush restrictions, tool policy, or `codexDynamicToolsExclude` rules out Gateway host access. Secret Store environment values never enter the Codex app-server process, native shell, sandboxes, ACP children, or node exec.

With `tools.exec.host: "node"` or `/exec host=node`, OpenClaw hides the native shell and offers only `node_exec`. If the node is unavailable, reconnect it or change the exec host; OpenClaw does not fall back to another machine.

### Background commands

If a turn ends while a native shell command is still running, its tool row shows **Outcome unknown**. This is neither success nor failure. Use the native process-wait tool to get its output and exit code. Idle conversation eviction does not interrupt confirmed background commands.

## Attachments and remote workspaces

Pasted text saved as a `.txt` attachment is included as untrusted content, within the file extraction limits. Codex receives images directly. A local, unsandboxed Codex process that may read files can also read saved documents in full.

When the app-server runs on another machine, set `appServer.remoteWorkspaceRoot`. OpenClaw then transfers attachments over the connection, so you don't need a shared filesystem. It rejects symlinks and oversized files.

For recordings on a shared Codex server, use a ChatGPT profile whose user and workspace Codex can verify. If you select an API key in OpenClaw, use a local Codex process for recordings. A shared server cannot confirm which key is active. Text messages still work.

## Threads and recovery

| What happened                                                                                          | What to do                                                                                                                                                                                                                                    |
| ------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Codex can't find the thread of a chat with saved history                                               | It continues in a new thread with that history, or part of it if long. A supervised chat stops. With an app-server older than 0.180.0, it stops unless Codex has no record of the thread. In a `/codex bind` conversation, rebind and resend. |
| A chat's thread is archived                                                                            | The message stops and the thread stays archived. The chat shows its ID; a supervised chat may show another error. [Restore it](#restore-an-archived-thread), then resend.                                                                     |
| A config change is rejected because work still uses the thread                                         | OpenClaw doesn't switch models. Running turns are retried for a limited time. Background commands left by a finished turn block it, sometimes after a few seconds' wait. Wait or send `/stop`, then resend.                                   |
| A provider-review acknowledgment is refused                                                            | It must continue the reviewed thread. Restore the original tools and config and retry from the original conversation. If the chat no longer points at that thread, reset it or start a new one.                                               |
| A managed turn exceeds the 32 MiB request limit                                                        | Your next message starts a new native thread with limited history. The failed turn is not replayed. Make a single oversized message or attachment smaller. Native-owned and supervised sessions keep their thread.                            |
| <a id="parent-local-inference-connection-recovery"></a>`Codex parent-local inference transport failed` | Retry. The next attempt can resume the thread on a fresh connection.                                                                                                                                                                          |

Nothing stops automatically. `/stop` ends authorized session work, including background services and child tasks.

See [Codex thread bindings and supervision](/plugins/codex-harness/threads) and [Codex process recovery](/plugins/codex-harness/recovery).

### Restore an archived thread

Use the thread ID and the Codex home that chat uses:

```bash
CODEX_HOME="/path/to/selected-native-home" codex unarchive <thread-id>
```

To find both, see [Inspect Codex threads locally](/plugins/codex-harness/commands#inspect-codex-threads-locally). A supervised chat uses your own Codex home.

### Diagnostics

Search the Gateway log for these records. They contain fixed reason codes, not content.

| Record                                                                   | Meaning                                                                                                                                                                                                                                                                                                  |
| ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `codex app-server context-engine binding changed; starting a new thread` | Changed tools, MCP, web search, or config needed a new thread, which starts without the previous prompt cache. `backgroundRetentionReason` is `retained`, `client-mismatch`, `engine-policy-mismatch`, `tool-mismatch`, `not-background-only`, `plugin-policy-mismatch`, or `immutable-config-mismatch`. |
| `codex app-server retained thread release blocked`                       | The previous owner still holds the thread. Needs the `debug` [log file level](/gateway/logging).                                                                                                                                                                                                         |
| `codex inference HTTP relay failed`                                      | Relay stage and cause.                                                                                                                                                                                                                                                                                   |
| `codex inference transport retired after settled failure`                | The connection was retired after a local transport failure.                                                                                                                                                                                                                                              |
| `Codex bounded app-server started`                                       | One short-lived Codex start, with its purpose and `admission`. Includes starts whose handshake then failed.                                                                                                                                                                                              |

Chat shows **Retrying** when Codex reports a retry. OpenClaw also logs when Codex switches from WebSockets to HTTPS.

If a repair's activation is pending, run `openclaw plugins reload codex --json`, then verify a reply and a read-only tool call. Check previous tool results and delivery before retrying external work.

## Stop and cancellation

Stop interrupts the turn and waits for its native children and processes. Finished children keep their results, and sibling runs are not canceled. After Stop settles, you can send another message in the same chat.

- The next turn waits up to ten seconds for the old process to exit. If it times out, retry in the same chat after a few seconds.
- Independent background work, other Codex threads, and backgrounded `gateway_process` jobs keep running. Commands that detach from Codex's terminal are not stopped.
- If terminal cleanup fails, the run reports an error. Inspect the thread's running terminals before starting more work.
- With the sandbox exec-server, Visitor Access expiry and revocation stop the guest's processes.

<a id="intentional-yield-and-native-interruption-markers"></a>
`sessions_yield` also interrupts the native turn, so Codex can record a `<turn_aborted>` marker that says the user interrupted it. This does not mean the user pressed Stop.

## Native subagents

<a id="native-subagent-status"></a>

Codex native multi-agent (`spawn_agent`, `send_input`, `resume_agent`, `wait_agent`, `close_agent` and the v2 tools) is on unless your Codex config turns it off or the turn is restricted. Follow up through the parent session.

- Idle, interrupted, or unloaded native threads do not prove that the task succeeded.
- If closing a child cannot be confirmed, retry the close.
- If `send_input` reports “Cannot verify this worker belongs to the current parent.”, check the parent's history and what the worker finished. If the outcome is unclear, don't resend the task. If the earlier work is settled, use `spawn_agent` with `fork_context: false` and pass only the confirmed results.
- If the [Gateway logs](/cli/logs) show `Native assignment durability could not be updated`, check the parent's history and actions before repeating work. A result can reach the parent again after restart. Let pending work finish before downgrading.

## Choosing subagent tools

| Choice         | How                                                                                                                        | Children can use                                                   |
| -------------- | -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Both (default) | Keep both enabled                                                                                                          | See the rows below                                                 |
| Codex-only     | Deny `sessions_spawn` and `subagents` in the OpenClaw tool policy                                                          | Codex-native tools only                                            |
| OpenClaw-only  | Set `agents.enabled = false`, `features.multi_agent = false`, and `features.multi_agent_v2 = false` in Codex `config.toml` | OpenClaw tools, other agents and models, ACP, and visible sessions |

Set all three Codex options: `features.multi_agent` alone is not enough. Denying an OpenClaw tool, such as `tools.deny: ["sessions_spawn"]`, does not disable native delegation. Hidden OpenClaw children at their depth cap still lose native delegation.

## Native session catalog

The catalog lists native Codex threads for [supervision](/plugins/codex-supervision). It stores display rows in OpenClaw's database and never copies transcripts or changes native session files. Configure it in [Codex session catalog and supervision](/plugins/codex-harness/supervision).

| Behavior                     | Value                                                                                                                   |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Retained rows per Codex home | 20,000. Older sessions stay reachable through paging, search, and lookup by ID.                                         |
| Preview length               | 500 characters.                                                                                                         |
| Large threads                | One that does not fit an 8 MiB page shows `systemError`; one over 64 MiB reports an error and retries after 15 minutes. |
| Local response budget        | 8 seconds per host. A home still loading after 250 ms returns as pending; one-shot lists wait up to 5 seconds.          |
| Full reconciliation          | Every 15 minutes, on the next catalog read.                                                                             |
| Status after restart         | **Stored / activity unknown** until fresh native events arrive.                                                         |

## Saved-account usage

The `codex.accountUsage` Gateway method accepts `agentId` and `profileId` and reads current quotas for a saved subscription login. It requires `operator.admin`, and rejects changed or removed credentials and proxy launch arguments.

## Luna Reserve and credit usage

Ordinary `gpt-5.6-luna` and Luna Reserve (`gpt-reserve`) are separate routes. Selecting ordinary Luna does not consume Reserve. Turning Fast off changes the requested service tier, not the model route.

OpenClaw shows the Reserve bucket when Codex returns it, but doesn't switch to Reserve. Do not force the hidden Reserve model.

After included usage is exhausted, ordinary requests may consume credits under your account settings. Check the provider's usage and spending controls before high-volume automation. `/status` and `/codex binding` do not show the charge for a completed request.

<a id="where-each-section-moved"></a>

## Related

- <a id="codex-routing-and-deployment"></a><a id="routing-and-model-selection"></a><a id="deployment-patterns"></a><a id="basic-codex-deployment"></a><a id="mixed-provider-deployment"></a><a id="fail-closed-codex-deployment"></a>[Routing and deployment](/plugins/codex-harness/routing)
- <a id="run-codex-on-another-machine"></a><a id="run-codex-on-a-paired-device"></a><a id="run-codex-on-a-cloud-worker"></a>[Run Codex on another machine](/plugins/codex-harness/placement)
- <a id="codex-harness-configuration"></a><a id="configuration"></a><a id="compaction"></a><a id="direct-api-long-context"></a><a id="project-instructions"></a><a id="restricted-turns-and-ring-zero"></a>[Configuration](/plugins/codex-harness/configuration)
- <a id="codex-plugin-config-fields"></a><a id="config-fields"></a>[Config fields](/plugins/codex-harness/config-fields)
- <a id="codex-app-server-policy"></a><a id="app-server-policy"></a><a id="auth-order"></a><a id="environment-isolation"></a><a id="local-testing-env-overrides"></a><a id="native-approval-audit-evidence"></a><a id="scheduled-app-authority"></a>[App-server policy](/plugins/codex-harness/app-server)
- <a id="codex-commands-and-diagnostics"></a><a id="commands-and-diagnostics"></a><a id="inspect-codex-threads-locally"></a><a id="shared-fast-mode-and-codex-fast-mode"></a>[Commands and diagnostics](/plugins/codex-harness/commands)
- <a id="codex-runtime-behavior"></a><a id="runtime-boundaries"></a><a id="shared-output-projection"></a><a id="dynamic-tools-and-web-search"></a><a id="image-loader-ownership"></a><a id="parallel-chats-and-thread-ownership"></a><a id="turn-liveness-and-timeouts"></a>[Runtime behavior](/plugins/codex-harness/runtime-behavior)
- <a id="native-codex-state-and-features"></a><a id="native-codex-plugins"></a><a id="computer-use"></a><a id="share-threads-with-codex-desktop-and-cli"></a><a id="supervise-codex-sessions"></a>[Native Codex state and features](/plugins/codex-harness/native-features)
- <a id="codex-harness-troubleshooting"></a><a id="troubleshooting"></a>[Troubleshooting](/plugins/codex-harness/troubleshooting)
- <a id="plugin-config-surface"></a><a id="app-server-transport"></a><a id="environment-overrides"></a>[App-server transport](/plugins/codex-harness/app-server-transport)
- <a id="approval-and-sandbox-modes"></a><a id="sandboxed-native-execution"></a>[Approval and sandbox modes](/plugins/codex-harness/approval-and-sandbox)
- <a id="auth-and-environment-isolation"></a>[Auth and environment isolation](/plugins/codex-harness/auth)
- <a id="dynamic-tools"></a>[Dynamic tools](/plugins/codex-harness/dynamic-tools), <a id="model-discovery"></a>[model discovery](/plugins/codex-harness/model-discovery), <a id="restricted-turns"></a>[restricted turns](/plugins/codex-harness/restricted-turns), <a id="timeouts"></a><a id="turn-execution-and-settlement"></a>[timeouts](/plugins/codex-harness/timeouts), <a id="supervision"></a>[session catalog](/plugins/codex-harness/supervision), and <a id="workspace-bootstrap-files"></a>[workspace bootstrap files](/plugins/codex-harness/workspace-bootstrap-files)
- <a id="overview"></a><a id="media-and-delivery"></a><a id="instructions-and-context"></a>[Instructions, context, and media](/plugins/codex-harness/instructions-and-media)
- <a id="compaction-and-transcript-mirror"></a>[Compaction](/plugins/codex-harness/compaction), <a id="hook-boundaries"></a>[hooks](/plugins/codex-harness/hooks), <a id="native-permissions-and-mcp-elicitations"></a>[native permissions](/plugins/codex-harness/permissions), <a id="queue-steering"></a><a id="codex-feedback-upload"></a>[queue steering and feedback](/plugins/codex-harness/queue-and-feedback), and <a id="recovery-after-a-hard-gateway-stop"></a>[process recovery](/plugins/codex-harness/recovery)
- <a id="visible-replies-and-heartbeats"></a><a id="final-answers-after-settled-tool-work"></a>[Replies](/plugins/codex-harness/replies), <a id="experimental-sandbox-process-streaming"></a>[sandbox process streaming](/plugins/codex-harness/sandbox-streaming), <a id="thread-bindings-and-model-changes"></a><a id="supervision-and-safe-continuation"></a>[thread bindings](/plugins/codex-harness/threads), and <a id="v1-support-contract"></a>[v1 support contract](/plugins/codex-harness/v1-support-contract)
- [Codex supervision](/plugins/codex-supervision)
- [Native Codex plugins](/plugins/codex-native-plugins)
- [Codex Computer Use](/plugins/codex-computer-use)
- [Agent runtimes](/concepts/agent-runtimes)
- [OpenAI provider](/providers/openai)
- [OpenAI Codex help](https://help.openai.com/en/collections/14937394-codex)
- [Agent harness plugins](/plugins/sdk-agent-harness)
- [Testing](https://github.com/openclaw/openclaw/blob/main/contributing/help/testing-live.md#live-codex-app-server-harness-smoke)
- [ACP agents — setup](/tools/acp-agents-setup) — configuring this harness as an ACP agent
