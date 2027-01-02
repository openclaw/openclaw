---
summary: "Run the ACP bridge for IDE integrations"
read_when:
  - Setting up ACP-based IDE integrations
  - Checking T3 Code ACP compatibility
  - Debugging ACP session routing to the Gateway
title: "ACP"
---

`openclaw acp` lets an IDE or other [Agent Client Protocol (ACP)](https://agentclientprotocol.com/) client drive an OpenClaw Gateway session. It speaks ACP over stdio and forwards prompts to the Gateway over WebSocket.

Pick the right tool:

- An editor or client should talk to OpenClaw: use `openclaw acp` (this page).
- OpenClaw should launch Codex, Claude Code, or Gemini: use `/acp spawn`. See [ACP agents](/tools/acp-agents).
- An MCP client should read and send OpenClaw channel conversations: use [`openclaw mcp serve`](/cli/mcp).

## Usage

1. Check that the Gateway is running, locally or remotely.
2. For a remote Gateway, save the target or pass it as flags.
3. Point your IDE at `openclaw acp`.

```bash
# Save a remote target
openclaw config set gateway.remote.url wss://gateway-host:18789
openclaw config set gateway.remote.token <token>
openclaw config set gateway.mode remote
openclaw acp

# Or pass the target without saving it
openclaw acp --url wss://gateway-host:18789 --token-file ~/.openclaw/gateway.token

# Use an existing session key
openclaw acp --session agent:main:main

# Use an existing session label
openclaw acp --session-label "support inbox"

# Start the session key with a fresh transcript
openclaw acp --session agent:main:main --reset-session
```

## Options

| Flag                                     | Description                                                                                                        |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `--url <url>`                            | Gateway WebSocket URL. Defaults to the configured Gateway connection; `gateway.remote.url` applies in remote mode. |
| `--token <token>`                        | Gateway auth token.                                                                                                |
| `--token-file <path>`                    | Read the token from a file.                                                                                        |
| `--password <password>`                  | Gateway auth password.                                                                                             |
| `--password-file <path>`                 | Read the password from a file.                                                                                     |
| `--session <key>`                        | Default session key.                                                                                               |
| `--session-label <label>`                | Default session label. The label must exist.                                                                       |
| `--require-existing`                     | Fail if the session key or label does not exist.                                                                   |
| `--reset-session`                        | Reset the session key before first use.                                                                            |
| `--no-prefix-cwd`                        | Do not prefix prompts with the working directory.                                                                  |
| `--provenance <off\|meta\|meta+receipt>` | Include ACP provenance metadata or receipts.                                                                       |
| `--verbose`, `-v`                        | Verbose logging to stderr.                                                                                         |

### Authentication

`--token` and `--password` can be visible in local process listings. Prefer `--token-file` or `--password-file`, or the `OPENCLAW_GATEWAY_TOKEN` and `OPENCLAW_GATEWAY_PASSWORD` environment variables.

- Local mode uses `gateway.auth.*`, then the environment. It uses `gateway.remote.*` only when `gateway.auth.*` is unset. A SecretRef that cannot be resolved stops authentication.
- Remote mode uses `gateway.remote.*`, with environment and config fallback.
- `--url` does not reuse saved or environment credentials. Pass a token or password with it.

## Sessions and agents

Each ACP session maps to one Gateway session key. By default the bridge creates an isolated `acp-bridge:<uuid>` session. These sessions are disposable and can be pruned when stale.

Clients that support ACP `configOptions` can choose an agent before the first prompt when the Gateway lists multiple agents. Changing agents starts a fresh isolated Gateway session in the requested directory. It does not carry over the previous session's history or overrides. Loaded, resumed, and explicitly routed sessions keep their agent.

The `model` selector offers permitted alternatives even when the current model is automatic-only. A selection changes only this session, not the agent or global default. After changing models, use the updated `thought_level` choices for reasoning effort. `reasoning_level` controls visibility instead. Clients that ignore these controls keep the Gateway defaults.

Use an agent-scoped key to choose the agent:

```bash
openclaw acp --session agent:main:main
openclaw acp --session agent:design:main
openclaw acp --session agent:qa:bug-123
```

If your client supports metadata, it can choose the session per request:

```json
{
  "_meta": {
    "sessionKey": "agent:main:main",
    "sessionLabel": "support inbox",
    "resetSession": true
  }
}
```

A new bridge session runs in the absolute `cwd` the client sends. That directory is on the Gateway host and follows its workspace and `operator.admin` policy. A session selected by key or label keeps its existing directory.

If several clients share one session key, events and cancellation can reach the wrong client. Use the default isolated sessions to avoid this. See [Session management](/concepts/session) for session keys.

## Compatibility matrix

| ACP area                                                              | Status      | Notes                                                                                                                                      |
| --------------------------------------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `initialize`, `newSession`, `prompt`, `cancel`                        | Implemented |                                                                                                                                            |
| `listSessions`, slash commands                                        | Implemented | Lists are paginated and can filter by `cwd` when the session has one. Commands are advertised through `available_commands_update`.         |
| Session lineage metadata                                              | Implemented | Parent and child sessions appear in `_meta`.                                                                                               |
| `resumeSession`, `closeSession`                                       | Implemented | Resume does not replay history. Close cancels pending prompts.                                                                             |
| `loadSession`                                                         | Partial     | Replays user text, assistant text, and thinking, including turns from other clients. Tool calls and interruption notices are not replayed. |
| Prompt content (`text`, embedded `resource`, images)                  | Partial     | Text and resources become chat input. Images become attachments.                                                                           |
| Session modes                                                         | Partial     | `session/set_mode` controls thought level. Use `configOptions` for agent, model, and other session controls. Exec host is not exposed.     |
| Thought streaming                                                     | Implemented | Sent as `agent_thought_chunk`. ACP session plans are not sent.                                                                             |
| Session info and usage updates                                        | Partial     | `usage_update` is approximate, has no cost data, and is sent only when token totals are current.                                           |
| Tool streaming                                                        | Partial     | `tool_call` and `tool_call_update` include raw input and output, text, and file locations when known. No embedded terminals or diffs.      |
| Exec approvals                                                        | Partial     | Approvals raised by the active prompt are sent as `session/request_permission`.                                                            |
| Structured user questions                                             | Unsupported | The assistant asks in ordinary text instead.                                                                                               |
| Per-session MCP servers (`mcpServers`)                                | Unsupported | Requests are rejected. Configure MCP on the Gateway or agent instead.                                                                      |
| Client filesystem methods (`fs/read_text_file`, `fs/write_text_file`) | Unsupported |                                                                                                                                            |
| Client terminal methods (`terminal/*`)                                | Unsupported |                                                                                                                                            |

To give ACPX-backed sessions OpenClaw plugin tools or built-in tools such as `cron`, enable the [plugin tools MCP bridge](/tools/acp-agents-setup#plugin-tools-mcp-bridge) or the [OpenClaw tools MCP bridge](/tools/acp-agents-setup#openclaw-tools-mcp-bridge).

### Interruptions and stop reasons

- Gateway failures appear as `[OpenClaw interruption]` messages before the prompt ends.
- An answer that reaches the output token limit returns `max_tokens`. User cancellation returns `cancelled`.
- After a brief disconnect, keep the bridge open. It recovers the running prompt, missed tool events, and waiting approvals without sending the prompt again. A Stop pressed while disconnected is sent on reconnect.
- If `loadSession` cannot read the history, it fails instead of showing an empty chat. Reconnect to the Gateway and reload.

## Zed editor setup

Add a custom ACP agent in `~/.config/zed/settings.json`, or use Zed's settings UI:

```json
{
  "agent_servers": {
    "OpenClaw ACP": {
      "type": "custom",
      "command": "openclaw",
      "args": ["acp"],
      "env": {}
    }
  }
}
```

To target a specific Gateway or agent, extend `args`:

```json
{
  "agent_servers": {
    "OpenClaw ACP": {
      "type": "custom",
      "command": "openclaw",
      "args": [
        "acp",
        "--url",
        "wss://gateway-host:18789",
        "--token-file",
        "/path/to/gateway.token",
        "--session",
        "agent:design:main"
      ],
      "env": {}
    }
  }
}
```

In Zed, open the Agent panel and select "OpenClaw ACP" to start a thread.

## Use from `acpx` (Codex, Claude, other ACP clients)

A coding agent such as Codex or Claude Code can ask your OpenClaw agent for context through the `acpx` CLI and its built-in `openclaw` target.

Install the `acpx` CLI from npm on the machine that runs the coding agent. It is separate from the `@openclaw/acpx` [plugin](/tools/acp-agents-setup#plugin-setup-for-acpx-backend), which installs no `acpx` binary.

```bash
# One-shot request into your default OpenClaw ACP session
acpx openclaw exec "Summarize the active OpenClaw session state."

# Persistent named session for follow-up turns
acpx --cwd /path/to/repo openclaw sessions ensure --name codex-bridge
acpx --cwd /path/to/repo openclaw -s codex-bridge \
  "Ask my OpenClaw work agent for recent context relevant to this repo."
```

To always use one Gateway and session key, override the command in `~/.acpx/config.json`:

```json validate=false
{
  "agents": {
    "openclaw": {
      "command": "env OPENCLAW_HIDE_BANNER=1 OPENCLAW_SUPPRESS_NOTES=1 openclaw acp --url ws://127.0.0.1:18789 --token-file ~/.openclaw/gateway.token --session agent:main:main"
    }
  }
}
```

From an OpenClaw source checkout, use `node openclaw.mjs acp ...` instead of the dev runner, which would add output to the ACP stream.

## T3 Code compatibility

Ordinary [T3 Code](https://github.com/pingdotgg/t3code) threads cannot use the OpenClaw bridge. T3 adds its own `t3-code` MCP server to every session, and OpenClaw rejects per-session MCP servers:

```text
ACP bridge mode does not support per-session MCP servers. Configure MCP on the OpenClaw gateway or agent instead.
```

A successful provider probe in T3 does not mean a thread will start. Configuring MCP on the Gateway does not help either. T3 must first offer a way to send `mcpServers: []`.

## ACP client (debug)

Use the built-in client to test the bridge without an IDE. It starts the bridge and lets you type prompts.

```bash
openclaw acp client

# Point the bridge at a remote Gateway
openclaw acp client \
  --server-args=--url --server-args=wss://gateway-host:18789 \
  --server-args=--token-file --server-args=/path/to/gateway.token

# Override the server command
openclaw acp client --server "node" --server-args openclaw.mjs acp --url ws://127.0.0.1:19001
```

Repeat `--server-args=` for each argument so bridge flags are forwarded as values. Replace `/path/to/gateway.token` with your token file.

The client approves only `read` calls inside the working directory and the `search`, `web_search`, and `memory_search` tools by itself. It asks before every other tool. This policy is separate from ACPX harness permissions.

### `acp client` options

| Flag                      | Description                              |
| ------------------------- | ---------------------------------------- |
| `--cwd <dir>`             | Working directory for the ACP session.   |
| `--server <command>`      | ACP server command. Default: `openclaw`. |
| `--server-args <args...>` | Extra arguments for the ACP server.      |
| `--server-verbose`        | Verbose logging on the ACP server.       |
| `--verbose`, `-v`         | Verbose client logging.                  |

The client sets `OPENCLAW_SHELL=acp-client` on the bridge process, so shell profiles can detect it.

## Related

- [CLI reference](/cli)
- [ACP agents](/tools/acp-agents)
