---
summary: "CLI backends: run agent turns through a local AI CLI, with an optional MCP tool bridge"
read_when:
  - You want a reliable fallback when API providers fail
  - You are running local AI CLIs and want to reuse them
  - You want to understand the MCP loopback bridge for CLI backend tool access
title: "CLI backends"
---

OpenClaw can run agent turns through a local AI CLI, such as Claude Code or Gemini CLI, instead of calling the provider API itself. A CLI backend can be an agent's primary runtime or a fallback. A backend with `bundleMcp: true` receives Gateway tools through a loopback MCP bridge.

CLI backends are not ACP. For ACP session controls, thread binding, and persistent external coding sessions, use [ACP Agents](/tools/acp-agents). To build a backend, see [CLI backend plugins](/plugins/cli-backend-plugins).

<Warning>
Local CLI processes use the native agent's permissions. A chat that requires sandboxing cannot switch to a host CLI unless the backend can disable native file and command tools and use OpenClaw's guarded tools instead. Otherwise, an administrator can choose **Continue for this session** to use the native permissions; a model-initiated runtime change cannot grant this. See [sandbox modes](/gateway/sandboxing/modes-scope-and-backend).
</Warning>

## Quick start

The bundled Anthropic plugin registers the `claude-cli` backend. With Claude Code installed and logged in on the Gateway host, select it for Anthropic models:

```bash
openclaw models auth login --provider anthropic --method cli --set-default
openclaw agent --agent main --message "hi"
```

`main` is the default agent id when no explicit agent list is configured. Choosing **Claude CLI** in `openclaw onboard` writes the same config.

The login keeps standard `anthropic/*` model refs. It sets `agentRuntime: { id: "claude-cli" }` on Claude model entries without a runtime and on an `"anthropic/*"` entry, so later Claude models also use Claude Code. An entry for a specific model that names another runtime wins. Legacy `claude-cli/*` refs still work, and `openclaw doctor --fix` rewrites saved ones.

If other Claude models fail with a missing Anthropic API key, the config lacks the `"anthropic/*"` entry. Run `openclaw doctor --fix` to add it.

The Gateway service must have the CLI on its `PATH`. For a nonstandard executable path or arguments, register a [CLI backend plugin](/plugins/cli-backend-plugins).

### Utility completions

Short internal tasks, such as session titles and activity recaps, use the selected model's runtime. With a Claude CLI primary and no `agents.defaults.utilityModel`, OpenClaw uses the recommended Haiku model through Claude CLI, even if an Anthropic API credential is available.

These tasks need a backend that can run without tools. Config validation, Doctor, and status warn when the selected one cannot; choose another utility model or `utilityModel.fallbacks`.

To use the Anthropic API for utility work, set its runtime on the utility model:

```json5
{
  agents: {
    defaults: {
      models: {
        "anthropic/claude-opus-5": { agentRuntime: { id: "claude-cli" } },
        // Always HTTP, even with no provider credential configured.
        "anthropic/claude-haiku-4-5": { agentRuntime: { id: "openclaw" } },
      },
    },
  },
}
```

## Configuration

Keep the model ref in its standard form and select the CLI runtime per model:

```json5
{
  agents: {
    defaults: {
      model: "anthropic/claude-opus-5-5",
      models: {
        "anthropic/claude-opus-5-5": {
          agentRuntime: { id: "claude-cli" },
        },
      },
    },
  },
}
```

Credentials stay in OpenClaw auth profiles or the owning plugin's config. The command, arguments, and output format are set by the backend plugin, not in `openclaw.json`.

## Using it as a fallback

To keep the API as the primary route and use Claude Code only when it fails, pin the CLI runtime on the fallback model:

```json5
{
  agents: {
    defaults: {
      model: {
        primary: "anthropic/claude-opus-4-6",
        fallbacks: ["anthropic/claude-sonnet-5"],
      },
      models: {
        "anthropic/claude-opus-4-6": { alias: "Opus" },
        "anthropic/claude-sonnet-5": { agentRuntime: { id: "claude-cli" } },
      },
    },
  },
}
```

