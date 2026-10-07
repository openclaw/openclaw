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

If other Claude models fail with a missing Anthropic API key, the config lacks the `"anthropic/*"` entry. `openclaw doctor --fix` and `openclaw update` add it when the default model is an Anthropic model pinned to `claude-cli` and no Anthropic credential is configured (auth profile, provider API key, or `ANTHROPIC_API_KEY`/`ANTHROPIC_OAUTH_TOKEN`).

The Gateway service must have the CLI on its `PATH`. For a nonstandard executable path or arguments, register a [CLI backend plugin](/plugins/cli-backend-plugins).

### Utility completions

Activity recaps, session titles, conversation labels, progress narration, and tool-call titles use the selected model's runtime. With a Claude CLI primary and no `agents.defaults.utilityModel`, OpenClaw uses the recommended Haiku model through Claude CLI, even if an Anthropic API credential is available. An explicit utility model or runtime pin wins.

Utility completions need a backend that can run without tools. Config validation, Doctor, and status warn when the selected one cannot; choose another utility model or `utilityModel.fallbacks`.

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

Credentials remain in OpenClaw auth profiles or the owning plugin's config. Command, argv, environment, parsing, session, image, and watchdog behavior is plugin code registered with `api.registerCliBackend(...)`, not `openclaw.json` config.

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

## How it works

1. Select the backend from the model's runtime policy (`agentRuntime.id`), or from the provider prefix of a standalone backend's model ref (`acme-cli/...`).
2. Build the system prompt from the same OpenClaw prompt and workspace context.
3. Run the CLI with a session id, if supported. `claude-cli` keeps its subprocess warm across compatible turns.
4. Parse the output (JSON or plain text) and return the final text.
5. Save the session id so follow-ups reuse the same CLI session.

With `tools.fs.workspaceOnly: true` (global or per agent), turns use OpenClaw tools through the MCP bridge so file access follows the workspace policy. OpenClaw refuses to start the turn if the backend does not support bundled MCP and exact tool selection.

With Claude CLI, a successful `sessions_yield` or a confirmed final `message` reply to the current conversation ends the turn. An intentional yield does not trigger model fallback.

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
- `WebSearch` is kept only while tool policy allows `web_search`, `tools.web.search` is enabled, and no OpenClaw search provider is pinned (`tools.web.search.provider`). While kept, it replaces the managed `web_search`. Verified child completions refuse `WebSearch` calls.

`WebFetch` is not offered because it would bypass `web_fetch`'s network guards. `Skill` is not offered either.

- Claude settings, instruction files, auto-memory, hooks, plugins, slash commands, Chrome, and Claude-only MCP servers are excluded. Scheduled wake-ups, cron creation, background shell commands, and monitors are blocked.
- Restricted senders, delegated execution, turns with an explicit tool cap, guarded permissions, and node-command routing receive no native execution tools. Workspace-only and optional sandboxed turns can keep only `WebSearch`.
- Native calls pass through `before_tool_call`, where `WebSearch` appears as `web_search`. OpenClaw's exec policy and approvals do not apply to them, so a permitted call runs without an approval prompt.
- When an agent or workflow requests a worktree, OpenClaw creates a source-only [managed worktree](/concepts/managed-worktrees) with the task's permissions, without running repository hooks, filters, setup scripts, or Git transports. If objects are missing, fetch them through an authorized Git action and retry.
- Calls by descendants do not emit `after_tool_call`, and `sessions_yield` does not wait for them. Descendants still running when the turn ends are stopped.

Changing the available tool names starts one fresh Claude Code session and logs `cli session reset` with `reason=prompt-tools`. The OpenClaw chat is kept.

**Configured MCP servers** (`mcp.servers` and enabled bundle-MCP servers) stay available as `<safe-server>__<safe-tool>`, filtered by `tools.allow` and `tools.deny`. Their `initialize` instructions reach the CLI. Requester-scoped servers (per-requester OAuth or a plugin connection resolver) use the current turn's verified sender and list only a sign-in tool until then. A turn without a verified sender, such as an automation, refuses the call and never uses another account.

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

