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

Prefer config that was already passed into the active call path, for example `api.config` during registration or a `cfg` argument on channel/provider callbacks. This keeps one process snapshot flowing through the work instead of reparsing config on hot paths.

Use `api.runtime.config.current()` only when a long-lived handler needs the current process snapshot and no config was passed to that function. The returned value is readonly. Use `api.runtime.config.current({ clone: true })` when a downstream API needs an independent mutable copy; the copy retains resolved-secret metadata. Persist edits through the mutation helpers below.

Tool factories receive `ctx.runtimeConfig` plus `ctx.getRuntimeConfig()`. Use the getter inside a long-lived tool's `execute` callback when config can change after the tool definition was created.

Persist changes with `api.runtime.config.mutateConfigFile(...)` or `api.runtime.config.replaceConfigFile(...)`. Each write must choose an explicit `afterWrite` policy:

- `afterWrite: { mode: "auto" }` lets the gateway reload planner decide.
- `afterWrite: { mode: "restart", reason: "..." }` forces a clean restart when the writer knows hot reload is unsafe.
- `afterWrite: { mode: "none", reason: "..." }` suppresses automatic reload/restart only when the caller owns the follow-up.

The mutation helpers return `afterWrite` plus a typed `followUp` summary so callers can log or test whether they requested a restart. The gateway still owns when that restart actually happens.

Owner-authorized commands pass their captured `ctx.assertOwnerCurrent` as
`writeOptions.assertCurrent`. The config writer rechecks it after asynchronous
preparation and before publication, then completes settlement of an accepted
write. Do not replace it with an earlier `senderIsOwner` boolean or check it only
after the mutation returns.

Use `current()`, a passed-in `cfg`, `mutateConfigFile(...)`, or
`replaceConfigFile(...)` for runtime config access and writes.

For direct SDK imports, use `config-contracts` for types, `runtime-config-snapshot` for current process snapshots, and `config-mutation` for writes. The broad `openclaw/plugin-sdk/config-runtime` compatibility barrel has been removed. Read entry-scoped values from `api.pluginConfig`; use a supplied tool context only for its runtime-wide config snapshot, and keep plugin-specific merging at that boundary. Bundled plugin tests should mock these focused subpaths directly.

Use `createPluginConfigParser(pluginId, parse)` from `openclaw/plugin-sdk/plugin-config-runtime`
when a pure plugin-config parser runs repeatedly. It shares a frozen parsed result
for the current published config revision or a deeply frozen input snapshot.
Publish config changes through the host; mutating a published object alone does not invalidate it.
Republishing config invalidates live results, including same-object updates;
standalone mutable inputs are parsed on every call. The parser must return an owned
JSON value without mutating its input. Errors propagate unchanged and are not cached.

When using the direct `config-mutation` import to replace a source snapshot, pass
the edited config as `sourceConfig` to `replaceConfigFile`, retaining its `snapshot`,
`baseHash`, `writeOptions`, and explicit `afterWrite` policy. Runtime-derived
replacements continue to use `nextConfig`. Source replacements and focused mutations
preserve their file snapshot's references even when the active runtime uses a different snapshot.

The direct SDK `updateConfig` helper returns the config produced by its mutator.
Its disk write restores environment references using the original read snapshot.

Internal OpenClaw runtime code follows the same direction: load config once at the CLI, gateway, or process boundary, then pass that value through. Successful mutation writes refresh the process runtime snapshot and advance its internal revision; long-lived caches should key off the runtime-owned cache key instead of serializing config locally. Long-lived runtime modules have a zero-tolerance scanner for ambient `loadConfig()` calls; use a passed `cfg`, a request `context.getRuntimeConfig()`, or `getRuntimeConfig()` at an explicit process boundary.

