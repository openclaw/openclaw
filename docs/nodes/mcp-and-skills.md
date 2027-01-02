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
            include: ["read_*", "search_files"],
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

The node host starts or connects to these servers and publishes their tools to the Gateway. The Gateway needs no matching entry or plugin.

For a remote server that uses OAuth, get a bearer token yourself and pass it in the `Authorization` header, as in `internalApi`. The node host skips entries with `auth: "oauth"` or an `oauth` block.

A tool can ask you a question during a call. To allow this, set `mcp.apps.enabled` on both the node and the Gateway and restart both. The question appears in the session that called the tool. See [MCP Apps](/cli/mcp/apps).

Restart the node after you change its MCP config, with `openclaw node restart` or by running `openclaw node run` again. You do not need to pair again.

`toolFilter` follows the same [name and wildcard rules](/cli/mcp/registry) as on the Gateway. Tools whose `_meta.ui.visibility` is `["app"]` are not shown to the model.

Each tool description is limited to 1 MiB, and all of them together to 10 MiB. Tools above these limits are not published. If a server disconnects, its tools disappear until the node reconnects. The failed call is not repeated.

If a node warns that an MCP server's cleanup could not be confirmed, check that
server process on the node.

On the Gateway, `gateway.nodes.pluginTools.enabled: false` ignores all tools that nodes publish. To block only MCP calls, use `gateway.nodes.commands.deny: ["mcp.tools.call.v1"]`.

## Node-hosted skills

Install skills in the skills directory on the node, `~/.openclaw/skills` by default. With `OPENCLAW_STATE_DIR`, it is `skills/` in that directory. Otherwise, it is next to the file printed by `openclaw config file`. Each skill directory name must match the `name` field in its `SKILL.md`. Agents see these skills only while the node is connected.

Restart the node after you change skill files. You do not need to pair again.

The files stay on the node. The agent reads the listed `node://.../SKILL.md` path with the `read` tool and runs the skill's programs with `exec host=node node=<node-id>`, using the skill's `node://` directory as `workdir`. `file_fetch` does not accept these paths. The node must have `system.run` approved, and the agent's exec policy must allow `host=node`. Otherwise the agent does not see the skill.

To stop publishing, set `nodeHost.skills.enabled: false` on the node. To ignore skills from all nodes, set `gateway.nodes.allowSkills: false` on the Gateway.

## Local model inference

A node can offer chat models from an Ollama server that runs on it. Agents use the Ollama plugin's `node_inference` tool to find the models and run a prompt. The Gateway does not need network access to Ollama. See [Ollama node-local inference](/providers/ollama#node-local-inference).