Managed Claude CLI turns use OpenClaw's `exec` and `process` for shell work; native `Bash` is disabled. A command still running after the default 10-second yield window returns a process handle, and its completion wakes the conversation when notifications are enabled. Otherwise, use `process poll`.

While a completed Claude answer waits for native background work to continue, the CLI is usually silent. That silence is not treated as a stall: the no-output watchdog and stuck-session recovery leave the turn running, and only the turn's overall timeout bounds the wait. Once the continuation starts, the ordinary watchdog applies again. If a deadline ends the wait, OpenClaw keeps the completed answer and records the turn as timed out after partial output.

### Claude CLI specifics

OpenClaw talks directly to the installed Claude Code executable. Claude Code owns its login and subscription. Agent turns never read, save, refresh, or forward native tokens (usage polling is separate; see [Usage tracking](/concepts/usage-tracking)).

- **Version.** OpenClaw-managed Claude runs require Claude Code 2.1.299 or newer. Run `claude --version` and `claude update` on the execution host, then restart the Gateway.
- **Memory.** Before starting another warm process, OpenClaw needs 1024 MiB of available host memory and closes idle processes if needed. On a small VPS, set `agents.defaults.cliLiveSessionMinFreeMiB` to a lower whole number such as `512`, or `0` to skip the check. Lower values increase out-of-memory risk. At most 16 sessions stay warm.
- **Restarts.** A changed model, system prompt, or tool surface starts a new subprocess. The saved Claude session keeps the conversation.
- **Stop hooks.** If a Claude Code Stop hook rejects a reply, channels that deliver one final reply get only the accepted rewrite.
- **Tool names.** Claude Code sees OpenClaw tools as `mcp__openclaw__<name>` and can load a deferred one with `select:mcp__openclaw__<name>`.
- **Permissions.** OpenClaw always uses Claude Code's default permission mode and checks that each native tool is available to the run, even when Claude settings would preapprove it. OpenClaw's exec policy does not gate Claude's own tools or third-party MCP tools Claude calls.
- **Questions.** `AskUserQuestion` uses OpenClaw's `ask_user` flow. If the user skips a question, Claude continues with its best judgment.
- **Skills.** Selected skills stay in the system prompt, or load as a temporary plugin (`--plugin-dir`) where native plugins are kept.
- **Environment.** OpenClaw sets `CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS=1` to keep the prompt cache valid. Git tools still work.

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

Plugin authors set these on the backend:

| Key                                            | Meaning                                                                                                    |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `sessionArgs`                                  | Args with a `{sessionId}` placeholder, for example `["--session-id", "{sessionId}"]`.                      |
| `resumeArgs` / `resumeOutput`                  | Replace `args` and the output format when resuming.                                                        |
| `sessionMode`                                  | `always`: send an id, new if none is stored. `existing`: only send a stored id. `none`: never.             |
| `serialize: true`                              | Keep same-lane runs in order.                                                                              |
| `reseedFromRawTranscriptWhenUncompacted: true` | Recover bounded history before any compaction, including on every turn of a `sessionMode: "none"` backend. |

**Resume.** After a restart, `claude-cli` resumes from the stored session id when its project transcript exists. A missing transcript starts fresh (`reason=transcript-missing`). Stopping or timing out a turn keeps the session. A resumed session also receives messages it missed, such as cron results, Talk speech, and completion announcements: the newest eight records, at most 2,000 characters each.

**Reset.** Automatic reset is disabled by default. `/reset` and daily or idle `session.reset` policies start a new CLI session. So does a changed auth profile id, static API key, static token, or OAuth account identity, but not token rotation. Changed MCP tool names also do, logged as `cli session reset: provider=<backend> reason=prompt-tools`.

