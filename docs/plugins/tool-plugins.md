---
summary: "Build simple typed agent tools with defineToolPlugin and openclaw plugins init/build/validate"
title: "Tool plugins"
sidebarTitle: "Tool Plugins"
read_when:
  - You want to build a simple OpenClaw plugin that only adds agent tools
  - You want to use defineToolPlugin instead of hand-writing plugin manifest metadata
  - You need to create, generate, validate, test, or publish a tool-only plugin
  - You need the plugin tool context's memory audience and currency guards
---

`defineToolPlugin` builds a plugin that only adds agent-callable tools. It generates the manifest metadata OpenClaw needs to discover tools without loading plugin code.

For provider, channel, hook, service, or mixed-capability plugins, start with [Building plugins](/plugins/building-plugins), [Channel Plugins](/plugins/sdk-channel-plugins), or [Provider Plugins](/plugins/sdk-provider-plugins).

## Requirements

- A [supported Node version](/install/node). Node 26 is recommended.
- TypeScript ESM package output.
- `typebox` in `dependencies`, not only `devDependencies`: the built plugin imports it at runtime.
- `openclaw >=2026.5.17`, the first version that exports `openclaw/plugin-sdk/tool-plugin`.
- A package root that ships `dist/`, `openclaw.plugin.json`, and `package.json`.

## Quickstart

```bash
openclaw plugins init stock-quotes --name "Stock Quotes"
cd stock-quotes
npm install
npm run plugin:build
npm run plugin:validate
npm test
```

`plugins init` creates a `defineToolPlugin` entry with one `echo` tool (`src/index.ts`), a metadata test, TypeScript and Vitest configs, `package.json`, and the generated `openclaw.plugin.json`.

`npm run plugin:build` runs `tsc`, then `openclaw plugins build --entry ./dist/index.js`. `npm run plugin:validate` rebuilds and runs `openclaw plugins validate --entry ./dist/index.js`, which prints `Plugin stock-quotes is valid.`

`openclaw plugins init <id>` options:

| Flag                 | Default            | Effect                                        |
| -------------------- | ------------------ | --------------------------------------------- |
| `--directory <path>` | `<id>`             | Output directory                              |
| `--name <name>`      | Title-cased `<id>` | Display name                                  |
| `--type <type>`      | `tool`             | Plugin type: `tool`, `provider`, or `feature` |
| `--force`            | off                | Overwrite an existing output directory        |

## Write a tool

`defineToolPlugin` takes plugin identity, an optional config schema, and a static list of tools. Parameter and config types are inferred from the TypeBox schemas.

```typescript
import { defineToolPlugin } from "openclaw/plugin-sdk/tool-plugin";
import { Type } from "typebox";

export default defineToolPlugin({
  id: "stock-quotes",
  name: "Stock Quotes",
  description: "Fetch stock quote snapshots.",
  configSchema: Type.Object({
    apiKey: Type.Optional(Type.String({ description: "Quote API key." })),
    baseUrl: Type.Optional(Type.String({ description: "Quote API base URL." })),
  }),
  tools: (tool) => [
    tool({
      name: "stock_quote",
      label: "Stock Quote",
      description: "Fetch a stock quote snapshot.",
      parameters: Type.Object({
        symbol: Type.String({ description: "Ticker symbol, for example OPEN." }),
      }),
      outputSchema: Type.Object(
        {
          symbol: Type.String(),
          configured: Type.Boolean(),
          baseUrl: Type.String(),
        },
        { additionalProperties: false },
      ),
      async execute({ symbol }, config, context) {
        context.signal?.throwIfAborted();
        return {
          symbol: symbol.toUpperCase(),
          configured: Boolean(config.apiKey),
          baseUrl: config.baseUrl ?? "https://api.example.com",
        };
      },
    }),
  ],
});
```

Pick tool names that are unique, lowercase, and specific. They are your stable API.

Each tool can declare `workspaceAccess` so that early replies do not wait for workspace checkout:

| Value       | Use for                                                                            |
| ----------- | ---------------------------------------------------------------------------------- |
| `false`     | A tool that does not use the workspace                                             |
| `"execute"` | A tool that reads or writes working files, with a factory that does not            |
| `true`      | A factory that also reads the workspace                                            |
| Omitted     | Factory tools wait for the complete workspace; static tools wait only at execution |

Input schemas are limited to 128 nested levels, including expanded local references and MCP tools. Deeper subschemas become permissive `{}` with a one-time warning.