Provider and channel execution paths must use the active runtime config snapshot, not a file snapshot returned for config readback or editing. File snapshots preserve source values such as SecretRef markers for UI and writes; provider callbacks need the resolved runtime view. When a helper may be called with either the active source snapshot or the active runtime snapshot, route through `selectApplicableRuntimeConfig()` before reading credentials. The selector replaces a distinct supplied config only when it matches the runtime snapshot's paired source, including resolution provenance. A pinned snapshot without that source cannot override an explicit config, including a command-scoped config whose secrets have already been resolved. With no supplied config, the selector returns the runtime snapshot.

Retained channel monitors can bind `createRuntimeConfigReader(cfg)` from
`openclaw/plugin-sdk/runtime-config-snapshot` once at startup. The reader follows
runtime updates when the supplied config belongs to the active runtime, and
preserves an explicitly scoped config otherwise, including when no runtime has
been published yet. Read once per turn and carry that snapshot through admission
and replies. Process-wide controls such as diagnostics should read at the point
of emission.

`createChannelInboundDebouncer` keeps its returned numeric `debounceMs` and default
queue timing as startup snapshots. For live timing, pass its existing
`resolveDebounceMs(entry)` callback and resolve with the bound config reader.
If pending-key or shutdown bookkeeping also depends on the delay, capture one
value on the entry and use it for both bookkeeping and the callback.

A channel's `reload.noopPrefixes` opts only that channel out of shared-policy
refresh. Declare a prefix only after every retained consumer reads it live or
does not consume it. Undeclared channels still refresh; one channel's declaration
cannot suppress a sibling's reload. A narrower `reload.configPrefixes` entry can
retain restart behavior under a broader no-op prefix.

## Reusable runtime utilities

### Runtime execution profile

`getRuntimeExecutionProfile()` from `openclaw/plugin-sdk/runtime-env` returns
`dynamic-execution` for Node/Bun installations and JIT/bytecode standalone hosts,
or `embedded-aot` for an AOT standalone. The artifact owns this process-stable
fact; it is not a user setting or an authorization grant.

AOT hosts allow fetched CJS/TypeScript plugins, Node Code Mode, and QA expressions.
The code supplied after compilation runs interpreted while plugins share the
host's compiled SDK. Use `noteRuntimeDynamicExecution("plugins")` (or
`"code-mode"` / `"qa"`) to emit the owner's one-time performance notice. Runtime
and setup loading already report fetched plugin execution; do not log another
warning per plugin or call.

At an execution boundary, propagate
`annotateRuntimeExecutionError(error, "Your feature name")`. It preserves ordinary
errors and adds actionable guidance to actual code-generation restrictions or
unavailable AOT modules. An AOT profile alone is never a reason to reject code.
A strict code-generation ban still prevents disk/VM loading; use a build without
that flag. A missing late module must be installed through the disk loader or
included in a rebuilt artifact.

Keep fixed programs as normal source functions, runtime schemas in codegen-free
validators, and syntax checks in parsers. Declare worker/child entries and runtime
dependencies; CJS/TS loading does not qualify every transitive host API or worker.
Metadata discovery still does not execute plugin code. See
[Runtime execution profiles](/concepts/runtime-profiles).

### Process and network utilities

`getAsyncWorkSignal()` from `openclaw/plugin-sdk/concurrency-runtime` returns the
active host work scope's cancellation signal, or `undefined` outside a managed
scope. Pass it to cancellable reads and check it before publishing their results.
Already-accepted mutations retain their owner's settlement policy.

`runInDetachedAsyncContext` from `openclaw/plugin-sdk/concurrency-runtime` starts
work in the host's context-free async root. Use it at an independently admitted
service request boundary when a long-lived listener can retain its startup
caller's settled work scope or binding lease. Keep the service's lifetime,
request authentication, and current source authority checks explicit; detaching
does not grant authority or make an expired caller capability usable again.

For libraries that accept a Node HTTP agent, use `createNodeProxyAgent` from
`openclaw/plugin-sdk/fetch-runtime`. With `mode: "env"`, supply `targetUrl` for
a fixed destination, or omit it when the library selects destinations itself
(for example, media upload hosts). The reusable form snapshots the proxy
environment and evaluates `NO_PROXY` for every request, including redirects.
Managed proxy CA trust applies only to the matching proxy connection. Call
`agent?.destroy()` when the owning connection closes. Undici dispatchers from
the same SDK entrypoint belong in fetch's `dispatcher` option, not Node's `agent`.

