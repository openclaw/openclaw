---
doc-schema-version: 1
summary: "Run OpenClaw embedded agent turns through the official Codex app-server harness"
title: "Codex harness"
read_when:
  - You want to use the official Codex app-server harness
  - You need Codex harness config examples
  - You need explicit Codex runtime policy and fallback rules
---

The official `codex` plugin runs embedded OpenAI agent turns through Codex
app-server instead of the built-in OpenClaw harness. Codex owns the
low-level agent session: native thread resume, native tool continuation,
native compaction, and app-server execution. OpenClaw still owns chat
channels, session files, model selection, OpenClaw dynamic tools, approvals,
media delivery, and the visible transcript mirror.

`openai/gpt-6-astra` is the model ref, `codex` is the runtime, and Telegram,
Discord, Slack, or another channel is the communication surface. See
[Agent runtimes](/concepts/agent-runtimes) for the full model, provider, and
runtime split.

Turns without a routable source conversation, such as operator CLI turns, return
their final response to the caller. The `message` tool needs an explicit
`target` for sends from these turns.

## Requirements

- The official `@openclaw/codex` plugin installed. Include `codex` in
  `plugins.allow` if your config uses an allowlist.
- Managed Codex app-server `0.160.0` or newer. The plugin ships
  `@openai/codex` `0.179.0` and uses a newer stable `codex` from `PATH` only
  after it passes a version check and an app-server handshake; see
  [Newer installed Codex](/plugins/codex-harness/app-server-transport#newer-installed-codex).
  Explicit custom, remote, and macOS desktop-owned
  app-servers must report a parseable semantic version of `0.149.0` or newer.
  Newer versions continue with a compatibility warning and normal runtime
  validation.
- Node.js on the remote Codex app-server host when `remoteWorkspaceRoot` is set
  and cross-machine workspace attachments must be transferred.
- Codex auth through `openclaw models auth login --provider openai`, an
  app-server account already present in the agent's Codex home, or an
  explicit Codex API-key auth profile.

For auth precedence, environment isolation, custom app-server commands,
model discovery, and the full config field list, see
[Codex plugin config fields](/plugins/codex-harness/config-fields). The other
Codex harness pages in the navigation cover placement, routing, configuration,
runtime behavior, and troubleshooting.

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

If your config uses `plugins.allow`, add `codex` there too:

```json5
{
  plugins: {
    allow: ["codex"],
    entries: {
      codex: {
        enabled: true,
      },
    },
  },
}
```

Plugin config changes apply automatically in the default hybrid reload mode.
See [Apply changes and inspect](/plugins/manage-plugins#apply-changes-and-inspect).
If a chat already has a session, run `/new` or `/reset` first so the next turn
resolves the harness from current config.

Use standard OpenAI model refs such as `openai/gpt-6-astra`. Do not configure
legacy Codex GPT refs. Put OpenAI agent auth order under `auth.order.openai`.
`openclaw doctor --fix` repairs legacy Codex auth profile ids and legacy Codex
auth order entries.

## Verify Codex runtime

In the chat where you expect Codex, `/status` shows `Runtime: OpenAI Codex`.
Then check app-server state with `/codex status`, `/codex models`, and
`/codex binding`. After installing or updating OpenClaw, verify the managed
package binary before cutover:

```bash
openclaw doctor --lint --only codex/managed-app-server --json
```

This default-disabled check requires the exact Codex version pinned by OpenClaw
for the managed stdio app-server. It does not run custom, remote, or macOS
desktop-owned app-servers.

| Command          | Reports                                                                              |
| ---------------- | ------------------------------------------------------------------------------------ |
| `/status`        | The resolved OpenClaw Fast policy (`on`, `off`, or `auto`) and the selected runtime. |
| `/codex binding` | The attached native thread and current model settings.                               |
| `/codex status`  | App-server connectivity, account, rate limits, MCP servers, and skills.              |
| `/codex models`  | The live Codex app-server catalog for the harness and account.                       |

None of these is provider-response telemetry: they do not report the upstream
service tier actually honored for a completed request. If `/status` is
surprising, see [Troubleshooting](/plugins/codex-harness/troubleshooting).

## When OpenClaw selects Codex

With provider/model runtime policy unset or `auto`, the `openai/*` prefix alone
never selects this harness. OpenAI may select Codex implicitly only for an
exact official HTTPS Platform Responses or ChatGPT Responses route with no
authored provider request override. Valid model-scoped `params.fastMode` /
`params.fast_mode` values and valid cutoff keys are typed agent-runtime
controls; they do not count as authored provider request params or select a
runtime by themselves. If Codex owns auth before Platform versus ChatGPT routing
is known, every candidate route must still declare Codex compatibility. See
[OpenAI implicit agent runtime](/providers/openai/runtimes#implicit-agent-runtime)
and [Codex routing and deployment](/plugins/codex-harness/routing).

For managed local stdio, automatic selection uses the built-in OpenClaw harness
when no native Codex binary is available, including platforms without a
published binary such as Linux RISC-V64. An explicitly selected or pinned Codex
runtime reports an error instead. Install a native Codex build and set
`plugins.entries.codex.config.appServer.command` or
`OPENCLAW_CODEX_APP_SERVER_BIN` to use it. Configured commands, WebSocket
connections, Unix sockets, and worker-hosted app-servers keep their own startup
validation.

## Native execution and tools

When no OpenClaw sandbox is active, Codex app-server threads start with Codex
native code mode enabled (code-mode-only stays off by default). Native
workspace and code capabilities stay available alongside OpenClaw dynamic tools.
The effective tool profile must allow all native shell and filesystem
capabilities: `coding` and `full` do, while `messaging` and `minimal` disable
the native surface. An ordinary OpenClaw sandbox or restricted tool policy also
disables it unless you opt into the experimental sandbox exec-server path. See
[Codex restricted turns](/plugins/codex-harness/restricted-turns) and
[Codex approval and sandbox modes](/plugins/codex-harness/approval-and-sandbox).

- Codex-native file edits stay limited to the turn cwd. Linked worktrees need
  OpenClaw file tools or a managed worktree (`worktree: true`).
- With native Code Mode, threads call listed tools by their exact qualified
  names and use `tool_search` for deferred tools. The fallback is Codex's native
  JavaScript `exec`, where `ALL_TOOLS` and `tools` are JavaScript globals, not
  shell environment variables. See [Codex dynamic tools](/plugins/codex-harness/dynamic-tools).
- When the native surface is disabled, OpenClaw publishes its allowed dynamic
  tools directly. Allowed shell commands run through `sandbox_exec`. Denying
  `process` removes `sandbox_process` and background continuation.
- Scheduled and runtime tool allowlists use the same aliases, groups, and
  wildcards as the OpenClaw harness, including `cron`, `group:runtime`, and
  `web_*`. An explicit empty runtime allowlist disables tools.
- Selecting a managed GitHub Identity uses OpenClaw's host-owned tools instead
  of native Code Mode, and reports an unavailable profile instead of falling
  back to native GitHub auth. Reconnect or change GitHub Identity in Settings to
  recover. Paired-node exec keeps node-local authentication.
- `openclaw agent exec` uses host-owned tools. Its `--code-mode` setting and
  `codeModeEngaged` refer to [OpenClaw Code Mode](/tools/code-mode), a separate
  JavaScript runtime, not Codex native Code Mode.
- Node-backed `remote-exec` turns and native-owned attached Codex threads can
  reject a limited profile that would require running without native tools or
  replacing an externally owned thread. Use a Gateway-managed conversation, or
  choose `coding` or `full` if native shell and filesystem access is intended.
  See [Run Codex on another machine](/plugins/codex-harness/placement).
- On a dedicated cloud worker with a completed project preparation, native
  commands keep the bound workspace and `HOME` paths and can reuse setup
  caches. Each node exec-server connection uses a separate temporary
  `CODEX_HOME` that is removed when the connection ends.

### Gateway and node execution

Eligible native-shell turns also get `gateway_exec` and `gateway_process`. Use
`gateway_exec` only when a command needs OpenClaw-managed Gateway environment
access, such as Secret Store agent-readable environment values or protected
egress sentinels. It is pinned to the Gateway host and follows OpenClaw exec
policy. Prefer Codex native shell for ordinary local work. For an automation's
finite `payload.toolsAllow`, author these as `exec` and `process`; see
[Automation tool policy](/automation/cron-jobs/payloads#agent-turn-options).

`gateway_exec` is not exposed when an active OpenClaw sandbox, a node-default
execution policy, memory-flush restrictions, tool allow/deny policy, or
`codexDynamicToolsExclude` would make Gateway host access a bypass. Secret
Store environment values never enter the Codex app-server process, native
shell, sandbox exec-server, ACP children, sandbox exec, or node exec.

With the default `tools.exec.host: "auto"` and no active OpenClaw sandbox,
Codex also receives `node_exec` when a connected node supports `system.run`.
It selects the sole eligible node, or requires a name or id when several are
eligible, keeps OpenClaw's node approval policy, and waits for the remote
command to finish. Remote-node background follow-up is not available. When
`tools.exec.host: "node"` or `/exec host=node` makes the node the session
default, OpenClaw hides the Codex-native shell and exposes `node_exec` only
while the node is eligible. If it is unavailable, reconnect the node or change
the exec host; OpenClaw does not fall back to the app-server or Gateway machine.

### Background commands

A native shell command can yield a session handle before it exits. If a turn
ends while that command is still running, its tool row shows **Outcome unknown**.
This is not success or failure. Collect the handle with the native
process-wait tool to get its output and exit code. Idle conversation eviction
does not interrupt confirmed background commands.

## Attachments and remote workspaces

Pasted text saved as a `.txt` attachment is extracted and included in the
current turn as untrusted external content, subject to the existing file
extraction limits, under the sender's filename. Images go through Codex's
native image input. For an unsandboxed local Codex process with file-read
permission, OpenClaw also supplies verified paths to saved documents so Codex
can read the complete file. This does not expand workspace-only policies or
expose Gateway paths to remote app-servers.

Remote Codex app-servers can run on a different machine from the Gateway. Set
`remoteWorkspaceRoot` to validate remote workspace attachment paths. OpenClaw
transfers attachment bytes over the existing app-server connection with a
no-shell `command/exec` reader that rejects symlinks and enforces size limits,
so no shared filesystem is needed. Uploads use the Gateway's configured channel
identity and request timeout.

## Threads and recovery

- If Codex discards an unused native thread, the next turn starts a replacement
  and logs a warning. A binding with recorded conversation history is preserved
  when its native thread cannot be found; OpenClaw reports the error instead of
  starting over.
- Managed inference proxy restarts do not replace a reusable native thread.
  Upstream, auth-profile, and creation-time policy changes still invalidate
  reuse.
- While active work still claims a native thread, OpenClaw rejects config
  changes that would release it. Wait for the work to finish or stop it, then
  retry.
- Provider-review acknowledgments must continue the reviewed native thread. If
  changed tools or runtime config would need a replacement thread, or native
  resume fails, the acknowledgment is refused. Restore the original tools and
  config and retry from the original conversation. If the binding no longer
  points at the reviewed thread, reset the chat or start a new one.
- When a managed turn exceeds the local inference relay's 32 MiB request limit,
  OpenClaw keeps the failed turn and retires its native thread binding. Your
  next message starts a new native thread seeded with bounded history from the
  same conversation; the failed turn and its tools are not replayed.
  Native-owned and supervised sessions keep their binding. A single message or
  attachment over the limit must be made smaller.
- <a id="parent-local-inference-connection-recovery"></a>When a managed turn ends with `Codex parent-local inference transport failed`,
  OpenClaw retires that connection unless sibling work or idle Incognito
  history still uses the process. The next attempt can resume the saved thread
  on a fresh connection.

See [Codex thread bindings and supervision](/plugins/codex-harness/threads) and
[Codex process recovery](/plugins/codex-harness/recovery).

### Diagnostics

When a changed runtime identity, tool catalog, MCP, web search, network proxy,
plugin app or context-engine configuration needs a new native thread, the
Gateway logs the `binding changed` record at info level. The new thread starts
without the previous prompt cache. Set the [log file level](/gateway/logging) to
`debug` to see the `release blocked` record. The records contain fixed reason
codes and booleans only.

| Record                                                                   | Meaning                                                                                                                                                                                                                                                      |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `codex app-server context-engine binding changed; starting a new thread` | `backgroundRetentionReason` gives the first failed check: `retained`, `client-mismatch`, `engine-policy-mismatch`, `tool-mismatch`, `not-background-only`, `plugin-policy-mismatch`, or `immutable-config-mismatch`. `retained` means preparation qualified. |
| `codex app-server retained thread release blocked`                       | Whether the previous owner still has a claim, protection, or background-only custody, and whether it differs from the requesting client.                                                                                                                     |
| `codex inference HTTP relay failed`                                      | Bounded relay stage and cause classification.                                                                                                                                                                                                                |
| `codex inference transport retired after settled failure`                | The connection was retired after a parent-local transport failure.                                                                                                                                                                                           |

On unhosted Linux Gateways, a spawn broker starts local app-servers in their
own process groups; other hosts use a dedicated stdio worker. To count
short-lived Codex starts, search the info-level log for
`Codex bounded app-server started`. Each line records the launch purpose and
admission (`admission=unspecified` means the caller gave none), including starts
that then failed their handshake.

When Codex switches its Responses connection from WebSockets to HTTPS, OpenClaw
logs the switch. Chat still shows **Retrying** when Codex reports a retry.

After installing a repair, check that it is active. If activation is pending, an
authorized operator can run `openclaw plugins reload codex --json`. Then verify
a reply and a read-only tool call in the affected session. Reconcile previous
tool results and delivery before retrying external work.

## Stop and cancellation

Stopping an active Codex run interrupts its turn and waits for its native
children and their process cleanup. A child that completes during Stop keeps
its result. Stop does not cancel sibling runs or a replacement session. After
Stop settles, you can send another message in the same chat.

Stop cancels a pending handoff without waiting for the old process to exit. The
next turn still waits up to ten seconds for confirmation that the old process
exited or the thread unloaded, rechecking the old thread if it missed the
shutdown notice. If it times out, retry in the same chat after a few seconds.

Turn cleanup stops the processes the turn started and keeps independent
background work in the same thread. Other Codex threads and deliberately
backgrounded `gateway_process` jobs are unaffected. If native terminal cleanup
fails, the run reports an error; inspect that thread's running terminals before
starting more work. Commands that detach from Codex's terminal ownership are not
covered. With the OpenClaw sandbox exec-server, Visitor Access expiry and
revocation stop the guest's retained processes without interrupting a later
maintainer turn.

<a id="intentional-yield-and-native-interruption-markers"></a>
`sessions_yield` pauses a run while it waits for a follow-up event, and stops
the native turn with `turn/interrupt`. Codex can then record a `<turn_aborted>`
marker saying the user interrupted the turn. OpenClaw adds yield context to the
continuation, so the marker does not mean the user pressed Stop.

## Native subagents

<a id="native-subagent-status"></a>

OpenClaw leaves Codex native multi-agent (`spawn_agent`,
`send_input`, `resume_agent`, `wait_agent`, `close_agent` and the v2 tools) at
Codex's default, which is on, unless your Codex config turns it off or the turn
is restricted. Native children run Codex-native tools only. `sessions_spawn`
children run OpenClaw tools and can use other agents, other models, ACP, and
visible sessions. Follow up through the parent session.

- Idle, interrupted, or unloaded native threads do not prove the delegated task
  succeeded.
- Closing a native child waits for Codex to confirm the child stopped. If
  confirmation is unavailable, retry the close.
- If `send_input` reports “Cannot verify this worker belongs to the current
  parent.”, changing the app-server address or credentials may have given the
  chat a new native parent thread. Check the parent's history and what the
  worker finished. If the outcome is unclear, don't resend the task. If the
  earlier work is settled, use `spawn_agent` with `fork_context: false` and
  pass only the confirmed results.
- If the [Gateway logs](/cli/logs) show `Native assignment durability could not be updated`,
  check the parent's history and any actions it took before repeating work. A
  delivered result can reach the parent again after restart. Let pending work
  finish before downgrading.

## Choosing subagent tools

Both subagent surfaces are available by default. Choose the tools your agents need:

- **Codex-only:** deny `sessions_spawn` and `subagents` in the OpenClaw tool policy.
  Codex's native `spawn_agent` stays available.
- **OpenClaw-only:** turn off Codex native multi-agent in your Codex config with
  the same three settings OpenClaw uses for restricted turns: `agents.enabled = false`,
  `features.multi_agent = false` and `features.multi_agent_v2 = false` in
  `config.toml`. `features.multi_agent` alone is not enough: a model can select
  native multi-agent by itself, and `multi_agent_v2` keeps it on when enabled.
  Keep `sessions_spawn` and `subagents` available in the OpenClaw tool policy.
- **Both (default):** keep both surfaces enabled. OpenClaw's `sessions_spawn` is
  needed to delegate to other providers, OpenClaw agents, or Agent Client Protocol
  (ACP) harnesses. Native Codex children cannot run OpenClaw tools.

Denying a session or conversation tool, such as `tools.deny: ["sessions_spawn"]`,
does not disable native delegation; use the three Codex settings above. Hidden
OpenClaw children at their configured depth cap still lose native delegation.

## Native session catalog

The catalog lists native Codex threads for
[supervision](/plugins/codex-supervision); configure it in
[Codex session catalog and supervision](/plugins/codex-harness/supervision).

| Behavior                     | Value                                                                                                                                 |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Retained rows per Codex home | 20,000. Older sessions stay reachable through native paging, search, and lookup by ID, which can be slower.                           |
| Preview length               | 500 characters.                                                                                                                       |
| Oversized native pages       | Pages over 8 MiB are split. A single thread up to 64 MiB shows `systemError`; larger ones report an error and retry after 15 minutes. |
| Local response budget        | 8 seconds per host. A home still loading after 250 ms returns as pending; one-shot lists wait up to 5 seconds.                        |
| Full reconciliation          | Every 15 minutes, on the next catalog read. External changes outside recent activity appear then.                                     |
| Status after restart         | **Stored / activity unknown** until fresh native events arrive.                                                                       |

The catalog stores display rows in the OpenClaw SQLite database. It never
copies native rollouts or transcripts and never changes native session files.

## Saved-account usage

The plugin's `codex.accountUsage` Gateway method accepts `agentId` and `profileId`.
It reads current quotas for the selected saved subscription login through a
temporary local app-server, even when the normal harness uses a native home or
remote server. It requires `operator.admin` and rejects changed or removed
credentials. Proxy launch arguments are rejected.

## Luna Reserve and credit usage

Ordinary `gpt-5.6-luna` and Luna Reserve (`gpt-reserve`) are separate routes.
Selecting ordinary Luna does not consume Reserve merely because its quota has
capacity. Turning Fast off changes the requested service tier, not the model route.

OpenClaw reports the Reserve bucket when Codex returns it, but does not
implement the backend-authorized Reserve transition. Do not force the hidden
Reserve model or treat an unused counter as authorization.

After included usage is exhausted, ordinary requests may consume credits under
your account settings. Check the provider’s usage and spending controls before
high-volume automation. `/status` and `/codex binding` do not establish the
service tier or charge applied to a completed request.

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