## Provider-portable dictionaries and validation

Declare dictionaries explicitly. On native OpenAI Responses routes, a nested `{ type: "object" }` or `Type.Object({})` without `additionalProperties` or non-empty `patternProperties` becomes a closed empty object that rejects every key. `Type.Record(Type.String(), valueSchema)` is safe. Otherwise use `additionalProperties: true` or the SDK helper:

```typescript
import { openRecord } from "openclaw/plugin-sdk/tool-plugin";
import { Type } from "typebox";

const parameters = Type.Object({
  metadata: openRecord("Arbitrary JSON metadata keyed by name."),
});
```

OpenClaw warns once per affected tool registered through `api.registerTool`, listing up to 12 schema paths. The warning does not reject the tool. Static tool warnings appear in `openclaw plugins inspect <id> --runtime` and doctor. Factory tool warnings appear only in doctor (`runtime-tool-schemas` check) and runtime status plugin health. MCP and bundled tools are not covered.

Provider schema support differs: Gemini cleanup removes `additionalProperties` and flattens mixed unions, and an open dictionary does not guarantee strict-mode support. Validate application-specific constraints in the concrete tool's `prepareArguments(args)`, which runs before schema validation:

```typescript
import { ToolArgumentValidationError } from "openclaw/plugin-sdk/tool-plugin";

function prepareArguments(args: unknown) {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    throw new ToolArgumentValidationError("Expected an object of tool arguments.");
  }
  return args;
}
```

Only this typed error is classified as `errorKind: "argument-validation"`. Without an agent reply, the fallback warning then says "failed: invalid arguments" instead of "blocked".

## Optional and factory tools

Set `optional: true` when users should explicitly allowlist the tool before it is sent to a model. `openclaw plugins build` writes the matching `toolMetadata.<tool>.optional` manifest entry.

Use `factory` when a tool needs runtime context before it is created, for example to opt out of a run, inspect sandbox state, or bind runtime helpers:

```typescript
tool({
  name: "local_workflow",
  description: "Run a local workflow outside sandboxed sessions.",
  parameters: Type.Object({ goal: Type.String() }),
  optional: true,
  factory({ api, toolContext }) {
    if (toolContext.sandboxed) {
      return null;
    }
    return createLocalWorkflowTool(api);
  },
});
```

A factory may return a core `AgentTool`, an array of them, or `null` or `undefined` to opt out. You still declare a fixed tool name. Use `definePluginEntry` when names are dynamic or the plugin also adds hooks, services, providers, or commands.

With `api.registerTool`, node-only tools can declare `nodeToolOffer: { commands: ["example.read"], platform: "macos" }` (platform is optional). The host can leave the tool out of a normal embedded turn when its existing local catalog rules out a node advertising all the declared commands. Known compatible offline nodes, unknown catalogs, and cached replays keep their offers. This does not grant node access or replace invocation checks.

<Warning>
A tool returned by a factory uses `execute(toolCallId, params, signal?, onUpdate?)`. The tool call ID comes first, unlike the declarative `execute(params, config, context)`.
</Warning>

Optional properties on a concrete tool:

| Property                        | Effect                                                                                                                                                                                                                             |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `prepareArguments(args)`        | Normalizes input before schema validation.                                                                                                                                                                                         |
| `executionMode: "sequential"`   | Runs tool calls one at a time in the native agent loop.                                                                                                                                                                            |
| `async: false`                  | For a tool the model uses to wait. On GPT-6 Astra with [async function calls](/providers/openai/models), keeps it synchronous so earlier async results arrive first. Add `catalogMode: "direct-only"` to keep it directly visible. |
| `hideFromChannelProgress: true` | Keeps its activity out of channel [progress drafts](/concepts/progress-drafts). Lifecycle events and the final result are unchanged.                                                                                               |

### Tool context

Context fields are facts for your plugin's policy, not authority. Never take these values from model arguments.