Import `execPolicy` from `openclaw/plugin-sdk/agent-harness-runtime` for the
host's exec mode algebra. `execPolicy.resolveExecModePolicy({ mode, security, ask })`
returns the mode, security, ask, and auto-review settings. An explicit mode
determines those settings; without one, the helper preserves the security/ask
pair and derives its display mode. `execPolicy.minSecurity(a, b)` chooses the
more restrictive security value, and `execPolicy.maxAsk(a, b)` chooses the
stronger approval requirement. Provider adapters retain their own strict input
validation and native sandbox/approval projection.

These typed object members replace the retired `minSecurity` and `maxAsk`
exports from `infra-runtime`. The retired `resolveExecModeFromPolicy`,
`resolveExecPolicyForMode`, and `resolveExecModePolicy` exports can also migrate
to `execPolicy.resolveExecModePolicy`, selecting the returned fields they need.

Native command checks should use `runCommandWithTimeout` from
`openclaw/plugin-sdk/process-runtime` with `timeoutMs`, the caller's `signal`, and
`killProcessTree: true`. For commands whose output is always UTF-8, such as JSON status
checks, use `runUtf8CommandWithTimeout` from the same subpath. A bounded command result
can return before canceled remote startup delivers its PID. When a command owns a
session reservation or temporary output, await `withCommandProcessScope` from the
same subpath around execution before releasing those resources. The scope joins
late startup and process cleanup; uncertain cleanup remains an error.

For plugin-owned long-lived children, use `spawnOomScoreAdjusted` from the same
subpath with native `spawn` options. On Linux it raises the child's
`oom_score_adj` to `1000` immediately after native spawn so memory pressure
preferentially kills the child. This preserves custom `argv0`, the environment,
and native launch errors. There is a brief window before the score write;
descendants created in that window can retain the inherited score. The Gateway's
score is never changed. `OPENCLAW_CHILD_OOM_SCORE_ADJ=0` disables the policy,
including for sanitized child environments; an explicit child value overrides the parent.
Explicit `shell` launches remain caller-owned. Lower-level users of
`prepareOomScoreAdjustedSpawn` must call its optional `afterSpawn(child.pid)`
immediately after spawning to apply the custom-`argv0` adjustment.

`reapOrphanedProcesses` from the same subpath supports recovery of plugin-owned
macOS process trees after their original host dies. Supply the exact managed
executable and an argument predicate for its configured instance; also supply
`cwd` when relative arguments depend on the launch directory. It only selects
same-user, launchd-adopted roots, retains native birth identities and matching
descendants, and joins bounded TERM-to-KILL cleanup. It never signals a process
group or discovers new descendants after the root exits. Call it during managed
service preparation, before health-based reuse, and leave externally managed
endpoints outside that path. Unknown identities are rejected on supported hosts;
hosts without native birth-identity support and other platforms leave existing
processes untouched. PID 1 can itself be a live owner on Linux.

For a subprocess that requires Node.js, await `resolveNodeRuntimeExecutableAsync` from
the same subpath. It reuses the current Node executable when supported by OpenClaw,
or finds a supported Node binary, skipping older Node versions and Bun's `node`
shim. An unavailable supported Node runtime returns `undefined`; the caller
reports the missing requirement.
Cold discovery creates and removes its probe script and waits for the child asynchronously.
The synchronous `resolveNodeRuntimeExecutable` remains available for CLI tooling;
Gateway request paths should use the async form.

