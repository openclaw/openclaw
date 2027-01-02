---
summary: "Runtime config reads and writes, plus the shared process, error, and model-picker utilities"
read_when:
  - You are reading or writing OpenClaw config from plugin code
  - You need a shared process, error, or timing utility instead of a host import
  - You are wiring model-picker persistence or bot-loop protection
title: "Plugin runtime config and utilities"
sidebarTitle: "Config and utilities"
---

How plugin code reads the runtime config snapshot, persists config writes, and reuses the shared runtime utilities. Part of the [Plugin runtime helpers](/plugins/sdk-runtime) reference; see also the [`api.runtime.config` namespace](/plugins/sdk-runtime/state-and-system#api-runtime-config).

## Config loading and writes

Prefer config that was already passed into the call path, for example `api.config` during registration or a `cfg` argument on callbacks. Read plugin entry values from `api.pluginConfig`.

| Where                                   | Read config with                                                                                                                |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Long-lived handler with no config       | `api.runtime.config.current()` (readonly), or `current({ clone: true })` for a mutable copy that keeps resolved-secret metadata |
| Tool factory                            | `ctx.runtimeConfig`; use `ctx.getRuntimeConfig()` inside `execute` when config can change later                                 |
| Request handler or process boundary     | `context.getRuntimeConfig()` or `getRuntimeConfig()`                                                                            |
| Long-lived channel monitor              | `createRuntimeConfigReader(cfg)` from `openclaw/plugin-sdk/runtime-config-snapshot`, created once; read once per turn           |
| Helper that may receive a file snapshot | `selectApplicableRuntimeConfig()` before reading credentials                                                                    |

Do not call `loadConfig()` from long-lived runtime code: file snapshots keep
SecretRef markers, while your code needs resolved values.

Persist changes with `api.runtime.config.mutateConfigFile(...)` or `api.runtime.config.replaceConfigFile(...)`. Each write must choose an `afterWrite` policy:

- `afterWrite: { mode: "auto" }` lets the gateway reload planner decide.
- `afterWrite: { mode: "restart", reason: "..." }` forces a clean restart when hot reload is unsafe.
- `afterWrite: { mode: "none", reason: "..." }` suppresses automatic reload/restart only when the caller owns the follow-up.

The helpers return `afterWrite` and a typed `followUp` summary. The Gateway decides when the restart happens. Owner-authorized commands pass their captured `ctx.assertOwnerCurrent` as `writeOptions.assertCurrent`, not an earlier `senderIsOwner` boolean.

For direct SDK imports, use `config-contracts` for types, `runtime-config-snapshot` for the current snapshot, and `config-mutation` for writes. `openclaw/plugin-sdk/config-runtime` is not available. With `config-mutation`, pass an edited source snapshot as `sourceConfig` to `replaceConfigFile` with its `snapshot`, `baseHash`, `writeOptions`, and `afterWrite`; runtime-derived replacements use `nextConfig`. `updateConfig` keeps environment references when writing.

Use `createPluginConfigParser(pluginId, parse)` from `openclaw/plugin-sdk/plugin-config-runtime`
to cache a plugin-config parser that runs repeatedly. The parser must return a
new JSON value without mutating its input. Errors are not cached.

`createChannelInboundDebouncer` reads `debounceMs` and default queue timing once
at startup. For live timing, pass `resolveDebounceMs(entry)` and read from the
config reader.

A channel's `reload.noopPrefixes` stops only that channel from refreshing when
those keys change. Declare a prefix only when every long-lived consumer reads it
live or ignores it. A narrower `reload.configPrefixes` entry can keep restart
behavior under a broader no-op prefix.

## Reusable runtime utilities

### Runtime execution profile

`getRuntimeExecutionProfile()` from `openclaw/plugin-sdk/runtime-env` returns
`dynamic-execution` for Node/Bun installations and JIT/bytecode standalone hosts,
or `embedded-aot` for an AOT standalone. AOT hosts still run fetched plugins,
Node Code Mode, and QA expressions, but interpreted, so do not reject code only
because the profile is AOT.

`noteRuntimeDynamicExecution("plugins")` (or `"code-mode"` / `"qa"`) emits a
one-time performance notice; plugin loading already reports this. When running
generated code fails, rethrow through
`annotateRuntimeExecutionError(error, "Your feature name")` to add guidance. See
[Runtime execution profiles](https://github.com/openclaw/openclaw/blob/main/contributing/concepts/runtime-profiles.md).

### Process and network utilities

**Async work** (`openclaw/plugin-sdk/concurrency-runtime`)

- `getAsyncWorkSignal()` returns the active host work's cancellation signal, or `undefined` outside one. Pass it to cancellable reads and check it before publishing results.
- `runInDetachedAsyncContext` starts work outside the caller's async context, for a long-lived listener that must outlive the call that started it. It grants no authority.

**Proxies.** For libraries that accept a Node HTTP agent, use `createNodeProxyAgent` from
`openclaw/plugin-sdk/fetch-runtime`. With `mode: "env"`, supply `targetUrl` for a
fixed destination, or omit it when the library selects destinations itself; that
form evaluates `NO_PROXY` for every request, including redirects. Call
`agent?.destroy()` when the connection closes. Undici dispatchers go in fetch's
`dispatcher` option, not Node's `agent`.

**Exec policy.** Import `execPolicy` from `openclaw/plugin-sdk/agent-harness-runtime`:

- `execPolicy.resolveExecModePolicy({ mode, security, ask })` returns the mode, security, ask, and auto-review settings.
- `execPolicy.minSecurity(a, b)` returns the more restrictive security value, and `execPolicy.maxAsk(a, b)` the stronger approval requirement.

These replace the same-named exports from `infra-runtime`, plus
`resolveExecModeFromPolicy` and `resolveExecPolicyForMode`.

**Processes** (`openclaw/plugin-sdk/process-runtime`)

| Helper                              | Use                                                                                                                                                                                                                                                                                                                                                        |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `runCommandWithTimeout`             | Native command checks. Pass `timeoutMs`, the caller's `signal`, and `killProcessTree: true`.                                                                                                                                                                                                                                                               |
| `runUtf8CommandWithTimeout`         | Same, for commands whose output is always UTF-8.                                                                                                                                                                                                                                                                                                           |
| `withCommandProcessScope(...)`      | Await it around execution when a command holds a session reservation or temporary output. It waits for late startup and process cleanup; uncertain cleanup is an error.                                                                                                                                                                                    |
| `spawnOomScoreAdjusted`             | Long-lived plugin children. On Linux it sets `oom_score_adj` to `1000` so memory pressure kills the child before the Gateway. `OPENCLAW_CHILD_OOM_SCORE_ADJ=0` disables this. `shell` launches are not adjusted. With the lower-level `prepareOomScoreAdjustedSpawn` and a custom `argv0`, call its optional `afterSpawn(child.pid)` right after spawning. |
| `reapOrphanedProcesses`             | Clean up plugin-owned macOS process trees whose host died. Supply the exact executable, an argument predicate, and `cwd` when relative arguments depend on it. Call it while preparing a managed service, not for externally managed endpoints. No-op on other platforms.                                                                                  |
| `resolveNodeRuntimeExecutableAsync` | Find a supported Node binary for a subprocess that requires Node.js. Returns `undefined` when none is available; report the missing requirement. Synchronous `resolveNodeRuntimeExecutable` is for CLI tooling only.                                                                                                                                       |
| `spawnTerminalPty`                  | Interactive process adapters. Pass a signal and an authority check in the second argument. The caller handles output and termination and waits for exit. Bun releases without `Bun.Terminal.pause()` and `resume()` need an installed Node runtime; see [Bun](/install/bun#known-limitations).                                                             |
| `splitCommandArgs(raw)`             | Split quoted arguments with no shell expansion. Unclosed quotes return `null` unless you pass `{ allowUnclosedQuotes: true }`. Empty quoted arguments are omitted.                                                                                                                                                                                         |
| `signalProcessTree`                 | Signal a process tree. `onComplete` does not prove that every process exited. Use `detached: true` only for a process group you created, and start Windows tree termination while the root is still alive.                                                                                                                                                 |
| `SUPERVISOR_HINT_ENV_VARS`          | Remove these from the environment of an isolated Gateway child your plugin owns, after applying overrides. Otherwise the parent's supervisor claims the child's restarts.                                                                                                                                                                                  |

Sandbox command adapters use the per-stream output limit
`SANDBOX_COMMAND_MAX_BUFFER_BYTES` from `openclaw/plugin-sdk/sandbox`.

**Worker and child entries** (same subpath). Keep each worker in its own entry
module; do not pass source with `eval: true`.

| Case                                  | Resolver                                                                                                                                                                         |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Bundled plugin worker or child        | `createPluginRuntimeProcessEntrypoint(name, import.meta.url)`, then `resolveRuntimeWorkerUrl(entry)`. Package `openclaw.build.workerEntries` must match the host manifest.       |
| Third-party plugin                    | `resolveRuntimeWorkerUrl` with an explicit descriptor                                                                                                                            |
| Declared entry in an OpenClaw package | `resolvePackageRuntimeProcessEntrypointUrl(name, packageRoot)`, then `resolveRuntimeWorkerArgv`                                                                                  |
| Dependency-owned child program        | `resolveRuntimeDependencyEntrypointUrl(name, import.meta.url)`, launched with `resolveRuntimeWorkerEnv(url, env)`. Its dependencies are not embedded in a standalone executable. |
| Copied program asset                  | `resolvePluginRuntimeProcessAssetUrl(name, packageRoot)`. Keep the package `staticAssets` declaration in line with the runtime manifest.                                         |

**Worker pools.** Construct `WorkerTaskPool` with a `workerClass` or a numeric
`maxWorkers`; `workerClass` wins when both are set, so a published plugin can keep
a numeric limit for older hosts.

| `workerClass` | Max workers | Use for                                                                             |
| ------------- | ----------- | ----------------------------------------------------------------------------------- |
| `reader`      | 2           | Reads.                                                                              |
| `file-reader` | 2           | Small file reads.                                                                   |
| `compute`     | 4           | CPU-bound work.                                                                     |
| `writer`      | 1           | Serial side effects.                                                                |
| `singleton`   | 1           | Worker-local continuation state, generation-wide callbacks, or shared native heaps. |

- `reader`, `file-reader`, and `compute` workers default to a 512 MiB V8 old-generation limit; `workerOptions.resourceLimits` overrides it. Native allocations, buffers, and WASM memory are not limited.
- Tasks start in FIFO order but parallel tasks can finish out of order. Use a serial class when completion order matters.
- `burstIdleTimeoutMs` retires workers beyond the first sooner than `idleTimeoutMs`.
- `prepareWorker()` can return `temporaryDirectory` and an async `releaseResources()` callback. Both clean up after the worker exits or if construction fails.
- If termination fails, retry `close()` on the same pool and dispose dependent files only after it succeeds. `onRetirementFailure(error)` observes the failure. The pool calls `onInputConsumed` after preparation and shutdown finish.
- An input factory must not await the same pool's `close()`. The `run()` signal does not cancel work awaited inside the factory, so cancel that work before awaiting `close()`. Handle errors from `close()` even when `run()` already rejected.

**Presentation.** Channel plugins that deliver agent replies directly can call
`renderPresentationForDelivery(handler, payload)` from
`openclaw/plugin-sdk/interactive-runtime` at delivery, after modifying hooks.
Supply the channel's `presentationCapabilities` and `renderPresentation`
callback, which receives the adapted payload and, as its second argument, the
original presentation for full-text fallbacks.

**Errors** (`openclaw/plugin-sdk/error-runtime`)

- Call `materializeErrorStack(error)` before keeping an error in a cache, field, or abort signal, so request data can be released.
- `attachErrorDiagnostic(error, text)` adds an operator diagnostic without changing the error's identity, message, or classification. Mask opaque credentials first; the helper also redacts recognized secrets and keeps at most 2,048 characters.
- `formatErrorMessageForDisplay(error)` includes the nearest attached diagnostic. Use it only for final display, never for retry or authentication decisions.

**Authenticated agent turns.** Channel plugins must use their injected
`api.runtime.agent.runCommandFromIngress(options, runtime)`. A named
`options.messageChannel` must be a channel the plugin registers; the sender is
the owner only when `commands.ownerAllowFrom` lists its authenticated
`runContext.senderId`, and a plugin-supplied `senderIsOwner` is ignored with a
deprecation warning. Plugins without a channel, such as phone, meeting, and
FaceTime bridges, omit `messageChannel`; bundled or trusted official plugins may
mark their authenticated sender as owner. Other turns run as guests.
`options.toolBindings` may scope only tools declared in `contracts.tools`. The
public `agentCommandFromIngress` helper never accepts an owner claim.

`consultRealtimeVoiceAgent` from `openclaw/plugin-sdk/realtime-voice` accepts
`runner: "agent-turn"` to run the consult as a turn of the consult session, with
the agent's runtime selection, fallbacks, and tool policy. The default
`runner: "embedded"` runs `runEmbeddedAgent` on the given provider and model. Pass
`senderIsOwner: false` to keep guest permissions, omit it to look up the sender in
the owner list, and set `true` only for an authenticated owner. Keep passing
`senderId` for `toolsBySender` rules.

**Model pickers.** Import the `ModelPickerAction` and
`ModelPickerCapabilityProfile` types from
`openclaw/plugin-sdk/interactive-runtime`, and `applySessionModelSelection(...)`
from `openclaw/plugin-sdk/model-session-runtime`. It applies the selection to a
live session, including the conflict check and follow-up effects.
`applyModelOverrideToSessionEntry(...)` is not a picker persistence API. Channel
codecs opt in with `{ modelPicker: true }`; channels without a picker reject the
action. Keep actor identity and callback data in the channel's authenticated
envelope.

Model selection keeps the saved thinking preference, and execution clamps it to
the levels the model supports. Session rows expose the preference as
`thinkingLevel`. `sessions.patch` returns the preference in
`entry.thinkingLevel` and the execution level in `resolved.thinkingLevel`. The
optional `thinkingRemap` type is deprecated until the next SDK major version.

Use `applyModelOverrideWithAuthProfileCompatibility(...)` only when a channel
callback cannot use the live-session path and already writes an atomic session
entry patch. Pass the active config, agent directory, entry, provider before the
change, and validated selection. The caller still validates the allowlist,
persists the entry, calls `markLiveSwitchPending`, and runs follow-up effects. In
an async patch, prepare an existing auth pin with
`await prepareAuthProfileProvider({ agentDir, profileId })` and pass the result as
`recordedProvider`, even when its `provider` is `undefined`.

**Bot-loop protection.** Pass `botLoopProtection` facts for bot-authored inbound
messages. Core counts both directions of each
`(scopeId, conversationId, participant pair)` in a sliding window and applies a
cooldown once the budget is exceeded. Retryable transports should supply a stable
`eventId` so a replay does not use another slot. Use the shared
`channels.defaults.botLoopProtection` shape for baseline budgets, then add
channel-specific overrides:

```typescript
type ChannelBotLoopProtectionConfig = {
  enabled?: boolean;
  maxEventsPerWindow?: number;
  windowSeconds?: number;
  cooldownSeconds?: number;
};
```

```typescript
return {
  channel: "example",
  routeSessionKey,
  storePath,
  ctxPayload,
  recordInboundSession,
  runDispatch,
  botLoopProtection: {
    scopeId: "account-1",
    conversationId: "channel-1",
    senderId: "bot-a",
    receiverId: "bot-b",
    eventId: providerEvent.id,
    config: channelConfig.botLoopProtection,
    defaultsConfig: runtimeConfig.channels?.defaults?.botLoopProtection,
    defaultEnabled: allowBotsMode !== "off",
  },
};
```

Use `openclaw/plugin-sdk/pair-loop-guard-runtime` directly only for custom
two-party event loops that do not go through the shared inbound reply runner.

### Bounded waits

Use `performance.now()` for elapsed time and budgets within a process, and
wall-clock time for stored times, user-facing dates, and cross-process deadlines.

Third-party plugins can pass a positive timeout in milliseconds directly to the
[typed webhook request guards](/plugins/sdk-overview/infrastructure#webhook-body-rejection).
For example, after authenticating the request:

```typescript
import type { IncomingMessage, ServerResponse } from "node:http";
import { readJsonWebhookBodyOrReject } from "openclaw/plugin-sdk/webhook-request-guards";

export function readVerifiedBody(req: IncomingMessage, res: ServerResponse, timeoutMs: number) {
  return readJsonWebhookBodyOrReject({ req, res, profile: "post-auth", timeoutMs });
}
```

#### Bundled plugins only

The private `openclaw/plugin-sdk/time-runtime` subpath has no published TypeScript declarations.
Bundled plugins can call `resolveTimeoutMs(key, fallbackMs, config?)` when an
operation starts. Pass the request's config if available. Without it,
the resolver uses the Gateway's published [operation timeouts](/gateway/configuration-reference#operation-timeouts).
If the selected map has no valid value, `OPENCLAW_TIMEOUTS` applies before the fallback.
Keep an explicit caller override ahead of the resolver.

For APIs that accept whole seconds, use `resolveTimeoutSeconds(key, fallbackSeconds, config?)`.
The fallback is in seconds. Configured values are still milliseconds and round up:
1,001 ms becomes 2 seconds.

The same entrypoint exports two helpers for stopping a wait. Neither cancels the
underlying operation or waits for its cleanup.

- `raceWithTimeout(operation, timeoutMs, onTimeout, { ref?, signal?, onAbort? })`:
  pass a promise, or a function when the timer must start before the work. The
  timeout callback returns a fallback or throws. The timer keeps the process alive
  unless `ref` is `false`. With `signal`, `onAbort(signal)` returns a fallback or
  throws; the default throws an `AbortError` with the signal reason as its cause.
  If both have already settled, the operation wins.
- `racePromiseWithAbortSignal(operation, signal?, createError?)`: an
  already-aborted signal wins and prevents a function operation from starting. It
  rejects with an `AbortError`, or with `createError(signal)`.

### Stage timing diagnostics

Bundled plugins can use the private `openclaw/plugin-sdk/time-runtime` helpers
`createStageTimingTracker(now?)` and
`formatStageTimings(stages)`. `mark(name)` measures since the previous mark;
`measure(name, run)` and `measureSync(name, run)` record explicit spans, including
failed work, without moving the `mark` checkpoint. `snapshot()` returns
`{ totalMs, stages }` with rounded `durationMs` and `elapsedMs` values. The clock
defaults to `Date.now`. Formatting produces comma-separated
`name:durationMs@elapsedMs` entries (with `ms` units) or `none`.

For process-scoped performance logging, gate diagnostic-only work on the
process-wide setting and the log level. `isDiagnosticsEnabled(config)` reads a
supplied config instead.

```typescript
import {
  areDiagnosticsEnabledForProcess,
  createSubsystemLogger,
} from "openclaw/plugin-sdk/diagnostic-runtime";

const log = createSubsystemLogger("example/catalog");
function diagnosticsEnabled() {
  return areDiagnosticsEnabledForProcess() && log.isEnabled("warn");
}
```

Keep fields bounded and free of message content. This does not enable
[audit identity collection](/gateway/audit).

`normalizeDiagnosticTraceContext(value)` validates unknown trace fields and
returns only the recognized ones, or `undefined` when any supplied field is
invalid. It does not show that an event is trusted.

To link a plugin request to the current OpenTelemetry span, read the context
when you send the request. Only share trace IDs with trusted destinations.

```typescript
import {
  formatDiagnosticTraceparent,
  getActiveDiagnosticTraceContext,
} from "openclaw/plugin-sdk/diagnostic-runtime";

const headers = new Headers();
const traceparent = formatDiagnosticTraceparent(getActiveDiagnosticTraceContext());
if (traceparent) {
  headers.set("traceparent", traceparent);
}
```

`getActiveDiagnosticTraceContext()` returns a frozen snapshot of the span
that OpenClaw can match to the current callback. No hook guarantees a span.
If tracing is off or there is no match, the getter returns `undefined`.
It preserves the sampling flags, so a trace ID does not guarantee that a
collector will receive the span. The getter does not start a trace or send
headers for you.

`onInternalDiagnosticEvent(listener, interest?)` filters events with `include` and
`exclude`. Optional `includeTrusted` further restricts trusted events; an empty
list accepts only untrusted events. Listeners receive frozen payloads.

OpenClaw can load a second, read-only instance of your plugin in the same process.
If `register()` subscribes in every mode, both instances receive each event with
the same `seq`, and a module-level guard does not stop it, so a listener that
records usage or cost counts events twice. Subscribe only when
`api.registrationMode === "full"`, or from a service `start()`. See
[Registration mode](/plugins/sdk-entrypoints/registration-mode#registration-mode).

## Darwin process inspection

`openclaw/plugin-sdk/process-runtime` provides macOS process observations.
Deadlines use `performance.now()` milliseconds.

| Helper                                        | Returns                                                                                                                                                          |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `readDarwinProcessTree(deadline, roots)`      | Preferred. Reads start identities only for the roots, their descendants, and the caller.                                                                         |
| `readDarwinProcessSnapshot(deadline, pids?)`  | PID, parent PID, process group, state, `owner`, and an opaque `startedAt` identity. Omitting `pids` reads all processes and can fail for other users' processes. |
| `readDarwinProcessCommandLine(pid, deadline)` | Joined arguments; never environment values.                                                                                                                      |

`DarwinProcess` reports `owner: "same" | "different" | "unknown"` instead of
`uid`; replace `row.uid === process.getuid()` with `row.owner === "same"`. Unknown
ownership does not authorize cleanup. Start identities have one-second
granularity, so also match a command fingerprint before cleaning up a stored PID.

A missing PID is omitted. Failures throw `DarwinProcessInspectionError` with
`reason` `permission`, `deadline`, or `unavailable` and `code` `EPERM`,
`ETIMEDOUT`, or `EIO`. They do not prove that a process is absent.