| `toolContext` field                  | Meaning                                                                                                                                                                                                                                                                   |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sandboxed`                          | Whether the session is sandboxed.                                                                                                                                                                                                                                         |
| `delivery?.send({ text, mediaUrl })` | Sends a message to the active conversation. The host chooses the destination. It stops working after the turn closes and is unavailable when a Gateway transport owns delivery. Local media follows the room and sender policy, so denying `read` blocks workspace files. |
| `memoryAudience`                     | `{ kind: "owner-private", agentId }` or `{ kind: "conversation", agentId, sessionKey, sessionId }`. Absent when the host cannot prove an audience. Do not infer it from `senderIsOwner` or session keys.                                                                  |
| `browser?.allowLocalLoopback`        | The host prepared unrestricted execution on the Gateway machine for this turn. Do not apply it to remote browser transports.                                                                                                                                              |
| `approvalReviewerDeviceIds`          | Devices for an approval started by this tool. Pass it to `plugin.approval.request`. Each reviewer still needs `operator.approvals`.                                                                                                                                       |
| `runId`                              | Host run id of the turn that built the tool.                                                                                                                                                                                                                              |
| `inputProvenance`                    | Host-stamped origin of the turn's input, when known. A missing origin does not prove human input, and `external_user` does not grant owner permissions.                                                                                                                   |
| `backgroundRun`                      | Set in a hidden background fork started with [`api.runtime.subagent.runForkedTurn`](/plugins/sdk-runtime#forked-turns-with-plugin-tools): `sourceSessionKey` and `ownerPluginId`. Absent for forks core starts.                                                           |
| `requesterProfile?.id`               | The verified person who started the turn. See [who started a turn](#who-started-a-turn).                                                                                                                                                                                  |
| `senderIsOwner`                      | Whether the sender is the owner. Use it for availability, not as the final check before an effect.                                                                                                                                                                        |

<a id="who-started-a-turn" />

`requesterProfile` is set when a person signs in personally to the Control UI or a native app, or writes from a channel account [linked to their profile](/concepts/user-model#channel-identity-links). It is absent for the shared Owner profile, unlinked or unverified senders, automations, subagents and other internal turns. It names a person and grants no permission. When someone else steers the turn, it still names the person who started it. `requesterSenderId` remains the transport sender.

A background exec completion wake carries `{ kind: "internal_system", sourceTool: "exec", runId }`. Compare that `runId` with the one your factory saw earlier in the session to recognize work that turn started. A wake is never an owner turn.

On Claude CLI, another participant can steer an owner's active turn. Once that happens, tool factories stop reporting a direct user origin and `before_tool_call` hooks stop attesting owner authorship. A run ID alone does not prove the owner asked for a later action.

### Check authority before effects

Tools that use `memoryAudience` across awaited work must call both guards immediately before releasing data or performing an effect:

```typescript
toolContext.assertInvocationCurrent();
toolContext.assertMemoryAudienceCurrent?.();
```

`assertMemoryAudienceCurrent?(): void` fails when a session in the captured lineage changes. `assertInvocationCurrent` checks the tool invocation and plugin lifetime.

When persisting client-supplied bytes, also pass the optional, synchronous `assertInputCommitAllowed` to the final write guard. It checks the current upload policy. Do not call it for text-only actions, agent-generated input, or already accepted results. It does not replace the invocation guard.

### Owner-authorized continuations

To participate when the parent resumes after an explicit `sessions_yield`, register an `OpenClawPluginToolFactory<2>` descriptor through `api.registerTool`:

```typescript
api.registerTool(
  {
    contextVersion: 2,
    create(context) {
      if (context.senderIsOwner !== true) return null;
      return createPrivilegedTool({ assertCurrent: context.assertInvocationCurrent });
    },
  },
  { name: "my_privileged_tool" },
);
```

`OpenClawPluginToolContext<2>` requires `assertInvocationCurrent` and may provide `memoryAudience` with `assertMemoryAudienceCurrent`. Call `assertInvocationCurrent` in the final synchronous write or request guard, not only at the start.

The guard identifies the call from its async context. Callbacks from a shared event source, such as a cached connection's listeners, can run in another call's context. Capture `AsyncLocalStorage.snapshot()` when the call starts and run the guard through it. The same applies to helpers that act as the current caller, such as `api.runtime.gateway.request`.

Function and static-tool registrations remain supported, with no removal date, but do **not** receive continued owner identity. Opting in grants nothing by itself: management-only callers, unrelated sessions, and detached cron runs never get the owner's identity.

## Return values

`defineToolPlugin` wraps plain return values into the OpenClaw tool-result format. Return a string when the model should see that exact text. Return a JSON-compatible value when the model should see formatted JSON and OpenClaw should keep the original value in `details`:

```typescript
tool({
  name: "echo_json",
  description: "Echo input as structured JSON.",
  parameters: Type.Object({
    input: Type.String(),
  }),
  execute: ({ input }) => ({ input, length: input.length }),
});
```

Use a factory tool for a custom `AgentToolResult` or to reuse an existing `api.registerTool` implementation.

`status`, `ok`, `success`, `error`, `timedOut`, and `exitCode` at the top level of `details` are reserved for the call outcome. A `status` such as `blocked`, `denied`, `invalid`, or `cancelled` marks the call failed unless `ok` or `success` is explicitly `true`. Put domain data that uses those names under a wrapper key, such as `{ card }`.

For a timeout, return `timedOut: true` and a positive integer `timeoutMs`. For partial results, return `partial: true` with a nonempty `results` array. If the agent gives no final reply, the fallback warning includes the duration or count.

## Output contracts

Add `outputSchema` when a tool returns stable JSON-compatible data, as in [Write a tool](#write-a-tool). It describes the value in `AgentToolResult.details`, not the text in `content`. [Code Mode](/tools/code-mode) and [Tool Search](/tools/tool-search) use it as a typed output hint, so a model can call the tool and transform the result in one program.

- An invalid schema stops the tool from running. A result that does not match fails the completed call. Include every non-throwing variant, including structured errors, or omit the schema.
- Do not put secrets in schema descriptions; they can become model-visible.
- Use `{ additionalProperties: false }` on object layers for a complete hint. Other schemas are available through Code Mode's `API.read`. `tool_describe` and `describe()` omit output schemas unless requested.
- Factory tools declare `outputSchema` on the concrete `AnyAgentTool` they return, not on `tool({ factory })`.

### Network-sourced results

If a tool can return content from a network service, set `resultContentSource: "network"` on the object you pass to `api.registerTool`, or on the object your `factory` returns. The static `tool({ execute })` declaration does not forward it. Without the marker, the result does not set [`ctx.turnTainted`](/plugins/hooks/prompt-and-session).

## Deliver the reply directly

A tool that already produces the finished reply, such as a report or confirmation, can end the turn without another model step. Set `canDeliverSourceReply` on the tool and return the reply in `details.sourceReply`:

```typescript
api.registerTool({
  name: "order_status",
  description: "Report the status of one order.",
  parameters: Type.Object({ orderId: Type.String() }),
  canDeliverSourceReply: true,
  catalogMode: "direct-only",
  async execute(_toolCallId, params) {
    const report = await buildOrderStatusReport(params.orderId);
    return {
      content: [{ type: "text", text: report.text }],
      details: {
        ok: true,
        sourceReply: {
          text: report.text,
          mediaUrls: report.pdfPath ? [report.pdfPath] : [],
        },
      },
    };
  },
});
```

- The reply needs `text`, `mediaUrl`, or `mediaUrls` inside `sourceReply`; `attachments` can accompany them. Top-level `details.message` and `details.mediaUrl` are not reply content.
- The model step is skipped only when every tool call from the same step can finish without more work. If another call fails or returns an ordinary result, the model continues.
- Remove `sourceReply`, leave it empty, or return `sourceReply.final: false` to keep the normal model path. Result middleware can also rewrite or withdraw it.
- Calls made inside a Code Mode program return to that program and are never delivered. On the Codex harness, declare `catalogMode: "direct-only"`.

Leave it off for search hits, raw rows, or intermediate results the model still needs to combine.

## Configuration

`configSchema` is optional. Without it, OpenClaw applies a strict empty object schema. With it, the second `execute` argument is typed from the schema, as in [Write a tool](#write-a-tool).

OpenClaw reads the values from the plugin's entry in the Gateway config. Do not hard-code secrets; use config, environment variables, or SecretRefs.

## Generated metadata

OpenClaw discovers tool names from `openclaw.plugin.json` without importing the plugin. Regenerate it after changing the plugin ID, name, description, config schema, activation, or tool names:

```bash
npm run build
openclaw plugins build --entry ./dist/index.js
```

<Warning>
`openclaw plugins build`, `openclaw plugins build --check`, and `openclaw plugins validate` load the selected entry and can run its code. Run them only on plugins you trust.
</Warning>

Generated manifest for a one-tool plugin:

```json
{
  "id": "stock-quotes",
  "name": "Stock Quotes",
  "description": "Fetch stock quote snapshots.",
  "version": "0.1.0",
  "configSchema": {
    "type": "object",
    "additionalProperties": false,
    "properties": {}
  },
  "activation": {
    "onStartup": true
  },
  "contracts": {
    "tools": ["stock_quote"]
  }
}
```

`contracts.tools` tells OpenClaw which plugin owns each tool. A stale manifest can hide a tool or blame a registration error on the wrong plugin.

The `openclaw/plugin-sdk/tool-plugin` import is deprecated but supported, with no removal date. Keep using it for `defineToolPlugin`. `getToolPluginMetadata` reads an entry you have already loaded.

## Package metadata

`openclaw plugins build` also aligns `package.json` to the selected runtime entry:

```json
{
  "type": "module",
  "files": ["dist", "openclaw.plugin.json", "README.md"],
  "dependencies": {
    "typebox": "^1.1.38"
  },
  "peerDependencies": {
    "openclaw": ">=2026.5.17"
  },
  "openclaw": {
    "extensions": ["./dist/index.js"]
  }
}
```

Ship built JavaScript (`./dist/index.js`). TypeScript source entries work only for workspace-local development.

## Validate in CI

`plugins build --check` fails without rewriting files when generated metadata is stale:

```bash
npm run build
openclaw plugins build --entry ./dist/index.js --check
openclaw plugins validate --entry ./dist/index.js
npm test
```

`plugins validate` checks that the manifest loads, the entry exports `defineToolPlugin` metadata, the manifest fields and `contracts.tools` match it, and `package.json` points `openclaw.extensions` at the selected entry.

To catch deprecated SDK use, enable a type-aware rule such as [`@typescript-eslint/no-deprecated`](https://typescript-eslint.io/rules/no-deprecated/).

## Install and inspect locally

```bash
openclaw plugins install ./stock-quotes
openclaw plugins inspect stock-quotes --runtime
```

To test the package as users receive it:

```bash
npm pack
openclaw plugins install npm-pack:./openclaw-plugin-stock-quotes-0.1.0.tgz
openclaw plugins inspect stock-quotes --runtime --json
```

A running local Gateway applies the install automatically; otherwise start it. Then ask the agent to use the tool. After later source or manifest edits, use [plugin Reload](/cli/plugins#reload).

## Publish

`clawhub package publish` takes a local folder, a GitHub repo (`owner/repo[@ref]`), or a tarball URL:

```bash
clawhub package publish ./stock-quotes --dry-run
clawhub package publish ./stock-quotes
```

Users then install it with `openclaw plugins install your-org/stock-quotes`. ClawHub is the default source; use `npm:<package>` for npm. See [ClawHub publishing](/clawhub/publishing) for owner scope and release review.

## Troubleshooting

### `plugin entry not found: ./dist/index.js`

The entry file does not exist. Run `npm run build`, then rerun the `plugins build` or `plugins validate` command.

### `plugin entry does not expose defineToolPlugin metadata`

Confirm the module's default export is the `defineToolPlugin(...)` result, or pass the correct entry with `--entry`.

### `openclaw.plugin.json generated metadata is stale`

Run `npm run build` and `openclaw plugins build --entry ./dist/index.js`, then commit both `openclaw.plugin.json` and `package.json`.

### `package.json openclaw.extensions must include ./dist/index.js`

Run `openclaw plugins build --entry ./dist/index.js` to align the package metadata with the entry you ship.

### `Cannot find package 'typebox'`

Keep `typebox` in `dependencies`, reinstall, rebuild, and rerun validation.

### Tool does not appear after install

When [Tool Search](/tools/tool-search) is on (the default for OpenClaw embedded and Copilot runs), a plugin tool is still available but the model reaches it through `tool_search`, `tool_describe`, and `dispatch_action` instead of seeing its schema in the direct tool list. Ask the agent to search for the tool, or set `tools.toolSearch: false` to send all schemas directly, before treating the plugin as broken.

Check these in order:

1. `openclaw plugins inspect <plugin-id> --runtime`
2. `openclaw plugins validate --root <plugin-root> --entry ./dist/index.js`
3. `openclaw.plugin.json` has `contracts.tools` with the expected tool names.
4. `package.json` has `openclaw.extensions: ["./dist/index.js"]`.
5. Installation reported successful runtime application; after source edits or a repaired activation failure, run `openclaw plugins reload <plugin-id>`.

<a id="see-also" />

## Related

- [Building plugins](/plugins/building-plugins)
- [Plugin SDK overview](/plugins/sdk-overview)
- [Plugin entry points](/plugins/sdk-entrypoints)
- [Plugin SDK subpaths](/plugins/sdk-subpaths)
- [Plugin manifest](/plugins/manifest)
- [Plugins CLI](/cli/plugins)
