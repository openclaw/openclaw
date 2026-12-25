---
summary: "Registering agent tools, custom commands, node-host commands, and widget presenters"
title: "Plugin SDK tools and commands"
sidebarTitle: "Tools and commands"
read_when:
  - You are registering an agent tool or a custom command
  - You are exposing a node-host command as an agent tool
  - You are registering a widget presenter or Computer Use provider
---

How to register agent tools, custom commands, node-host commands, and widget
presenters. Part of the [Plugin SDK overview](/plugins/sdk-overview).

## Tools and commands

Use [`defineToolPlugin`](/plugins/tool-plugins) for simple tool-only plugins with
fixed tool names. Use `api.registerTool(...)` for mixed plugins or dynamic tools.

| Method                                   | What it registers                                                                                                                        |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `api.registerTool(tool, opts?)`          | Agent tool (required or `{ optional: true }`)                                                                                            |
| `api.registerCommand(def)`               | Custom command (bypasses the LLM)                                                                                                        |
| `api.registerNodeHostCommand(command)`   | Command handled by `openclaw node run`; optional `agentTool` metadata can expose it as an agent-visible tool while the node is connected |
| `api.registerWidgetPresenter(presenter)` | Explicit or current-channel destination behind the core `show_widget` tool                                                               |

### Tools

When OpenClaw passes an `AbortSignal`, stop your work on abort. Return or await any
background work your tool starts itself.

### Widget presenters

An explicit presenter declares a unique target that the model can choose, such as
`node_panel`. A current-channel presenter uses `target: "current_channel"`, a
synchronous `match(context)` predicate, and its supported source kinds and delivery
limits. Core picks one implicitly only when exactly one presenter matches.

`present(...)` receives the finished HTML and an optional hosted URL. Return a
message receipt or a node receipt. For an expected failure, return the error result
instead of throwing. Core then shows the widget inline when the client supports
`inline-widgets`; otherwise it reports the failure.

### Computer Use

Computer Use providers call `registerComputerUseProvider(api, provider)`; see
[Computer Use providers](/plugins/sdk-entrypoints/native-providers#computer-use-providers).
The optional `prepare(context)` hook runs native startup before the node first
declares its capabilities.

## Custom commands

### Reply or hand over to the agent

A command that sends its own response returns `{ suppressReply: true }`. OpenClaw
then sends no reply for it.

A command can also hand the turn to the agent. `{ continueAgent: true }` runs the
agent on the original message. `{ continueAgent: { prompt } }` sends `prompt` to the
model as this turn's message:

```ts
api.registerCommand({
  name: "recall",
  description: "Recall what we did",
  acceptsArgs: true,
  handler: async (ctx) =>
    ctx.args?.trim() === "list"
      ? { text: "Nothing saved yet." }
      : {
          continueAgent: {
            prompt: `Recall request (JSON string): ${JSON.stringify(ctx.args ?? "")}`,
          },
        },
});
```

Treat user arguments as data inside the prompt (for example, JSON-quote them). An
empty `prompt` fails the command. Continuation works for text commands and native
slash commands; scheduled command turns refuse it. The transcript shows the typed
command when it was saved before the command ran, as with Gateway chat input.
Otherwise it shows `prompt`.

A channel that runs native commands itself calls `dispatch.execute(...)`. When
`pluginCommandResultContinuesAgent(result)` (from
`openclaw/plugin-sdk/plugin-command-runtime`) is true, skip your own reply and pass the
same dispatch to the reply pipeline. The pipeline checks the command's authorization
(`requireAuth`, `requiredScopes`) again and does not run the command twice.

### Owner-only changes

A command that receives `senderIsOwner` also receives `assertOwnerCurrent` when the
sender is an owner and the host supports it. Take that callback before you await
anything, and call it right before each change. `senderIsOwner` alone does not
authorize a later write, because the owner can lose access in the meantime.

### Native names

For native Discord commands, OpenClaw lowercases the selected command name and
skips names longer than 32 characters with a diagnostic. Use
`nativeNames: { discord: "short-name" }` when the primary name is longer. Slack
retains its selected alias spelling.

### Client actions

A command can open a client flow when it is called without arguments:

```ts
api.registerCommand({
  name: "pair",
  description: "Connect a device",
  clientPresentation: {
    when: "no-arguments",
    action: { kind: "device-pairing" },
  },
  handler: async () => ({ text: "ok" }),
});
```

`device-pairing` is a fixed action type; routes, callbacks, and URLs are not
accepted. A client that cannot complete the action runs the command normally. This
does not authorize anything: the Gateway still checks every request.

### Agent prompt guidance

Set `agentPromptGuidance` when the agent needs a short hint about your command. A
string applies to every prompt surface except Codex. Use a structured entry to choose
surfaces:

```ts
api.registerCommand({
  name: "demo_cmd",
  description: "Demo command",
  agentPromptGuidance: [
    "Global command hint.",
    { text: "Only show this in the main OpenClaw prompt.", surfaces: ["openclaw_main"] },
  ],
  handler: async () => ({ text: "ok" }),
});
```

`surfaces` may include `openclaw_main`, `codex_app_server`, `cli_backend`,
`acp_backend`, or `subagent`. `pi_main` is a deprecated alias for `openclaw_main` with a
`removeAfter` date of 2026-10-01.
Omit `surfaces` for all surfaces; an empty array is rejected. Codex app-server
instructions include only guidance scoped to `codex_app_server`.

## Node-host commands

Node-host commands run on the connected node, not inside the Gateway. With
`agentTool`, agents can use the command as a tool while the node is connected and
the command is in the node's approved command surface.

| `agentTool` field  | Use                                                                                                                                             |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`             | Starts with a letter; letters, digits, underscores, or hyphens; at most 64 characters                                                           |
| `defaultPlatforms` | Adds a non-dangerous command to the default node allowlist. Otherwise the operator needs `gateway.nodes.commands.allow` or a node-invoke policy |
| `mcp`              | For MCP-backed tools: shows the remote server and tool identity in catalogs and tool search                                                     |

### Allow automatic node updates

Provide `hasActiveWork(): boolean`. Return `false` only when background processes,
open streams, and their cleanup have finished. If all work ends within `handle(...)`,
use `hasActiveWork: () => false`. The check must be synchronous.

A missing hook, a thrown error, or any other result postpones the update. Without the
hook, the operator must run `openclaw update` and restart the node.
`createSessionCatalogNodeHostBindings` passes its `hasActiveWork` option to each
command it generates.

Set `readsLocalAgentSessions: true` on a command that reads the machine's own agent
databases. While that command is available, the node waits to update until the new
release can read those databases.

## Bundled session catalog helpers

The private `openclaw/plugin-sdk/session-catalog-runtime` has two helpers for bundled
catalogs. `createAcpSessionCatalogAdoption` finds and creates adopted sessions for
ACP-backed catalogs. `readSessionCatalogJsonlActivity` reads upstream activity from
append-only JSONL files, up to 1 MiB per scan.