Fallbacks run even when they are not in `agents.defaults.modelPolicy.allow`. Add one there only when people should also select it directly.

The runtime pin applies to the model, so an `anthropic/*` primary and fallback cannot name the same model on two routes. Existing `claude-cli/<model>` fallbacks for the primary's own model keep working; see [Claude CLI model routing](/gateway/doctor/config-migrations#claude-cli-model-routing).

<a id="how-it-works" />

## Tools and file access

With `tools.fs.workspaceOnly: true` (global or per agent), turns use OpenClaw tools through the MCP bridge so file access follows the workspace policy. OpenClaw refuses to start the turn if the backend does not support bundled MCP and exact tool selection.

### Keeping Claude Code orchestration tools on managed turns

Managed Claude turns use OpenClaw's policy-filtered MCP tools. They also keep two Claude Code tools by default:

- `ToolSearch` loads tool definitions on demand. `tools.toolSearch: false` (or `{ enabled: false }`) sends every definition upfront.
- `WebSearch` searches the web, billed to the Claude login.

Choose the kept tools per agent or for every agent. A list replaces the default, so include `WebSearch` to keep it:

```json5
{
  plugins: {
    entries: {
      anthropic: {
        config: {
          managedNativeTools: {
            default: ["Agent", "Workflow", "WebSearch"], // unset means ["WebSearch"]
            agents: { ops: [] }, // per-agent list replaces the default
          },
        },
      },
    },
  },
}
```

To turn native web search off, set `default: []`, or `agents.<id>: []` for one agent. Only these tools are accepted:

- `Agent` and `Workflow` add orchestration. Their descendants act through the same OpenClaw tools as the parent. `Agent` offers only built-in subagent types, not custom ones in `~/.claude/agents/` or `.claude/agents/`.
- `WebSearch` is kept only while tool policy allows `web_search`, `tools.web.search` is enabled, and no OpenClaw search provider is pinned (`tools.web.search.provider`). While kept, it replaces the managed `web_search`.

`WebFetch` is not offered because it would bypass `web_fetch`'s network guards.

Limits on managed turns:

- Claude settings, instruction files, auto-memory, hooks, plugins, slash commands, Chrome, and Claude-only MCP servers are excluded. Scheduled wake-ups, cron creation, background shell commands, and monitors are blocked.
- Restricted senders, delegated execution, guarded permissions, node-command routing, and turns with an explicit tool cap receive no native execution tools. Workspace-only and optional sandboxed turns can keep only `WebSearch`.
- Native calls pass through `before_tool_call`, where `WebSearch` appears as `web_search`. OpenClaw's exec policy and approvals do not apply to them, so a permitted call runs without an approval prompt.
- When an agent or workflow requests a worktree, OpenClaw creates a source-only [managed worktree](/concepts/managed-worktrees) without running repository hooks or setup scripts.
- `sessions_yield` does not wait for descendants, and their calls do not emit `after_tool_call`. Descendants still running when the turn ends are stopped.

**Configured MCP servers** (`mcp.servers` and enabled bundle-MCP servers) stay available as `<safe-server>__<safe-tool>`, filtered by `tools.allow` and `tools.deny`. Servers that use per-requester sign-in use the current turn's verified sender and list only a sign-in tool until then. A turn without a verified sender, such as an automation, refuses the call and never uses another account.

## Timeouts and long-running work

- `agents.defaults.timeoutSeconds` limits each agent turn. The default is 48 hours; `0` removes the limit.
- The CLI no-output watchdog stops a silent subprocess, even when the turn budget is unlimited. Each backend plugin sets its own limits.

