---
summary: "What is and is not supported in Codex runtime v1, with the reason for each boundary"
read_when:
  - You need the Codex runtime v1 support contract
  - You are checking whether a plugin surface works on Codex turns
title: "Codex runtime v1 support contract"
sidebarTitle: "V1 support contract"
---

What plugins and integrations can rely on in Codex runtime v1. Part of the [Codex harness](/plugins/codex-harness) guide.

## V1 support contract

Supported:

| Surface                                       | Details                                                                                                                                                                                                 |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| OpenAI model loop through Codex               | Codex runs the turn, resumes threads, and continues after tools.                                                                                                                                        |
| Channel routing and delivery                  | Works on all channels, such as Telegram, Discord, Slack, WhatsApp, and iMessage.                                                                                                                        |
| OpenClaw dynamic tools                        | OpenClaw runs them. `before_tool_call`, `after_tool_call`, and tool-result middleware apply.                                                                                                            |
| Prompt and context plugins                    | OpenClaw adds the context to the Codex turn. Command guidance must be scoped to `codex_app_server`; older global command hints don't reach Codex.                                                       |
| Context engines                               | Assembly, ingestion, and after-turn maintenance run around Codex turns.                                                                                                                                 |
| Lifecycle hooks                               | `llm_input`, `llm_output`, `agent_end`, `before_compaction`, and `after_compaction` observe the turn.                                                                                                   |
| Final-answer revision                         | Codex `Stop` runs `before_agent_finalize`; `revise` asks for one more model pass.                                                                                                                       |
| Block or observe native shell, patch, and MCP | Through `PreToolUse` and `PostToolUse`, with [some rewrites](/plugins/codex-harness/hooks#rewrites). Input to a running command (`write_stdin`) isn't covered; block it with `tools.deny: ["process"]`. |
| Native permission policy                      | Codex approval requests go through OpenClaw after Codex's own review. The `PermissionRequest` hook is connected only with `approvalPolicy: "never"`, because Codex sends it before that review.         |
| App-server trajectory capture                 | Records OpenClaw's requests to the app-server and the notifications it receives.                                                                                                                        |

Not supported:

| Surface                                       | Limit                                                                    |
| --------------------------------------------- | ------------------------------------------------------------------------ |
| Editing Codex's native history                | Codex owns it. OpenClaw keeps a copy and can add context to later turns. |
| `tool_result_persist` for native tool records | It changes only OpenClaw's own tool results.                             |
| Detailed native compaction data               | Codex reports no kept or dropped list, token change, or summary.         |
| Changing native compaction                    | Plugins and context engines can't stop, rewrite, or replace it.          |
| Exact copy of the model API request           | Codex builds the final request internally.                               |

### MCP rewrite limits

When `before_tool_call` rewrites MCP arguments, OpenClaw sends the whole argument object again. It denies the call unless the arguments are a JSON object within these limits:

| Limit                | Value   |
| -------------------- | ------- |
| Total size           | 256 KiB |
| Nesting depth        | 32      |
| Values               | 4,096   |
| Keys for each object | 512     |
| Each string or key   | 64 KiB  |

It also denies a rewrite that contains a number JavaScript changed when it read the original arguments: an integer above 2^53 - 1, a decimal beyond double precision, or a form such as `1.0`, `-0.0`, or `1e3`. Moving such a number, or using the same value elsewhere, is denied too. You can replace it with a different value.

<Warning>
Plugins receive the changed number. OpenClaw can't detect a value that your plugin derives from it, such as a string copy.
</Warning>
