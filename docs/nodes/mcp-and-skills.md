---
summary: "Publish MCP servers, skills, and local model inference from a paired node"
read_when:
  - Running MCP servers on a node instead of the Gateway
  - Publishing skills from a node machine
  - Exposing local Ollama models from a node
title: "Node-hosted MCP servers and skills"
sidebarTitle: "MCP and skills"
---

## Node-hosted MCP servers

Configure MCP servers in `openclaw.json` on the node machine, not on the
Gateway:

```json5
{
  nodeHost: {
    mcp: {
      servers: {
        localDocs: {
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-filesystem", "/srv/docs"],
          toolFilter: {
            include: ["read_*", "search"],
          },
        },
        internalApi: {
          url: "https://mcp.internal.example/mcp",
          transport: "streamable-http",
          headers: {
            Authorization: "Bearer ${INTERNAL_MCP_TOKEN}",
          },
        },
      },
    },
  },
}
```

The headless node host runs the MCP client: it starts command-based servers or
connects to remote ones such as `internalApi`, then publishes their tools to the
Gateway. The Gateway needs no matching server entry or plugin. Calls route
through `mcp.tools.call.v1`; when the model worker runs on the same node, it can
call admitted tools directly.

For a remote server protected by OAuth, supply an externally obtained bearer
token through the `Authorization` header, as in `internalApi`. The node host
skips server entries that request an OpenClaw-managed OAuth flow by setting
`auth: "oauth"` or an `oauth` block.

A node-hosted tool can ask the user a question during a call. Enable
`mcp.apps.enabled` on the node and Gateway and restart both. The Gateway shows
the form or URL prompt in the session that called the tool. The node rejects a
prompt if overlapping calls make its requester ambiguous. See [MCP Apps](/cli/mcp/apps)
for the Gateway listener and reverse proxy settings.

Node hosts declare `mcp.tools.call.v1` at pairing even when no MCP server is
configured, so adding, removing, or filtering servers needs no re-pairing.
Restart `openclaw node run` or `openclaw node restart` to apply node MCP config
changes; the node host does not watch this config.

The node publishes model-visible tools. A server can reserve a tool for its app
by setting `_meta.ui.visibility` to `["app"]`. Server `toolFilter` entries use
the same [raw names, probe aliases, and wildcard rules](/cli/mcp/registry) as
Gateway-hosted servers.

Each tool descriptor is limited to 1 MiB serialized and all descriptors to
10 MiB; tools over these budgets are not published or callable.

Server tool-list changes apply live. If an MCP connection closes or its session
expires, the node withdraws that server's tools and reconnects; the failed call
is not replayed.

If a node warns that an MCP server's cleanup could not be confirmed, check that
server process on the node.

Gateway operators can ignore all agent-visible tools published by paired nodes,
including node-hosted MCP tools, with
`gateway.nodes.pluginTools.enabled: false`. Exact command denies such as
`gateway.nodes.commands.deny: ["mcp.tools.call.v1"]` also block execution.

## Node-hosted skills

Install skills under the node machine's active OpenClaw skills directory,
`~/.openclaw/skills` by default. `OPENCLAW_HOME`, `OPENCLAW_STATE_DIR`, and
`OPENCLAW_CONFIG_PATH` move that active profile. `OPENCLAW_STATE_DIR` takes
precedence for skills; otherwise, `skills/` is beside the path printed by
`openclaw config file`. The node host publishes valid `SKILL.md` files after it
connects, and agents see them only while that node stays connected. Each skill
directory name must match the `name` frontmatter field.

The initial node pairing approves skill publication; changing skills needs no
re-pairing or Gateway config change. Restart `openclaw node run` or
`openclaw node restart` after changing node skill files; the node host does not
watch the skills directory.

Skill files and referenced binaries stay on the node. The agent reads the
advertised `node://.../SKILL.md` location with the normal `read` tool. Runtimes
without it can run `cat SKILL.md` through `exec host=node node=<node-id>` with
the advertised `node://.../skills/<name>` directory as `workdir`; referenced
files and binaries use the same target and workdir. `file_fetch` does not accept
node skill locators. The publishing node must have approved `system.run`, and
the agent's exec policy must allow `host=node`; otherwise the skill is hidden
from that agent. Native Claude CLI turns receive node-hosted skills too.

Set `nodeHost.skills.enabled: false` on the node to stop publication. Gateway
operators can ignore skills from every paired node with
`gateway.nodes.allowSkills: false`.

## Local model inference

A desktop or server node can expose chat-capable models from an Ollama server running on that node. Agents use the Ollama plugin's `node_inference` tool to discover installed models and run a bounded prompt remotely; the Gateway does not need direct network access to Ollama. See [Ollama node-local inference](/providers/ollama#node-local-inference) for setup, model filtering, and direct verification commands.
