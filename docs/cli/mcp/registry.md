---
summary: "Add, check, configure, and remove the MCP servers that your agents use"
title: "Manage saved MCP servers"
read_when:
  - Saving a third-party MCP server for OpenClaw-managed agent runs
  - Looking up what `list`, `show`, `status`, `doctor`, `probe`, `add`, `set`, `configure`, `tools`, `login`, `logout`, `reload`, or `unset` does
  - Setting the Codex tool approval mode for a saved server
---

## OpenClaw as an MCP client registry

OpenClaw saves your MCP servers under `mcp.servers` in its config and gives their
tools to your agents. For a walkthrough, see [Connect MCP servers](/tools/mcp).

```bash
openclaw mcp add memory --command npx --arg -y --arg @modelcontextprotocol/server-memory
openclaw mcp probe memory
```

<a id="saved-mcp-server-definitions" />
<a id="important-behavior" />

### Commands

| Command                                                      | What it does                                                                                                                                                 |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `mcp list [--json]`                                          | List saved servers.                                                                                                                                          |
| `mcp show [name] [--json]`                                   | Show the saved config. Secrets are replaced with `__OPENCLAW_REDACTED__`.                                                                                    |
| `mcp show <name> --trace-target [--json]`                    | Print the HTTP origin or stdio fingerprint for [trace sharing](/gateway/opentelemetry/privacy-and-trace-context#mcp-tool-calls) without starting the server. |
| `mcp status [--verbose] [--json]`                            | Show transport and sign-in state without connecting.                                                                                                         |
| `mcp doctor [name] [--probe] [--json]`                       | Look for setup problems, such as a missing command or a literal secret. `--probe` also connects.                                                             |
| `mcp probe [name] [--json]`                                  | Connect and list the available tools.                                                                                                                        |
| `mcp add <name> [flags]`                                     | Check and save a server.                                                                                                                                     |
| `mcp set <name> <json>`                                      | Save a server from a JSON object. Values shown as redacted keep their existing secrets.                                                                      |
| `mcp configure <name> [flags]`                               | Change some settings of a server.                                                                                                                            |
| `mcp tools <name> [--include csv] [--exclude csv] [--clear]` | Choose which tools agents can see.                                                                                                                           |
| `mcp login <name>`, `mcp logout <name>`                      | Sign in or out with [OAuth](/cli/mcp/transports#oauth-workflow). Logout keeps the server.                                                                    |
| `mcp reload`                                                 | Reset MCP connections in the current CLI process only. It does not affect the Gateway.                                                                       |
| `mcp unset <name> [--json]`                                  | Remove a server. `--json` prints the removed name and config path.                                                                                           |

**While the Gateway runs,** `probe`, `doctor --probe`, and `configure --probe` do not
work, and `add` needs `--no-probe`. Stop the Gateway to test a server. The other
commands work.

`mcp unset <name> --json` prints one object on success and exits 0:

```json
{ "ok": true, "name": "browse", "path": "/home/user/.openclaw/openclaw.json", "removed": true }
```

If the server is unknown or the config write is rejected, it prints the
[CLI failure envelope](/cli#json-failures) and exits nonzero. Without `--json`, it
prints a plain-text confirmation.

#### `add` and `configure` options

| Option                                        | Command     | Description                                                                    |
| --------------------------------------------- | ----------- | ------------------------------------------------------------------------------ |
| `--command <command>`                         | `add`       | Program to start for a local server.                                           |
| `--arg <value>`                               | `add`       | Argument for the program. Repeat for more.                                     |
| `--env <key=value>`                           | `add`       | Environment variable. Repeat for more.                                         |
| `--cwd <path>`                                | `add`       | Working directory.                                                             |
| `--url <url>`                                 | `add`       | URL of a remote server.                                                        |
| `--transport <type>`                          | `add`       | `streamable-http` or `sse` for a remote server.                                |
| `--header <key=value>`                        | `add`       | HTTP header. Repeat for more.                                                  |
| `--no-probe`                                  | `add`       | Save without connecting.                                                       |
| `--disabled`                                  | `add`       | Save turned off, without connecting.                                           |
| `--auth oauth`                                | both        | Sign in with OAuth.                                                            |
| `--oauth-scope <scope>`                       | both        | OAuth scope.                                                                   |
| `--oauth-redirect-url <url>`                  | both        | OAuth callback URL.                                                            |
| `--oauth-client-metadata-url <url>`           | both        | [Client metadata URL](/cli/mcp/transports#control-ui-callback-relay).          |
| `--include <csv>`, `--exclude <csv>`          | both        | Tools to show or hide.                                                         |
| `--timeout <seconds>`                         | both        | Time allowed for each request.                                                 |
| `--connect-timeout <seconds>`                 | both        | Time allowed to connect.                                                       |
| `--parallel`                                  | both        | The server can handle several tool calls at once.                              |
| `--approval <mode>`                           | both        | [Codex tool approvals](#codex-tool-approvals): `auto`, `prompt`, or `approve`. |
| `--ssl-verify <boolean>`                      | both        | Check HTTPS certificates. Keep this on.                                        |
| `--client-cert <path>`, `--client-key <path>` | both        | Client certificate and key for mutual TLS.                                     |
| `--enable`, `--disable`                       | `configure` | Turn the server on or off. A disabled server stays saved.                      |
| `--no-parallel`                               | `configure` | Remove the `--parallel` setting.                                               |
| `--clear-tools`                               | `configure` | Show all tools again.                                                          |
| `--clear-timeouts`                            | `configure` | Use the default timeouts.                                                      |
| `--clear-auth`                                | `configure` | Remove the auth and OAuth settings.                                            |
| `--clear-tls`                                 | `configure` | Remove the certificate settings.                                               |
| `--probe`                                     | `configure` | Connect before saving.                                                         |

You can clear and set in one command: `--clear-timeouts --timeout 20` clears both
timeouts, then sets the request timeout.

#### Tool filters

`--include` and `--exclude` take tool names as the server reports them, names from
`mcp probe` such as `docs__search`, and patterns with `*` such as `read_*`. Patterns
match only the server's own names. If a name from `probe` ends in a number such as
`-2`, use the server's name instead.

Filters also cover `resources_list`, `resources_read`, `prompts_list`, and
`prompts_get`, which appear when a server offers resources or prompts.

The `coding` and `messaging` tool profiles include MCP tools; `minimal` does not. To
block a whole server, use `tools.deny: ["docs__*"]`. To block all of them, use
`tools.deny: ["bundle-mcp"]`.

#### Connections

Server connections stay open for the session. To close idle ones, set
`mcp.sessionIdleTtlMs` (default `0`, never). The Gateway allows at most 256 sessions
with open MCP servers; stop or reset unused sessions if you reach this limit. See
[MCP configuration](/gateway/config-extensions#mcp).

### Codex tool approvals

By default, Codex uses the session's permission mode. Full access does not ask.
`workspace`, `guarded`, and `read-only` can ask before a tool call. You can set a
different rule for each server:

| `--approval` | Effect                                               |
| ------------ | ---------------------------------------------------- |
| `auto`       | Decide from the safety annotations of each tool.     |
| `prompt`     | Ask for every call.                                  |
| `approve`    | Never ask. Use this only for servers that you trust. |

```bash
openclaw mcp configure memory --approval approve
```

This sets `codex.defaultToolsApprovalMode` on the server. `mcp probe` warns when a
server uses `auto` but its tools have no safety annotations.

**Allow Always** approves the tool with any arguments, and OpenClaw can save that
grant for the agent. Saved grants apply in `auto` mode and when no mode is set.
`prompt` always asks.

To see or revoke grants, use `openclaw approvals get --gateway` and
`openclaw approvals set --gateway --file <file>`, and edit
`agents.<agentId>.mcpTools`. The change applies to new sessions. Codex can also save
its own approval, which you must revoke there. See
[MCP tool grants](/tools/exec-approvals#mcp-tool-grants).

To give a server to certain agents only, list their ids in `codex.agents`. The
`codex` settings apply only to Codex.

To approve from Slack, see
[Native approvals in Slack](/channels/slack/messaging#native-approvals-in-slack).

### Common server recipes

<Tabs>
  <Tab title="Filesystem">
    ```bash
    openclaw mcp add files \
      --command npx \
      --arg -y \
      --arg @modelcontextprotocol/server-filesystem \
      --arg "$HOME/Documents" \
      --include 'read_file,list_directory,search_files'
    ```

    Give the server only the folder that the agent needs.

  </Tab>
  <Tab title="Memory">
    ```bash
    openclaw mcp add memory \
      --command npx \
      --arg -y \
      --arg @modelcontextprotocol/server-memory
    ```
  </Tab>
  <Tab title="Local script">
    ```bash
    openclaw mcp add local-tools \
      --command node \
      --arg ./dist/mcp-server.js \
      --cwd /srv/openclaw-tools \
      --env API_BASE=https://internal.example
    ```
  </Tab>
  <Tab title="Remote HTTP">
    ```bash
    openclaw mcp add docs \
      --url https://mcp.example.com/mcp \
      --transport streamable-http \
      --auth oauth \
      --oauth-scope docs.read \
      --include 'search,read_*'
    openclaw mcp login docs
    ```

    If the server needs a fixed token instead, do not commit it to a repository.

  </Tab>
  <Tab title="Desktop/CUA">
    ```bash
    openclaw mcp set cua-driver '{"command":"cua-driver","args":["mcp"]}'
    openclaw mcp tools cua-driver --include 'list_apps,get_window_state,click,type_text'
    ```

    A desktop-control server has the permissions of the process that starts it.
    Limit its tools.

  </Tab>
</Tabs>

To check any of them, stop the Gateway and run `openclaw mcp doctor <name> --probe`.

### OpenCode Browse with Chrome

[OpenCode Browse](https://github.com/anomalyco/browse) is a third-party MCP server
that controls Chrome through an extension. It is separate from OpenClaw's own
[browser profiles](/tools/browser).

1. On the Gateway host, as the user that runs the Gateway, follow the
   [Browse installation and pairing steps](https://github.com/anomalyco/browse#install).
   Use a dedicated Chrome profile. If you run `browse install`, add `--agent none` so
   that it does not change other MCP clients.
2. Stop the Gateway, then add and check the server:

   ```bash
   openclaw mcp add browse --command browse --arg mcp
   openclaw mcp probe browse
   ```

   If `browse` is not found, use its full path.

3. Start the Gateway and a new chat with the `coding` or `messaging` tool profile.
   Ask the agent to use the **Browse MCP status tool**, then to open a harmless test
   page. The probe alone does not show that Chrome is paired.

<Warning>
Browse uses the site logins of the paired Chrome profile. Pair only a profile whose data the agent may use, and [limit which chats can use it](/tools/mcp#add-a-server-from-the-composer).
</Warning>

To disconnect, revoke the pairing in Browse. To remove the server, run
`openclaw mcp unset browse`.

## Related

- [Connect MCP servers](/tools/mcp)
- [Transports and OAuth](/cli/mcp/transports)
- [`openclaw mcp`](/cli/mcp)
