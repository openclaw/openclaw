---
summary: "Connect MCP servers to OpenClaw from the Control UI, CLI, or config"
title: "Connect MCP servers"
read_when:
  - Adding an MCP server for OpenClaw agents
  - Choosing between Settings and `openclaw mcp`
  - Troubleshooting MCP transport, OAuth, or tool discovery
---

MCP servers give your agents tools, resources, and prompts from other programs. OpenClaw stores server definitions under `mcp.servers`. MCP tools follow the same [tool policy](/tools) as built-in tools, so connecting a server does not bypass your policy.

If a server publishes usage instructions, the agent gets the first 2,000 characters of them. Claude CLI gets all of them.

<Note>
This guide connects third-party MCP servers **to OpenClaw**. To expose OpenClaw conversations to another MCP client, use [`openclaw mcp serve`](/cli/mcp#openclaw-as-an-mcp-server).
</Note>

## Add a server from Settings

1. Open the Control UI and go to **Settings → MCP**.
2. Under **Configured servers**, select **Add server**.
3. Give it a unique name and pick a transport: **Streamable HTTP**, **SSE**, or **Stdio**.
4. For the HTTP transports, enter the server's `http://` or `https://` URL. For stdio, enter the command followed by its arguments.
5. Select **Add server**.

To set headers, environment values, OAuth metadata, TLS, timeouts, or tool filters, use the config editor further down the page. You can also enable, disable, or remove servers from the list.

Saving a server does not check that it works. To test it, stop the Gateway, run this command, then start the Gateway again:

```bash
openclaw mcp doctor <name> --probe
```

With Gateway hot reload enabled, the next turn uses the new definition.

The first tool discovery can take up to 10 seconds (or the server's `requestTimeoutMs`). If a server is unavailable, the turn gets a notice with a recovery step, and OpenClaw keeps retrying in the background. To retry immediately, run `openclaw mcp reload` in the process that owns the connection. A CLI reload does not reset a separate Gateway.

After an OAuth failure, OpenClaw hides that server's tools until you sign in again. For sign-in instructions, run `openclaw mcp status --verbose` or `openclaw mcp doctor <name>`.

## Add a server from the composer

In a Control UI chat, select **+** → **Plugins** → **Add MCP server…**. The dialog has the same fields as Settings and requires administrator access.

Choose **This session** to enable the server for this session only, or **Everywhere** to enable it globally. Both save a global server definition. See [Composer capability menu](/web/control-ui/chat#composer-capability-menu).

To inspect or deny individual tools for a session, open **+ → Plugins → Tool access**. Denials apply from the next turn.

## Add a server from the CLI

Both examples connect to the server to test it. Stop the Gateway before you run them, then start it again.

To add a server while the Gateway runs, pass `--no-probe` to `openclaw mcp add` and skip the `doctor` command. This saves the server without testing it.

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

For an HTTP server that uses OAuth, run `openclaw mcp login <name>`. You can also [ask the agent to connect in a direct chat](#an-http-server-needs-authorization).

See the [MCP CLI reference](/cli/mcp) for every command and flag.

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

An enabled server needs either a command (stdio) or a URL (SSE or Streamable HTTP). Config validation rejects both together:

- For HTTP, remove the command, arguments, environment, and working directory.
- For stdio, remove the URL and the HTTP transport, headers, OAuth, and TLS options.

`enabled: false` keeps the definition without connecting. The server name `__proto__` is reserved. Do not put credentials directly in config. Use [secrets](/gateway/secrets) for sensitive headers and environment values.

Claude CLI turns and native ACP chats also get these tools. See [CLI backend MCP overlays](/gateway/cli-backends#bundle-mcp-overlays) and [OpenClaw tools in native chat](/tools/acp-agents-setup#openclaw-tools-in-native-chat).

## Interactive apps and plugin extensions

MCP servers can supply sandboxed interactive views. To use them, and supported [plugin extensions](/cli/mcp/apps#plugin-extensions), enable the [MCP Apps host](/cli/mcp/apps). Connecting a server does not enable its UI.

## Approvals

Codex MCP tool approvals follow the session's permissions. The default full-permission setting does not prompt. Stricter modes check tools that have no safety annotations.

**Allow Always** saves approval for that agent, server, and tool, with any arguments. It survives restarts. Codex apps, native plugin servers, and computer-use servers do not support it.

To override one server, run `openclaw mcp configure <server> --approval approve|prompt|auto`. Saved approvals apply only with `auto` or no setting; `prompt` keeps asking. To inspect or revoke approvals, see [MCP tool grants](/tools/exec-approvals#mcp-tool-grants). For details, see [Codex tool approvals](/cli/mcp#codex-tool-approvals) and [Native approvals in Slack](/channels/slack/messaging#native-approvals-in-slack).

## Troubleshooting

<a id="a-tool-returns-an-error" />
<a id="json-schema-validation" />

### The server appears in Settings but exposes no tools

Stop the Gateway. Run `openclaw mcp doctor <name> --probe` to check the server and `openclaw mcp probe <name> --json` to list an enabled server's tools, then start the Gateway again. If it connects but expected tools are missing, check `toolFilter.include` and `toolFilter.exclude`.

### A stdio server does not start

Confirm that the Gateway process can find the `command` and that `cwd` exists. Put arguments in `args`.

OpenClaw does not log what the server writes to stderr, because it can contain message content. Run the command yourself to see that output.

### An HTTP server needs authorization

If the log reports `authentication refused (401)`, check the credentials for that entry under `mcp.servers`, or sign in again if it uses OAuth.

For OAuth, set `auth: "oauth"` plus any required `oauth` metadata. Then sign in one of these ways.

**From the Control UI:** in **Settings → MCP**, an administrator selects **Sign in**, approves access in the browser, and returns to Settings. If the browser blocks the new tab, use the link in the dialog. **Authentication saved** does not prove that the server is reachable, so test it next. If the Gateway restarts before you finish, start the sign-in again.

Browser sign-in works only when you open Settings at one of these addresses:

- the Gateway's own HTTPS address, including a reverse proxy or Tailscale Serve route
- its loopback address or published Tailscale address
- the linked claw's address through [OpenClaw ID](/gateway/remote#openclaw-id-alongside-existing-access)

If the provider's client metadata document does not list the Gateway's address, use the [Control UI callback relay](/cli/mcp/transports#control-ui-callback-relay).

**From a direct chat:** ask the agent to connect the server, then select **Sign in**. For a shared account, an owner's chat continues by itself after you approve access. Send another message if the Gateway restarted first, another chat was already waiting for the same sign-in, you pasted the redirect URL, or each person signs in with their own account.

**From a terminal** on the Gateway host (you do not need to stop the Gateway):

```bash
openclaw mcp login <name>
```

Open the printed URL. If your browser cannot load the final redirect page, run `openclaw mcp login <name> --callback-url '<url>'` with the complete failed URL, or paste that URL into the direct chat where you started sign-in. Keep the `state` and `iss` values intact. If the Gateway is stopped and the redirect cannot reach the terminal, use the printed `--code` instructions instead.

**To sign out** of a plugin's server, open the plugin's page and select **Accounts** → **Sign out**. Uninstalling the plugin also removes its saved sign-ins.

### A stdio server needs a new sign-in

A server that manages its own credentials, such as a local stdio server, can ask you to sign in again. In a direct chat, you see a **Sign in** card in the Control UI that shows the destination domain, or a `Connect <server>` button in other channels. After signing in, ask again. Group chats do not show the button.

With the [MCP Apps host](/cli/mcp/apps) enabled, a server can also ask you to fill in a form. Answer in the same chat to let it continue.

### Changes do not reach an active agent

`openclaw mcp reload` affects only the current CLI process. Reload or restart the Gateway or agent that owns the connection.

## Related

- [Control UI](/web/control-ui/chat#composer-capability-menu)
- [MCP CLI reference](/cli/mcp)
- [Manage plugins](/plugins/manage-plugins)
- [Tool policies](/tools)
