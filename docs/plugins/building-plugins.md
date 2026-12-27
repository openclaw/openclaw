---
summary: "Create your first OpenClaw plugin in minutes"
title: "Building plugins"
sidebarTitle: "Getting Started"
doc-schema-version: 1
read_when:
  - You want to create a new OpenClaw plugin
  - You need a quick-start for plugin development
  - You are choosing between channel, provider, CLI backend, tool, or hook docs
---

Plugins extend OpenClaw without changing core. A plugin can add a messaging
channel, model provider, local CLI backend, agent tool, hook, media provider,
or another plugin-owned capability.

You do not need to add an external plugin to the OpenClaw repository. Publish
the package to [ClawHub](/clawhub) and users install it with:

```bash
openclaw plugins install <package-name>
```

Package specs install from ClawHub by default. Use `npm:<package>` to install
from npm, or `clawhub:<package>` to select ClawHub explicitly.

## Requirements

- All plugin APIs are [experimental](/plugins/sdk-overview#api-stability).
  Pin your OpenClaw host version and test each version you declare compatible.
- [Node 24.16.0+ on 24.x or Node 26.1.0+](/install/node) with a WAL-reset-safe
  linked SQLite library. Node 26 is recommended. For security, Node 24.24.0+
  on 24.x or Node 26.15.1+ is strongly recommended.
- `npm` or `pnpm`.
- TypeScript ESM modules.
- For in-repo bundled plugin work, clone the repository and run `pnpm install`.
  Source-checkout plugin development is pnpm-only because OpenClaw discovers
  bundled plugins from `extensions/*` workspace packages.

## Choose the plugin shape

<CardGroup cols={2}>
  <Card title="Channel plugin" icon="messages-square" href="/plugins/sdk-channel-plugins">
    Connect OpenClaw to a messaging platform.
  </Card>
  <Card title="Provider plugin" icon="cpu" href="/plugins/sdk-provider-plugins">
    Add a model, media, search, fetch, speech, or realtime provider.
  </Card>
  <Card title="CLI backend plugin" icon="terminal" href="/plugins/cli-backend-plugins">
    Run a local AI CLI through OpenClaw model fallback.
  </Card>
  <Card title="Tool plugin" icon="wrench" href="/plugins/tool-plugins">
    Register agent tools.
  </Card>
  <Card title="Feature plugin" icon="panels-top-left" href="/plugins/feature-plugins">
    Build typed operations, native pages, and Control UI replacements.
  </Card>
</CardGroup>

## Quickstart

Build a minimal plugin that registers one required agent tool.

<Steps>
  <Step title="Create package metadata">
    <CodeGroup>

```json package.json
{
  "name": "@myorg/openclaw-my-plugin",
  "version": "1.0.0",
  "type": "module",
  "dependencies": {
    "typebox": "1.4.3"
  },
  "peerDependencies": {
    "openclaw": ">=2026.3.24-beta.2"
  },
  "openclaw": {
    "extensions": ["./index.ts"],
    "compat": {
      "pluginApi": ">=2026.3.24-beta.2",
      "minGatewayVersion": "2026.3.24-beta.2"
    },
    "build": {
      "openclawVersion": "2026.3.24-beta.2",
      "pluginSdkVersion": "2026.3.24-beta.2"
    }
  }
}
```

```json openclaw.plugin.json
{
  "id": "my-plugin",
  "name": "My Plugin",
  "description": "Adds a custom tool to OpenClaw",
  "categories": ["other"],
  "contracts": {
    "tools": ["my_tool"]
  },
  "activation": {
    "onStartup": true
  },
  "configSchema": {
    "type": "object",
    "additionalProperties": false
  }
}
```

    </CodeGroup>

    Published external plugins should point runtime entries at built JavaScript
    files. See [SDK entry points](/plugins/sdk-entrypoints) for the full entry
    point contract.

    Choose one [catalog category](/plugins/manifest#catalog-categories) for the
    plugin's main user purpose. This generic example uses `other`.

    Every plugin needs a manifest, even with no config. List every runtime tool in
    `contracts.tools`. Set `activation.onStartup` intentionally; this example loads
    on Gateway startup.

    Installed plugins must also declare host-trusted surfaces:
    `api.registerAgentToolResultMiddleware(...)` needs each target runtime listed in
    `contracts.agentToolResultMiddleware`, and `api.registerTrustedToolPolicy(...)`
    needs each policy id in `contracts.trustedToolPolicies`.

    For every manifest field, see [Plugin manifest](/plugins/manifest).

  </Step>

  <Step title="Register the tool">
    ```typescript index.ts
    import { Type } from "typebox";
    import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";

    export default definePluginEntry({
      id: "my-plugin",
      name: "My Plugin",
      description: "Adds a custom tool to OpenClaw",
      register(api) {
        api.registerTool({
          name: "my_tool",
          description: "Echo one input value",
          parameters: Type.Object({ input: Type.String() }),
          outputSchema: Type.Object(
            { input: Type.String() },
            { additionalProperties: false },
          ),
          async execute(_id, params) {
            const details = { input: params.input };
            return {
              content: [{ type: "text", text: `Got: ${params.input}` }],
              details,
            };
          },
        });
      },
    });
    ```

    Use `definePluginEntry` for non-channel plugins. Channel plugins use
    `defineChannelPluginEntry` from `openclaw/plugin-sdk/core` instead.

  </Step>

  <Step title="Test the runtime">
    For an installed or external plugin, inspect the loaded runtime:

    ```bash
    openclaw plugins inspect my-plugin --runtime --json
    ```

    If the plugin registers a CLI command, run that command too and confirm
    output, for example `openclaw demo-plugin ping`.

    For a bundled plugin in this repository, run the closest targeted test:

    ```bash
    pnpm test extensions/my-plugin/
    pnpm check
    ```

  </Step>

  <Step title="Test the package install">
    Before publishing, test the same install shape users will get. Add a build step,
    point runtime entries such as `openclaw.extensions` at built JavaScript like
    `./dist/index.js`, and make sure `npm pack` includes that `dist/` output.
    TypeScript source entries are only for source checkouts and local development.

    Then pack the plugin and install the tarball with `npm-pack:`:

    ```bash
    npm pack --pack-destination /tmp
    openclaw plugins install npm-pack:/tmp/<plugin-package>.tgz --force
    openclaw plugins inspect my-plugin --runtime --json
    ```

    This catches missing runtime dependencies that source checkout testing can hide.
    Put runtime imports in `dependencies` or `optionalDependencies`; `devDependencies`
    are not installed.

    A tarball or path install does not prove official trust. If your plugin relies on
    trusted official status, also test a catalog-backed official install. See
    [Plugin dependency resolution](/plugins/dependency-resolution).

  </Step>

  <Step title="Publish">
    Publishing uses the separate `clawhub` CLI. Install and sign in first, then
    validate the package before publishing:

    ```bash
    npm i -g clawhub
    clawhub login
    clawhub package publish your-org/your-plugin --dry-run
    clawhub package publish your-org/your-plugin
    ```

  </Step>

  <Step title="Install">
    Install the published package through ClawHub:

    ```bash
    openclaw plugins install your-org/your-plugin
    ```

  </Step>
</Steps>

## Add plugin artwork

Ship `assets/icon.png` for plugin identity in catalogs, settings, and install
cards. Use a separate monochrome `assets/activity.svg` for compact tool calls
in chat. Check the activity shape at 16 px in both light and dark themes; avoid
a filled square behind the mark.

One activity icon covers the plugin. Add `assets/activity/<tool-name>.svg` only
for tools that need a distinct shape, using their exact `tools.effective` IDs.
Include the assets in your published package and verify their presence with
`npm pack --dry-run`. See the [activity icon contract](/plugins/manifest/surfaces#inline-activity-icons)
for supported SVG geometry, size bounds, and fallback behavior.

<a id="registering-agent-tools"></a>

## Registering tools

Required tools are available whenever the plugin is enabled. Optional tools need
explicit user opt-in before OpenClaw loads the plugin runtime.

Every tool must also be declared in the plugin manifest:

```json
{
  "contracts": {
    "tools": ["workflow_tool"]
  },
  "toolMetadata": {
    "workflow_tool": {
      "optional": true
    }
  }
}
```

Register an optional tool with a factory:

```typescript
register(api) {
  api.registerTool(
    (toolContext) => ({
      name: "workflow_tool",
      description: "Run a workflow",
      parameters: Type.Object({ pipeline: Type.String() }),
      outputSchema: Type.Object(
        { pipeline: Type.String() },
        { additionalProperties: false },
      ),
      async execute(_id, params) {
        await toolContext.delivery?.send({
          text: `Workflow started: ${params.pipeline}`,
        });
        return {
          content: [{ type: "text", text: params.pipeline }],
          details: { pipeline: params.pipeline },
        };
      },
    }),
    { name: "workflow_tool", optional: true },
  );
}
```

`outputSchema` is optional. It describes the structured `details` value used by
[Code Mode](/tools/code-mode) and [Tool Search](/tools/tool-search). Omit it for
tools without a stable JSON result. See
[Tool plugins](/plugins/tool-plugins#output-contracts) for the full contract.

Users opt in with `tools.allow`:

```json5
{
  tools: { allow: ["workflow_tool"] }, // or ["my-plugin"] for every tool from one plugin
}
```

Use optional tools for side effects, unusual binaries, or capabilities that should not
be exposed by default. Keep `toolMetadata.<tool>.optional: true` aligned with
`api.registerTool(..., { optional: true })`. To ask for approval after the model selects
a tool and before it runs, use
[plugin permission requests](/plugins/plugin-permission-requests).

`toolMetadata.<tool>.profiles` adds a tool to built-in profile allowlists, for example
`"profiles": ["coding", "messaging"]`. Operator allowlists and deny rules still apply.

A tool is skipped and reported in plugin diagnostics when its name conflicts with a core
tool, or when it lacks a non-empty `name`, an `execute` function, or a `parameters`
object.

### Tool factory context

A tool factory receives a trusted context object. All fields can be missing, so check
before use.

| Field                                                                    | Purpose                                                                                                                                                                                                                  |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `deliveryContext`, `nativeChannelId`, `requesterSenderId`                | Where the turn came from and who sent it.                                                                                                                                                                                |
| `delivery?.send({ text, mediaUrl })`                                     | Send to the current conversation. Unavailable outside an active channel turn or when the channel uses Gateway-owned delivery. Expires when the turn ends. Local media follows the calling tool's room and sender policy. |
| `resolveUserMessageExcerpt?.(excerpt)`                                   | Return the original wording of a quote from the current speaker's messages in this turn, or `undefined`. Whitespace and punctuation can differ, except between digits: `$1200` does not match `$1,200`.                  |
| `activeModel`                                                            | `provider`, `modelId`, and `modelRef` of the active model. Informational only, not a security boundary.                                                                                                                  |
| `hasAuthForProvider(providerId)`, `resolveApiKeyForProvider(providerId)` | Check or resolve the agent's provider credentials. Pass `{ credentialType: "oauth" }` (or `"api_key"`, `"token"`) to use only stored profiles of that type, with no fallback to environment variables or other types.    |
| `assertCompleteResult?.(text)`                                           | Throw when the output would exceed the active model's direct output budget.                                                                                                                                              |

Register a version 2 factory with `{ contextVersion: 2, create: (ctx) => tool }` to also
receive:

| Field            | Purpose                                                                                                                                                                                                             |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sandbox`        | `run({ argv })` executes a literal argument vector in the turn's sandbox. `workspaceDir` is a sandbox path, not a host path. `installedSkillRoots` lists the exposed skill directories.                             |
| `modelExecution` | `run(selection, action)` checks the selection against the caller's model policy, then passes the effective model, agent, and abort signal to `action`. `cliEntryPath` is the running host installation's CLI entry. |

A sandbox with protected native installations can also provide `runInstalledSkillExchange`.
Read the selected path from `installedSkillRoots` in the factory, then pass its skill name,
a relative executable path, argument vector, and per-frame byte limits. The callback reads
and writes UTF-8 records terminated by LF and calls `finish()` to check process completion.
The helper waits for a reply before sending its next request. The host can retain one unread record and rejects additional unsolicited records.
An optional `verify` command runs the same executable first and requires exact stdout and a zero exit.
If the sandbox cannot confirm that every process exited, the exchange fails, retains the remaining command directories and records the cleanup failure in the sandbox log.
The callback methods expire when it ends. Caller cancellation terminates the process.
MXC supplies this capability during execution of an admitted version 2 tool registered with `workspaceAccess: "execute"`.

A sensitive local tool should still require explicit plugin or operator opt-in, and refuse to
run when `activeModel` is missing or unsuitable.

`sandbox` and `modelExecution` grant no new permissions and stop working after the run or
plugin closes. See the bundled [Auto Review tool](/tools/autoreview) for an example.

### Workspace access

Set `workspaceAccess` in the registration options to say when a tool needs the session
workspace. `defineToolPlugin` accepts the same option on each tool definition.

| Value             | Use when                                                                                                                |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `true` or omitted | The factory reads working files. OpenClaw prepares the workspace before it calls the factory or starts the model.       |
| `"execute"`       | Only execution reads working files, so the model can start during checkout. This is the default for plain tool objects. |
| `false`           | Neither the factory nor execution uses the workspace.                                                                   |

### Prompt guidance

To tell the model when and how to use a tool, set `promptGuidance` in the registration
options and name the tools with `name` or `names`. OpenClaw adds the text to the system
prompt only while one of those tools is callable. Prefer this to a `before_prompt_build`
hook, which adds its text even when the tool is denied.

```typescript
api.registerTool(createWorkflowTool, {
  name: "workflow_tool",
  promptGuidance: "## Workflows\nUse `workflow_tool` for multi-step pipelines.",
});
```

## Import conventions

Import from focused SDK subpaths:

```typescript
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { createPluginRuntimeStore } from "openclaw/plugin-sdk/runtime-store";
```

Within your plugin package, use local barrel files such as `api.ts` and
`runtime-api.ts` for internal imports. Do not import your own plugin through an
SDK path. Provider-specific helpers should stay in the provider package unless
the interface is truly generic.

Custom Gateway RPC methods are an advanced entry point. Keep them on a
plugin-specific prefix; core admin namespaces such as `config.*`,
`exec.approvals.*`, `operator.admin.*`, `wizard.*`, and `update.*` stay reserved
and resolve to `operator.admin`. The
`openclaw/plugin-sdk/gateway-method-runtime` bridge is reserved for authenticated
plugin HTTP routes and registered RPC handlers that declare
`contracts.gatewayMethodDispatch: ["authenticated-request"]`. It keeps the caller's
identity and still checks the target method's required scopes.

For the full import map, see [Plugin SDK overview](/plugins/sdk-overview).

Deprecated SDK fields carry TypeScript `@deprecated` annotations, which editors show as
migration warnings. To enforce them at build time, enable a type-aware rule such as
[`@typescript-eslint/no-deprecated`](https://typescript-eslint.io/rules/no-deprecated/).
Oxlint cannot enforce them.

## Pre-submission checklist

<Check>**package.json** has correct `openclaw` metadata</Check>
<Check>**openclaw.plugin.json** manifest is present and valid</Check>
<Check>Manifest declares `reload.turnHandover` if the plugin keeps no per-turn in-memory state ([Reload-safe plugins](/plugins/sdk-runtime#reload-safe-plugins))</Check>
<Check>Entry point uses `defineChannelPluginEntry` or `definePluginEntry`</Check>
<Check>All imports use focused `plugin-sdk/<subpath>` paths</Check>
<Check>Internal imports use local modules, not SDK self-imports</Check>
<Check>Tests pass (`pnpm test extensions/my-plugin/`)</Check>
<Check>`pnpm check` passes (in-repo plugins)</Check>

## Test against beta releases

1. Watch [openclaw/openclaw](https://github.com/openclaw/openclaw/releases) releases (`Watch` > `Releases`). Beta tags look like `v2026.3.N-beta.1`. You can also follow [@openclaw](https://x.com/openclaw) on X for release announcements.
2. Test your plugin against the beta tag as soon as it appears. The window before stable is typically only a few hours.
3. Post in your plugin's thread in the `plugin-forum` Discord channel ([OpenClaw Discord](https://openclaw.ai/discord?from=docs-plugins-building-plugins)) after testing, with either `all good` or what broke. Create a thread if you do not have one yet.
4. If something breaks, open or update an issue titled `Beta blocker: <plugin-name> - <summary>` and apply the `beta-blocker` label. Link the issue in your thread.
5. Open a PR to `main` titled `fix(<plugin-id>): beta blocker - <summary>` and link the issue in both the PR and your Discord thread. Contributors cannot label PRs, so the title is the PR-side signal for maintainers and automation. Blockers with a PR get merged; blockers without one might ship anyway.
6. Silence means green. Missing the window usually means your fix lands in the next cycle.

## Next steps

<CardGroup cols={2}>
  <Card title="SDK Overview" icon="book-open" href="/plugins/sdk-overview">
    Import map and registration API reference
  </Card>
  <Card title="Runtime Helpers" icon="settings" href="/plugins/sdk-runtime">
    TTS, search, subagent via api.runtime
  </Card>
  <Card title="Testing" icon="test-tubes" href="/plugins/sdk-testing">
    Test utilities and patterns
  </Card>
  <Card title="Plugin Manifest" icon="file-json" href="/plugins/manifest">
    Full manifest schema reference
  </Card>
</CardGroup>

## Related

- [Plugin hooks](/plugins/hooks)
- [Plugin architecture](/plugins/architecture)
- [Plugin architecture internals](/plugins/architecture-internals)
- [Plugin SDK subpaths](/plugins/sdk-subpaths)
- [Manage plugins](/plugins/manage-plugins)