```bash
# Return to the 48-hour default:
openclaw config unset agents.defaults.timeoutSeconds

# Or choose an explicit 12-hour limit:
openclaw config set agents.defaults.timeoutSeconds 43200
```

[`openclaw agent`](/cli/agent) uses the same deadline unless you pass `--timeout`.

Background work started inside a CLI stops with its subprocess when the turn hits its limit. For durable long work, use a detached [sub-agent](/tools/subagents), which has no run timeout by default, or an [ACP agent](/tools/acp-agents).

Managed Claude CLI turns use OpenClaw's `exec` and `process` for shell work; native `Bash` is disabled. After the default 10-second yield window, a running command returns a process handle; its completion wakes the conversation when notifications are enabled. Otherwise, use `process poll`.

### Claude CLI specifics

OpenClaw runs Claude Code, which manages login and subscriptions. Agent turns never read or forward tokens. [Usage tracking](/concepts/usage-tracking) polls separately.

- **Version.** Requires Claude Code 2.1.299 or newer. Run `claude --version` and `claude update` on the execution host, then restart the Gateway.
- **Capacity.** `agents.defaults.cliLiveSessionMax` (positive integer) overrides automatic sizing (16–64; 2/CPU, 1 per 2 GiB). Above 16, one slot is user-only.
- **When busy.** Users queue first. [`agent.cli-session-slot-user`](/gateway/configuration-reference#operation-timeouts) defaults to unlimited; internal turns to 10s. **Stop** cancels. `agent` RPCs reserve half the wait for fallback.
- **Memory.** Idle sessions close below `agents.defaults.cliLiveSessionMinFreeMiB` (default 1024). Lowering or disabling (`0`) risks exhaustion. Above 16, processes need 2 GiB beyond the floor.
- **Linux only.** `agents.defaults.cliLiveSessionSwapWeight` (0–1, default `0`) credits available swap toward this floor. Swapping can slow turns.
- **Tool names.** Claude Code sees OpenClaw tools as `mcp__openclaw__<name>` and can load a deferred one with `select:mcp__openclaw__<name>`.
- **Permissions.** OpenClaw uses Claude Code's default permission mode and checks each native tool's availability, even when Claude settings preapprove it. Its exec policy does not gate Claude's own or third-party MCP tools.

`/think` levels map to Claude Code's `--effort` flag and, for models that allow fixed thinking budgets, to `MAX_THINKING_TOKENS`:

| `/think`        | `--effort`   | `MAX_THINKING_TOKENS` |
| --------------- | ------------ | --------------------- |
| `off`           | -            | `0`                   |
| `minimal`       | `low`        | `1024`                |
| `low`           | `low`        | `2048`                |
| `medium`        | `medium`     | `8192`                |
| `high`, `xhigh` | pass through | `16384`               |
| `max`           | `max`        | `32768`               |

`adaptive` removes both so Claude Code uses its own defaults. Fast mode adds `--fast-mode on`.

### Claude browser tools and 1Password sign-in

Claude Code can drive Chrome through the [Claude in Chrome extension](https://code.claude.com/docs/en/chrome), including [1Password for Claude](/gateway/1password#browser-sign-in-with-1password-for-claude). The bundled backend does not enable it. Register a [CLI backend plugin](/plugins/cli-backend-plugins) that appends `--chrome` to the launch args of a `claude-stream-json` backend. OpenClaw forces `--no-chrome` on runs with a restricted tool policy. Its exec policy does not gate the browser tools; use a `before_tool_call` plugin to restrict them. Someone must be at the Gateway host to approve credential use.

### Claude authentication

| Method                   | Command                                                                                                                                                  |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Native login             | On the Gateway host: `claude auth login`, `claude auth status --text`, then `openclaw models auth login --provider anthropic --method cli --set-default` |
| Saved subscription token | `openclaw models auth paste-token --provider anthropic`                                                                                                  |

- Native login does not supply an Anthropic HTTP API key. HTTP callers must use the `claude-cli` runtime or an API credential.
- New sessions use saved subscription credentials in the configured account order. Existing sessions keep their account until you select another or remove its profile. If it was removed, select a connected account or sign in again under **Models**, then retry.
- API keys saved for the `anthropic` provider require an explicit selection.
- An invalid `@profile` pin on the primary model stays unavailable even when the native login is ready.
- In Docker, Claude Code and its credentials must be inside the persisted container home. See [Claude CLI backend in Docker](/install/docker#claude-cli-backend-in-docker).
- `cli session history refused across auth boundary: reason=auth-unknown` is about history, not a failed login. See [History account boundaries](#history-account-boundaries).

## Sessions

**Resume.** After restart, `claude-cli` resumes by session ID or starts fresh without its project transcript (`reason=missing-transcript`). Stops and timeouts preserve sessions. Claude receives the eight latest missed messages, including mid-turn results, plus the omitted count. Quoted scheduler notices count toward omissions but not the limit.

**Reset.** Automatic reset is disabled by default. `/reset` and daily or idle `session.reset` policies start a new CLI session. So does a changed auth profile id, static API key, static token, or OAuth account identity, but not token rotation. Changed MCP tool names also do, logged as `cli session reset: provider=<backend> reason=prompt-tools`.

**Fork.** Forking a conversation branches the parent's CLI session. A changed auth profile or environment, or a backend without fork support, starts fresh. If a Claude fork uses a different account, send a regular message before running `/compact`.

**History.** A fresh CLI session recovers saved history, including tool-result text, subject to the account boundary below. It does not run past tools. See [History after a switch](/concepts/model-failover#history-after-a-switch).

### History account boundaries

Saved history is replayed only to the account that first ran the session. An identified account is a static credential (API key or subscription token), a named OAuth account, or an attested native Claude login. A native login is unidentified unless you set `plugins.entries.anthropic.config.historyRecovery.attestNativeLogin: true`.

| Account state                                    | Fresh CLI session                                                                               |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| None recorded yet                                | Saved history replays. The first identified account is recorded.                                |
| Same as recorded                                 | Saved history replays.                                                                          |
| Different or unidentified after one was recorded | No saved history for that turn or any later CLI turn in the session, even after switching back. |

`/new` starts a session with no recorded account. A fork keeps its parent's state, and compaction does not clear it. Chats with `unknown` records from older releases refuse saved history until `/new`.

When history is withheld, the transcript stays intact, and Claude can read earlier messages through `sessions_history` when tool policy allows. Changing your plan or token does not change the account. Moving it between the native login and a saved credential does.

<Warning>
With `attestNativeLogin` on, OpenClaw reads the access token the Claude process would use (Keychain first, then `.credentials.json`) and sends it only to `https://api.anthropic.com/api/oauth/profile`, with a 3 second timeout. It never refreshes, writes, logs, or stores the token. While the option is off, history recovery never reads or sends it.
</Warning>

### Reseed history cap

A fresh CLI session receives at most 12,288 characters of history by default. This scales with the model's context window for Claude CLI, up to 262,144 characters, and for Gemini CLI, up to 28,500. With Gemini CLI, a long current message leaves less room for history.

## Fallback prelude from claude-cli sessions

When a `claude-cli` attempt fails over to a non-CLI model in [`agents.defaults.model.fallbacks`](/concepts/model-failover), the next model receives the latest compaction summary and the most recent turns from Claude Code's local transcript.

A turn that called a tool and then exceeded the stream output limit (`CLI JSONL output exceeded …`) does not fall back, because another model would repeat the completed calls.

## Images

Claude gets attached images as native image blocks, with `@file` expansion disabled. Other backends get image paths via the plugin's image flag or the prompt.

With `tools.fs.workspaceOnly: true`, image paths in prompts must be in the workspace.

Gemini CLI image turns use ACP mode (`gemini --acp`, 0.34.0+), which skips `@file` text. With Gemini tool hooks or a sandbox configured, they use `@path` references, which 0.69.0+ ignores.

<a id="plugin-owned-defaults" />

## Bundled backends

| Backend             | Command  | Requirements                                                                                                                                          |
| ------------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `claude-cli`        | `claude` | Claude Code installed and logged in on the Gateway host.                                                                                              |
| `google-gemini-cli` | `gemini` | `brew install gemini-cli` or `npm install -g @google/gemini-cli`, plus a Gemini API key profile. Existing valid Gemini CLI OAuth profiles still work. |

There is no `codex-cli` backend. OpenAI Codex runs use the Codex app-server harness through `openai/*`.

After 8 MiB of retained content or 20,000 large frames, OpenClaw stops assembling Claude
streaming output but keeps watching for the terminal result and reporting tool, subagent,
and compaction progress. If the result arrives, OpenClaw delivers it and logs a truncation
warning. Without a result, the turn fails with the output-limit error. The per-line limit
still stops the turn.

Forwarded subagent messages that OpenClaw discards cost a fixed allowance. Child stream
events still count against the 8 MiB budget but stay out of the parent reply. The frame
limit counts only lines with more than 1 KiB of uncharged content.

<a id="inputs-and-outputs" />

## Backend plugin settings

[CLI backend plugins](/plugins/cli-backend-plugins) lists every field a plugin can set. `sessionMode` controls session ids:

| Value      | Behavior                                               |
| ---------- | ------------------------------------------------------ |
| `always`   | Send a session id on every run, new if none is stored. |
| `existing` | Send only a stored session id.                         |
| `none`     | Never send one.                                        |

<a id="text-transform-overlays" />

### Backend text transforms

Declare `textTransforms` on the CLI backend that needs a compatibility rewrite:

```typescript
api.registerCliBackend({
  id: "my-cli",
  config: { command: "my-cli" },
  textTransforms: {
    input: [{ from: /red basket/g, to: "blue basket" }],
    output: [{ from: /blue basket/g, to: "red basket" }],
  },
});
```

`input` rewrites the system and user prompts. `output` rewrites streamed and final text. Transforms apply only to this backend. Provider plugins can declare their own on `registerProvider`.

## Native compaction ownership

| Backend             | Automatic compaction                                                                                                               | `/compact`                                                 |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| `claude-cli`        | Claude Code, with the run's context budget passed as [`CLAUDE_CODE_AUTO_COMPACT_WINDOW`](https://code.claude.com/docs/en/env-vars) | Sends Claude Code's native `/compact` to the bound session |
| `google-gemini-cli` | Gemini CLI                                                                                                                         | Unsupported                                                |

`/status` shows the count as Compactions. The `compaction` agent event's `end` phase carries `trigger` (`auto` or `manual`), `tokensBefore`, and `tokensAfter`.

To support compaction in your own backend, see [CLI backend plugins](/plugins/cli-backend-plugins#ownsnativecompaction-opting-out-of-openclaw-compaction).

## Bundle MCP overlays

With `bundleMcp: true`, OpenClaw adds its loopback HTTP server and enabled bundle servers to the CLI's MCP config. `OPENCLAW_MCP_TOKEN` is scoped to the run, session, account, and channel.

- `claude-cli` retries failed or pending `openclaw` connections once before sending. Optional servers don't block sends. Set `MCP_TIMEOUT` in the backend environment (milliseconds) to override both waits: 5000 for status, 30000 for connection per launch.
- `google-gemini-cli` uses a generated system settings file. Gemini CLI 0.60.0 and later ignore it for non-root runs on macOS or Linux, so OpenClaw puts the servers in user settings there. A run with an exact tool list denies every other tool and does not run hooks from the workspace `.gemini/settings.json`.

**Automations** created through the bridge without a finite `toolsAllow` follow the owner session's tool policy. A finite list is capped to the bridge's tools. To change a saved automation's tools, run `openclaw cron edit <id> --tools <list>`; this replaces the whole list.

**Node exec.** Backends that keep their native shell can also receive a node-only `exec` tool when policy permits it and a connected node advertises `system.run`. With several eligible nodes, select one explicitly. With `tools.exec.host: "node"`, Claude's native Bash still runs on the Gateway host while the bridge `exec` targets the node.

**Tool policy.** `tools.allow` and `tools.deny` also limit MCP servers that a backend passes natively. For example, `agents.entries.research.tools.allow: ["docs__read_docs"]` exposes only that tool from the `docs` namespace, while `deny: ["docs__delete_*"]` removes matching siblings. A server with no permitted tools is omitted and reported.

**Restricted runs**, such as cron jobs with `toolsAllow`, disable Claude's native tools and user, project, and local customizations (hooks, plugins, agents, skills, and `CLAUDE.md`). Backends that cannot enforce an exact tool list refuse to run.

**Lifetime.** Bundled MCP runtimes stay alive between turns. Set `mcp.sessionIdleTtlMs` to a positive value to close idle ones; unset or `0` keeps them for the session. See [MCP configuration](/gateway/config-extensions#mcp).

### Separate Claude configuration

Set `CLAUDE_CONFIG_DIR` in the Gateway's environment to give its local `claude-cli` runs a dedicated configuration directory. Use absolute paths and restart the Gateway afterward. For a separate login, first run these as the Gateway's OS user:

```bash
CLAUDE_CONFIG_DIR=/home/me/.openclaw/claude-home claude auth login
CLAUDE_CONFIG_DIR=/home/me/.openclaw/claude-home claude auth status --text
```

On Linux and Windows, you can keep the existing login while using separate settings. Set `CLAUDE_SECURESTORAGE_CONFIG_DIR` to the directory that contains `.credentials.json` (usually `~/.claude`):

```json5
{
  env: {
    vars: {
      CLAUDE_CONFIG_DIR: "/home/me/.openclaw/claude-home",
      CLAUDE_SECURESTORAGE_CONFIG_DIR: "/home/me/.claude",
    },
  },
}
```

On macOS, a nonempty secure-storage directory selects its own Keychain entry and does not reuse the default login. Set only `CLAUDE_CONFIG_DIR` and log in for that directory.

When the two directories differ, OpenClaw cannot attest the native login for [history recovery](#history-account-boundaries). Native resume still works.

A skill can also set `CLAUDE_CONFIG_DIR` through `skills.entries.<skill>.env`. The directory then applies only to runs that load that skill, and OpenClaw resumes their Claude sessions from it. Keep the skill available on later turns; without it, the session file is not found and a new Claude session starts.

<a id="limitations" />

## Troubleshooting

| Symptom               | Fix                                                                                                                            |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| CLI not found         | Put the CLI on the Gateway service's `PATH`, or update the owning plugin's registered command.                                 |
| Wrong model name      | Update the plugin's `modelAliases` mapping.                                                                                    |
| No session continuity | Check the plugin's `sessionArgs` and `sessionMode`.                                                                            |
| Images ignored        | Check the plugin's `imageArg` and the CLI's file-path support.                                                                 |
| Output-limit error    | The next turn can resume the Claude session. Check the logs for a missing result or an oversized line.                         |
| Claude Code fails     | Check the run error or `openclaw logs` for the redacted stderr. Warm-process stderr can include earlier turns.                 |
| Cleanup error         | A new session waits for the previous one to close. If it repeats, check `openclaw logs` and the backend's remaining processes. |
| No live text          | Some backends buffer output until exit. Structured output depends on the CLI's own JSON format.                                |

## Related

- [Gateway runbook](/gateway)
- [Local models](/gateway/local-models)
- [Thinking levels](/tools/thinking) — how the reasoning budget maps onto a CLI backend
