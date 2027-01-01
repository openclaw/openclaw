---
summary: "Run Claude Code, Codex, Gemini CLI, and other coding harnesses through OpenClaw, and find the right ACP page"
read_when:
  - Running coding harnesses through ACP
  - Setting up conversation-bound ACP sessions on messaging channels
  - Binding a message-channel conversation to a persistent ACP session
  - Troubleshooting ACP backend, plugin wiring, or completion delivery
  - Operating /acp commands from chat
  - You are looking for the ACP agents page that matches your task
title: "ACP agents"
sidebarTitle: "ACP agents"
---

[Agent Client Protocol (ACP)](https://agentclientprotocol.com/) sessions let
OpenClaw run external coding harnesses (Claude Code, Cursor, Copilot, Droid,
OpenClaw ACP, OpenCode, Gemini CLI, and other supported acpx harnesses)
through a backend plugin.

<Note>
**ACP is not the default way to run Codex.** The native `codex` plugin handles
`/codex ...` and `openai/gpt-*` models. ACP handles `/acp ...` and
`sessions_spawn({ runtime: "acp" })`.

To let Codex or Claude Code connect as an external MCP client directly to
existing OpenClaw channel conversations, use
[`openclaw mcp serve`](/cli/mcp) instead of ACP.
</Note>

## Which page do I want?

| You want to...                                                                                  | Use this                              | Notes                                                                                                       |
| ----------------------------------------------------------------------------------------------- | ------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Bind or control Codex in the current conversation                                               | `/codex bind`, `/codex threads`       | Needs the `codex` plugin. Prefer this over ACP for Codex                                                    |
| Run Claude Code, Gemini CLI, explicit Codex ACP, or another external harness _through_ OpenClaw | This page                             | Chat-bound sessions, `/acp spawn`, `sessions_spawn({ runtime: "acp" })`, background tasks, runtime controls |
| Expose an OpenClaw Gateway session _as_ an ACP server for an editor or client                   | [`openclaw acp`](/cli/acp)            | Bridge mode: an IDE/client speaks ACP to OpenClaw over stdio/WebSocket                                      |
| Use a local AI CLI such as Claude Code as an agent's model runtime                              | [CLI Backends](/gateway/cli-backends) | Runs normal agent turns through the CLI, without `/acp` controls                                            |

<a id="does-this-work-out-of-the-box%3F" /><a id="does-this-work-out-of-the-box" /><a id="first-run-gotchas" /><a id="runtime-prerequisites" />
<a id="supported-harness-targets" /><a id="operator-runbook" /><a id="spawn" /><a id="work" />
<a id="check-state" /><a id="tune" /><a id="steer" /><a id="stop" />
<a id="lifecycle-details" /><a id="native-codex-routing-rules" /><a id="model-provider-runtime-selection-cheat-sheet" /><a id="acp-routing-natural-language-triggers" />
<a id="bound-sessions" /><a id="mental-model" /><a id="current-conversation-binds" /><a id="binding-rules-and-exclusivity" />
<a id="thread-bound-sessions" /><a id="thread-supporting-channels" /><a id="persistent-channel-bindings" /><a id="binding-model" />
<a id="param-bindings-type" /><a id="param-bindings-match" /><a id="param-bindings-agent-id" /><a id="param-bindings-acp-mode" />
<a id="param-bindings-acp-label" /><a id="param-bindings-acp-cwd" /><a id="param-bindings-acp-backend" /><a id="runtime-defaults-per-agent" />
<a id="example" /><a id="behavior" /><a id="start-acp-sessions" /><a id="from-sessions_spawn" />
<a id="from-%2Facp-command" /><a id="sessions_spawn-parameters" /><a id="param-task" /><a id="param-runtime" />
<a id="param-agent-id" /><a id="param-thread" /><a id="param-mode" /><a id="param-cwd" />
<a id="param-label" /><a id="param-resume-session-id" /><a id="param-stream-to" /><a id="param-model" />
<a id="param-thinking" /><a id="spawn-bind-and-thread-modes" /><a id="bind-here%7Coff" /><a id="thread-auto%7Chere%7Coff" />
<a id="delivery-model" /><a id="interactive-acp-sessions" /><a id="parent-owned-one-shot-acp-sessions" /><a id="sessions-send-and-a2a-delivery" />
<a id="resume-an-existing-session" /><a id="post-deploy-smoke-test" /><a id="sandbox-compatibility" /><a id="session-target-resolution" />
<a id="session-owner-and-harness" /><a id="acp-controls" /><a id="runtime-options-mapping" /><a id="troubleshooting" />

## ACP agents documentation pages

| Page                                                            | Read it when                                                                |
| --------------------------------------------------------------- | --------------------------------------------------------------------------- |
| [ACP agents setup](/tools/acp-agents-setup)                     | You are configuring acpx, coding apps in chat, MCP bridges, or permissions. |
| [ACP agents quickstart](/tools/acp-agents/quickstart)           | You are installing the ACP runtime plugin or choosing a harness target id.  |
| [ACP agents operator runbook](/tools/acp-agents/runbook)        | You run `/acp` from chat and need the flow, lifecycle, and routing rules.   |
| [ACP agents bindings](/tools/acp-agents/bindings)               | You are binding a conversation, thread, or configured `bindings[]` entry.   |
| [ACP agents sessions](/tools/acp-agents/sessions)               | You need `sessions_spawn` parameters or the `--bind` and `--thread` modes.  |
| [ACP agents delivery model](/tools/acp-agents/delivery)         | You are debugging completion delivery, resume, or the sandbox boundary.     |
| [ACP agents controls](/tools/acp-agents/controls)               | You need the `/acp` command reference and runtime option mapping.           |
| [ACP agents troubleshooting](/tools/acp-agents/troubleshooting) | You hit an ACP error message and need the likely cause and fix.             |

<a id="how-acp-runs-claude-code" /><a id="acpx-harness-plugin-setup-and-permissions" /><a id="where-each-section-moved" />

## ACP versus sub-agents

Use ACP for an external harness. Use [sub-agents](/tools/subagents) for delegated runs
inside OpenClaw.

| Area          | ACP session                           | Sub-agent run                      |
| ------------- | ------------------------------------- | ---------------------------------- |
| Runtime       | ACP backend plugin (for example acpx) | OpenClaw native sub-agent runtime  |
| Session key   | `agent:<agentId>:acp:<uuid>`          | `agent:<agentId>:subagent:<uuid>`  |
| Main commands | `/acp ...`                            | `/subagents ...`                   |
| Spawn tool    | `sessions_spawn` with `runtime:"acp"` | `sessions_spawn` (default runtime) |

## Related

- [Agent bindings](/concepts/agent-bindings)
- [Agent send](/tools/agent-send)
- [CLI Backends](/gateway/cli-backends)
- [Codex harness](/plugins/codex-harness)
- [Codex runtime behavior](/plugins/codex-harness/runtime-behavior)
- [Multi-agent sandbox tools](/tools/multi-agent-sandbox-tools)
- [`openclaw acp` (bridge mode)](/cli/acp)
- [Sub-agents](/tools/subagents)
- [Steer](/tools/steer) — active-run steering and queued ACP follow-ups
