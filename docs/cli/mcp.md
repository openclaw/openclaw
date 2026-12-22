---
summary: "Connect MCP servers to OpenClaw, or let an MCP client use OpenClaw conversations"
read_when:
  - Connecting Codex, Claude Code, or another MCP client to OpenClaw-backed channels
  - Running `openclaw mcp serve`
  - Managing OpenClaw-saved MCP server definitions
title: "MCP"
sidebarTitle: "MCP"
---

Use `openclaw mcp` to give your agents tools from MCP servers, or to let another MCP
client read and send messages through OpenClaw.

| To                                                              | Use                                                                                                                    |
| --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Add an MCP server for your agents                               | [`openclaw mcp add`](/cli/mcp/registry), or [Connect MCP servers](/tools/mcp) for a walkthrough                        |
| Check a saved server                                            | `openclaw mcp status --verbose` (does not connect) or `openclaw mcp probe` (connects)                                  |
| Sign in to a server                                             | [`openclaw mcp login`](/cli/mcp/transports#oauth-workflow)                                                             |
| Manage servers in the browser                                   | [Control UI](/cli/mcp/control-ui) at `/settings/mcp`                                                                   |
| Let Codex, Claude Code, or another client use OpenClaw channels | [`openclaw mcp serve`](/cli/mcp/serve)                                                                                 |
| Show interactive apps from MCP servers                          | [MCP Apps](/cli/mcp/apps)                                                                                              |
| Run a coding tool inside OpenClaw                               | [`openclaw acp`](/cli/acp) and [ACP Agents](/tools/acp-agents-setup). ACP sessions do not get MCP servers per session. |

These commands do not include mcporter servers from `config/mcporter.json`. Use
`mcporter list` for those.

For scripts, see [JSON output shapes](/cli/mcp/json-output). For config fields, see
[Transports and OAuth](/cli/mcp/transports).

## Where each section moved

Older links to this page lead here. Follow the link to the current section.

- <a id="openclaw-as-an-mcp-server" /><a id="when-to-use-serve" /><a id="how-it-works" /><a id="client-spawns-the-bridge" /><a id="bridge-connects-to-gateway" /><a id="sessions-become-mcp-conversations" /><a id="live-events-queue" /><a id="important-behavior" /><a id="what-serve-exposes" />[Run OpenClaw as an MCP server](/cli/mcp/serve#openclaw-as-an-mcp-server)
- <a id="usage" /><a id="local-gateway" /><a id="remote-gateway-token" /><a id="remote-gateway-password" /><a id="verbose-%2F-claude-off" /><a id="mcp-client-config" /><a id="choose-a-client-mode" /><a id="generic-mcp-clients" /><a id="claude-code" />[Start the server](/cli/mcp/serve#usage)
- <a id="options" /><a id="param-url" /><a id="param-token" /><a id="param-token-file" /><a id="param-password" /><a id="param-password-file" /><a id="param-claude-channel-mode" /><a id="param-v-verbose" />[`mcp serve` options](/cli/mcp/serve#options)
- <a id="bridge-tools" /><a id="conversations-list" /><a id="conversation-get" /><a id="messages-read" /><a id="attachments-fetch" /><a id="events-poll" /><a id="events-wait" /><a id="messages-send" /><a id="permissions-list-open" /><a id="permissions-respond" />[Bridge tools](/cli/mcp/serve#bridge-tools)
- <a id="event-model" />[Event model](/cli/mcp/serve#event-model)
- <a id="claude-channel-notifications" /><a id="optional-claude-push" /><a id="off" /><a id="on" /><a id="auto-default" />[Claude channel notifications](/cli/mcp/serve#claude-channel-notifications)
- <a id="security-and-trust-boundary" />[Security and trust boundary](/cli/mcp/serve#security-and-trust-boundary)
- <a id="troubleshooting" /><a id="testing" /><a id="no-conversations-returned" /><a id="events-poll-or-events-wait-misses-older-messages" /><a id="claude-notifications-do-not-show-up" /><a id="approvals-are-missing" /><a id="current-limits" />[Troubleshooting `mcp serve`](/cli/mcp/serve#troubleshooting)
- <a id="openclaw-as-an-mcp-client-registry" /><a id="important-behavior-1" /><a id="saved-mcp-server-definitions" />[Manage saved MCP servers](/cli/mcp/registry#openclaw-as-an-mcp-client-registry)
- <a id="codex-tool-approvals" />[Codex tool approvals](/cli/mcp/registry#codex-tool-approvals)
- <a id="common-server-recipes" /><a id="filesystem" /><a id="memory" /><a id="local-script" /><a id="remote-http" /><a id="desktop%2Fcua" />[Common server recipes](/cli/mcp/registry#common-server-recipes)
- <a id="json-output-shapes" /><a id="status-json" /><a id="doctor-json" /><a id="probe-json" />[JSON output shapes](/cli/mcp/json-output#json-output-shapes)
- <a id="stdio-transport" />[Stdio transport](/cli/mcp/transports#stdio-transport)
- <a id="sse-%2F-http-transport" /><a id="sse-/-http-transport" />[SSE / HTTP transport](/cli/mcp/transports#sse-%2F-http-transport)
- <a id="streamable-http-transport" />[Streamable HTTP transport](/cli/mcp/transports#streamable-http-transport)
- <a id="oauth-workflow" /><a id="save-the-server" /><a id="start-login" /><a id="use-the-manual-fallback-when-needed" /><a id="check-authorization" /><a id="clear-credentials" />[OAuth workflow](/cli/mcp/transports#oauth-workflow)
- <a id="control-ui" />[MCP in the Control UI](/cli/mcp/control-ui#control-ui)
- <a id="mcp-apps" />[MCP Apps](/cli/mcp/apps#mcp-apps)

## Related

- [Connect MCP servers](/tools/mcp)
- [CLI reference](/cli)
- [Plugins](/cli/plugins)
- [`openclaw attach`](/cli/attach) — launch Claude Code with a temporary session-scoped Gateway MCP grant
