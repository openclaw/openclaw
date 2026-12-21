---
summary: "Connect MCP servers to OpenClaw from the Control UI, CLI, or config"
title: "Connect MCP servers"
read_when:
  - Adding an MCP server for OpenClaw agents
  - Choosing between Settings and `openclaw mcp`
  - Troubleshooting MCP transport, OAuth, or tool discovery
---

The Model Context Protocol (MCP) is how an agent borrows tools from another program: an MCP server exposes tools, resources, and prompts, and OpenClaw connects to it and makes those tools available to your agents. Server definitions live under `mcp.servers` in config, and the tools they expose go through the same tool-profile and tool-policy controls as everything else — connecting a server does not bypass your policy.

When a server publishes usage instructions, the agent receives them with its
tools: in the system prompt for direct tools, or through discovery for tools
behind Tool Search or Code Mode. If discovery shows an `instructionsHint`, load
the guidance with `tool_describe` or the Code Mode handle's `describe()` before
calling the tool. OpenClaw keeps the first 2,000 characters per server; native
Claude CLI connections receive the complete guidance.

<Note>
This guide is about connecting third-party MCP servers **to OpenClaw**. For the reverse — exposing OpenClaw channel conversations to another MCP client — use [`openclaw mcp serve`](/cli/mcp#openclaw-as-an-mcp-server).
</Note>

## Add a server from Settings

1. Open the Control UI and go to **Settings → MCP**.
2. Under **Configured servers**, select **Add server**.
3. Give it a unique name and pick a transport: **Streamable HTTP**, **SSE**, or **Stdio**.
4. For the HTTP transports, enter the server's `http://` or `https://` URL. For stdio, enter the command followed by its arguments.
5. Select **Add server**.

That writes the new `mcp.servers` entry through the Gateway. For anything beyond the basics — headers, environment values, OAuth metadata, TLS settings, timeouts, parallel-tool-call hints, tool filters — use the scoped config editor further down the page. The server rows also let you enable, disable, or remove a definition.

Once the server is saved, verify it actually answers:

```bash
openclaw mcp doctor <name> --probe
```

Saving a definition proves nothing about reachability; the check does. With
Gateway hot reload enabled, changed or removed servers retire immediately and the
next turn uses the new definition. Unchanged servers keep their connections.

New sessions reuse the server's last listed tool catalog and refresh it in the
background. Only first-time discovery waits, up to 10 seconds by default (or the
server's `requestTimeoutMs`). If a server is unavailable, the turn gets a notice
with a recovery step, and the tool inventory shows the diagnostic. If a connected
server exits, the agent keeps its last listed tools while recovery runs; calls
still report the server as unavailable.

When a server cannot start, OpenClaw retries in the background with exponential
backoff (30 seconds, doubling up to 10 minutes); turns never wait for retries,
and recovered tools appear at the next turn. A successful connection, config
change, or `openclaw mcp reload` clears the backoff. Reload the process that owns
the connection; a CLI reload does not reset a separate Gateway.

After an OAuth authorization failure, OpenClaw hides that server's tools until
you sign in again, update the credential, change the server configuration, or
reload MCP. Run `openclaw mcp status --verbose` or `openclaw mcp doctor <name>`
for authorization status and sign-in instructions.

## Add a server from the composer

In a Control UI chat, select **+** → **Plugins** → **Add MCP server…**. The dialog uses the same server fields as Settings and requires administrator access.

Choose **This session** for session-only enablement or **Everywhere** for global enablement. Either scope saves a global server definition; session policy is the per-session layer. See [Composer capability menu](/web/control-ui/chat#composer-capability-menu) for the complete scope and tool-access behavior.

From an active conversation, open **+ → Plugins → Tool access** to inspect
or deny individual tools for that session. Denials apply from the next turn.

## Add a server from the CLI

A local stdio server:

```bash
openclaw mcp add local-tools \
  --command node \
  --arg ./dist/mcp-server.js \
  --cwd /srv/openclaw-tools
openclaw mcp doctor local-tools --probe
```

A remote Streamable HTTP server, exposing only some of its tools:

```bash
openclaw mcp add docs \
  --url https://mcp.example.com/mcp \
  --transport streamable-http \
  --include 'search,read_*'
openclaw mcp doctor docs --probe
```

Useful companions: `openclaw mcp status --verbose` for a config-only summary, `openclaw mcp probe <name>` for live capabilities, and `openclaw mcp login <name>` when an HTTP server uses OAuth. Login works while the Gateway runs. You can also ask the agent to connect in a direct chat; it returns a sign-in link in the same turn. After approval, send another message to use the server. The [MCP CLI reference](/cli/mcp) documents every command, flag, and output shape, plus the separate `mcp serve` bridge.

## Configure a server directly

The same `docs` server, written straight into config:

```json5
{
  mcp: {
    servers: {
      docs: {
        url: "https://mcp.example.com/mcp",
        transport: "streamable-http",
        enabled: true,
        connectionTimeoutMs: 5000,
        requestTimeoutMs: 20000,
        toolFilter: {
          include: ["search", "read_*"],
        },
      },
    },
  },
}
```

An enabled server needs either a command (stdio) or a URL (SSE or Streamable HTTP), not both; config validation rejects mixed definitions. To fix one, for HTTP remove the command, arguments, environment, and working directory; for stdio remove the URL and HTTP transport, headers, OAuth, and TLS options. The server name `__proto__` is reserved. Setting `enabled: false` keeps the definition around without connecting it. Keep credentials out of config literals — store sensitive headers and environment values through the supported secret mechanisms.

Local `claude-cli` turns receive configured server tools through the Gateway's
MCP bridge as `<server>__<tool>`, including when `tools.exec.host` is `"node"`,
so Claude does not start duplicate stdio servers. See [CLI backend MCP overlays](/gateway/cli-backends#bundle-mcp-overlays).
Native ACP chats, such as Antigravity, get the same tools inside the turn's
`openclaw` server; see [OpenClaw tools in native chat](/tools/acp-agents-setup#openclaw-tools-in-native-chat).

## Interactive apps and plugin extensions

MCP servers can also supply sandboxed interactive views. Enable the opt-in
[MCP Apps host](/cli/mcp/apps) to use those views and supported
[plugin extensions](/cli/mcp/apps#plugin-extensions), including app entrypoints,
settings, composer resources, and workspace file viewers. Connecting a server
does not enable its UI code automatically or bypass session tool permissions.

## Approvals

Codex MCP tool approvals follow the session permission posture: the default full-permission posture does not prompt, while stricter modes check tools without safety annotations (`workspace` can use automatic review; `guarded` and `read-only` can prompt the operator).

When offered, **Allow Always** saves a per-agent grant for the exact configured
server and tool, whatever its arguments, for Gateway-hosted Codex runs. Codex
apps, native plugin servers, and computer-use servers are excluded. Grants
survive restarts and apply from the next session; the current session uses
Codex's remembered decision.

Override a server with `openclaw mcp configure <server> --approval approve|prompt|auto`; an explicit mode takes precedence over the posture-derived default. Stored grants apply only under `auto` or an unspecified server mode; explicit `prompt` keeps asking. Inspect or revoke grants through [MCP tool grants](/tools/exec-approvals#mcp-tool-grants). See [Codex tool approvals](/cli/mcp#codex-tool-approvals) for details and [Native approvals in Slack](/channels/slack/messaging#native-approvals-in-slack) for Slack button delivery.

## Troubleshooting

### A tool returns an error

When an MCP tool returns `isError: true`, OpenClaw passes its error content to
the agent so it can follow the server's recovery guidance. The tool's
`outputSchema` validates successful structured results only; structured error
details do not need to match that schema.

### JSON Schema validation

MCP schemas use draft-07 unless they declare draft-2020-12. Draft-07 checks known
formats such as `email`; draft-2020-12 treats formats as annotations. Validation
never fetches schema URLs; only local references and resources already
registered by the same MCP client resolve.

### The server appears in Settings but exposes no tools

Run `openclaw mcp doctor <name> --probe`. Doctor validates the saved definition first, then opens a live connection and reports the tools and other capabilities the server advertises. If it connects but expected tools are missing, check `toolFilter.include` and `toolFilter.exclude`.

### A stdio server does not start

Confirm the `command` resolves in the Gateway process environment and that `cwd` exists. Arguments belong in `args`, and an explicit `transport: "stdio"` requires a non-empty command.

Server stderr is not copied into logs, because it can contain message or tool content; debug logs show `bundle-mcp:<name>: stderr output omitted` once per connection. Startup and connection failures keep their normal diagnostics.

### An HTTP server needs authorization

If a Streamable HTTP server refuses initialization with HTTP 401, the log and diagnostic report `authentication refused (401)` with the server name. Check the credentials for that entry under `mcp.servers`, or sign in again if it uses OAuth.

Set `auth: "oauth"` plus any required `oauth` metadata. In **Settings → MCP**, an administrator can select **Sign in** for an enabled HTTP server that uses shared native OAuth credentials. Approve access in the browser, then return to Settings. If the browser blocks the new tab, use the sign-in link in the dialog.

**Authentication saved** means credentials were saved on the Gateway; it does not prove the server is reachable. Run a check or use the server next. A Gateway restart ends an unfinished browser sign-in but keeps saved credentials.

Browser sign-in requires Settings on the Gateway's own HTTPS address (including an operator-managed reverse proxy or Tailscale Serve route), its local loopback address, its published Tailscale address, or the linked claw's address when reached through [OpenClaw ID](/gateway/remote#openclaw-id-alongside-existing-access). A separately hosted UI cannot receive the Gateway's callback; use the terminal instructions instead. Servers with an existing auth-profile mapping or per-requester identity use that account's sign-in path.

If the provider uses a client metadata document that does not list the Gateway's address, browser sign-in can use the [Control UI callback relay](/cli/mcp/transports#control-ui-callback-relay).

You can also sign in from the terminal of the installation that owns the server. The running Gateway owns the shared sign-in; no stop or restart is needed:

```bash
openclaw mcp login <name>
```

Follow the printed authorization URL. With a running Gateway, the provider redirects to `<gateway.publicOrigin>/oauth/mcp/callback`, or the Gateway's own loopback address without a public origin. If a browser on another device cannot load that address, paste the complete failed redirect URL into the direct chat that started sign-in, or run `openclaw mcp login <name> --callback-url '<url>'`. Keep `state` and any `iss` value intact.

Online CLI login supports both configured and plugin-declared shared OAuth servers. With the Gateway stopped, the CLI keeps its local loopback flow for `mcp.servers` entries; use its printed `--code` instructions if that callback cannot reach the terminal.

To sign out of a plugin-declared server, open the plugin's page and select **Accounts** → **Sign out**. OpenClaw removes the saved credentials on the Gateway; the plugin's tools need a new sign-in before their next call. Uninstalling the plugin also removes the saved sign-ins for its servers, so a reinstall starts signed out. A server under `mcp.servers` with the same name and URL keeps its credentials.

### A stdio server needs a new sign-in

A server that manages its own credentials, such as a local stdio server, can ask for a new sign-in through MCP URL-mode elicitation (including a `-32042` URL elicitation error). The owner sees a sign-in button in a direct chat: **Sign in** on a card below the reply in the Control UI, showing the destination domain, or a `Connect <server>` button in other channels. OpenClaw never opens the address itself or shows it to the model. After signing in, ask again. Group chats and other senders get no button.

With the [MCP Apps host](/cli/mcp/apps) enabled, a server can ask you to fill in a form while your agent calls a tool, reads a resource, or retrieves a prompt. Answer in the same chat to let the server continue; the card shows the server's message above the fields. With the built-in `openclaw` runtime, channel runs such as Telegram also get the question: a single-choice form shows a button per choice where supported, and other forms arrive as text.

### Changes do not reach an active agent

`openclaw mcp reload` refreshes runtimes owned by the current CLI process. A Gateway or agent running elsewhere needs its own reload, config publish, or restart.

## Related

- [Control UI](/web/control-ui/chat#composer-capability-menu)
- [MCP CLI reference](/cli/mcp)
- [Manage plugins](/plugins/manage-plugins)
- [Tool policies](/tools)