**Fork.** Forking (Control UI "Fork conversation", `sessions.create` with `fork: true`, `sessions_spawn` with `context: "fork"`) branches the parent's CLI session at its last checkpoint (`--fork-session` for `claude-cli`). A changed auth profile or environment, or a backend without fork support, starts fresh. If a Claude fork uses a different account, send a regular message before running `/compact`.

**History.** A fresh CLI session recovers saved history, including tool-result text, subject to the account boundary below. It does not run past tools. See [History after a switch](/concepts/model-failover#history-after-a-switch).

### History account boundaries

Each session records the first identified CLI account that runs it, as a private fingerprint. An identified account is a static credential (API key or subscription token), a named OAuth account, or an attested native Claude login. A native login is unidentified unless you set `plugins.entries.anthropic.config.historyRecovery.attestNativeLogin: true`.

| Account state                                    | Fresh CLI session                                                                               |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| None recorded yet                                | Saved history replays. The first identified account is recorded.                                |
| Same as recorded                                 | Saved history replays.                                                                          |
| Different or unidentified after one was recorded | No saved history for that turn or any later CLI turn in the session, even after switching back. |

`/new` starts a session with no recorded account. A fork keeps its parent's state, and compaction does not clear it. Chats with `unknown` records from older releases refuse saved history until `/new`.

When history is withheld, the transcript stays intact. Claude receives a notice with the count, time range, and models of earlier messages, and can read them through `sessions_history` when tool policy allows. Native resume of the same Claude session is unaffected. A plan or token change does not change the account; moving it between the native login and a forwarded credential does.

<Warning>
With `attestNativeLogin` on, OpenClaw reads the access token the Claude process would use (Keychain first, then `.credentials.json`) and sends it only to `https://api.anthropic.com/api/oauth/profile`, with a 3 second timeout. It never refreshes, writes, logs, or stores the token. While the option is off, history recovery never reads or sends it.
</Warning>

### Reseed history cap

A fresh CLI session seeded from an OpenClaw transcript receives at most 12,288 characters of history (about 3,000 tokens) by default. Claude CLI backends scale this with the model's context window, up to a fixed ceiling.

## Fallback prelude from claude-cli sessions

When a `claude-cli` attempt fails over to a non-CLI model in [`agents.defaults.model.fallbacks`](/concepts/model-failover), the next attempt receives context from Claude Code's local transcript under `~/.claude/projects/`: the latest `/compact` summary or `compact_boundary` marker, then the most recent turns up to a character budget. Tool blocks become `(tool call: name)` and `(tool result: …)` hints.

A turn that called a tool and then exceeded the stream output limit (`CLI JSONL output exceeded …`) does not fall back, because another model would repeat the completed calls.

## Images

Approved images reach Claude as native image blocks. OpenClaw disables Claude's automatic `@file` expansion. Plugin authors declare image-path support with `imageArg`:

```json5
imageArg: "--image",
imageMode: "repeat"
```

Without `imageArg`, OpenClaw writes images to temp files and appends their paths to the prompt.

Images come from the current turn's attachments and explicit references, including reply-to media. A Claude CLI fork on the Gateway host can receive up to eight saved images from the spawning message and stopped turns with a partial reply. When the limit is reached, the spawning request's images take priority. With `tools.fs.workspaceOnly: true`, image paths in prompt text must be inside the agent workspace.

## Inputs and outputs

| Key                 | Values                                                                                                         |
| ------------------- | -------------------------------------------------------------------------------------------------------------- |
| `output`            | `"text"` (default): stdout is the reply. `"json"`: JSON with text and a session id. `"jsonl"`: a JSONL stream. |
| `input`             | `"arg"` (default): the prompt is the last CLI arg. `"stdin"`: the prompt goes to stdin.                        |
| `maxPromptArgChars` | Longer prompts use stdin instead.                                                                              |
| `jsonlDialect`      | `claude-stream-json` or `gemini-stream-json` event formats.                                                    |

Claude streaming is limited to 8 MiB of retained content and 20,000 large frames per turn, plus single-line limits.

Use `claude-stream-json` only if the backend's `result` records follow Claude Code's `terminal_reason` semantics. A result without a reply whose reason is `hook_stopped`, `stop_hook_prevented`, `aborted_tools`, `aborted_streaming`, `budget_exhausted`, or `max_turns` stops the turn without fallback.

## Plugin-owned defaults

Plugins register backends with `api.registerCliBackend(...)`. The backend `id` becomes the provider prefix in model refs, and the optional `normalizeConfig` hook normalizes config. There is no bundled `codex-cli` backend: OpenAI Codex runs use the Codex app-server harness through `openai/*`.

The bundled Anthropic plugin registers for `claude-cli`:

| Key                   | Value                                                                                                                                                                                                                  |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `command`             | `claude`                                                                                                                                                                                                               |
| `args`                | `-p --output-format stream-json --include-partial-messages --verbose --setting-sources user --allowedTools mcp__openclaw__* --disallowedTools ScheduleWakeup,CronCreate,CronList,Bash(run_in_background:true),Monitor` |
| `output` / `input`    | `jsonl` / `stdin`                                                                                                                                                                                                      |
| `liveSession`         | `claude-stdio`                                                                                                                                                                                                         |
| `modelArg`            | `--model`                                                                                                                                                                                                              |
| `sessionArgs`         | `["--session-id", "{sessionId}"]`                                                                                                                                                                                      |
| `sessionMode`         | `always`                                                                                                                                                                                                               |
| `systemPromptFileArg` | `--append-system-prompt-file` (one-shot side completions; agent turns replace the system prompt)                                                                                                                       |
| `systemPromptMode`    | `append`                                                                                                                                                                                                               |

On Claude Code 2.1.98 or newer, it also adds `--exclude-dynamic-system-prompt-sections`.

The bundled Google plugin registers for `google-gemini-cli`:

| Key                       | Value                                                                                  |
| ------------------------- | -------------------------------------------------------------------------------------- |
| `command`                 | `gemini`                                                                               |
| `args`                    | `--skip-trust --approval-mode auto_edit --output-format stream-json --prompt {prompt}` |
| `resumeArgs`              | same, with `--resume {sessionId}`                                                      |
| `output` / `resumeOutput` | `jsonl`                                                                                |
| `jsonlDialect`            | `gemini-stream-json`                                                                   |
| `imageArg`                | `@`                                                                                    |
| `imagePathScope`          | `workspace`                                                                            |
| `modelArg`                | `--model`                                                                              |
| `sessionMode`             | `existing`                                                                             |
| `sessionIdFields`         | `["session_id", "sessionId"]`                                                          |

Gemini CLI must be on `PATH` as `gemini` (`brew install gemini-cli` or `npm install -g @google/gemini-cli`), and the model needs a supported Gemini API key profile. Existing valid Gemini CLI OAuth profiles still work, but OpenClaw does not create or repair them. Usage comes from `stats` when `usage` is absent; `stats.cached` becomes `cacheRead`.

<a id="text-transform-overlays" />

## Backend text transforms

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

`input` rewrites the system and user prompts. `output` rewrites streamed and final text. Transforms apply only to this backend. Provider plugins can declare their own on `registerProvider`; there, `output` also restores string values in structured tool-call arguments before execution, but leaves raw provider JSON fragments unchanged.

## Native compaction ownership

| Backend             | Automatic compaction                                                                                                               | `/compact`                                                 |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| `claude-cli`        | Claude Code, with the run's context budget passed as [`CLAUDE_CODE_AUTO_COMPACT_WINDOW`](https://code.claude.com/docs/en/env-vars) | Sends Claude Code's native `/compact` to the bound session |
| `google-gemini-cli` | Gemini CLI                                                                                                                         | Unsupported                                                |

`/status` shows the count as Compactions. The `compaction` agent event's `end` phase carries `trigger` (`auto` or `manual`), `tokensBefore`, and `tokensAfter`.

Set `ownsNativeCompaction` only for a backend that bounds its own transcript near the context window and saves a resumable session. Otherwise a session can stay over budget:

```typescript
api.registerCliBackend({
  id: "my-cli",
  ownsNativeCompaction: true,
  manualCompaction: {
    buildPrompt: (instructions) => (instructions ? `/compact ${instructions}` : "/compact"),
    input: "arg",
    validateOutput: (rawOutput) =>
      rawOutput.includes('"type":"compaction_complete"')
        ? { ok: true }
        : { ok: false, reason: "CLI did not confirm compaction." },
  },
  // ...
});
```

Add `manualCompaction` only when its command compacts the resumed session in place. `validateOutput` must require a positive acknowledgement, not just a zero exit. It is not recorded as a user turn and does not run turn hooks.

## Bundle MCP overlays

With `bundleMcp: true`, OpenClaw starts a loopback HTTP MCP server for the CLI process and merges enabled bundle-MCP servers into the backend's MCP config. A per-run grant (`OPENCLAW_MCP_TOKEN`) limits access to the current attempt, session, account, and channel. The config is strict even when no MCP servers are enabled.

- `claude-cli` uses a generated MCP config file. If Claude Code reports the `openclaw` server as not connected during startup, the turn fails. Failed optional servers do not cause this.
- `google-gemini-cli` uses a generated system settings file. Gemini CLI 0.60.0 and later ignore one not owned by root, so non-root runs on macOS or Linux that use an OpenClaw-staged Gemini home carry the servers in user settings. A run with an exact tool list denies every other tool. It ignores `GEMINI_CLI_TRUST_WORKSPACE`, so workspace `.gemini/settings.json` hooks do not run.

**Messages.** Channel-origin turns can use the `message` tool for permitted reads and same-conversation actions, including reactions, until the turn ends.

**Automations** created through the bridge without a finite `toolsAllow` follow the owner session's tool policy. A finite list is capped to the bridge's tools. When a run keeps native `Bash` for `exec`, the saved automation keeps its Gateway host target, and exec calls that request another host or a node fail. Run `openclaw cron edit <id> --tools exec` to change it; this replaces the tool list.

**Node exec.** Backends that keep their native shell can also receive a node-only `exec` tool when policy permits it and a connected node advertises `system.run`. With several eligible nodes, select one explicitly. With `tools.exec.host: "node"`, Claude's native Bash still runs on the Gateway host while the bridge `exec` targets the node.

**Tool policy.** `tools.allow` and `tools.deny` also limit MCP servers that a backend passes natively. For example, `agents.entries.research.tools.allow: ["docs__read_docs"]` exposes only that tool from the `docs` namespace, while `deny: ["docs__delete_*"]` removes matching siblings. A server with no permitted tools is omitted and reported. Keep this policy in OpenClaw configuration.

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

<a id="limitations" />

## Troubleshooting

| Symptom               | Fix                                                                                                                            |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| CLI not found         | Put the CLI on the Gateway service's `PATH`, or update the owning plugin's registered command.                                 |
| Wrong model name      | Update the plugin's `modelAliases` mapping.                                                                                    |
| No session continuity | Check the plugin's `sessionArgs` and `sessionMode`.                                                                            |
| Images ignored        | Check the plugin's `imageArg` and the CLI's file-path support.                                                                 |
| Output-limit error    | The turn stops, but the Claude session is kept and the next turn can resume it.                                                |
| Claude Code fails     | Check the run error or `openclaw logs` for the redacted stderr. Warm-process stderr can include earlier turns.                 |
| Cleanup error         | A new session waits for the previous one to close. If it repeats, check `openclaw logs` and the backend's remaining processes. |
| No live text          | Some backends buffer output until exit. Structured output depends on the CLI's own JSON format.                                |

## Related

- [Gateway runbook](/gateway)
- [Local models](/gateway/local-models)
- [Thinking levels](/tools/thinking) — how the reasoning budget maps onto a CLI backend