Interactive process adapters can use `spawnTerminalPty` from the same subpath.
It owns platform-specific terminal creation. On macOS and Linux, Bun uses its
native PTY without Node only on builds providing `Bun.Terminal.pause()` and
`resume()`, such as the OpenClaw Bun fork builds that also carry the macOS
child-exit fix. Other Bun releases use the Node helper and require an installed
Node runtime; OpenClaw skips Bun's `node` shim when selecting it. Node and
Windows keep `node-pty`. See
[Bun compatibility](/install/bun-compatibility#known-limitations).
Pass the caller's construction signal and current-authority check through its
second argument. The caller owns output subscriptions, termination, and waiting
for the terminal's exit before releasing its backend resources.

Sandbox command adapters retain the sandbox owner's per-stream output bound,
`SANDBOX_COMMAND_MAX_BUFFER_BYTES`, from `openclaw/plugin-sdk/sandbox`.

Bundled plugin worker and child entries use
`createPluginRuntimeProcessEntrypoint(name, import.meta.url)` from
`openclaw/plugin-sdk/process-runtime`, then `resolveRuntimeWorkerUrl(entry)`.
The host's runtime-process manifest owns these cataloged targets, including their
source and installed package paths; package `openclaw.build.workerEntries`
metadata must agree with that manifest. Keep each worker in an explicit entry
module rather than starting its host module again or passing source with
`eval: true`.

`resolvePackageRuntimeProcessEntrypointUrl(name, packageRoot)` resolves a declared
host entry inside a selected OpenClaw package. It prefers its built entry,
including an entry embedded in a standalone executable, and falls back to the
source entry in a checkout. A package missing both entries is rejected. Pass the
result to `resolveRuntimeWorkerArgv` to retain the host's Node/Bun loader policy.
Managed MCP bridges use this owner for their stdio entrypoints.

Dependency-owned child programs use
`resolveRuntimeDependencyEntrypointUrl(name, import.meta.url)` from the same
subpath. The host manifest owns their package specifiers; resolution retains the
calling package's dependency tree and npm's standalone sidecar. These disk
programs retain their external-runtime contract; declaring one does not embed
its dependency graph into the standalone executable. Resolution selects the
program without changing the selected runtime's execution capabilities. Copied
plugin program assets use `resolvePluginRuntimeProcessAssetUrl(name, packageRoot)`
and keep their package `staticAssets` declaration aligned with the runtime
manifest. Exact embedded module membership takes precedence over loose disk
candidates.

Third-party plugins retain the explicit descriptor contract of
`resolveRuntimeWorkerUrl`; loading new plugin code is a separate runtime boundary
from declaring entries embedded in a standalone executable.

`WorkerTaskPool` from `openclaw/plugin-sdk/process-runtime` retains workers and
unconsumed inputs when termination fails. Retry `close()` on that same pool;
dispose dependent files only after closure is acknowledged. The optional
`onRetirementFailure(error)` observer runs synchronously when termination fails.
It may return `void` or `Promise<void>`; observer throws and rejections do not
replace the termination error or release custody, and closure does not wait for
the observer.

Bundled pools use the host sizing policy through a `workerClass` or a prepared
numeric budget when constructing `WorkerTaskPool`. The host sizes the pool once
from `os.availableParallelism()`, reserving one CPU when
possible: `reader` admits up to two workers, `file-reader` up to two for small
file reads, `compute` up to four, and `writer`
or `singleton` exactly one. Workers are created on demand. Choose `singleton`
for worker-local continuation state, generation-wide callbacks, or deliberately
shared native heaps; independent requests do not make those owners parallel-safe.
Choose `writer` when the pool owns serial side effects. SQLite's writer broker
still owns one writer per physical database; its cross-database worker budget
does not create additional writers for a database.

Foreground transcript history and context each retain half the host's CPU
headroom, capped at eight workers per pool. Background transcript owners remain
serial. Shared-state readers retain a minimum of two workers so a held settlement
read can admit a fresh catalog read before release.
Inventory hashing retains its CPU and available-memory admission budget,
including its in-process fallback on low-memory and Bun/Linux hosts.

Reader, file-reader, and compute classes default to a 512 MiB V8 old-generation limit per
worker. An explicit `workerOptions.resourceLimits` overrides the corresponding
limits; native allocations, buffers, and WASM memory remain the caller's
responsibility. Existing numeric `maxWorkers` remains supported. When both are
supplied, `workerClass` takes precedence; a published plugin can retain its numeric
limit for older supported hosts until its minimum host version includes class
sizing. FIFO task admission remains unchanged; parallel tasks may finish
out of order, so owners requiring serial completion must use a serial class.
This policy adds no operator configuration or storage migration.

Pools can set `burstIdleTimeoutMs` to retire workers beyond their first usable slot
sooner than `idleTimeoutMs`. If demand returns within five minutes of a surplus
idle retirement, one replacement can remain idle for three times `burstIdleTimeoutMs`.
It still retires after that idle window, without extending the first worker's
adaptive warm window. Image processing uses at most two workers
under shared compute admission and retires surplus capacity after five idle
seconds, or fifteen seconds for a recurring burst. Control UI file reads use their
own bounded two-worker pool so shared compute contention cannot block asset reads.

`prepareWorker()` can return `temporaryDirectory` for disposable scratch files
and an optional asynchronous `releaseResources()` callback for producer-owned
resources. Both remain retained until Worker exit is confirmed; cleanup also
runs if construction fails before a Worker exists. When both are supplied,
the pool attempts temporary-directory removal first, then calls
`releaseResources()` even if that removal fails. Cleanup failures become warnings.
Resource cleanup itself does not hold execution capacity after Worker exit;
pending input preparation can still retain it as described below. `close()`
joins the cleanup callback before it completes. A failed termination runs neither
cleanup step; retry `close()` on the same pool to confirm exit and release them.

Cancellation can reject `run()` before an asynchronous input factory settles.
The pool retains its inputs and capacity until preparation and required worker
retirement both finish, then invokes `onInputConsumed`. When cancellation's initial
retirement succeeds, the native execution receipt precedes result rejection. A
failed stop can reject earlier while retaining native custody and the pending
receipt for retry.

Input factories must settle independently of the same pool’s `close()`: awaiting
closure inside a pending factory creates a cycle because closure joins that
factory. Cancel any awaited work owned by the factory before awaiting `close()`,
then await closure before disposing resources the factory still captures. The
`run()` signal cancels the task; it does not interrupt arbitrary work awaited by
the factory.

Handle errors from `close()` even when `run()` already rejected. For canceled
pending preparation, input and execution-receipt callback failures are reported
by `close()`; admission remains held until closure observes the cleanup failure.

When launching an isolated Gateway child that your plugin owns, remove
`SUPERVISOR_HINT_ENV_VARS` from its environment after applying caller overrides.
This list is exported from `openclaw/plugin-sdk/process-runtime`; inherited parent
service markers would otherwise assign restart ownership to that parent's supervisor.

Use `splitCommandArgs(raw)` from the same subpath to group quoted process
arguments. Backslashes and `#` stay literal; there is no shell expansion.
Unfinished quotes return `null` unless the caller passes
`{ allowUnclosedQuotes: true }` to preserve an existing permissive input contract.
Empty quoted arguments are omitted.

Existing process owners can use `signalProcessTree`. Its `onComplete` callback runs after Unix
signaling or the bounded Windows `taskkill` attempt, not proof that every process
exited. Keep the check pending through cleanup, use `detached: true` only for a
process group you created, and start Windows tree termination while its root is
still alive.

Channel plugins that deliver agent replies directly can call
`renderPresentationForDelivery(handler, payload)` from
`openclaw/plugin-sdk/interactive-runtime` at delivery, after modifying hooks. Supply
the channel's `presentationCapabilities` and `renderPresentation` callback; the
callback receives a payload with a normalized, adapted `presentation` and the
normalized original presentation as its second argument. Use the original for
whole-card text fallbacks that must retain labels clipped by native limits. This
shares core outbound rendering's fallback-text policy and removes the portable
presentation fields after rendering. The callback may be synchronous or async.

Before retaining a failure in a cache, owner field, or terminal abort signal, call
`materializeErrorStack(error)` from `openclaw/plugin-sdk/error-runtime`. It formats
lazy stacks throughout the nested error graph so captured frames can release
request data, while preserving error identity, messages, codes, and causes.
Formatting is best effort for immutable errors and custom stack accessors.

Use `attachErrorDiagnostic(error, text)` from `openclaw/plugin-sdk/error-runtime`
to attach supplemental operator diagnostics to a thrown error without changing
its identity, message, or failure classification. Mask opaque credentials first;
the helper also redacts recognized secrets and retains at most 2,048 characters.
`formatErrorMessageForDisplay(error)` includes the nearest attached diagnostic
through nested causes and aggregates. Use it only at terminal display boundaries,
never for retry or authentication decisions. Agent lifecycle errors and terminal
CLI logs render these diagnostics automatically; successful runs remain quiet.
Native RPC error messages retain their original text; `agent.wait` renders the
supplemental diagnostic at its terminal result boundary.

For a known human-action repair on an error that must keep its existing fallback
classification, `attachErrorDiagnostic(error, safeMessage, { userMessage: true })`
also declares a public explanation. Core sanitizes it before displaying or saving
it, and exposes it only if the operation still fails. The same annotation store
keeps this explanation separate from later private diagnostics. Ordinary
annotations remain operator-only. Use this opt-in only for an owner-established
repair, never for an unknown failure or a wait/retry suggestion; it does not
change the error's identity, message, code, retry policy, or configured fallbacks.

Channel plugins must admit authenticated agent turns through their injected
`api.runtime.agent.runCommandFromIngress(options, runtime)` capability. A named
`options.messageChannel` must be a channel the calling plugin registers. Owner
authority for a named channel comes from its authenticated `runContext.senderId`
when `commands.ownerAllowFrom` lists that sender. A plugin-supplied
`senderIsOwner` claim is ignored for named channels and logs a deprecation
warning. Plugins without a channel, such as phone, meeting, and FaceTime
bridges, omit `messageChannel`; bundled or trusted official plugins may mark
their authenticated sender as owner. Other turns remain guests.
`options.toolBindings` may scope only tools the calling plugin declares in
`contracts.tools`. The public `agentCommandFromIngress` SDK helper never accepts
a caller-supplied owner claim.

`consultRealtimeVoiceAgent` from `openclaw/plugin-sdk/realtime-voice` accepts
`runner: "agent-turn"` to run the consult as a turn of the consult session through
`runCommandFromIngress`. The agent's runtime selection (including Claude CLI),
fallbacks, and tool policy then apply as they do for a typed message. The default
`runner: "embedded"` runs `runEmbeddedAgent` on the given provider and model.

Model-picker integrations use two focused runtime subpaths. Import the typed
`ModelPickerAction` and `ModelPickerCapabilityProfile` contracts from
`openclaw/plugin-sdk/interactive-runtime`. Import
`applySessionModelSelection(...)` and its result types from
`openclaw/plugin-sdk/model-session-runtime`; this is the live-session mutation
interface, including its authoritative conflict check and post-commit effects. The
lower-level `applyModelOverrideToSessionEntry(...)` helper is not a picker
persistence API.

Model selection preserves the saved thinking preference; execution clamps it to
the selected model's supported levels. `thinkingRemap` is no longer emitted in
the selection result. Its optional type remains deprecated until the next SDK
major version. Session rows expose the saved request as `thinkingLevel`.
`sessions.patch` returns that preference in `entry.thinkingLevel` and the
execution level in `resolved.thinkingLevel`.

Use `applyModelOverrideWithAuthProfileCompatibility(...)` only as the direct
persistence fallback when a channel callback cannot enter the full live-session
transaction and already owns an atomic stored session-entry patch. Pass the
active config, resolved agent directory, entry, effective provider before the
change, and validated selection. The helper mutates that entry only: it keeps a
pinned auth profile when its recorded credential provider or configured alias is
compatible, clears an incompatible pin, and enforces the model-selection lock.
The caller still owns model allowlist validation, atomic persistence,
`markLiveSwitchPending`, and any post-commit effects. Prefer
`applySessionModelSelection(...)` whenever the full transaction is available.

In an async session-entry patch, prepare an existing auth pin with
`await prepareAuthProfileProvider({ agentDir, profileId })` from the same subpath
and pass its result as `recordedProvider`. This reuses the runtime snapshot or
reads persisted credentials through the auth owner. Pass the result even when
its `provider` is `undefined`: it records completed preparation and prevents a
synchronous fallback lookup. Skip preparation when the entry has no auth pin.

Model-picker actions carry only bounded snapshot and catalog tokens. Channel
actor identity, source-message binding, and serialized callback data stay in
the channel's private authenticated envelope. Channel codecs opt into resolving
these actions with `{ modelPicker: true }`; channels without a picker
capability continue to reject the action instead of treating it as an opaque
callback.

Use inbound `botLoopProtection` facts for bot-authored inbound messages. Core applies the shared in-memory sliding-window guard before session record and dispatch, without tying the policy to one channel. The guard tracks `(scopeId, conversationId, participant pair)` keys, counts both directions of a pair together, applies a cooldown once the window budget is exceeded, and prunes inactive entries opportunistically. Retryable transports should also supply a stable `eventId`; replaying an accepted event while it remains in the active window does not consume another budget slot. Suppressed events add no retained event-identity state.

Channel plugins that expose this behavior to operators should prefer the shared `channels.defaults.botLoopProtection` shape for baseline budgets, then layer channel/provider-specific overrides on top. The shared config uses seconds because it is user-facing:

```typescript
type ChannelBotLoopProtectionConfig = {
  enabled?: boolean;
  maxEventsPerWindow?: number;
  windowSeconds?: number;
  cooldownSeconds?: number;
};
```

Pass normalized bot-pair facts with the resolved turn. Core resolves defaults, unit conversion, and `enabled` semantics:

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

Use `performance.now()` for process-local elapsed measurements and budgets.
Remaining time may be fractional; retain the operation's expiration, timeout
normalization, and integer rounding policy. Never persist monotonic readings or
send them as epoch timestamps. Persisted times, user-facing dates, and
cross-process deadlines stay wall-clock values; translate an incoming epoch
deadline into a local budget once when admitting the work.

`openclaw/plugin-sdk/time-runtime` exports
`raceWithTimeout(operation, timeoutMs, onTimeout, { ref?, signal?, onAbort? })`. Pass an existing
promise, or a function returning a promise when the timer must start before the
work. The timeout callback returns a fallback or throws the caller's error.
Delays use native `setTimeout` semantics; the timer keeps the process alive
unless `ref` is `false`, and is cleared when the race settles.

When `signal` is supplied, the same wait owns cancellation and clears both the
timer and listener on any outcome. `onAbort(signal)` returns a fallback or throws
the caller's error; the default throws an `AbortError` with the signal reason as
its cause. The operation comes first in the promise race, including when both
inputs have already settled. Check an existing abort before calling if it must
prevent an operation factory from starting.

`racePromiseWithAbortSignal(operation, signal?, createError?)` from the same
subpath bounds observation by caller cancellation. An already-aborted signal
wins over an already-settled promise. By default it rejects with an `AbortError`
whose cause is the signal's reason; `createError(signal)` can preserve a
transport's existing cancellation error. The helper removes its abort listener
when the race settles and observes late source rejections. A function returning
a promise starts after the abort listener is registered; an already-aborted
signal prevents that function from starting.

Neither helper cancels the underlying operation or certifies that cleanup has
finished. Keep resource settlement, authority checks, and abort side effects
with the operation's lifecycle owner.

### Stage timing diagnostics

`openclaw/plugin-sdk/time-runtime` exports `createStageTimingTracker(now?)` and
`formatStageTimings(stages)`. The tracker records rounded, nonnegative
`durationMs` and `elapsedMs` values. `mark(name)` measures since the previous
mark; `measure(name, run)` and `measureSync(name, run)` record explicit spans,
including failed work, and preserve the callback's result or error. Measured
spans do not advance the checkpoint used by `mark`.

`snapshot()` returns `{ totalMs, stages }` with a copied stage array. The optional
clock defaults to `Date.now`. Formatting produces comma-separated
`name:durationMs@elapsedMs` entries (with `ms` units) or `none`. Callers retain
ownership of log labels, warning thresholds, and when to emit a summary.

For process-scoped performance logging,
`openclaw/plugin-sdk/diagnostic-runtime` exports
`areDiagnosticsEnabledForProcess(): boolean` and `createSubsystemLogger`. This
focused entrypoint does not load live session diagnostics or network dispatcher
configuration during plugin descriptor registration. The predicate reads the current process-wide
diagnostic setting; `isDiagnosticsEnabled(config)` instead reads the supplied
configuration snapshot. Neither function changes the setting or enables an
exporter. Combine the process predicate with the selected log level before
collecting diagnostic-only state:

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
content-free, and preserve the operation's result if the diagnostic sink fails.
This predicate does not enable or authorize [audit identity collection](/gateway/audit).

`normalizeDiagnosticTraceContext(value)` validates unknown trace fields and returns only the
recognized context fields, or `undefined` when any supplied field is invalid. It does not
generate IDs, change casing, or establish that an event is trusted.

`onInternalDiagnosticEvent(listener, interest?)` filters events before copying
their payload for the listener. `include` and `exclude` apply to every event;
the optional `includeTrusted` list further restricts only events marked trusted
by the dispatcher. Omitting it preserves existing behavior, and an empty list
accepts only untrusted events that pass `include`/`exclude`. Event payload fields
cannot override the dispatcher's trust metadata. Accepted plain event payloads
share one frozen snapshot across listeners in a dispatch. Plain private listener
data also shares a frozen snapshot among interested trusted listeners, with
listener-specific host attribution in a frozen shallow copy. Payloads with mutable
opaque values (such as Maps or Dates) retain individual copies. Absent private data
uses a shared frozen empty payload, including for
OTel listeners without host-plugin attribution. Listener mutations remain isolated
from other listeners and producers; filtering does not change diagnostic collection
or queue behavior.

## Darwin process inspection

Use `openclaw/plugin-sdk/process-runtime` for macOS process observations.
This is a breaking Plugin SDK change: `DarwinProcess.uid` is replaced by
`owner: "same" | "different" | "unknown"`. Replace comparisons such as
`row.uid === process.getuid()` with `row.owner === "same"`; unknown ownership
does not authorize cleanup.
Core cleanup and plugins share this owner. `readDarwinProcessSnapshot(deadline, pids?)`
returns PID, parent PID, process group, state, ownership (`same`, `different`, or
`unknown` relative to the observer), and an opaque `startedAt`
identity. Omitting `pids` requests all start identities and can fail for other users.
Prefer `readDarwinProcessTree(deadline, roots)` for containment: it reads complete
process topology, then start identities only for the roots, their descendants,
and the observer. An inaccessible relevant process still fails inspection. Start identities preserve the
normalized UTC `ps lstart` format across Node and Bun so retained registrations
remain comparable after runtime switches. They have second granularity; use a
command fingerprint when authorizing cleanup of a retained PID.
`readDarwinProcessCommandLine(pid, deadline)` returns joined arguments and never reads
process environment values. Deadlines use `performance.now()` milliseconds.

Node and Bun use the pinned proc-safe native census and argument reader, so neither
operation executes `ps`, including inside macOS Seatbelt sandboxes. Unreadable
topology fails the census; unrelated unreadable birth identities do not prevent
inspection of a selected tree. There is no fallback from failed native inspection to `ps`.
A missing PID is omitted, while `DarwinProcessInspectionError.reason` distinguishes
`permission`, `deadline`, and `unavailable`; its `code` is respectively `EPERM`,
`ETIMEDOUT`, or `EIO`. Callers must not treat these errors as
proof that a process or integration is absent.
