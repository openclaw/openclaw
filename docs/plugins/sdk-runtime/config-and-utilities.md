---
summary: "Runtime config reads and writes, plus the shared process, error, and model-picker utilities"
read_when:
  - You are reading or writing OpenClaw config from plugin code
  - You need a shared process, error, or timing utility instead of a host import
  - You are wiring model-picker persistence or bot-loop protection
title: "Plugin runtime config and utilities"
sidebarTitle: "Config and utilities"
---

How plugin code reads the runtime config snapshot, persists config writes, and reuses the shared runtime utilities. Part of the [Plugin runtime helpers](/plugins/sdk-runtime) reference; the [`api.runtime.config` namespace](/plugins/sdk-runtime/state-and-system#api-runtime-config) holds the matching namespace entry.

## Config loading and writes

Prefer config that was already passed into the call path, for example `api.config` during registration or a `cfg` argument on channel and provider callbacks.

Use `api.runtime.config.current()` only when a long-lived handler needs the current snapshot and no config was passed in. The value is readonly. Use `api.runtime.config.current({ clone: true })` for an independent mutable copy; the copy keeps resolved-secret metadata.

Tool factories receive `ctx.runtimeConfig` plus `ctx.getRuntimeConfig()`. Use the getter inside a long-lived tool's `execute` callback when config can change after the tool definition was created.

Persist changes with `api.runtime.config.mutateConfigFile(...)` or `api.runtime.config.replaceConfigFile(...)`. Each write must choose an explicit `afterWrite` policy:

- `afterWrite: { mode: "auto" }` lets the gateway reload planner decide.
- `afterWrite: { mode: "restart", reason: "..." }` forces a clean restart when the writer knows hot reload is unsafe.
- `afterWrite: { mode: "none", reason: "..." }` suppresses automatic reload/restart only when the caller owns the follow-up.

The helpers return `afterWrite` and a typed `followUp` summary so callers can log or test whether they requested a restart. The Gateway decides when the restart happens.

Owner-authorized commands pass their captured `ctx.assertOwnerCurrent` as
`writeOptions.assertCurrent`; the writer rechecks it right before saving. Do not
replace it with an earlier `senderIsOwner` boolean.

For direct SDK imports, use `config-contracts` for types, `runtime-config-snapshot` for the current snapshot, and `config-mutation` for writes. `openclaw/plugin-sdk/config-runtime` is not available. Read plugin entry values from `api.pluginConfig`. Bundled plugin tests should mock these subpaths directly.

Use `createPluginConfigParser(pluginId, parse)` from `openclaw/plugin-sdk/plugin-config-runtime`
when a pure plugin-config parser runs repeatedly. It caches a frozen result per
published config revision or deeply frozen input; mutable inputs are parsed on
every call. Publish config changes through the host, because mutating a
published object does not invalidate the cache. The parser must return a new
JSON value without mutating its input. Errors propagate and are not cached.

When using the direct `config-mutation` import to replace a source snapshot, pass
the edited config as `sourceConfig` to `replaceConfigFile` with its `snapshot`,
`baseHash`, `writeOptions`, and `afterWrite` policy. Runtime-derived
replacements use `nextConfig`. The direct `updateConfig` helper returns the
config produced by its mutator and keeps environment references when writing.

Long-lived caches should key off the runtime-owned cache key instead of
serializing config. Do not call `loadConfig()` from long-lived runtime code; use a
passed `cfg`, a request `context.getRuntimeConfig()`, or `getRuntimeConfig()` at a
process boundary.

Provider and channel execution paths must use the runtime config snapshot, not a
file snapshot from readback or editing: file snapshots keep SecretRef markers,
while callbacks need resolved values. When a helper may receive either, call
`selectApplicableRuntimeConfig()` before reading credentials. It returns the
runtime snapshot when the supplied config is its paired source, keeps an
explicitly scoped config (such as a command config with resolved secrets), and
returns the runtime snapshot when no config is supplied.

Long-lived channel monitors can create `createRuntimeConfigReader(cfg)` from
`openclaw/plugin-sdk/runtime-config-snapshot` once at startup. It follows
runtime updates when `cfg` is the active runtime config and keeps an explicitly
scoped config otherwise. Read once per turn and use that snapshot for the whole
turn. Process-wide controls such as diagnostics should read when emitting.

`createChannelInboundDebouncer` reads `debounceMs` and default queue timing once
at startup. For live timing, pass `resolveDebounceMs(entry)` and read from the
config reader. If other bookkeeping depends on the delay, store one value on the
entry and use it everywhere.

A channel's `reload.noopPrefixes` stops only that channel from refreshing when
those keys change. Declare a prefix only when every long-lived consumer reads it
live or ignores it. A narrower `reload.configPrefixes` entry can keep restart
behavior under a broader no-op prefix.

## Reusable runtime utilities

### Runtime execution profile

`getRuntimeExecutionProfile()` from `openclaw/plugin-sdk/runtime-env` returns
`dynamic-execution` for Node/Bun installations and JIT/bytecode standalone hosts,
or `embedded-aot` for an AOT standalone. It is fixed for the process; it is not a
user setting or an authorization grant.

AOT hosts allow fetched CJS/TypeScript plugins, Node Code Mode, and QA
expressions; that code runs interpreted. Use
`noteRuntimeDynamicExecution("plugins")` (or `"code-mode"` / `"qa"`) to emit the
one-time performance notice. Plugin loading already reports this; do not log
another warning per plugin or call.

At an execution boundary, rethrow through
`annotateRuntimeExecutionError(error, "Your feature name")`. It adds guidance to
code-generation restrictions and unavailable AOT modules and leaves other errors
unchanged. Do not reject code only because the profile is AOT.

Keep fixed programs as normal source functions, runtime schemas in codegen-free
validators, and syntax checks in parsers. Declare worker and child entries and
runtime dependencies. See [Runtime execution profiles](https://github.com/openclaw/openclaw/blob/main/contributing/concepts/runtime-profiles.md).

### Process and network utilities

`getAsyncWorkSignal()` from `openclaw/plugin-sdk/concurrency-runtime` returns the
active host work scope's cancellation signal, or `undefined` outside a managed
scope. Pass it to cancellable reads and check it before publishing their results.

`runInDetachedAsyncContext` from `openclaw/plugin-sdk/concurrency-runtime` starts
work outside the caller's async context. Use it when a long-lived listener handles
a new service request and would otherwise inherit its startup caller's finished
work scope. Detaching grants no authority; keep request authentication explicit.

For libraries that accept a Node HTTP agent, use `createNodeProxyAgent` from
`openclaw/plugin-sdk/fetch-runtime`. With `mode: "env"`, supply `targetUrl` for
a fixed destination, or omit it when the library selects destinations itself
(for example, media upload hosts). The reusable form reads the proxy
environment once and evaluates `NO_PROXY` for every request, including redirects.
Call `agent?.destroy()` when the connection closes. Undici dispatchers from the
same entrypoint go in fetch's `dispatcher` option, not Node's `agent`.

Import `execPolicy` from `openclaw/plugin-sdk/agent-harness-runtime` for the
host's exec mode algebra. `execPolicy.resolveExecModePolicy({ mode, security, ask })`
returns the mode, security, ask, and auto-review settings. An explicit mode
sets them; without one, the helper keeps the security/ask pair and derives the
display mode. `execPolicy.minSecurity(a, b)` returns the more restrictive
security value, and `execPolicy.maxAsk(a, b)` the stronger approval requirement.
These replace the `minSecurity`, `maxAsk`, `resolveExecModeFromPolicy`,
`resolveExecPolicyForMode`, and `resolveExecModePolicy` exports from
`infra-runtime`.

Native command checks should use `runCommandWithTimeout` from
`openclaw/plugin-sdk/process-runtime` with `timeoutMs`, the caller's `signal`, and
`killProcessTree: true`. For commands whose output is always UTF-8, such as JSON status
checks, use `runUtf8CommandWithTimeout` from the same subpath. A result can
return before a cancelled remote start reports its PID. When a command holds a
session reservation or temporary output, wrap execution in
`await withCommandProcessScope(...)` from the same subpath before releasing
those resources; it waits for late startup and process cleanup, and uncertain
cleanup is an error.

For long-lived plugin children, use `spawnOomScoreAdjusted` from the same
subpath with native `spawn` options. On Linux it sets the child's
`oom_score_adj` to `1000` right after spawn, so memory pressure kills the child
before the Gateway. Descendants created before the score write can keep the
inherited score. `OPENCLAW_CHILD_OOM_SCORE_ADJ=0` disables this; an explicit
child value overrides the parent's. Explicit `shell` launches are not adjusted.
Callers of the lower-level `prepareOomScoreAdjustedSpawn` must call its optional
`afterSpawn(child.pid)` right after spawning when using a custom `argv0`.

`reapOrphanedProcesses` from the same subpath cleans up plugin-owned macOS
process trees left behind when their host died. Supply the exact executable, an
argument predicate for the configured instance, and `cwd` when relative
arguments depend on it. It selects only same-user roots adopted by launchd and
their matching descendants, sends TERM then KILL, and never signals a process
group. Call it while preparing a managed service, before reusing it based on
health, and not for externally managed endpoints. On other platforms, and hosts
that cannot read process start identities, it leaves processes untouched.

For a subprocess that requires Node.js, await `resolveNodeRuntimeExecutableAsync`
from the same subpath. It uses the current Node executable when OpenClaw
supports it, or finds a supported Node binary, skipping older versions and Bun's
`node` shim. It returns `undefined` when none is available; report the missing
requirement. The synchronous `resolveNodeRuntimeExecutable` is for CLI tooling;
Gateway request paths should use the async form.

Interactive process adapters can use `spawnTerminalPty` from the same subpath.
On macOS and Linux, Bun uses its native PTY only on builds that provide
`Bun.Terminal.pause()` and `resume()`, such as the OpenClaw Bun fork builds.
Other Bun releases need an installed Node runtime. Node and Windows use
`node-pty`. See [Bun compatibility](/install/bun-compatibility#known-limitations).
Pass a signal and an authority check in the second argument. The caller handles
output subscriptions and termination, and waits for exit before releasing
resources.

Sandbox command adapters use the per-stream output limit
`SANDBOX_COMMAND_MAX_BUFFER_BYTES` from `openclaw/plugin-sdk/sandbox`.

Bundled plugin worker and child entries use
`createPluginRuntimeProcessEntrypoint(name, import.meta.url)` from
`openclaw/plugin-sdk/process-runtime`, then `resolveRuntimeWorkerUrl(entry)`.
Package `openclaw.build.workerEntries` metadata must match the host's
runtime-process manifest. Keep each worker in its own entry module; do not pass
source with `eval: true`.

`resolvePackageRuntimeProcessEntrypointUrl(name, packageRoot)` resolves a
declared host entry inside an OpenClaw package, preferring the built entry
(including one embedded in a standalone executable) and falling back to the
source entry in a checkout. A package with neither is rejected. Pass the result
to `resolveRuntimeWorkerArgv` to use the host's Node/Bun loader policy,
including the explicit Node compiler flags (`--no-opt`, `--[no-]maglev`,
`--[no-]concurrent-sparkplug`) the host was started with. Worker threads already
share those process-wide flags, so `createCpuTrackedWorker` removes them from a
Worker's `execArgv`.

Dependency-owned child programs use
`resolveRuntimeDependencyEntrypointUrl(name, import.meta.url)` from the same
subpath; resolution uses the calling package's dependency tree. Declaring one
does not embed its dependencies into a standalone executable. Copied plugin
program assets use `resolvePluginRuntimeProcessAssetUrl(name, packageRoot)` and
must keep their package `staticAssets` declaration in line with the runtime
manifest. Third-party plugins use `resolveRuntimeWorkerUrl` with an explicit
descriptor.

`WorkerTaskPool` from `openclaw/plugin-sdk/process-runtime` keeps workers and
unconsumed inputs when termination fails. Retry `close()` on the same pool and
dispose dependent files only after it succeeds. The optional
`onRetirementFailure(error)` observer runs synchronously when termination fails
and may return `void` or `Promise<void>`; its errors do not replace the
termination error, and closure does not wait for it.

Bundled pools pass a `workerClass` (or a numeric budget) when constructing
`WorkerTaskPool`. The host sizes pools from `os.availableParallelism()`,
reserving one CPU when possible, and creates workers on demand:

| `workerClass` | Max workers | Use for                                                                             |
| ------------- | ----------- | ----------------------------------------------------------------------------------- |
| `reader`      | 2           | Reads.                                                                              |
| `file-reader` | 2           | Small file reads.                                                                   |
| `compute`     | 4           | CPU-bound work.                                                                     |
| `writer`      | 1           | Serial side effects.                                                                |
| `singleton`   | 1           | Worker-local continuation state, generation-wide callbacks, or shared native heaps. |

`reader`, `file-reader`, and `compute` workers default to a 512 MiB V8
old-generation limit; `workerOptions.resourceLimits` overrides it. Native
allocations, buffers, and WASM memory are not limited. Numeric `maxWorkers` is
still supported; `workerClass` takes precedence when both are set, so a
published plugin can keep a numeric limit for older hosts. Tasks start in FIFO
order but parallel tasks can finish out of order; use a serial class when
completion order matters.

Pools can set `burstIdleTimeoutMs` to retire workers beyond the first sooner
than `idleTimeoutMs`. If demand returns within five minutes, one replacement
can stay idle for three times `burstIdleTimeoutMs`.

`prepareWorker()` can return `temporaryDirectory` for scratch files and an
optional async `releaseResources()` callback. Both run after the worker exits,
or if construction fails: the directory is removed first, then
`releaseResources()` runs even if removal failed. Cleanup failures become
warnings. `close()` waits for cleanup. After a failed termination neither step
runs; retry `close()`.

Cancellation can reject `run()` before an async input factory settles. The pool
holds the inputs and capacity until preparation and worker shutdown finish, then
calls `onInputConsumed`. An input factory must not await the same pool's
`close()`, because `close()` waits for the factory. Cancel the factory's own
work before awaiting `close()`, and dispose resources the factory uses only
after closure. The `run()` signal cancels the task, not work awaited inside the
factory. Handle errors from `close()` even when `run()` already rejected;
cleanup callback failures for cancelled inputs are reported there.

When launching an isolated Gateway child that your plugin owns, remove
`SUPERVISOR_HINT_ENV_VARS` (from `openclaw/plugin-sdk/process-runtime`) from its
environment after applying overrides. Otherwise the parent's supervisor claims
the child's restarts.

Use `splitCommandArgs(raw)` from the same subpath to split quoted process
arguments. Backslashes and `#` stay literal, and there is no shell expansion.
Unclosed quotes return `null` unless you pass `{ allowUnclosedQuotes: true }`.
Empty quoted arguments are omitted.

`signalProcessTree` signals a process tree. Its `onComplete` callback runs after
Unix signaling or the bounded Windows `taskkill` attempt; it does not prove that
every process exited. Use `detached: true` only for a process group you created,
and start Windows tree termination while the root is still alive.

Channel plugins that deliver agent replies directly can call
`renderPresentationForDelivery(handler, payload)` from
`openclaw/plugin-sdk/interactive-runtime` at delivery, after modifying hooks.
Supply the channel's `presentationCapabilities` and `renderPresentation`
callback. The callback receives the payload with an adapted `presentation`, and
the original presentation as its second argument for full-text fallbacks when
native limits clip labels. It may be synchronous or async. The helper applies
the same fallback-text rules as core outbound rendering.

Before keeping an error in a cache, field, or abort signal, call
`materializeErrorStack(error)` from `openclaw/plugin-sdk/error-runtime`. It
formats lazy stacks across nested errors so request data can be released, and
keeps identity, messages, codes, and causes.

Use `attachErrorDiagnostic(error, text)` from `openclaw/plugin-sdk/error-runtime`
to add an operator diagnostic to a thrown error without changing its identity,
message, or classification. Mask opaque credentials first; the helper also
redacts recognized secrets and keeps at most 2,048 characters.
`formatErrorMessageForDisplay(error)` includes the nearest attached diagnostic
through nested causes and aggregates. Use it only for final display, never for
retry or authentication decisions. Agent lifecycle errors, terminal CLI logs,
and `agent.wait` results show these diagnostics automatically.

Channel plugins must start authenticated agent turns through their injected
`api.runtime.agent.runCommandFromIngress(options, runtime)` capability. A named
`options.messageChannel` must be a channel the plugin registers. For a named
channel, the sender is the owner only when `commands.ownerAllowFrom` lists its
authenticated `runContext.senderId`; a plugin-supplied `senderIsOwner` is
ignored and logs a deprecation warning. Plugins without a channel, such as
phone, meeting, and FaceTime bridges, omit `messageChannel`; bundled or trusted
official plugins may mark their authenticated sender as owner. Other turns run
as guests. `options.toolBindings` may scope only tools the plugin declares in
`contracts.tools`. The public `agentCommandFromIngress` SDK helper never accepts
an owner claim.

`consultRealtimeVoiceAgent` from `openclaw/plugin-sdk/realtime-voice` accepts
`runner: "agent-turn"` to run the consult as a turn of the consult session through
`runCommandFromIngress`. The agent's runtime selection (including Claude CLI),
fallbacks, and tool policy then apply as they do for a typed message. The default
`runner: "embedded"` runs `runEmbeddedAgent` on the given provider and model.

Pass `senderIsOwner: false` to keep a consult on guest permissions even when
`senderId` matches `commands.ownerAllowFrom`. Omit `senderIsOwner` to let
OpenClaw look up the sender in the configured owner list. Set it to `true`
only for an authenticated owner. Keep passing `senderId` for `toolsBySender`
rules.

Model-picker integrations use two focused runtime subpaths. Import the typed
`ModelPickerAction` and `ModelPickerCapabilityProfile` contracts from
`openclaw/plugin-sdk/interactive-runtime`. Import
`applySessionModelSelection(...)` and its result types from
`openclaw/plugin-sdk/model-session-runtime`; it applies the selection to a live
session, including the conflict check and follow-up effects.
`applyModelOverrideToSessionEntry(...)` is not a picker persistence API.

Model selection keeps the saved thinking preference; execution clamps it to the
model's supported levels. The selection result does not include `thinkingRemap`;
its optional type is deprecated until the next SDK major version. Session rows
expose the saved preference as `thinkingLevel`. `sessions.patch` returns it in
`entry.thinkingLevel` and the execution level in `resolved.thinkingLevel`.

Use `applyModelOverrideWithAuthProfileCompatibility(...)` only when a channel
callback cannot use the live-session path and already writes an atomic session
entry patch. Pass the active config, agent directory, entry, provider before the
change, and validated selection. It changes only the entry: it keeps a
compatible pinned auth profile, clears an incompatible one, and enforces the
model-selection lock. The caller still validates the allowlist, persists the
entry, calls `markLiveSwitchPending`, and runs follow-up effects.

In an async session-entry patch, prepare an existing auth pin with
`await prepareAuthProfileProvider({ agentDir, profileId })` from the same subpath
and pass the result as `recordedProvider`, even when its `provider` is
`undefined`. Skip this when the entry has no auth pin.

Model-picker actions carry only short snapshot and catalog tokens; actor
identity and callback data stay in the channel's authenticated envelope.
Channel codecs opt in with `{ modelPicker: true }`; channels without a picker
reject the action.

Pass `botLoopProtection` facts for bot-authored inbound messages. Core applies an
in-memory sliding-window guard before recording and dispatch. It tracks
`(scopeId, conversationId, participant pair)` keys, counts both directions of a
pair together, and applies a cooldown once the window budget is exceeded.
Retryable transports should supply a stable `eventId`, so a replayed event in
the active window does not use another slot.

Channel plugins that expose this to operators should use the shared `channels.defaults.botLoopProtection` shape for baseline budgets, then add channel-specific overrides. The config uses seconds:

```typescript
type ChannelBotLoopProtectionConfig = {
  enabled?: boolean;
  maxEventsPerWindow?: number;
  windowSeconds?: number;
  cooldownSeconds?: number;
};
```

Pass the bot-pair facts with the resolved turn; core applies defaults and `enabled`:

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

Use `performance.now()` for elapsed time and budgets within a process. Never
persist these readings or send them as epoch timestamps; use wall-clock time for
stored times, user-facing dates, and cross-process deadlines. Convert an
incoming epoch deadline into a local budget once, when the work starts.

`openclaw/plugin-sdk/time-runtime` exports
`raceWithTimeout(operation, timeoutMs, onTimeout, { ref?, signal?, onAbort? })`. Pass an existing
promise, or a function returning a promise when the timer must start before the
work. The timeout callback returns a fallback or throws. The timer keeps the
process alive unless `ref` is `false` and is cleared when the race settles.

With `signal`, aborting also ends the wait. `onAbort(signal)` returns a fallback
or throws; the default throws an `AbortError` with the signal reason as its
cause. If the operation and the abort have both already settled, the operation
wins. Check for an existing abort first if it must stop an operation factory
from starting.

`racePromiseWithAbortSignal(operation, signal?, createError?)` from the same
subpath ends the wait when `signal` aborts. Here an already-aborted signal wins
over an already-settled promise, and prevents a function operation from
starting. It rejects with an `AbortError` whose cause is the signal reason, or
with `createError(signal)`.

Neither helper cancels the underlying operation or waits for its cleanup.

### Stage timing diagnostics

`openclaw/plugin-sdk/time-runtime` exports `createStageTimingTracker(now?)` and
`formatStageTimings(stages)`. The tracker records rounded, nonnegative
`durationMs` and `elapsedMs` values. `mark(name)` measures since the previous
mark; `measure(name, run)` and `measureSync(name, run)` record explicit spans,
including failed work, and return the callback's result or error. Measured spans
do not move the `mark` checkpoint.

`snapshot()` returns `{ totalMs, stages }`. The optional clock defaults to
`Date.now`. Formatting produces comma-separated `name:durationMs@elapsedMs`
entries (with `ms` units) or `none`.

For process-scoped performance logging,
`openclaw/plugin-sdk/diagnostic-runtime` exports
`areDiagnosticsEnabledForProcess(): boolean` and `createSubsystemLogger`, and is
cheap to import at registration. The predicate reads the process-wide setting;
`isDiagnosticsEnabled(config)` reads the supplied config. Neither changes the
setting. Combine the predicate with the log level before collecting
diagnostic-only state:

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

Recheck the gates when emitting a delayed summary. Keep fields bounded and
free of message content, and do not fail the operation if the diagnostic sink
fails. This predicate does not enable [audit identity collection](/gateway/audit).

`normalizeDiagnosticTraceContext(value)` validates unknown trace fields and returns only the
recognized context fields, or `undefined` when any supplied field is invalid. It does not
generate IDs, change casing, or establish that an event is trusted.

`onInternalDiagnosticEvent(listener, interest?)` filters events before copying
their payload. `include` and `exclude` apply to every event; the optional
`includeTrusted` list further restricts trusted events only, and an empty list
accepts only untrusted events. Payload fields cannot override trust metadata.
Listeners receive frozen payloads and cannot affect each other or the producer.

## Darwin process inspection

Use `openclaw/plugin-sdk/process-runtime` for macOS process observations.
`DarwinProcess` reports `owner: "same" | "different" | "unknown"` instead of
`uid`; replace `row.uid === process.getuid()` with `row.owner === "same"`.
Unknown ownership does not authorize cleanup.

`readDarwinProcessSnapshot(deadline, pids?)` returns PID, parent PID, process
group, state, `owner` (relative to the caller), and an opaque `startedAt`
identity. Omitting `pids` reads all start identities and can fail for other
users' processes. Prefer `readDarwinProcessTree(deadline, roots)`: it reads
start identities only for the roots, their descendants, and the caller. Start
identities use the UTC `ps lstart` format on Node and Bun and have one-second
granularity, so also match a command fingerprint before cleaning up a stored
PID. `readDarwinProcessCommandLine(pid, deadline)` returns joined arguments and
never reads environment values. Deadlines use `performance.now()` milliseconds.

These calls never run `ps`, including inside macOS Seatbelt sandboxes. A missing
PID is omitted. Failures throw `DarwinProcessInspectionError` with `reason`
`permission`, `deadline`, or `unavailable` and `code` `EPERM`, `ETIMEDOUT`, or
`EIO`. Do not treat these errors as proof that a process is absent.
