---
summary: "Run the ACP bridge for IDE integrations"
read_when:
  - Setting up ACP-based IDE integrations
  - Checking T3 Code ACP compatibility
  - Debugging ACP session routing to the Gateway
title: "ACP"
---

Run the [Agent Client Protocol (ACP)](https://agentclientprotocol.com/) bridge that talks to an OpenClaw Gateway.

`openclaw acp` speaks ACP over stdio for IDEs and forwards prompts to the Gateway over WebSocket, keeping ACP sessions mapped to Gateway session keys. It is a Gateway-backed ACP bridge, not a full ACP-native editor runtime: it focuses on session routing, prompt delivery, and streaming updates.

If you want an external MCP client to talk directly to OpenClaw channel conversations instead of hosting an ACP harness session, use [`openclaw mcp serve`](/cli/mcp) instead.

## What this is not

`openclaw acp` means OpenClaw acts as an ACP server: an IDE or ACP client connects to OpenClaw, and OpenClaw forwards that work into a Gateway session.

This is different from [ACP Agents](/tools/acp-agents), where OpenClaw runs an external harness such as Codex or Claude Code through `acpx`.

Quick rule:

- editor/client wants to talk ACP to OpenClaw: use `openclaw acp`
- OpenClaw should launch Codex/Claude/Gemini as an ACP harness: use `/acp spawn` and [ACP Agents](/tools/acp-agents)

## Compatibility matrix

| ACP area                                                              | Status      | Notes                                                                                                                                                                                                                                 |
| --------------------------------------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `initialize`, `newSession`, `prompt`, `cancel`                        | Implemented | Core bridge flow over stdio to Gateway chat/send + abort.                                                                                                                                                                             |
| `listSessions`, slash commands                                        | Implemented | Session list works against Gateway session state with bounded cursor pagination and `cwd` filtering where Gateway session rows carry workspace metadata; commands are advertised via `available_commands_update`.                     |
| Session lineage metadata                                              | Implemented | Session listings and session info snapshots include OpenClaw parent and child lineage in `_meta` so ACP clients can render subagent graphs without private Gateway side channels.                                                     |
| `resumeSession`, `closeSession`                                       | Implemented | Resume rebinds an ACP session to an existing Gateway session without replaying history. Close cancels active bridge work, resolves pending prompts as cancelled, and releases bridge session state.                                   |
| `loadSession`                                                         | Partial     | Rebinds the ACP session to its Gateway session key and replays the Gateway transcript, including turns from other clients and before or after the editor attached.                                                                    |
| Prompt content (`text`, embedded `resource`, images)                  | Partial     | Text/resources flatten into chat input; images become Gateway attachments.                                                                                                                                                            |
| Session modes                                                         | Partial     | `session/set_mode` is supported; the bridge exposes Gateway-backed session controls for thought level, tool verbosity, reasoning, usage detail, and elevated actions. Broader ACP-native mode/config surfaces are still out of scope. |
| Thought streaming                                                     | Implemented | Model thinking content streams as `agent_thought_chunk` session updates. ACP-native session plans are not emitted.                                                                                                                    |
| Session info and usage updates                                        | Partial     | The bridge emits `session_info_update` and best-effort `usage_update` notifications from cached Gateway session snapshots. Usage is approximate and only sent when Gateway token totals are marked fresh.                             |
| Tool streaming                                                        | Partial     | `tool_call`/`tool_call_update` events include raw I/O, text content, and best-effort file locations when Gateway tool args/results expose them. Embedded terminals and richer diff-native output are not exposed.                     |
| Exec approvals                                                        | Partial     | Gateway exec approval prompts during active ACP prompt turns relay to the ACP client with `session/request_permission`.                                                                                                               |
| Per-session MCP servers (`mcpServers`)                                | Unsupported | Bridge mode rejects per-session MCP server requests. Configure MCP on the OpenClaw Gateway or agent instead.                                                                                                                          |
| Client filesystem methods (`fs/read_text_file`, `fs/write_text_file`) | Unsupported | The bridge does not call ACP client filesystem methods.                                                                                                                                                                               |
| Client terminal methods (`terminal/*`)                                | Unsupported | The bridge does not create ACP client terminals or stream terminal ids through tool calls.                                                                                                                                            |

Visible assistant text appears as append-only `agent_message_chunk` updates, including narration before tool calls and the answer afterward. Providers without explicit text phases do not retroactively reclassify earlier text when tools or reasoning arrive. Explicit OpenAI Responses and Harmony commentary/final phases remain distinct, so narration is preserved once and the final answer streams completely. Reasoning visibility and private-tag filtering still apply.

The bridge does not relay structured user questions. Its turns omit `ask_user`,
so the assistant asks in ordinary text. A later turn from a supported client,
such as the Control UI, restores structured questions in the same Gateway session.

Gateway failure explanations appear as `[OpenClaw interruption]` message updates before the prompt settles. A partial answer that reaches the model output token limit returns the ACP stop reason `max_tokens`; user cancellation returns `cancelled`. If you press Stop during a bridge disconnect, keep the bridge open: it sends the Stop for that specific run when it reconnects.

After a brief reconnect, the bridge resumes tool events for its own in-flight prompt. The editor shows tool calls and results it missed while disconnected when the Gateway still has them, even if the tool started and finished during the disconnect. If the whole turn finished while disconnected, tools already shown as running receive their saved results before the recovered prompt ends. If the agent narrated before a tool call, the editor can still receive the rest of the answer before the turn ends. If a command requested approval while the bridge was disconnected and is still waiting, the editor shows its permission request. The prompt is not sent again.

If a prompt also delivers its reply to a channel (`_meta.deliver: true`), a brief bridge reconnect resumes the pending editor prompt without resending the message to the channel. If the Gateway confirms a timed-out run had no reply, the editor shows the timeout. If its reply is still being published, the bridge rechecks the run and recovers the saved text. If live delivery resumes and the Gateway has not reported a final result yet, the prompt keeps waiting for its reply.

## Known limitations

- ACP v1 cannot retract or replace text already displayed. Repeated snapshots of the same item append only a suffix that extends the displayed text; incompatible rewrites are ignored rather than replayed as duplicated narration.
- `loadSession` reads the current Gateway conversation page by page, replays it once in order by ACP ID or Gateway key, then sends the current session controls. It shows user and assistant text and thinking, not historical tool calls, `[OpenClaw interruption]` notices, or earlier mode and option changes. Reloading reads the stored binding between the ACP ID and Gateway key, not ledger events. When you reopen by Gateway key, new prompts and replies continue in the bound ACP session’s ledger. If the Gateway history cannot be read, loading fails instead of showing an empty chat; reconnect to the Gateway and reload the session.
- Loading by ACP ID uses the Gateway key recorded when the bridge created that session or first opened it with an explicit route, including after its events are trimmed or the bridge restarts. Reloading by the same ACP ID or Gateway key writes no ledger row.
- If multiple ACP clients share the same Gateway session key, event and cancel routing are best-effort rather than strictly isolated per client. Prefer the default isolated `acp-bridge:<uuid>` sessions when you need clean editor-local turns.
- Gateway stop states translate into ACP stop reasons, but that mapping is less expressive than a fully ACP-native runtime.
- Session controls surface a focused subset of Gateway knobs: thought level, tool verbosity, reasoning, usage detail, and elevated actions. Model selection and exec-host controls are not exposed as ACP config options.
- `session_info_update` and `usage_update` derive from Gateway session snapshots, not live ACP-native runtime accounting. Usage is approximate, carries no cost data, and is only emitted when the Gateway marks total token data as fresh.
- Tool follow-along data is best-effort: the bridge surfaces file paths that appear in known tool args/results, but does not emit ACP terminals or structured file diffs.
- Exec approval relay is scoped to the active ACP prompt turn; approvals from other Gateway sessions are ignored.

## Usage

```bash
openclaw acp

# Remote Gateway
openclaw acp --url wss://gateway-host:18789 --token <token>

# Remote Gateway (token from file)
openclaw acp --url wss://gateway-host:18789 --token-file ~/.openclaw/gateway.token

# Attach to an existing session key
openclaw acp --session agent:main:main

# Attach by label (must already exist)
openclaw acp --session-label "support inbox"

# Reset the session key before the first prompt
openclaw acp --session agent:main:main --reset-session
```

For a new bridge-owned session, ACP `session/new` persists its absolute `cwd`
through Gateway session creation, so later prompts execute in that directory.
The directory is on the Gateway host and follows its existing workspace and
`operator.admin` policy. Sessions selected by key or label retain their existing
Gateway-owned directory. `--no-prefix-cwd` only controls the prompt's directory
hint. Text-only commands registered on the Gateway, such as `/compact` or an
active plugin’s `/pair qr`, go through without the hint. The Gateway also
recognizes `/ pair qr` and `/pair: status`. With an explicit `--session` key,
the first prompt can be a command; `--require-existing` still requires the
session to exist. Ordinary text such as `/etc contains the defaults` keeps the hint.

## ACP client (debug)

Use the built-in ACP client to sanity-check the bridge without an IDE. It spawns the ACP bridge and lets you type prompts interactively.

After a session is established, an unexpected server signal exit makes the client exit with status `1`. An explicit `exit` or `quit` remains successful when it stops the server by signal. Numeric server exit codes are propagated, including a nonzero code returned during an explicit quit. Closing interactive input, including Ctrl-D at an empty prompt, uses the same client-owned shutdown path; it does not wait for an in-flight response to finish.

During startup, SIGINT or SIGTERM stops and joins the spawned server before the
client exits with status `130` or `143`, respectively, without opening a prompt.

```bash
openclaw acp client

# Point the spawned bridge at a remote Gateway
openclaw acp client --server-args --url wss://gateway-host:18789 --token-file ~/.openclaw/gateway.token

# Override the server command (default: openclaw)
openclaw acp client --server "node" --server-args openclaw.mjs acp --url ws://127.0.0.1:19001
```

Permission model (client debug mode):

- Exec approval requests include a single-line command and host preview in the title and the full details in text content. The debug client prints the command and host before asking for approval, escaping terminal control characters.
- Auto-approval is allowlist-based and applies only to trusted core tool IDs.
- `read` auto-approval is scoped to the current working directory (`--cwd` when set).
- ACP only auto-approves narrow readonly classes: scoped `read` calls under the active cwd, plus readonly search tools (`search`, `web_search`, `memory_search`). Unknown/non-core tools, out-of-scope reads, exec-capable tools, control-plane tools, mutating tools, and interactive flows always require explicit prompt approval.
- Server-provided `toolCall.kind` is treated as untrusted metadata, not an authorization source.
- This ACP bridge policy is separate from ACPX harness permissions. If you run OpenClaw through the `acpx` backend, `plugins.entries.acpx.config.permissionMode=approve-all` is the break-glass "yolo" switch for that harness session.

## Protocol smoke testing

For protocol-level debugging, start a Gateway with isolated state and drive `openclaw acp` over stdio with an ACP JSON-RPC client. Cover `initialize`, `session/new`, `session/list` with an absolute `cwd`, `session/resume`, `session/close`, duplicate close, and missing resume.

The proof should include the advertised lifecycle capabilities, a Gateway-backed session row, update notifications, and the Gateway `sessions.list` log:

```json
{
  "initialize": {
    "protocolVersion": 1,
    "agentCapabilities": {
      "sessionCapabilities": {
        "list": {},
        "resume": {},
        "close": {}
      }
    }
  },
  "listSessions": {
    "sessions": [
      {
        "sessionId": "agent:main:acp-smoke",
        "cwd": "/path/to/workspace",
        "_meta": {
          "sessionKey": "agent:main:acp-smoke",
          "kind": "direct"
        }
      }
    ],
    "nextCursor": null
  },
  "notifications": ["session_info_update", "available_commands_update", "usage_update"],
  "gatewayLogTail": ["[gateway] ready", "[ws] ⇄ res ✓ sessions.list 305ms"]
}
```

Avoid using `openclaw gateway call sessions.list` as the only ACP proof. That CLI path may request a fresh-token operator scope upgrade; ACP bridge correctness is proven by ACP stdio frames plus the Gateway `sessions.list` log.

## How to use this

Use ACP when an IDE (or other client) speaks Agent Client Protocol and you want it to drive an OpenClaw Gateway session.

1. Check that the Gateway is running (local or remote).
2. Configure the Gateway target (config or flags).
3. Point your IDE to run `openclaw acp` over stdio.

Example config (persisted):

```bash
openclaw config set gateway.remote.url wss://gateway-host:18789
openclaw config set gateway.remote.token <token>
```

Example direct run (no config write):

```bash
openclaw acp --url wss://gateway-host:18789 --token <token>
# preferred for local process safety
openclaw acp --url wss://gateway-host:18789 --token-file ~/.openclaw/gateway.token
```

## Selecting agents

ACP does not pick agents directly. It routes by the Gateway session key. Use agent-scoped session keys to target a specific agent:

```bash
openclaw acp --session agent:main:main
openclaw acp --session agent:design:main
openclaw acp --session agent:qa:bug-123
```

Each ACP session maps to a single Gateway session key. One agent can have many sessions; ACP defaults to an isolated `acp-bridge:<uuid>` session unless you override the key or label.

Per-session `mcpServers` are not supported in bridge mode. If an ACP client sends them during `newSession` or `loadSession`, the bridge returns a clear error instead of silently ignoring them.

If you want ACPX-backed sessions to see OpenClaw plugin tools or selected built-in tools such as `cron`, enable the gateway-side ACPX MCP bridges instead of trying to pass per-session `mcpServers`. See [ACP Agents](/tools/acp-agents-setup#plugin-tools-mcp-bridge) and [OpenClaw tools MCP bridge](/tools/acp-agents-setup#openclaw-tools-mcp-bridge).

## Use from `acpx` (Codex, Claude, other ACP clients)

If you want a coding agent such as Codex or Claude Code to talk to your OpenClaw bot over ACP, use `acpx` with its built-in `openclaw` target.

`acpx` here is the separate `acpx` CLI from npm, installed on the machine that
runs the coding agent. It is not the same thing as the `@openclaw/acpx` OpenClaw
plugin described in [ACP Agents](/tools/acp-agents-setup#plugin-setup-for-acpx-backend),
which embeds the ACP runtime in the Gateway and installs no `acpx` binary.

Typical flow:

1. Install the `acpx` CLI on the coding agent's machine and run the Gateway,
   making sure the ACP bridge can reach it.
2. Point `acpx openclaw` at `openclaw acp`.
3. Target the OpenClaw session key you want the coding agent to use.

Examples:

```bash
# One-shot request into your default OpenClaw ACP session
acpx openclaw exec "Summarize the active OpenClaw session state."

# Persistent named session for follow-up turns
acpx openclaw sessions ensure --name codex-bridge
acpx openclaw -s codex-bridge --cwd /path/to/repo \
  "Ask my OpenClaw work agent for recent context relevant to this repo."
```

If you want `acpx openclaw` to target a specific Gateway and session key every time, override the `openclaw` agent command in `~/.acpx/config.json`:

```json validate=false
{
  "agents": {
    "openclaw": {
      "command": "env OPENCLAW_HIDE_BANNER=1 OPENCLAW_SUPPRESS_NOTES=1 openclaw acp --url ws://127.0.0.1:18789 --token-file ~/.openclaw/gateway.token --session agent:main:main"
    }
  }
}
```

For a repo-local OpenClaw checkout, use the direct CLI entrypoint instead of the dev runner so the ACP stream stays clean:

```bash
env OPENCLAW_HIDE_BANNER=1 OPENCLAW_SUPPRESS_NOTES=1 node openclaw.mjs acp ...
```

This is the easiest way to let Codex, Claude Code, or another ACP-aware client pull contextual information from an OpenClaw agent without scraping a terminal.

## T3 Code compatibility

[T3 Code](https://github.com/pingdotgg/t3code) is an ACP client, but ordinary T3
threads cannot currently use the OpenClaw bridge. T3
[injects a `t3-code` MCP server](https://github.com/pingdotgg/t3code/blob/6d46336476941257d774be7c7733e9caf201fec2/packages/provider-acp/src/server/adapter.ts#L649-L684)
into session setup; OpenClaw
[rejects nonempty per-session MCP lists](https://github.com/openclaw/openclaw/blob/96e05f7ca44513a65c7ae5f5a9e49c187cd77b75/src/acp/translator.ts#L572-L580)
with this diagnostic:

```text
ACP bridge mode does not support per-session MCP servers. Configure MCP on the OpenClaw gateway or agent instead.
```

A successful provider probe does not establish that an ordinary thread can
start. Configuring MCP on the Gateway does not remove the server T3 injects.
**Upstream unblock:** T3 must provide a supported way to omit its per-session
MCP injection and send `mcpServers: []` during session creation, loading, and
resuming. Then verify a real thread, follow-up, and reopen before claiming
compatibility.

Once that prerequisite is met, the [T3 local-command provider](https://github.com/pingdotgg/t3code/blob/6d46336476941257d774be7c7733e9caf201fec2/docs/user/providers-acp.md#add-a-local-command)
uses executable `openclaw` with one literal argument, `acp`, on the T3 server
environment. No OpenClaw `acpx` plugin or acpx `t3` built-in is needed; this is
T3 driving OpenClaw, rather than OpenClaw launching T3.

## Zed editor setup

Add a custom ACP agent in `~/.config/zed/settings.json` (or use Zed's Settings UI):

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

To target a specific Gateway or agent:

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
        "--token",
        "<token>",
        "--session",
        "agent:design:main"
      ],
      "env": {}
    }
  }
}
```

In Zed, open the Agent panel and select "OpenClaw ACP" to start a thread.

## Session mapping

By default, ACP bridge sessions get an isolated Gateway session key with an `acp-bridge:` prefix. Generated fallback keys (`acp-bridge:<uuid>`) remain synthetic and disposable: they are subject to stale-entry pruning and are not treated as protected human conversation surfaces. Protection is creation-only and applies to explicit `acp-bridge:` keys: a new explicit bridge conversation is created with the requested cwd and pinned at creation. Existing conversations are never created or re-pinned on open, so a manual unpin is respected; conversations created before this protection can be pinned once explicitly, and later unpins remain respected. Non-bridge keys are not pinned. To reuse a known session, pass a session key or label:

- `--session <key>`: use a specific Gateway session key.
- `--session-label <label>`: resolve an existing session by label.
- `--reset-session`: mint a fresh session id for that key (same key, new transcript).

If your ACP client supports metadata, you can override per session:

```json
{
  "_meta": {
    "sessionKey": "agent:main:main",
    "sessionLabel": "support inbox",
    "resetSession": true
  }
}
```

Learn more about session keys at [/concepts/session](/concepts/session).

## Options

- `--url <url>`: Gateway WebSocket URL (defaults to `gateway.remote.url` when configured).
- `--token <token>`: Gateway auth token.
- `--token-file <path>`: read Gateway auth token from file.
- `--password <password>`: Gateway auth password.
- `--password-file <path>`: read Gateway auth password from file.
- `--session <key>`: default session key.
- `--session-label <label>`: default session label to resolve.
- `--require-existing`: fail if the session key/label does not exist.
- `--reset-session`: reset the session key before first use.
- `--no-prefix-cwd`: do not prefix prompts with the working directory.
- `--provenance <off|meta|meta+receipt>`: include ACP provenance metadata or receipts.
- `--verbose, -v`: verbose logging to stderr.

Security note:

- `--token` and `--password` can be visible in local process listings on some systems. Prefer `--token-file`/`--password-file` or environment variables (`OPENCLAW_GATEWAY_TOKEN`, `OPENCLAW_GATEWAY_PASSWORD`).
- Gateway auth resolution follows the shared contract used by other Gateway clients:
  - local mode: `gateway.auth.*` then env (`OPENCLAW_GATEWAY_*`), falling back to `gateway.remote.*` only when `gateway.auth.*` is unset (a configured-but-unresolved local SecretRef stops authentication instead of silently falling back)
  - remote mode: `gateway.remote.*` with env/config fallback per remote precedence rules
  - `--url` is override-safe and does not reuse implicit config/env credentials; pass explicit `--token`/`--password` (or file variants)

### `acp client` options

- `--cwd <dir>`: working directory for the ACP session.
- `--server <command>`: ACP server command (default: `openclaw`).
- `--server-args <args...>`: extra arguments passed to the ACP server.
- `--server-verbose`: enable verbose logging on the ACP server.
- `--verbose, -v`: verbose client logging.
- `openclaw acp client` sets `OPENCLAW_SHELL=acp-client` on the spawned bridge process, which can be used for context-specific shell/profile rules.

## Related

- [CLI reference](/cli)
- [ACP agents](/tools/acp-agents)
