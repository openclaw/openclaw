---
summary: "Setting up ACP agents: acpx harness config, plugin setup, permissions"
read_when:
  - Installing or configuring the acpx harness for Claude Code / Codex / Gemini CLI
  - Enabling the plugin-tools or OpenClaw-tools MCP bridge
  - Configuring ACP permission modes
title: "ACP agents — setup"
---

This page covers setup for the ACP/acpx route: installed agents in chat, plugin setup, the MCP bridges, and permissions. For concepts and the operator runbook, see [ACP agents](/tools/acp-agents). For OpenAI API keys or Codex OAuth, see [OpenAI](/providers/openai).

Codex has two routes. Prefer the native one unless you need ACP/acpx behavior:

| Route                      | Config/command                                         | Setup page                              |
| -------------------------- | ------------------------------------------------------ | --------------------------------------- |
| Native Codex app-server    | `/codex ...`, `openai/gpt-*` agent refs                | [Codex harness](/plugins/codex-harness) |
| Explicit Codex ACP adapter | `/acp spawn codex`, `runtime: "acp", agentId: "codex"` | This page                               |

## Set up a coding app

You can use a coding app's models in OpenClaw chat without adding a provider account in OpenClaw.

1. On **the computer that runs OpenClaw**, install the command-line version of an app listed in **Settings → Models → Installed agents**. Guides: [GitHub Copilot CLI](#github-copilot-cli-in-native-chat), [Google Antigravity](#google-antigravity-in-native-chat), [Grok Build](#grok-build-in-native-chat), [Kilo Code](https://kilo.ai/docs/code-with-ai/platforms/cli), [Mistral Vibe](#mistral-vibe-in-native-chat), [OpenCode](https://opencode.ai/docs/), [Pi](https://github.com/earendil-works/pi) with its [ACP adapter](https://github.com/svkozak/pi-acp), [Qoder CLI](#qoder-cli-in-native-chat), or [Qwen Code](https://github.com/QwenLM/qwen-code).
2. Open the app as the OS user that runs OpenClaw, and complete its sign-in or model setup.
3. Return to **Installed agents** and select **Check again**. If the app is off, enable it and review its [permissions](#permissions-for-native-chat-runtimes).
4. Choose one of its `acp-<app>/<model-id>` models in the chat model picker. To use it for new chats, choose it under **Models → Defaults**.

These rules apply to every installed agent:

- The app owns its sign-in, model access, credentials, and billing. OpenClaw lists only the models the app advertises, uses their IDs unchanged, and does not forward an OpenClaw API credential.
- Detecting an installation does not prove sign-in or model access. If `/models` keeps showing **Checking native agent**, check the app on the Gateway host and run `/models` again.
- To stop new native turns and catalog discovery for one app, set `plugins.entries.acpx.config.nativeAgents.<id>` to `false`. IDs: `antigravity`, `copilot`, `grok-build`, `kilocode`, `opencode`, `pi`, `qoder`, `qwen`, `vibe`. Classic `/acp spawn` sessions and `acp.allowedAgents` are separate.
- Images are sent directly when the agent advertises image prompts over ACP; otherwise OpenClaw saves the image and sends its path.
- OpenClaw uses the context window the agent reports for usage and compaction, unless you configured a model context limit.
- When an agent joins a conversation late, OpenClaw sends the earlier turns as text, shortened to fit. Your new message is always sent whole.

## GitHub Copilot CLI in native chat

This route runs the local `copilot --acp --stdio` process. Install an ACP-capable CLI (1.0.86 supports model discovery and selection) and sign in as the Gateway's OS account:

```bash
npm install -g @github/copilot
copilot --version
copilot login
```

Then choose an `acp-copilot/<model-id>` entry. Check what pays for it:

- `COPILOT_GITHUB_TOKEN`, `GH_TOKEN`, or `GITHUB_TOKEN` in the environment can override a stored login. An authenticated `gh` is a fallback.
- Usage consumes the account's plan allowance. A listed model is not necessarily free; check your included usage and additional-usage budget.
- The CLI's own provider settings (`COPILOT_PROVIDER_*`, `COPILOT_PROVIDERS_CONFIG`, or `providers.json`) can route requests to a separately billed provider even when you are signed in to GitHub.

See GitHub's [authentication](https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/authenticate-copilot-cli) and [billing](https://docs.github.com/en/copilot/concepts/billing-and-usage/individuals/billing) guides.

## Grok Build in native chat

Install [Grok Build](https://docs.x.ai/build/overview) on the Gateway host and run `grok login` as the Gateway's OS account. OpenClaw launches [`grok agent stdio`](https://docs.x.ai/build/cli/headless-scripting#acp). Choose an `acp-grok-build/<advertised-model-id>` entry; the list differs from the xAI API provider's models.

Grok can reject a switch to an incompatible agent type after a turn has run. Start a new chat for that selection.

## Mistral Vibe in native chat

Install [Mistral Vibe](https://github.com/mistralai/mistral-vibe) on the Gateway host and run `vibe` as the Gateway user to complete setup. `vibe-acp` must be on the Gateway's `PATH`. Choose an `acp-vibe/<model-id>` entry. Configuring the Mistral provider in OpenClaw does not sign you in to Vibe. Review Vibe's local shell, file, web, and subagent permissions before use.

For a standard `mistral/<model-id>` that Vibe also advertises:

| Goal                                    | Setting                                                                      |
| --------------------------------------- | ---------------------------------------------------------------------------- |
| Use Vibe by default for that model      | `agents.defaults.models["mistral/<model-id>"].agentRuntime.id`: `"acp-vibe"` |
| Keep OpenClaw, offer Vibe in the picker | Add `"acp-vibe"` to the model's `pickerRuntimes`                             |

Vibe is offered only for the official Mistral endpoint; a custom endpoint keeps the OpenClaw runtime. An explicit `agents.vibe` command overrides the default launcher.

## Qoder CLI in native chat

Install Qoder CLI (1.1.81 exposes its model catalog over ACP) and sign in as the Gateway's OS account, with `qodercli` on its `PATH`. OpenClaw launches `qodercli --acp`. Choose an `acp-qoder/<model-id>` entry; IDs can contain slashes. Qoder CLI is separate from QoderWork.

Configure custom providers and billing in Qoder. Its native permissions also cover subagents, scheduled tasks, and media tools. See Qoder's [ACP guide](https://docs.qoder.com/cli/acp) and [custom model guide](https://docs.qoder.com/cli/custom-models).

## Google Antigravity in native chat

Install Google's [Antigravity CLI](https://antigravity.google/docs/cli/install/) (`agy`, version 1.5 or later) on the Gateway host and sign in as the Gateway's OS account, with `agy` on its `PATH`. OpenClaw launches `agy acp`. An older CLI has no `acp` command; run `agy update`.

If the row shows **Sign-in required**, use **Sign in to Google Antigravity**. It opens Google's sign-in page and asks for the code or the address of the page you land on, so the browser can be on another computer. You can also run the command the row shows, for example `agy acp --login`, on the Gateway host and choose **Check again**. Signing in needs an administrator connection.

Then choose an `acp-antigravity/<model-id>` entry. Conversations continue after a Gateway restart.

If `sessions_spawn` needs an Antigravity model that has not loaded yet, no
runtime is explicitly set for the model, and no configured fallback is usable,
OpenClaw can check the list automatically with the stock `agy acp` command on CLI
1.5.25 or later. The check does not add a
conversation to Antigravity history. If the list is still loading, retry shortly.
If Antigravity declines the automatic check, switch to the stock `agy acp`
command on CLI 1.5.25 or later and retry. If your current launch is supported
and you just need to load the list manually, run the scoped refresh command
shown in the error, for example
`openclaw models list --agent main --refresh --provider acp-antigravity`.
A manual refresh does not make an unsupported launch work for contained helpers.
If the runtime is disabled or missing, check **Settings → Models → Installed agents** first.

- **Permissions** also cover Antigravity's browser, scheduling, subagent, and image tools.
- **Fixed-choice questions** that Antigravity asks through ACP permission requests are canceled, with a note that the answer needs an interactive Antigravity client.
- **Backend failures:** after a temporary failure (HTTP 429, a 5xx status, or a 404 partway through a turn), OpenClaw waits briefly and sends `continue` once. If that fails, or the failure is not temporary, the turn fails with the provider error, and a configured fallback model can answer.
- **`⚠ Verification Required`** fails the turn with steps to verify the Google account.

### Registry runtime fallback

Without `agy` on `PATH`, OpenClaw uses Antigravity's standalone runtime from the [ACP registry entry](https://github.com/agentclientprotocol/registry/blob/main/antigravity-acp/agent.json).

1. Keep `agy_acp_server.par` (`agy_acp_server.exe` on Windows) and its `localharness_external` helper in one directory on the Gateway account's `PATH`, or set `ANTIGRAVITY_HARNESS_PATH` to the helper's absolute path.
2. Sign in through this runtime; its Google sign-in is separate from the CLI's.
3. Select that method in `~/.gemini/antigravity-acp/settings.json` (the directory follows `GEMINI_HOME`):

   ```json validate=false
   { "auth": { "type": "oauth-personal" } }
   ```

A command in `plugins.entries.acpx.config.agents.antigravity` replaces both launches.

## Agent sessions in native chat

A chat that uses an `acp-…` model can continue a session the agent saved itself, for example one you started in its terminal app. These commands need an owner or an `operator.admin` connection:

| Command                            | Effect                                                                                                                                                             |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `/acpx threads [filter]`           | Lists up to 10 of the agent's sessions for the chat's working directory. The filter matches titles and session IDs. The reply says when the search did not finish. |
| `/acpx resume <session-id>`        | Attaches this chat to that session. Later messages use the agent's own history.                                                                                    |
| `/acpx resume <session-id> --fork` | Forks the session and attaches to the fork. The original stays unchanged.                                                                                          |

- In a chat that has not used an agent yet, add `--agent <id>`, for example `--agent antigravity`.
- Attaching does not send this chat's earlier messages or startup instructions to the session, or import the agent's history into the transcript.
- `/acpx resume` refuses while a turn is running. Run it again when the turn finishes.
- An agent that does not support ACP `session/list` or `session/fork` says so in the reply. Attaching needs `session/resume` or `session/load`.
- The working directory is the session's own, else the OpenClaw agent's `cwd`, else its workspace. The `agents.entries` key must match the agent id exactly, including letter case; otherwise `agents.defaults.cwd` or the workspace is used.
- When a chat's tool access is restricted, Antigravity uses a private session store instead of the attached session, and `/acpx` notes this.
- `/new` and `/reset` start a fresh agent session.

<a id="tool-profiles-for-native-chat-runtimes" />

## Permissions for native chat runtimes

A native agent uses its own permissions on the Gateway host. OpenClaw cannot enforce its optional tool restrictions inside that agent. Tools hosted by OpenClaw keep their policy.

**Consent.** When you enable a runtime from **Models → Installed agents**, OpenClaw asks **Use {runtime}’s native permissions?** Accepting remembers consent for the selected OpenClaw agent. New chats using that runtime then start with **Full access** and optional sandboxing off. Enabling an app does not sign you in to it.

| Situation                                                                          | What happens                                                                                                                                                                                                    |
| ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Runtime without consent, for example enabled automatically because it is on `PATH` | The owner's first chat turn asks once, as an approval. **Always allow** remembers consent and continues. **Deny** or no answer keeps the current mode; that chat is not asked again until the Gateway restarts. |
| Scheduled runs and other senders                                                   | Never see the question. Remembered consent covers the owner's automations on that agent, unless the automation limits its tools.                                                                                |
| Runtime configured manually without consent                                        | The Control UI offers an administrator **Continue for this session**. It changes only that chat and clears when the session resets or the runtime changes. Declining keeps the message unsent.                  |
| Required sandbox, required workspace boundary, or incompatible remote placement    | Cannot be waived. Ask an administrator or choose a compatible runtime.                                                                                                                                          |

**Approvals.** In a **Full access** chat, OpenClaw approves the agent's ACP tool permission requests without a prompt. A request becomes an OpenClaw approval when the chat runs without Full access, or when exec is tightened with `/exec ask=...`, `/exec security=...`, `tools.exec.ask`, or `tools.exec.security`. When tool restrictions keep the agent in a contained workspace, OpenClaw approves only its own `openclaw` MCP tools and denies the agent's native tools. If a request is denied or unanswered and the agent returns no answer, the turn or automation run fails with an error.

**Revoke consent** by removing the runtime ID from `agents.entries.<agentId>.nativeRuntimeConsent`. Disabling and re-enabling the app does not erase it.

## OpenClaw tools in native chat

A native agent that advertises HTTP MCP servers over ACP (`agentCapabilities.mcpCapabilities.http`) also gets that turn's OpenClaw tools, such as `message`, `sessions_spawn`, `cron`, and `show_widget`, as an MCP server named `openclaw`. Google Antigravity (`agy`) gets it too. Other agents do not.

- **Configured MCP servers:** tools of your enabled `mcp.servers` entries appear as `<server>__<tool>`. The Gateway runs those servers, so the agent never receives their commands, environment, or credentials.
- **Tool Search:** with [Tool Search](/tools/tool-search) on (the default), the server lists `tool_search`, `tool_describe`, `dispatch_action`, and tools that stay direct, such as `message`. The agent reaches the rest through `dispatch_action`. Set `tools.toolSearch: false` to list every tool directly.
- **Policy:** OpenClaw's tool policy and approvals apply inside these tools, so calling one needs no extra prompt. `sessions_yield` is not offered. A `message` to the current conversation counts as the turn's reply.
- **Name conflict:** servers in `plugins.entries.acpx.config.mcpServers` stay available, but one named `openclaw` makes the turn fail until you rename it.
- **Restricted Antigravity turns** get none of your configured servers, only `openclaw` when offered. Calls to its built-in tools are denied.

## acpx harness support (current)

Built-in acpx harness aliases for `agentId`:

| Alias         | Wraps                                                                                                                      |
| ------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `antigravity` | [Google Antigravity CLI](https://antigravity.google/docs/cli/install/) (`agy acp`), else an installed `agy_acp_server.par` |
| `claude`      | [Claude Code](https://claude.ai/code)                                                                                      |
| `codex`       | [Codex CLI](https://developers.openai.com/codex/cli)                                                                       |
| `copilot`     | [GitHub Copilot CLI](https://docs.github.com/en/copilot/concepts/agents/copilot-cli/about-copilot-cli)                     |
| `cursor`      | [Cursor CLI](https://cursor.com/docs/cli/acp) (`cursor-agent acp`)                                                         |
| `droid`       | [Factory Droid](https://www.factory.ai)                                                                                    |
| `fast-agent`  | [fast-agent](https://fast-agent.ai)                                                                                        |
| `gemini`      | [Gemini CLI](https://github.com/google-gemini/gemini-cli)                                                                  |
| `grok-build`  | [Grok Build](https://docs.x.ai/build/overview) (`grok agent stdio`)                                                        |
| `iflow`       | [iFlow CLI](https://github.com/iflow-ai/iflow-cli)                                                                         |
| `kilocode`    | [Kilocode](https://kilocode.ai)                                                                                            |
| `kimi`        | [Kimi CLI](https://github.com/MoonshotAI/kimi-cli)                                                                         |
| `kiro`        | [Kiro CLI](https://kiro.dev)                                                                                               |
| `mcode`       | MiniMax Code (`mcode acp`; install and authenticate its CLI on the Gateway host)                                           |
| `mux`         | [Mux](https://mux.coder.com)                                                                                               |
| `opencode`    | [OpenCode](https://opencode.ai)                                                                                            |
| `openclaw`    | OpenClaw ACP bridge (native `openclaw acp`)                                                                                |
| `pi`          | [Pi Coding Agent](https://github.com/earendil-works/pi)                                                                    |
| `pool`        | Pool (`pool acp`)                                                                                                          |
| `qoder`       | [Qoder CLI](https://docs.qoder.com/cli/acp)                                                                                |
| `qwen`        | [Qwen Code](https://github.com/QwenLM/qwen-code)                                                                           |
| `trae`        | [Trae CLI](https://docs.trae.cn/cli)                                                                                       |
| `zeroclaw`    | ZeroClaw (`zeroclaw acp`)                                                                                                  |

- `factory-droid` and `factorydroid` also resolve to `droid`.
- `grok-build` is an ACP agent target. The model `xai/grok-build-0.1` belongs to OpenClaw's xAI provider route.
- If your Cursor install exposes ACP as `agent acp`, override the `cursor` command in your acpx config.
- `--agent <command>` for arbitrary adapters is a feature of the acpx CLI, not of OpenClaw's `agentId`.
- Choosing a model needs adapter support: an advertised model option with `session/set_config_option`, legacy ACP `models` with `session/set_model`, or an adapter-specific startup flag. Otherwise the selection cannot be forced.

## Required config

Core ACP baseline:

```json5
{
  acp: {
    enabled: true,
    // Optional. Default is true; set false to pause ACP dispatch while keeping /acp controls.
    dispatch: { enabled: true },
    backend: "acpx",
    defaultAgent: "codex",
    allowedAgents: [
      "claude",
      "codex",
      "copilot",
      "cursor",
      "droid",
      "gemini",
      "grok-build",
      "iflow",
      "kilocode",
      "kimi",
      "kiro",
      "openclaw",
      "opencode",
      "pool",
      "qwen",
    ],
    stream: {
      deliveryMode: "live",
    },
  },
}
```

Thread bindings, shared across supported channel adapters:

```json5
{
  session: {
    threadBindings: {
      enabled: true,
      idleHours: 24,
      maxAgeHours: 0,
      spawnSessions: true,
    },
  },
}
```

If a thread-bound spawn does not work on Discord, check `session.threadBindings.spawnSessions=true` first. Current-conversation binds do not create child threads; they need an active conversation and a channel adapter that exposes ACP conversation bindings.

See [Configuration Reference](/gateway/configuration-reference).

## Plugin setup for acpx backend

Packaged installs use the official `@openclaw/acpx` plugin. Install and enable it, or run this again to return to the packaged plugin after disabling or replacing it:

```bash
openclaw plugins install @openclaw/acpx
openclaw config set plugins.entries.acpx.enabled true
```

Then check backend health in chat with `/acp doctor`. If the plugin stays unavailable, check `plugins.allow` and `plugins.deny`.

In a source checkout, run `pnpm install` and use the workspace plugin, or install a local path with `openclaw plugins install ./path/to/local/acpx-plugin`. See [Plugins](/tools/plugin).

### Plugin settings

Keys under `plugins.entries.acpx.config`. With the default hybrid reload mode, changes reload the plugin automatically; see [Config hot reload](/gateway/configuration/hot-reload).

| Key                         | Default                                       | Effect                                                                           |
| --------------------------- | --------------------------------------------- | -------------------------------------------------------------------------------- |
| `cwd`                       | Service workspace                             | Working directory when a session does not set one.                               |
| `stateDir`                  | `<state>/acpx`                                | Directory for ACP session state.                                                 |
| `agents.<id>`               | Built-in command                              | [Command override](#custom-agent-commands).                                      |
| `nativeAgents.<id>`         | On when installed                             | Allows an [installed agent](#set-up-a-coding-app) in chat.                       |
| `timeoutSeconds`            | `120`                                         | [Startup and control operation](#runtime-operation-timeout-configuration) limit. |
| `probeAgent`                | First `acp.allowedAgents` entry, else `codex` | [Health check](#health-check-agent-configuration) agent.                         |
| `pluginToolsMcpBridge`      | `false`                                       | [Plugin tools](#plugin-tools-mcp-bridge) for ACP agents.                         |
| `openClawToolsMcpBridge`    | `false`                                       | [Built-in OpenClaw tools](#openclaw-tools-mcp-bridge) for ACP agents.            |
| `mcpServers.<name>`         | None                                          | Extra MCP servers: `command` (required), `args`, `env`.                          |
| `agentProcessEnvAllow`      | Unset                                         | [Environment](#agent-process-environment) allowlist.                             |
| `agentProcessEnvBlock`      | Unset                                         | [Environment](#agent-process-environment) blocklist.                             |
| `permissionMode`            | `approve-reads`                               | [Harness permissions](#permissionmode).                                          |
| `nonInteractivePermissions` | `fail`                                        | [No approval route](#noninteractivepermissions).                                 |

<a id="acpx-runtime-startup-probe" />

### acpx runtime startup check

There is no separate `acpx` binary to install. Gateway startup waits for one health check, up to `timeoutSeconds`. Set `OPENCLAW_ACPX_RUNTIME_STARTUP_PROBE=0` or `OPENCLAW_SKIP_ACPX_RUNTIME_PROBE=1` only where you intentionally want the check disabled.

If the check fails, ACP spawns stay unavailable. Fix the cause and run `/acp doctor`; no restart is needed.

<a id="health-probe-agent-configuration" />

### Health check agent configuration

The check runs one harness agent: the first `acp.allowedAgents` entry, or `codex` when that is unset. To use another:

```bash
openclaw config set plugins.entries.acpx.config.probeAgent claude
```

Then run `/acp doctor`.

### Custom agent commands

Override one agent's command with structured arguments:

```json
{
  "plugins": {
    "entries": {
      "acpx": {
        "enabled": true,
        "config": {
          "agents": {
            "claude": {
              "command": "node",
              "args": ["/path/to/custom adapter.mjs", "--verbose"]
            }
          }
        }
      }
    }
  }
}
```

- `command` is an executable or a command string. An absolute path to an existing executable stays one argument even with spaces. Quote a relative path that contains spaces.
- `args` is optional. Each item is passed unchanged, so do not add shell quoting. On Windows, put the executable in `command` and its flags in `args`.

### Automatic adapter download

`acpx` downloads ACP adapters, such as the Claude and Codex bridges, through `npx` on first use. `/acp doctor` reports a failed download or spawn. Packages resolve from `<state>/acpx`, where `<state>` is the OpenClaw state directory, so the workspace's `.npmrc` and `node_modules` do not apply; your user `~/.npmrc` and `npm_config_*` variables do. The harness still starts in the session's `cwd`.

### Plugin tools MCP bridge

By default, ACP sessions do **not** expose OpenClaw plugin tools to the harness. To let agents such as Codex or Claude Code call installed plugin tools, such as memory recall and store:

```bash
openclaw config set plugins.entries.acpx.config.pluginToolsMcpBridge true
```

Each turn then gets an MCP server named `openclaw-plugin-tools`, with the plugin tools that the agent's tool policy allows.

- The agent must support `session/load` or `session/resume`. Other agents get no OpenClaw tools.
- A turn sent with `/acp steer` gets the tools but no memory access.
- Custom `mcpServers` keep working.

<Warning>
This expands the ACP harness tool surface. Treat it as the same trust boundary as letting those plugins execute in OpenClaw itself, and review installed plugins before enabling it.
</Warning>

### OpenClaw tools MCP bridge

Built-in OpenClaw tools are also **not** exposed by default. To offer selected ones, such as `cron`:

```bash
openclaw config set plugins.entries.acpx.config.openClawToolsMcpBridge true
```

Each turn then gets an MCP server named `openclaw-tools`. With both settings on, the agent gets both servers.

- The scheduler tool appears as `automations`; `cron` stays an accepted alias in allow and deny lists and in calls.
- The agent's tool profile and `tools.allow`/`tools.deny` (global and per-agent) apply. A denial added while the session runs blocks the next call.
- Owner-only tools such as `automations` run only for an owner. That covers a message from a chat bound to the ACP session, or a plain `/acp steer` from it, when that chat has verified owner authority. `/acp steer --session`, and a plain `/acp steer` from an unbound chat, never count as the owner.

### Runtime operation timeout configuration

Runtime startup and control operations have 120 seconds by default. For a slower host or harness:

```bash
openclaw config set plugins.entries.acpx.config.timeoutSeconds 180
```

Turns use OpenClaw's agent and run timeouts instead, including `/acp timeout`, and can run longer than this limit. For `sessions_spawn`, use [`runTimeoutSeconds`](/tools/acp-agents/sessions) to limit each turn, including later turns in a persistent session. Omit it to use `agents.defaults.subagents.runTimeoutSeconds`. A value of `0` leaves the normal ACP agent timeout in effect.

### Idle agent processes

On macOS and Linux, OpenClaw stops an ACP chat's agent process and its helpers after 15 minutes without activity. When more than four chats are idle, it stops the oldest immediately. The next message restarts the agent and continues the conversation. This applies only to agents that support `session/resume` or `session/load`. On Windows, agent processes run until the Gateway stops.

### Agent process environment

By default, ACP agents, their command probes, and their terminals inherit the whole Gateway environment, including the Gateway's own credentials. Two optional settings narrow it, applied in this order:

1. `agentProcessEnvAllow`: children inherit only the listed names and process essentials (`PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `LANG`, `LANGUAGE`, `TZ`, `TMPDIR`, `TMP`, `TEMP`, every `LC_*` and `XDG_*`, plus system and profile variables on Windows). An empty list keeps essentials only.
2. `agentProcessEnvBlock`: removes the listed names from the result.
3. Explicit grants always win: `ACPX_AUTH_*` variables, credentials the runtime injects for an agent, and variables OpenClaw sets itself, such as `TOKIO_WORKER_THREADS`.

Names are case-sensitive except on Windows, and must not contain `=` or whitespace. Changes apply to agents started after the plugin reloads. This example keeps common credentials away from ACP agents:

```json
{
  "plugins": {
    "entries": {
      "acpx": {
        "config": {
          "agentProcessEnvBlock": [
            "OPENCLAW_GATEWAY_TOKEN",
            "OPENCLAW_HOOK_TOKEN",
            "OP_CONNECT_TOKEN",
            "ANTHROPIC_API_KEY",
            "OPENAI_API_KEY"
          ]
        }
      }
    }
  }
}
```

An agent that authenticates with a blocked provider key can no longer start. MCP servers the agent launches, including the OpenClaw tool bridges, normally inherit the same environment. With an allowlist, also list what they need: `OPENCLAW_STATE_DIR` or `OPENCLAW_CONFIG_PATH` when the Gateway uses them, and any variable your config references.

**Claude reports `Authentication required` but works in your terminal.** ACPX loads Claude Code's project and project-local settings, but not `~/.claude/settings.json`. If `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`, or model aliases are defined only under `env` there, do one of these:

- Set them in the Gateway service's environment. Include them in `agentProcessEnvAllow` if you use it, and keep them out of `agentProcessEnvBlock`.
- Point `plugins.entries.acpx.config.agents.claude.command` and `args` at a local launcher that loads them and starts the Claude ACP adapter. Name the script `claude-agent-acp-wrapper.mjs` and run it with `node`, so it is recognized as Claude.

## Permission configuration

ACP sessions have no interactive TTY. When an agent asks permission for a write, shell command, or other non-read action, OpenClaw sends the request to the chat's approval route. Form and URL questions use Gateway questions the same way.

These harness permissions are separate from OpenClaw exec approvals and from CLI-backend flags such as Claude CLI `--permission-mode bypassPermissions`. See [Permission modes](/tools/permission-modes) for the comparison.

### `permissionMode`

| Value           | Behavior                                                  |
| --------------- | --------------------------------------------------------- |
| `approve-all`   | Auto-approve all file writes and shell commands.          |
| `approve-reads` | Auto-approve reads only; writes and exec require prompts. |
| `deny-all`      | Deny all permission prompts.                              |

`approve-all` is the break-glass switch for ACP sessions. `approve-all` and `deny-all` never prompt.

### `nonInteractivePermissions`

What happens when no approval client or channel can show the prompt:

| Value  | Behavior                                                                 |
| ------ | ------------------------------------------------------------------------ |
| `fail` | Abort the session with `PermissionPromptUnavailableError`. **(default)** |
| `deny` | Silently deny the permission and continue (graceful degradation).        |

### Approving ACP permission requests

With `approve-reads`, each request for a non-read action offers up to three choices:

- **Allow once** runs this one action.
- **Always allow** also skips the prompt for the same kind of action, for example any later shell command, in this ACP chat only. The prompt states which kind. The grant lasts up to 30 minutes and ends when the Gateway restarts or the chat is reset.
- **Deny** blocks this one action. The next request prompts again.

**Always allow** is not offered for requests that carry an agent security warning, which always prompt, for `/acp steer --session <target>`, or for a plain `/acp steer` into a session this chat is not bound to. Those steered requests also ignore existing grants. If the agent offers no one-time allow option, only **Deny** appears. A request that times out is denied. Stop cancels an open prompt.

### Configuration

```bash
openclaw config set plugins.entries.acpx.config.permissionMode approve-all
openclaw config set plugins.entries.acpx.config.nonInteractivePermissions fail
```

<Warning>
With the defaults and no approval route, a write or exec that needs permission can fail with `PermissionPromptUnavailableError: Permission prompt unavailable in non-interactive mode`. To deny restricted actions instead of aborting the session, set `nonInteractivePermissions` to `deny`.
</Warning>

## Closed session records

When `session.maintenance.mode` is `enforce` (the default), the first ACP use after a Gateway start deletes records of closed ACPX sessions that were closed or last used more than `session.maintenance.pruneAfter` ago (default `30d`), and logs `pruned N closed ACPX session records`. Open sessions and event-stream files are never pruned. Set `mode: "warn"` to keep every record.

## Repair existing bare-session histories

If a session reports `SESSION_OWNER_MIGRATION_REQUIRED`:

1. Stop the Gateway.
2. Run `openclaw doctor --fix`.
3. Restart the Gateway.

The repair keeps session history. If Doctor reports a record it cannot repair, fix the reported problem and rerun it. Resetting the session does not help.

## Related

- [ACP agents](/tools/acp-agents) — overview, operator runbook, concepts
- [Sub-agents](/tools/subagents)
- [Multi-agent routing](/concepts/multi-agent)
- [ACPx plugin reference](/plugins/reference/acpx) — the acpx runtime plugin's manifest and config, including the Pi session catalog
