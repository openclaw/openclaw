---
summary: "Gateway discovery services, CLI registrars and descriptors, and CLI backend registration"
title: "Plugin SDK CLI and discovery registration"
sidebarTitle: "CLI and discovery"
read_when:
  - You are adding a plugin-owned CLI command or node feature
  - You are registering a local Gateway discovery advertiser
  - You own the default config for a local AI CLI backend
---

Registrars for local Gateway discovery, plugin-owned CLI commands, and local AI
CLI backends. Part of the [Plugin SDK overview](/plugins/sdk-overview).

## Gateway discovery registration

`api.registerGatewayDiscoveryService(...)` lets a plugin advertise the Gateway on
a local discovery transport such as mDNS/Bonjour. When local discovery is enabled,
OpenClaw calls the service at Gateway startup and calls the returned `stop`
handler at shutdown.

```typescript
api.registerGatewayDiscoveryService({
  id: "my-discovery",
  async advertise(ctx) {
    // startMyAdvertiser is your plugin's own mDNS/Bonjour helper, not an SDK export.
    const handle = await startMyAdvertiser({
      gatewayPort: ctx.gatewayPort,
      tls: ctx.gatewayTlsEnabled,
      displayName: ctx.machineDisplayName,
    });
    return { stop: () => handle.stop() };
  },
});
```

Advertised TXT values are neither secret nor authentication. Discovery only helps
a client find the Gateway; Gateway auth and TLS pinning still apply.

## CLI registration metadata

`api.registerCli(registrar, opts?)` accepts these options:

| Option        | Use                                                                                        |
| ------------- | ------------------------------------------------------------------------------------------ |
| `descriptors` | Command descriptors for help, routing, and lazy loading. Cover every root command you add. |
| `commands`    | Explicit command names. Alone, it loads the plugin eagerly.                                |
| `parentPath`  | Parent command path for nested commands, such as `["nodes"]`.                              |

Also declare your root commands in the manifest's `cliCommands`. OpenClaw treats
that list as complete, so an unknown command does not load your plugin. Without
`cliCommands`, OpenClaw must load your plugin to find its commands.

For paired-node features, use `api.registerNodeCliFeature(registrar, opts?)`. It
wraps `api.registerCli(..., { parentPath: ["nodes"] })` for commands such as
`openclaw nodes canvas`. These helpers give your node command the standard Gateway
flags, invoke envelope, output, and authorization hints:

```typescript
import {
  buildNodeInvokeParams,
  getNodesTheme,
  nodesCallOpts,
  runNodesCommand,
} from "openclaw/plugin-sdk/node-cli-runtime";
```

A root command that loads lazily:

```typescript
api.registerCli(
  async ({ program }) => {
    const { registerMatrixCli } = await import("./src/cli.js");
    registerMatrixCli({ program });
  },
  {
    descriptors: [
      {
        name: "matrix",
        description: "Manage Matrix accounts, verification, devices, and profile state",
        hasSubcommands: true,
      },
    ],
  },
);
```

A root descriptor can declare `machineOutput({ argv, stdoutIsTTY })` when the
command writes JSON, JSONL, or another machine-readable format without relying only
on `--json`. OpenClaw then sends startup diagnostics to stderr. The resolver must
be synchronous and pure. Use the same one in CLI metadata and full registration.
To read command tokens, use `getRootOptionAwareCommandPath` from
`openclaw/plugin-sdk/cli-argv`. Nested descriptors cannot use `machineOutput`.

Nested commands receive the resolved parent command as `program`:

```typescript
api.registerCli(
  async ({ program }) => {
    const { registerNodesCanvasCommands } = await import("./src/cli.js");
    registerNodesCanvasCommands(program);
  },
  {
    parentPath: ["nodes"],
    descriptors: [
      {
        name: "canvas",
        description: "Present hosted widgets on a paired Mac",
        hasSubcommands: true,
      },
    ],
  },
);
```

The registrar receives native Commander objects. After a reload or when the plugin
is disabled, new calls to your callbacks are rejected and running actions finish.

OpenClaw reports errors that escape plugin command actions and command hooks:
the message goes to stderr, or into the standard JSON failure envelope on stdout
in `--json` or `machineOutput` mode, and the command exits with code 1. `--debug`
adds the stack. Throw an `Error` with a user-facing message; catch it locally only
when the command owns a different exit code or failure output. Option and argument
parsers should reject values with Commander's `InvalidArgumentError` or an error
with `code: "commander.invalidArgument"` so Commander names the rejected option.

## CLI backend registration

`api.registerCliBackend(...)` lets a plugin own the default config for a local
AI CLI backend such as `claude-cli` or `my-cli`.

- The backend `id` becomes the provider prefix in model refs like `my-cli/gpt-5`.
- Set `modelProvider` to the canonical model provider id to bind that provider's
  models to this CLI. Without it, registration warns, no binding is created, and
  only direct CLI references work.
- The backend `config` defines the command adapter: argv, environment, parser,
  session, image, and reliability behavior. `openclaw.json` does not rewrite it.
- Users select the backend through model refs or model-scoped `agentRuntime.id`.

| Hook                   | Use                                                                                                                                                                                                                                                                                                         |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `normalizeConfig`      | Adjust registered static fields for the runtime.                                                                                                                                                                                                                                                            |
| `resolveExecutionArgs` | Rewrite argv per request, such as mapping thinking levels to a native effort flag. For `ctx.executionMode === "side-question"` (`/btw`), add isolation flags. If those flags reliably disable native tools, declare `sideQuestionToolMode: "disabled"`.                                                     |
| `prepareExecution`     | Set up the launch environment or temporary auth and config. `ctx.contextTokenBudget` is the token limit for the run. `ctx.thinkingLevel` is `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `adaptive`, or `max`. `ctx.env` carries the prepared environment when you must extend bundled MCP settings. |
| `validateExecution`    | Check the resolved executable before a local run. It receives the command, arguments, working directory, environment, and abort signal. Throw an actionable error when the installed runtime is not suitable.                                                                                               |
| `encodeInput`          | For CLIs with structured input. It receives the prepared text and image bytes, and returns stdin, input-format arguments, and an optional output format. Return `undefined` to keep the configured transport. Plugin-owned execution gets the images through `CliBackendExecuteContext.images`.             |

If the CLI can disable all native tools for a run, declare
`nativeToolMode: "selectable"`. Restricted runs then pass exact
`ctx.toolAvailability.native` and `ctx.toolAvailability.openClaw` lists. Set
`toolAvailabilityEnforcement` to say how you enforce them:

- `"execution-args"`: in the final argv, for fresh and resumed runs.
- `"prepare-execution"`: in `prepareExecution`, which must return
  `toolAvailabilityEnforced: true`.

For limits such as cron `toolsAllow`, OpenClaw disables native tools. It blocks the
run when enforcement is incomplete.

For an end-to-end authoring guide, see
[CLI backend plugins](/plugins/cli-backend-plugins).
