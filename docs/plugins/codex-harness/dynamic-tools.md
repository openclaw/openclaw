---
summary: "How OpenClaw dynamic tools are exposed to Codex app-server turns"
read_when:
  - You need to know which OpenClaw tools Codex can call
  - You are changing dynamic tool loading or exclusions
  - You are debugging the Codex tool payload
title: "Codex dynamic tools"
sidebarTitle: "Dynamic tools"
---

Which OpenClaw tools a Codex turn can call, and how Codex finds them. Part of the [Codex harness](/plugins/codex-harness) guide.

## Dynamic tools

By default (`codexDynamicToolsLoading: "searchable"`), Codex finds most OpenClaw tools through its tool search, under the `openclaw` namespace. This keeps the first request small. Some tools load differently:

| Tools                                                                                                                                                                  | Loading                                                                                                                                           |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Messaging, media, cron, browser, nodes, gateway, `web_search`, and most others                                                                                         | Searchable                                                                                                                                        |
| `agents_list`, `agents_wait`, `ask_user`, `progress_card`, `get_goal`, `create_goal`, `update_goal`, `sessions_spawn`, `sessions_yield`, and message-tool-only replies | Always direct                                                                                                                                     |
| Tools marked `catalogMode: "direct-only"`, such as `computer` and `openclaw`                                                                                           | Always direct, so image results and approvals stay with the model call                                                                            |
| `read`                                                                                                                                                                 | With Labs **Audio recordings**: direct unless excluded. Only audio-capable turns can hear [local recordings](/tools#listen-to-a-local-recording). |
| `write`, `edit`, `apply_patch`, `exec`, `process`, `update_plan`, `tool_call`, `dispatch_action`, `tool_describe`, `tool_search`                                       | Not offered; Codex has its own                                                                                                                    |

Direct-only tools, including the Labs reader, use `openclaw_direct` except with Responses OAuth, where they appear as top-level functions. With [split storage](/nodes/file-transfers#split-storage-setup), the Labs reader does not open a same-named Gateway recording for a remote workspace path.

OpenClaw loads every tool directly on a remote app-server, for `gpt-5.4-nano`, and normally when native tools are disabled. Set `codexDynamicToolsLoading: "direct"` for a custom app-server that can't search deferred tools, or to debug the full tool list.

If OpenClaw must run commands itself (for example, to manage GitHub identity) but the tool policy otherwise allows native tools, you can keep discovery on a local ChatGPT subscription turn. Set both `appServer.codeModeOnly: true` and `codexDynamicToolsLoading: "searchable"` explicitly under `plugins.entries.codex.config`. Use this only with a model that supplies Code Mode on its own. Codex can then find tools through `ALL_TOOLS` without enabling native shell execution.

This requires a local stdio app-server with an agent-scoped home and a fresh Codex model cache that reports Code Mode only and search support for the exact model. If the cache is missing, stale, or incompatible, OpenClaw loads tools directly. Switching between direct and deferred loading can start a new Codex thread. Tool policy still applies.

When a finite allowlist disables native Code Mode, OpenClaw offers its own `exec` and `process` instead, within that allowlist. See [Restricted turns](/plugins/codex-harness/restricted-turns).

To hide more tools, use `codexDynamicToolsExclude`. `tools.gatewayPolicy` limits tools the Gateway supplies and their actions, but not Codex's native tools or subagents. Restart the Gateway after you change it. A tool that a thread already knows can then return a policy denial.

### Code Mode and subagents

- In native JavaScript `exec`, `ALL_TOOLS` and `tools` are JavaScript globals, not shell variables.
- OpenClaw tool results arrive as text. Parse JSON before you read fields.
- Codex runs nested tool calls one at a time, so `Promise.all` doesn't start them together. Start several children in a bounded loop.
- Codex's own subagents can see OpenClaw tools but can't run them. The call returns an error. Use `sessions_spawn` for work that needs OpenClaw tools. See [Choosing subagent tools](/plugins/codex-harness#choosing-subagent-tools).

To check access before a turn, see [Verify tool access](/plugins/codex-harness/commands#verify-tool-access-before-a-codex-turn).

## Direct tools for a strict endpoint

Some Responses servers reject a request that contains Codex's grammar-format Code Mode tool. List the **native inference base URL** of each such server in `appServer.directToolEndpoints`, not the app-server's WebSocket URL. For example, with these providers in the Codex `config.toml`:

```toml
[model_providers.strict]
name = "Strict Responses server"
base_url = "http://127.0.0.1:8000/strict/v1"
wire_api = "responses"

[model_providers.permissive]
name = "Permissive Responses server"
base_url = "http://127.0.0.1:8000/permissive/v1"
wire_api = "responses"
```

Opt in only the strict one:

```json5
{
  plugins: {
    entries: {
      codex: {
        config: {
          appServer: { directToolEndpoints: ["http://127.0.0.1:8000/strict/v1"] },
        },
      },
    },
  },
}
```

A new thread on that endpoint then gets its tools directly, with Code Mode off. The native shell, approvals, and hooks still work. Scheme, port, and path must match; a trailing slash doesn't matter. The setting grants no access to a model, provider, or tool.

- With a ChatGPT sign-in, turns keep the usual tools unless the provider supplies its own token. Set the token with the provider's `env_key`, so OpenClaw can recognize it.
- Code-mode-only and supervised turns, including forks of supervised sessions, don't change. A `/btw` side question can inherit Code Mode tools and still fail. Finish the work and use a new ordinary thread.

## Protected conversation continuity

While background work is still using a thread, OpenClaw keeps the thread's tool list. Tools you remove or change stop working right away; new definitions become available when that work ends. If OpenClaw can't deliver the current conversation context to such a thread, it rejects the message and leaves the work running. Wait for the work or stop it, then resend.
