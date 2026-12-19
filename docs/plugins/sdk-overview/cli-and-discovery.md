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

`api.registerGatewayDiscoveryService(...)` lets a plugin advertise the active
Gateway on a local discovery transport such as mDNS/Bonjour. OpenClaw calls the
service during Gateway startup when local discovery is enabled, passes the
current Gateway ports and non-secret TXT hint data, and calls the returned
`stop` handler during Gateway shutdown.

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

Gateway discovery plugins must not treat advertised TXT values as secrets or
authentication. Discovery is a routing hint; Gateway auth and TLS pinning still
own trust.

## CLI registration metadata

The executable CLI owns uncached plugin registries acquired for help and command
metadata, along with provider callbacks borrowed through
`openclaw/plugin-sdk/provider-catalog-runtime` during registration, actions, or
cleanup. It releases those resources after the invocation's actual work
settles, even when a cleanup warning has already reported a timeout. Forced
process exit can still interrupt asynchronous disposal. Caller-owned programs
and Gateway startup do not become executable CLI owners merely by calling a CLI
helper; see [retained SDK contracts](/plugins/sdk-migration/compatibility-policy#retained-helper-contracts).

`api.registerCli(registrar, opts?)` accepts two kinds of command metadata:

- `commands`: explicit command names owned by the registrar
- `descriptors`: parse-time command descriptors used for CLI help,
  routing, and lazy plugin CLI registration
- `parentPath`: optional parent command path for nested command groups, such as
  `["nodes"]`

For paired-node features, prefer
`api.registerNodeCliFeature(registrar, opts?)`. It is a small wrapper around
`api.registerCli(..., { parentPath: ["nodes"] })` and makes commands such as
`openclaw nodes canvas` explicit plugin-owned node features.

Reuse the core node CLI owners when a plugin-owned node command needs the same
Gateway flags, invoke envelope, terminal presentation, and authorization hints:

```typescript
import {
  buildNodeInvokeParams,
  getNodesTheme,
  nodesCallOpts,
  runNodesCommand,
} from "openclaw/plugin-sdk/node-cli-runtime";
```

If you want a plugin command to stay lazy-loaded in the normal root CLI path,
provide `descriptors` that cover every top-level command root exposed by that
registrar.

Declare those roots in the plugin manifest's `cliCommands` as well. Command
discovery treats that manifest list as complete, so an unclaimed root does not
load unrelated plugins that declared their CLI roots. Plugins that omit
`cliCommands` retain runtime discovery for the legacy `commands`-only path.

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

A root descriptor can also declare `machineOutput({ argv, stdoutIsTTY })` when
the command reserves stdout for JSON, JSONL, or another machine-readable format
without relying exclusively on a literal `--json` flag. OpenClaw evaluates this
resolver before plugin activation so startup diagnostics can be routed to
stderr. The resolver must be synchronous, pure, and dependency-light: inspect
only the supplied raw argv and stdout TTY state. Reuse the same resolver in
lightweight CLI metadata and full registration so discovery and execution do
not disagree. Use `getRootOptionAwareCommandPath` from
`openclaw/plugin-sdk/cli-argv` when the resolver needs command-path tokens; it
accepts supported root options before or after the command root. `machineOutput`
is root metadata; nested descriptors cannot use it because their owning root
must already be active before they are visible.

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

Use `commands` by itself only when you do not need lazy root CLI registration.
That eager compatibility path remains supported, but it does not install
descriptor-backed placeholders for parse-time lazy loading.

The registrar receives native Commander objects. Callbacks registered inside
the registrar retain the plugin instance for later actions, hooks, parsing,
help, and events. A preconfigured command tree added with `program.addCommand`
also transfers its callbacks to the adding instance. Commands already attached
to the host before registration remain caller-owned; command identity and
function-valued argument or option data do not change. Reload or disablement
rejects new callback invocations while admitted asynchronous actions finish.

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
  models to this CLI runtime. There is no inferred default. A missing or blank
  value emits a warning during runtime or setup-only registration naming the
  plugin, backend, and missing field; direct CLI references remain available,
  but no provider-to-runtime binding is created.
- The backend `config` is the authoritative command adapter: argv, environment,
  parser, session, image, and reliability behavior live in plugin code.
- Users select the backend through model refs or model-scoped `agentRuntime.id`;
  `openclaw.json` does not rewrite the adapter.
- Use `normalizeConfig` when registered static fields need a runtime-aware
  normalization pass.
- Use `resolveExecutionArgs` for request-scoped argv rewrites that belong to
  the CLI dialect, such as mapping OpenClaw thinking levels to a native effort
  flag. The hook receives `ctx.executionMode`; use `"side-question"` to add
  backend-native isolation flags for ephemeral `/btw` calls. If those flags
  reliably disable native tools for an otherwise always-on CLI, declare
  `sideQuestionToolMode: "disabled"` too.
- Use `prepareExecution` for backend-owned launch environment or temporary
  auth/config bridges. Its `ctx.contextTokenBudget` is the effective token
  limit selected for the run, so native-compaction backends can align their
  own threshold without provider-specific core branches. Its optional
  `ctx.thinkingLevel` is the effective `off`, `minimal`, `low`, `medium`,
  `high`, `xhigh`, `adaptive`, or `max` selection for backends that apply the
  level through launch environment or staged configuration. It also receives
  the core-prepared `ctx.env` when backend staging must extend bundled MCP settings.
- Use `validateExecution` to check the resolved executable before a local run.
  It receives the exact command, leading and configured arguments, working directory, environment,
  and abort signal. Throw an actionable error when the installed runtime cannot
  enforce the backend's contract.
- Use `encodeInput` when the CLI accepts structured input. OpenClaw supplies the
  prepared text and authorized image bytes; the backend returns stdin, input-format
  arguments, and an optional matching output format, or leaves the configured
  transport unchanged by returning `undefined`. Plugin-owned execution receives the same images through
  `CliBackendExecuteContext.images`.
- Backends that can disable all native tools for a specific run may declare
  `nativeToolMode: "selectable"`. Restricted calls pass an exact
  `ctx.toolAvailability.native` list plus standard
  `ctx.toolAvailability.openClaw` names. Declare
  `toolAvailabilityEnforcement: "execution-args"` and enforce the contract in
  final fresh/resume argv, or declare `"prepare-execution"`, enforce it in
  staged policy, and return `toolAvailabilityEnforced: true`. OpenClaw disables
  native tools for runtime caps such as cron `toolsAllow` and blocks execution when
  the declared enforcement path is incomplete.

- Optional `parseNativeWebSearchResults(records)` synchronously decodes bounded
  native records into a readonly array of candidate sources `{ url, title? }`.
  It is pure: no execution, configuration, model, account, permission inputs, or
  callbacks. Correlate successful native search receipts; reject failed,
  malformed, or missing receipts instead of promoting assistant prose to sources.
  A successful empty search returns an empty array.
  The host owns admission, record bounds, cancellation, and fully awaited cleanup
  before decoding. Decoder calls retain the selected plugin's normal lifetime checks.
  This hook does not register a selectable Search provider or change ordinary
  JSONL parsing or tool-free completions. Anthropic uses it for internal CLI search.

For an end-to-end authoring guide, see
[CLI backend plugins](/plugins/cli-backend-plugins).
