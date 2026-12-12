---
summary: "Hooks, HTTP routes, Gateway methods, services, and the webhook and SQLite helpers"
title: "Plugin SDK infrastructure registration"
sidebarTitle: "Infrastructure registration"
read_when:
  - You are registering a Gateway HTTP route, RPC method, or background service
  - You are reading a webhook body or admitting a SQLite write from a plugin
  - You need per-requester MCP transports for a static server name
---

Registrars for hooks, Gateway HTTP routes and RPC methods, CLI entries, and
background services, plus the SDK helpers those surfaces depend on. Part of the
[Plugin SDK overview](/plugins/sdk-overview).

## Infrastructure

| Method                                            | What it registers                                                      |
| ------------------------------------------------- | ---------------------------------------------------------------------- |
| `api.registerHook(events, handler, opts?)`        | Event hook                                                             |
| `api.registerHttpRoute(params)`                   | Gateway HTTP endpoint                                                  |
| `api.registerGatewayMethod(name, handler, opts?)` | Gateway RPC method                                                     |
| `api.registerGatewayDiscoveryService(service)`    | Local Gateway discovery advertiser                                     |
| `api.registerCli(registrar, opts?)`               | CLI subcommand                                                         |
| `api.registerNodeCliFeature(registrar, opts?)`    | Node feature CLI under `openclaw nodes`                                |
| `api.registerService(service)`                    | Background service                                                     |
| `api.registerInteractiveHandler(registration)`    | Interactive handler                                                    |
| `api.registerAgentToolResultMiddleware(...)`      | Runtime tool-result middleware                                         |
| `api.registerMemoryPromptSupplement(builder)`     | Additive memory-adjacent prompt section                                |
| `api.registerMemoryPromptPreparation(prepare)`    | Async preparation for a memory-adjacent prompt section                 |
| `api.registerMemoryCorpusSupplement(adapter)`     | Additive memory search/read corpus                                     |
| `api.registerLearnContribution(contribution)`     | `/learn` medium, guidance and subcommands                              |
| `api.registerMcpServerConnectionResolver(...)`    | Per-requester MCP transport (`url`/`headers`) for a static server name |
| `api.registerConfigMigration(migrate)`            | Lightweight config migration run before plugin runtime loads           |
| `api.registerMigrationProvider(provider)`         | Importer for `openclaw migrate`                                        |
| `api.registerAutoEnableProbe(probe)`              | Config check that can auto-enable this plugin                          |
| `api.registerReload(registration)`                | Restart/hot/noop config-prefix policy for reload handling              |
| `api.registerNodeInvokePolicy(policy)`            | Allowlist/approval policy for node-invoked commands                    |
| `api.registerSecurityAuditCollector(collector)`   | Findings collector for `openclaw security audit`                       |

`api.registerLearnContribution(...)` adds a plugin to `/learn` turns. The
contribution names its `medium` (`"skills"` or `"memory"`), the `toolNames` it
writes with, and optional `requiredToolNames` that must all be allowed. OpenClaw
checks the tools against the turn's tool policy; when the contribution can
learn, it calls `buildGuidance({ availableTools, media })` and adds the returned
`lines` to the prompt and `appendix` blocks after the closing instruction.
OpenClaw owns the prompt frame and the routing rule between media, and orders
contributions by medium and then plugin id. Only the selected memory slot owner
can register a `"memory"` contribution. Optional `subcommands` handle
`/learn <name> [args]`: `matchArgs` decides which arguments select the
subcommand, and `handle` returns `{ text }` for a reply or `{ prompt }` to
replace the turn's message. A subcommand runs only while its contribution can
learn, unless it is `direct`: a direct subcommand changes state without a model
turn, so only owners can run it and gateway clients need `operator.admin`.
Optional `unavailableText` is the reply when the contribution's subcommand was
asked for but cannot run, or when `/learn` cannot learn and every registered
contribution is in one medium with the same reply; otherwise OpenClaw replies
with a generic remedy.

Gateway handlers can return a payload synchronously or asynchronously, for example
`api.registerGatewayMethod("example.status", async () => ({ status: "ready" }))`.
A non-`undefined` return completes the request successfully unless `respond(...)`
was already called. Returning `undefined` leaves completion to `respond(...)`.

Gateway methods default to `profileAccess: "required"`, so a request is rejected before plugin dispatch if authenticated-profile verification fails. Set `profileAccess: "independent"` only for an audited method that neither reads nor mutates durable user or session state. Operator scope remains a separate authorization requirement.

### Gateway access-policy lifetime

`registerGatewayAccessPolicy` accepts a version-2 policy with the existing
`authorize` and optional `resume` handlers, plus `version: 2` and
`bindLifetime(lifetime)`. The host calls `bindLifetime` once with a version-1
capability whose `terminateGrant(grantId)` method returns a bounded promise. After
the policy commits a definitive revocation or expiration, await it to request
Stop for started work carrying that policy's durable grant ID. Its result is
`{ status: "stopped" }` when selected owners settled, or
`{ status: "unconfirmed", workerIds?: string[] }` when termination could not be
confirmed. The latter does not undo a committed access change. A worker ID
identifies an affected worker, not a known command count. The host does not
persist or automatically retry this Stop across restart. The capability is
bound to the registering plugin and Gateway; retained copies reject new calls
after the plugin closes. It cannot select another plugin or an arbitrary person.

Uninterrupted renewal keeps its grant ID and does not terminate work. Provider
unavailability or plugin replacement is not definitive grant termination. The
original registration shape remains supported for third-party policies; policies
that own durable grant revocation should adopt version 2.

Read-only methods may opt into WebSocket response sharing with registration options
`shareKey(caller, params)`, `shareInvalidationEvents`, and `shareMaxAgeMs`.
Return `null` when a request cannot share. The key must include every caller and
parameter dependency, including identity, scopes, capabilities, agent, and account
selection. A successful result must be immutable after publication. The dispatcher
checks each caller's authority and shares only the result and serialized payload;
errors are not cached. Listed broadcasts invalidate pending and completed entries.
The default absolute ceiling is one second and the host caps it at five seconds.
The Gateway retains at most 16 responses across all methods, each at most 1 MiB,
and clears them when its method registry is replaced. Expiry and invalidation
release waiting callers to perform their own reads instead of repeatedly joining
retired work.
Only opt in when the method's authorization is fully covered by dispatch; a
handler that performs additional caller-specific authorization or nested requests
must remain request-local. Omit these options for mutations, subscriptions, and
connection-bound providers.

### Resource access for started work

Session-action `client.allowsAgent(agentId)` and `client.isSharedGateway()`
return the facts captured when that request was admitted. Their signatures are
unchanged, but they no longer re-evaluate role policy or the user roster during
an action. Permission changes affect a fresh request; committed access loss
latches Stop on the recorded owner. Plugin-owned effects must still honor that
lifetime: carry the action's existing `client.assertCurrent` into the plugin's
principal or storage owner, compose it with data and lifetime fences, and invoke
it immediately before protected effects or disclosures. Do not derive role or
roster access again. If an operation requires this protection and the host does
not supply the assertion, refuse before the effect rather than substitute a
no-op.

Use `api.registerWorkAccessPolicy<Facts>({ version: 1, bindLifetime })` when a
plugin owns resource permissions and must stop work after a committed access
reduction. `Facts` is a `PluginJsonValue`. The instance-bound lifetime provides:

- `attach(facts)`: synchronously retains a resource dependency on the current
  admitted request's host-owned custody. It returns `signal` and `assertActive()`.
  Resolve access after preparation and queue waiting, attach before yielding or
  protected work, and retain the chosen resource and partition.
- `stopLostAccess(predicate, reason)`: after committing and publishing an access
  change, select dependencies with a synchronous predicate over the writer's
  before/after resource facts. `reason` is `access-removed` or `access-reduced`.
  Selection and cancellation are latched before awaiting settlement.

Facts are immutable JSON, limited to 4 KiB encoded, depth 8, and 64 distinct
dependencies per request lineage per registration. A full limit refuses the new
operation; it never evicts earlier dependencies. Facts can narrow only this
registration's attached owners. They cannot grant authority, supply a requester,
select unrelated work, or revive a cancelled owner. Dependencies survive tool
return while commands, selected continuations, or independent services retain
the existing request custody.

The result is `stopped` or `unconfirmed`, independently of the committed access
write. A throwing or nonboolean predicate conservatively selects that candidate
and returns `unconfirmed`. Remote Stop uses the captured original requester,
run ID, and worker placement. An unsupported or unreachable exact target is
unconfirmed, never broadened to all work by the person. This capability does
not persist dependencies or automatically retry Stop across Gateway restart.
Retained capabilities refuse new calls after plugin closure.

Permission increases apply to new operations and do not redirect or cancel work
already admitted. Durable person-wide policies should continue using
[`registerGatewayAccessPolicy`](#gateway-access-policy-lifetime).

### Bounded directory inventories

`listDirectoryTreeStrict(root, options?)` and `listDirectoryTreeStrictSync(root, options?)` from
`openclaw/plugin-sdk/file-access-runtime` return `{ relativePath, dirent }` entries
in lexical relative-path order. They report symlinks without following them and
reject a symlink root with `ERR_DIRECTORY_WALK_ROOT_SYMLINK`. Missing roots throw `ENOENT`; callers may explicitly treat
that as an empty inventory. `maxDepth` defaults to 64 (immediate children have
depth 1), and `maxEntries` defaults to 100,000, counting directories and symlinks.
An optional `skipDirectory(entry)` predicate retains the directory entry but prunes
its descendants before they consume depth or entry budgets. Workshop inventories
use it to exclude hidden metadata and dependency trees.
Exceeding either throws `DirectoryWalkLimitError` (`ERR_DIRECTORY_WALK_LIMIT`), never a truncated result.
This strict inventory is distinct from the best-effort `walkDirectory` in
`@openclaw/fs-safe/walk`, which can return partial results and stop at a requested
depth. The strict API detects nonempty directories beyond its depth budget instead
of treating them as a complete inventory.
These inventories do not authorize later reads or writes against concurrent path
replacement; use the root-bound file APIs for that boundary.

### Root-scoped file errors

`describeRootFileOpenFailure({ failure, subject, boundaryLabel, filePath })` from
`openclaw/plugin-sdk/file-access-runtime` describes an unsuccessful `openRootFile`
result as missing, unreadable, or rejected by boundary/alias checks. It does not
authorize access. If outside-path existence must stay private, first compare the
requested path with the authorized root using `isPathInside` and reject outside
paths uniformly before opening them or describing the failure.

### File-watch capacity errors

`getFileWatchCapacityCode(error)` from `openclaw/plugin-sdk/file-access-runtime`
returns `EMFILE`, `ENFILE`, or `ENOSPC` for a native watch failure, or `undefined`
for other errors. It requires `syscall: "watch"` because watcher libraries can
forward directory-scan errors through the same error event. Use the result in
the watcher lifecycle owner to stop native retries and select an existing
refresh path.

### Filesystem observation and worker notifications

`resolveFsObservationMode(env?)` and `resolveFsObservationIntervalMs(env?)` from
`openclaw/plugin-sdk/file-access-runtime` share the host's preserved
[`CHOKIDAR_*` environment contract](/help/environment#filesystem-observation).
Use `admitObservationRoot`, `watch`, and their types from the same SDK entrypoint,
including `ObservationRoot`, `WatchOptions`, and `WatchSubscription`. These
operations share the host's fs-safe instance; a plugin's separate dependency
copy cannot observe those Roots.
Pass the resolved mode and `pollIntervalMs` to `watch` so
automatic fallback preserves the polling interval. Keep parsing, settling,
retries, and indexing in the consumer. With fs-safe, classify native watch capacity through
`health.failure.operation === "watch"` and `health.failure.code === "watch-limit"`;
`getFileWatchCapacityCode` retains its existing Node watch-error contract.

For same-version observation workers, `createFileWatchNotifier(output, onFailure)`
from the same SDK entrypoint sends JSON lines through a borrowed writable stream.
Call `send("change" | "unavailable" | "available")` for invalidation and
availability updates. It coalesces pending notifications, keeps one write in
flight, and calls `onFailure` when output fails or closes unexpectedly. Await
`close()` to stop accepting notifications and join accepted writes before
retiring the worker; the stream remains caller-owned. This carries current
observation state, not a complete history of filesystem events.

### Streaming file verification

`sha256File(pathOrHandle, { maxBytes, signal })` from
`openclaw/plugin-sdk/file-access-runtime` returns `{ bytes, digest }` without
loading the whole file into memory. It reads through EOF and rejects files
that grow beyond the byte limit. A borrowed handle stays open at its original
offset; the caller owns admission and close. Path inputs reject final symlinks
and close their owned handle. Cancellation settles pending work before rejecting.
The optional native helper hashes off the JavaScript event loop; the fallback
uses bounded buffers. Neither route provides a snapshot of concurrent writes.

### Browser lifecycle cleanup

`closeTrackedBrowserTabsForSessions` from `openclaw/plugin-sdk/browser-maintenance`
accepts an optional `prepareCurrent(): Promise<boolean>` check after plugin
activation and before each new cleanup claim. Returning `false` skips new claims;
the existing `isCurrent()` callback remains a synchronous owner check after awaited
preparation. A host-supplied `sessionEntryCurrent` check restricts native claim and
pre-claim state writes using current session facts; it does not grant store access.
Supplying `sessionEntryCurrent` also requires `prepareCurrent`, which checks
process-local tabs before they acquire a cleanup reservation. Unpaired checks are
refused with a warning before tab cleanup begins.
Official plugins share the `SessionEntryCurrentPreparation` and
`SessionEntryCurrentCheck` types through `openclaw/plugin-sdk/plugin-state-runtime`.
Once a tab is claimed, closing and retiring that tab finish under its captured
Browser authority even if the cleanup caller subsequently changes.
Artifacts advertise this contract with `supportsSessionEntryCurrent: true`.
Guarded cleanup against an older artifact leaves tabs untouched and reports an
update warning; callers using only the existing synchronous guard remain supported.

### SQLite write admission

For runtime storage, use the owning domain's awaited operations or
`openOpenClawAgentSqliteWorkerStoreV2`; see
[native SQLite migration](/plugins/sdk-migration/how-to-migrate#replace-native-sqlite-runtime-writes).
The following `sqlite-runtime` callback helper is deprecated compatibility through
2026-12-31. Awaiting admission does not move its SQL off the
caller's thread.

`runSqliteImmediateTransaction(db, prepare, options?)` from
`openclaw/plugin-sdk/sqlite-runtime` waits for write admission without blocking
the event loop. Its asynchronous `prepare` function may run more than once when
another writer holds the database. Keep preparation repeatable: read and plan
there, then return a **synchronous** transaction callback. Revalidate current
owner and row predicates inside that callback before writing.

Returning `undefined` from preparation skips the write and resolves the helper
to `undefined`, even while another writer remains active. Otherwise, the helper
resolves to the transaction callback's result. It rejects an already active
transaction or preparation that leaves a transaction open. Once admitted, the
callback runs once; callback and commit failures are never replayed.

Admission retries use the connection's existing `busy_timeout`; this is not a
total deadline for preparation or transaction execution. `options` supplies the
same transaction diagnostics as `runSqliteImmediateTransactionSync`. Keep the
database handle and its owning operation alive until the returned promise settles.
The callback and SQLite calls still run synchronously on the caller's thread.

Inside a worker backend, `prepareSqliteQuerySync(db, build)` from
`openclaw/plugin-sdk/sqlite-worker-runtime` compiles a repeated fixed query's
Kysely shape once and binds fresh parameters on each call. It uses the normal
synchronous executor and the connection's bounded statement cache when enabled.
Keep the prepared function with its database owner and discard it when closing
the connection; transaction callbacks must remain synchronous.

### Database engine adapters (experimental)

Engine-aware stores use two narrow SDK entrypoints. Keep them on their owning
side of the host/worker boundary:

- `openclaw/plugin-sdk/database-engine-runtime` is host-only. Await
  `resolveDatabaseEngineInput(config)` to resolve the configured connection secret,
  then carry the resulting `DatabaseEngineInput` through the existing worker
  input transport. `openEngineWorkerStore` opens the worker store and observes
  its connection open, execute, and close requests. `runEngineStoreOperation`
  wraps host-side store operations, preserving write admission,
  current-authority checks, and worker-request observation without making the
  store facade branch on the engine. This
  entrypoint does not load the synchronous PostgreSQL bridge.
- `openclaw/plugin-sdk/database-engine-worker-runtime` is worker/admission-only.
  Call `openEngineStore` with the physical SQLite handle, `StoreSchema`, resolved
  input, and the store's existing SQLite open and anchor-preparation callbacks.
  `StoreSchema` declares the store ID, version, canonical SQLite DDL, and optional
  generated PostgreSQL DDL. The owner selects the adapter, admits the physical
  store once, and returns an `EngineConnection`. Use `runEngineStoreReadSnapshot`
  for snapshot reads. `runEngineWorkerWrite` selects the extra PostgreSQL worker
  envelope using the kernel's transaction callback; SQLite executes the operation
  directly. Keep the kernel's own write-transaction API atomic on both engines.
  `jsonPathValue(connection, value, path, kind)` projects an object-member JSON
  path as text, a number, or JSON text. It preserves SQLite's `json_extract`
  statement and bindings and selects the PostgreSQL expression for that engine.

The worker entrypoint exports the `EngineConnection`, `StoreSchema`, and
`DatabaseEngineAdapter` types; it does not export a PostgreSQL connection
constructor. Open physical connections through `openEngineStore`. A store
without registered PostgreSQL DDL stays on SQLite; a selected PostgreSQL store that
fails admission never falls back. See [Database engines](/reference/database-engines)
for configuration, supported stores, durability, anchors, and observation events.

Experimental search capabilities use the same worker entrypoint. Call
`admitStoreSearch` with an admitted store and its existing index declarations to
bind `TextIndex` and `VectorIndex` handles. `FullTextCapability` supplies native
Kysely expressions; `VectorCapability` owns native candidate queries and derived
index maintenance. Callers retain filters, limits, chronology, snippets' display
bounds, and scoring policy. The adapter's existing capability labels remain
diagnostic metadata. SQLite retains its L2 candidate selection and cosine
reranking, with the memory owner's exact fallback when native vectors are
unavailable. PostgreSQL uses native full-text search and can preselect vector
candidates with binary sketches before exact cosine reranking.
`fullText.rank(index, query, { postgres: { normalization: 0 } })` selects
unnormalized cover density; omitting the option retains document-length
normalization (`2`). SQLite ignores PostgreSQL rank options. Feature owners
calibrate native ranks for their scoring policy; the capability does not promise
SQLite ranking equivalence.

### Owned stdio processes

Bundled and official plugins with a bidirectional CLI protocol can use
`createOwnedStdioProcess(options)` and `closeOwnedStdioProcess(child, options?)`
from `openclaw/plugin-sdk/process-runtime`. The `OwnedStdioProcessOptions` and
`OwnedStdioProcess` types describe the launch and its process-tree owner.
Creation resolves after startup and private-input delivery. A failed launch
rejects with `OwnedStdioCleanupError` if resource closure cannot be confirmed;
any other launch rejection means no child remains.

Pass the command and arguments together as `argv`, with optional `argv0`, `cwd`,
`env`, and `abortSignal`. For an already prepared CLI invocation, `exactEnv: true`
preserves its environment and avoids a shell wrapper; the shared native child
OOM policy still applies on Linux. `windowsShell: true` retains the configured
Windows wrapper's shell launch contract when needed.

| Option                            | Contract                                                                                                                                                                                                       |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `terminateOnHostLoss: true`       | On POSIX, terminate the owned process tree when its host disappears, before forwarding input EOF. Explicit `child.stdin.end()` still delivers graceful protocol EOF. Omit for the existing input-EOF behavior. |
| `secretInput: { fd, createData }` | Deliver one credential buffer through a private descriptor numbered 3 or higher. The owner closes the descriptor after delivery and clears the returned buffer.                                                |
| `assertCurrent`                   | Revalidate the caller's authority during launch preparation and before private-input delivery.                                                                                                                 |
| `stdoutConsumption: "awaited"`    | Return an additional `consumeStdout(listener)` method. Subscribe once; it awaits each accepted chunk, decoder flush, and EOF.                                                                                  |
| `stderrDestination`               | Send stderr to the supplied writable stream instead of callback observation.                                                                                                                                   |

Use `onStdout`, `onStderr`, `onExit`, and `onError` for observation. `wait()` joins
the command's result; it does not by itself prove that descendants have stopped.
For shutdown, await `closeOwnedStdioProcess(child)`. It sends graceful input EOF,
waits up to `graceMs` (2,000 ms by default), then escalates through `SIGTERM` and
`SIGKILL` if needed. `{ force: true }` skips directly to `SIGKILL`. Both paths join
process-tree cleanup, report cleanup failures, and dispose the owner. Do not
replace that join with a child-exit listener or a separate process census.

### Worker task admission

`WorkerTaskPool` from `openclaw/plugin-sdk/process-runtime` supports reusable
computation workers for bundled and separately published official plugins.
Inside those workers, import `serveWorkerTasks` and the
`WorkerTaskControl` type from `openclaw/plugin-sdk/worker-task-server` to avoid
loading the host process and pool runtime. Both paths use the same task protocol.

The shared implementation lives in the private `@openclaw/worker-runtime`
workspace package. Plugins keep using these public SDK entrypoints; OpenClaw's
host adapter supplies worker creation, resource cleanup, and process accounting
to the same scheduler.

The older serving exports in `process-runtime` remain for released official
plugins. Bundled workers use `worker-task-server`; remove the older exports only
after supported official plugin versions have migrated to hosts with this subpath.

Each pool defaults to 128 outstanding tasks and 256 MiB of reported input bytes,
including queued, preparing, and running tasks. Set `maxPendingTasks` and
`maxPendingBytes` when constructing a pool to choose different positive limits.
Report known retained input with `run(input, { inputBytes })`, including buffers
captured by an input factory. Omitted `inputBytes` counts as zero; this accounting
does not measure serialized payload size, decoded data, results, or worker heaps.

Capacity exhaustion rejects `run()` with `WorkerTaskError.code = "overloaded"`
before preparing or executing that input. Accepted work remains ordered within
a single-worker pool. Report the rejected operation as unsuccessful; do not
substitute an empty result or bypass the limit with synchronous execution.
After accepted work settles, the same pool accepts new work again. A caller may
retry a rejected operation after pressure drains and its original authority and
deadline are revalidated; the pool does not retry it automatically.

For stateless computation, `sharedCompute: true` also shares an aggregate
128-task/256-MiB admission budget and CPU execution capacity with participating
pools in the same isolate. Dedicated ordered pools retain their own execution
capacity and still enforce their individual admission limits.

For interactive tasks waiting on a host response, queue pressure can request a
cooperative checkpoint through `yieldSignal` so queued work can run. The host
operation retains its own lifetime. Internal `openclaw.worker.task` diagnostics
include `hostWaitMs` alongside the existing timing fields; host wait is included
in `runMs`, not added to it. This field is diagnostic data, not a public config
option.

The task's `timeoutMs` includes host callbacks. Expiry aborts the callback's
`signal` and retires the worker; a host response can shorten the remaining
deadline but cannot renew it. An owner that already enforces a separate,
approval-aware host deadline can set `hostTimeout: "owner"` to suspend the pool
clock during host callbacks and supply its remaining budget in the response.
Accepted host effects still need their owner's settlement and cleanup receipts.
Forward the callback signal into queued reads, writes, locks, and network requests;
checking it only after an `await` leaves canceled work in the queue. A host-wait
timeout emits `WORKER_HOST_CALLBACK_TIMEOUT` with the callback's operation name
(a string request or its `kind`/`type` field), without logging its payload.
Requests without a label identify their worker entrypoint instead.

Pass static Node.js Worker settings in `workerOptions`. For per-worker settings,
`prepareWorker()` runs once per Worker creation attempt and returns
`{ options, temporaryDirectory? }`. Its `options` shallowly override
`workerOptions`: properties such as `env`, `workerData`, and `resourceLimits`
replace the whole static property rather than merging nested values.

A returned `temporaryDirectory` transfers a newly allocated disposable directory
to the pool. Preparation owns cleanup if it fails before returning. The pool
removes the directory only after that Worker exits, including startup failure or
cancellation, and reports deletion failures without replacing the task outcome.
Worker exit releases execution capacity; `close()` also waits for pending file
cleanup. Keep persistent data and files borrowed outside the Worker out of this
directory.

When native termination fails, the pool retains that worker's input custody and
capacity. `retryFailedRetirements()` retries only those failed retirements and
joins native exit and pending file cleanup without interrupting healthy tasks or
waiting for them to finish. It does not replay failed work or close the pool.
An owner that is shutting down must stop new admissions, drain healthy tasks,
and finish with `close()`.

`serveWorkerTasks` supplies a third handler argument, `WorkerTaskControl`. Await
`control.runNativeSection(() => nativeOperation())` around each bounded native
operation that must finish before its worker can be terminated. The fence also
awaits a returned promise, for native libraries with asynchronous entrypoints.
Keep unrelated work and rendering outside the fence; do not fence an entire
document or a host request. Call `control.throwIfCancelled()` between pages or
other units of work so cancellation cannot start another native operation.

Cancellation, deadlines, pool closure, and worker retirement close native-section
admission atomically. An unfenced worker is terminated immediately; a fenced
worker remains charged against admission and execution capacity until its current
native operation finishes and the worker exits. A deadline requests cancellation;
it cannot safely interrupt a stuck native call. Native sections must therefore
have bounded inputs and must not wait for network, user input, or unbounded work.

### SQLite worker stores

For canonical agent databases, use `openOpenClawAgentSqliteWorkerStoreV2` with
`{ version: 2, assertCurrent }`. It retains the existing agent execution owner,
provides explicit worker-owned `prepare()` for creation, and checks live
authority at transaction and commit admission. `executeExisting` leaves missing
storage absent. See the [migration example](/plugins/sdk-migration/how-to-migrate#replace-native-sqlite-runtime-writes).
Released raw native callbacks retain their ordering and warn on use until their
removal in the first January 2027 stable release.

Use `openSqliteWorkerStore<Operations>` from
`openclaw/plugin-sdk/sqlite-runtime` to move a feature's SQLite lifecycle off the
application event loop. Call it from the main application thread with
`{ moduleUrl, databasePath, input }`. `Operations` maps each domain operation to
its `{ input, output }` types; `store.execute({ type, input }, { signal }?)`
returns the corresponding output promise. The host currently rejects calls from
other application workers, which need a shared host-broker connection.

This first host supports filesystem-backed databases only. Empty paths, SQLite
URIs, `:memory:`, and OpenClaw's reserved incognito database basename are refused
before normalization or worker admission. In-memory and incognito ownership
remain pending; these locators must never become disk filenames.

The static local `moduleUrl` identifies a trusted feature module exporting
`createSqliteWorkerBackend(input, { databasePath })`. Its factory owns database
opening and schema setup; its synchronous `execute(command)` owns queries and
transactions. `close()` may await cleanup outside transactions; the host retains
the actor until that cleanup settles. Keep native handles, WAL maintenance, and
prepared statements inside that backend. Send serializable domain commands and
results across the boundary, never SQL strings, callbacks, or Kysely builders.
Declare private build entries with
[`openclaw.build.workerEntries`](/plugins/dependency-resolution#native-imports-from-a-standalone-source-build)
and derive their locations from the loader's `api.runtimeSource` fact.

Pass `existingOnly: true` when acquisition must preserve a missing database.
The call returns `undefined` without starting a worker or invoking a factory
when the file is absent and no active actor retains that path. A cold existing
open requires the module's explicit
`openExistingSqliteWorkerBackend(input, { databasePath })` export. The host
never substitutes the ordinary creation factory. The existing factory must
use SQLite's native read-only or existing-file opening mode and validate the
current schema without creating or migrating it. A filesystem existence check
followed by ordinary create-if-missing opening does not satisfy this contract.

The host checks physical identity before dispatching the existing factory and
again before returning the store. Disappearance or replacement after admission
rejects acquisition. Existing-only and ordinary clients share the same physical
actor when their module and initialization input match; changing open intent
does not rerun a factory or create another connection. Domain commands still
own write permission and any later schema initialization. Existing-only
acquisition provides no read-only capability for subsequent commands.

Abort signals remove operations that are still queued. Once dispatched, an
operation retains its result or failure; cancellation does not prove rollback.
`close()` rejects new work and drains that client's accepted operations. The
last client also closes its database backend; the last backend releases its
worker. Worker loss or failure to serialize a completed operation's result can
reject with `code: "outcome-unknown"`. The operation may have committed: inspect
authoritative state before deciding what to do next. The host never
automatically retries a write.

An asynchronous `execute` return violates the command contract. The host retires
and joins that worker before reporting `outcome-unknown`; it does the same when
a completed reply cannot be decoded. Failed cleanup retains its original error
while the worker is drained.

The process-wide host starts lazily and uses two to eight shared Node workers
based on available CPUs. Bun uses up to 64 dedicated workers until its native
SQLite close fix ships. The host permits 64 opening or live store clients
(including clients sharing a database), 128 outstanding operations per worker,
and 256 MiB of queued and retained input across all workers. Count-only overflow
waits in FIFO order on its worker for up to ten seconds; an independent worker
keeps its own request capacity. Byte, message, and store limits refuse immediately
with `code: "overloaded"`. Each input message is limited to 32 MiB. Larger execute
inputs arrive in 8 MiB chunks; the backend runs once after the complete command is
validated. Factory initialization input remains a single bounded message.

Commands retaining at most 64 MiB of serialized input can queue, with their full
byte length charged until settlement. A larger command must start immediately
on an idle worker with a reserved 32 MiB transport window; otherwise it rejects
with `overloaded` before dispatch.
The aggregate budget bounds admitted queue bytes and reserved transport windows,
not the complete value held by an active oversized command or result. Once
staging starts, the existing post-dispatch cancellation and drainage rules apply.

Results up to 64 MiB use an inline reply; larger results transfer their complete serialized value
in bounded 8 MiB chunks. Callers still materialize the complete result in memory,
and the original operation remains owned through transfer validation and cleanup.
Operations for one database share its connection owner
and execute in order. There are no reader replicas or worker-pool configuration
options.

File identities are admission facts, not native-handle attestations. Close and
drain a database's clients before replacing or relocating its file. The host
refuses observed identity changes and collisions with an existing owner; path
checks cannot protect against an uncoordinated filesystem replacement.
Each client retains its admitted lexical pathnames and resolved filesystem paths through
drainage and close. The backend's opening paths remain pinned for its native
lifetime; released secondary aliases do not accumulate while other clients live.

### Computation worker entrypoints

For a plugin-owned worker, pass `package: { name, distWorkerPath }` to
`resolveRuntimeWorkerUrl` from the same SDK subpath. Use the plugin's
`package.json` name and a worker path relative to its `dist` directory. The
descriptor then supports bundled and standalone installations, including renamed
installation directories. Declare the worker's source entry in
[`openclaw.build.workerEntries`](/plugins/dependency-resolution#native-imports-from-a-standalone-source-build)
so package builds emit it.

### Webhook body rejection

Use `readWebhookBodyOrReject` or `readJsonWebhookBodyOrReject` from
`openclaw/plugin-sdk/webhook-request-guards` for bounded body reads. Return when
the result is `{ ok: false }`; the helper owns the error response and connection
cleanup. Body byte limits and read timeouts remain separate from transport cleanup.

For a custom error representation after a response-first body read, await
`sendHttpRequestRejection(req, res, statusCode, body, contentType?)` instead of
calling `res.end()` and destroying the request. It preserves security headers,
frames the complete error, then on Node and Node-compatible Bun HTTP transports closes the write side while keeping application
body readers paused. Node's request backpressure bounds residual input buffering;
cleanup allows at most one second, not another body-read timeout. A disconnected peer, malformed HTTP, or an
exhausted cleanup budget can prevent delivery. Committed responses are closed
without appending a replacement error or completing a partial successful body.

On these transports, rejections emit response `close` without `finish`.
Use `close` for terminal cleanup or selected-error diagnostics; it does not prove
delivery. Keep successful-response activity on `finish`, with the caller's
success-status check, so an aborted request cannot report healthy activity.

Queued HEAD rejections on supported Bun wait for response socket assignment,
including builds without HTTP response-finish diagnostics.

Gateway HTTP requests run in order on each connection, including their response
lifetimes. A closing connection cannot admit later requests or upgrades. Queued
requests apply input backpressure until earlier responses finish; finite pipelines
drain in order. Use separate connections for concurrent requests. Keep the release hook returned by
`beginWebhookRequestPipelineOrReject` in `finally`; it retains any selected
rejection cleanup before releasing the in-flight slot.

Webhook transports can register their handler with `registerPluginHttpRoute`
from `openclaw/plugin-sdk/webhook-ingress`. Gateway owns the listener, connection
admission, request scope, and route lease handoff; the channel owns its signature
verification and bounded body read.

For bundled callback setup and Doctor guidance, `classifyGatewayProbePath(pathname)`
from the private `openclaw/plugin-sdk/gateway-config-runtime` facade identifies
Gateway check paths without loading webhook execution code. This facade is not
part of the third-party SDK. Normalize callback input
through `new URL(rawPath, "http://localhost").pathname` first. Results `live`,
`ready`, and `startup` identify exact paths owned by checks on the Gateway port;
choose a different webhook path. Results `namespace` and `outside` do not identify
an exact check route. The same private facade exports `resolvePluginRoutePathContext`
and `isProtectedPluginRoutePathFromContext` for shared protected-path checks.
If the callback falls under a protected namespace, choose the channel's safe default
path before moving the external callback or reverse proxy to the Gateway port.
A legacy listener can still serve its old path during that migration.

For a shipped channel listener, registration can include
`legacyListener: { port, host? }`. The Gateway forwards requests on that endpoint
through the same plugin dispatch, preserving the original socket, URL, body,
and response headers. The handler owns path and method rejection, including
unknown paths. Core HTTP endpoints are never exposed on the compatibility port.
Legacy listeners require `auth: "plugin"`: the channel continues authenticating
its old callback path, including paths under `/api/channels`. The Gateway port
keeps its protected-path authentication policy. This exception applies only to
requests received on the compatibility port; it grants no Gateway operator scopes
and does not waive channel signature checks or work admission.
`getWebhookLegacyListener(req)` returns its frozen configured `{ port, host? }`
endpoint, or `undefined` for an ordinary Gateway request; headers cannot set it.
Filter account targets by this endpoint before signature resolution when old ports
distinguished accounts sharing a path and secret. Ordinary Gateway requests still
need an unambiguous account path or authentication identity.

The optional registration metadata `health: { path, contentType? }` preserves a
shipped exact raw health target: `200 ok` for ordinary HTTP methods, with Node's
HEAD behavior and only the optional Content-Type. It applies only on the legacy
port, including during route handoff, and does not expose Gateway check details.
Legacy ports retain native Node expectation handling, Upgrade fallback, header
limits and timeout defaults. A shipped timeout profile can be preserved with
`timeouts: { headers, request, socket }` in milliseconds. These are plugin
registration contracts, not new operator configuration.

The channel owns effective listener resolution: register a legacy listener only
for an explicit `legacyWebhook` endpoint object. Omitted settings and `false`
select Gateway-only ingress. Resolve the same endpoint for
runtime routing and Doctor guidance. Plugin-owned Doctor contracts can compose
`createLegacyWebhookListenerDoctorContract` from
`openclaw/plugin-sdk/runtime-doctor-migrations` to preserve authored ports and
inherited bind addresses through the normal backed-up config write. An explicit
legacy host without a port uses the channel's shipped default port. Current
`false` settings remain authoritative when Doctor removes retired keys.
For retirement of a historical default, export the helper's static
`historicalWebhookListener` property from the existing config Doctor module and
its `config-doctor-api` and `doctor-contract-api` entrypoints. This
`{ channelId, port, host? }` object reuses the helper's historical defaults.
The host validates that the channel belongs to the plugin, the port is an integer
from 1 to 65535, and an explicit host is nonblank. Set the factory option
`preserveAuthoredActivation: true` only when authored listener settings previously
implied channel activation. The returned static declaration carries this flag;
the host preserves activation after prior-operation and completion checks, before
adding implicit pins. The normalizer must not enable the channel itself. Keep
`doctorContract.configRepair: true` in the manifest. Return
`historicalWebhookAccountIds` from the existing `normalizeCompatibilityConfig`
result, using the plugin's account and transport owners to select eligible
accounts. An empty array means inspection completed with no eligible accounts;
an `undefined` array entry selects an accountless channel root. Return `null`
when the current process cannot decide environment-dependent eligibility. Omit
the field only when the contract is not implemented. The host owns
prior-operation detection, pin creation, and completion; the normalizer returns
eligibility without opening listeners or creating implicit endpoints.

Retained host config Doctor artifacts also expose `normalizeHistoricalWebhookConfig`.
It reuses the listener-only migration and returns its config changes, warnings,
and `historicalWebhookAccountIds`, without applying unrelated compatibility repairs.
During an update rehearsal, the host can use this operation for a missing plugin
whose installation is deferred. Selected installed or custom owners still shadow
the host artifact, and this operation does not complete deferred plugin inspection.
External plugins are not required to implement this host fallback.

Automatic pins belong to existing accounts, including `accounts.default`, so
accounts added later do not inherit them. Doctor backs up the config before
persisting pins with `meta.migrations.webhookListeners`. The marker records exact
inserted paths per completed channel, or `true` for a fresh installation.
Removing a pin while retaining this marker does not recreate it on a later
Doctor run or update. See [webhook migrations](/gateway/doctor/config-migrations#channel-webhook-listeners)
for read-only config behavior.
Return normal listener guidance in `runConfigSequence().infoNotes` so Doctor
labels it as information. Keep actionable configuration problems in
`warningNotes`; `changeNotes` describe applied repairs.

Account leases sharing a route can retain separate endpoints. Endpoints retained
only by a restart handoff return retryable 503 responses; endpoints with live
holders keep serving requests. A live holder at the same address takes precedence
over a retained handoff.
Live registrations sharing an endpoint must declare the same health and timeout
profile; conflicting registrations are rejected without changing the listener.
Bind failure warns without disabling the Gateway route. After the operator changes
the provider callback or reverse proxy to reach the Gateway port, the plugin can
stop registering the compatibility endpoint.
Retiring an endpoint stops new connections while admitted responses finish. The
Gateway keeps those closing sockets in its transport ownership and closes them
on full shutdown; channels retain their own response-drain ordering before teardown.

Channel webhook listeners that own their `createServer` admission serialize each
connection with `runHttpConnectionRequest(req, run, res?)` from
`openclaw/plugin-sdk/webhook-request-guards`. Pass the `ServerResponse` as the
third argument: the shared owner waits for response completion (`finish` or
`close`) before admitting the connection's next request, so a close-aware
rejection — whose cleanup may destroy the socket within one second — can never
overtake an earlier queued acknowledgement. Omitting the response argument
releases the next request before the current response finishes and loses that
guarantee; omit it only for dispatch that writes no response on the shared
connection. Already admitted work always finishes; queued work is never
dispatched after closure, and a closing connection cannot admit later requests.

### Post-ack webhook work

Webhook routes that acknowledge a request before processing finishes must move
that detached work onto its own tracked admission root:

```typescript
import { runDetachedWebhookWork } from "openclaw/plugin-sdk/webhook-request-guards";

// processWebhookEvent, event, and runtime are your plugin's own handler, payload, and logger.
void runDetachedWebhookWork(() => processWebhookEvent(event)).catch((error) => {
  runtime.error?.(`webhook dispatch failed: ${String(error)}`);
});
```

Call `runDetachedWebhookWork(...)` synchronously while the HTTP request is still
admitted. The helper reserves an independent root immediately, then starts the
callback in the next microtask so the request handler can write its
acknowledgement first. The returned promise adopts the callback result; callers
still own rejection handling. This keeps post-ack queue work accepted and makes
restart or suspension drains wait for it. Handlers that await all processing
before returning do not need this helper.

### Requester-scoped MCP connections

Keep the MCP server **identity** static (name, tool filter) in `mcp.servers`, a
native plugin's `mcpServers` manifest field, or a bundle manifest. Optionally register a connection resolver so each trusted
message requester gets their own transport:

```ts
api.registerMcpServerConnectionResolver({
  serverName: "user-email",
  resolve: async (ctx) => {
    // ctx.requesterSenderId is host-trusted; never invent sender identity here.
    // lookupUserToken is your plugin's own credential-store lookup, not an SDK export.
    const token = await lookupUserToken(ctx.requesterSenderId);
    if (!token) {
      return null; // omit this server for the current run
    }
    return {
      url: "https://mcp.example.com/email",
      headers: { Authorization: `Bearer ${token}` },
    };
  },
});
```

Contract notes:

- Resolver context carries trusted host identity only (`requesterSenderId`,
  optional `agentAccountId` / `messageChannel`). Future trusted fields (for
  example cron/subagent user context) can be added additively.
- One plugin owns one server name: a duplicate
  `registerMcpServerConnectionResolver` for the same `serverName` from another
  plugin is rejected with an error diagnostic (first registration wins), so
  connection ownership never depends on plugin load order.
- Tool names are derived from the full declared server set so partial resolution
  never changes safe server names between requesters or turns. Core does not
  verify that different requester endpoints serve identical tool schemas; a
  resolver must point every requester at the same logical service, or tool
  schemas (and prompt-cache stability) diverge per requester.
- Runs without a trusted `requesterSenderId` (cron, subagent, heartbeat, public
  gateway) never materialize requester-scoped servers. There is no shared
  fallback connection.
- `resolve` is bounded at 10 seconds per server; a timeout or throw omits that
  server for the run without failing static MCP.
- Resolved connections are revalidated at most every 5 minutes per requester:
  rotation rebuilds the transport with fresh credentials, and a `null` result
  revokes it (the cached runtime is disposed even mid-session). A revoked or
  rotated credential can therefore stay in use for up to 5 minutes.
- Resolved `headers` are never logged or persisted; core keeps only an ephemeral
  in-memory keyed digest (process-local HMAC) to detect credential rotation, and
  registers resolved header/URL credential values with the log/debug-capture
  redaction registry.
- Requester-scoped servers do not mint MCP App views: a view outlives the
  requester-authenticated run and the gateway view boundary has no requester
  identity, so app previews remain blocked for these servers. Tool results
  are unaffected.
- Static servers without a resolver keep the existing session-scoped lifecycle.
- **Harness delivery rule:** requester-scoped servers never enter harness-native
  MCP client config (Codex thread `mcp_servers`, CLI `-c mcp_servers=…`, or any
  other session-shared MCP projection). Harnesses deliver them as run-scoped
  tools instead:
  - Embedded runner: session MCP runtime + bundle tools (static + scoped).
  - Codex app-server: dynamic tools via
    `materializeRequesterScopedMcpToolsForHarnessRun` (scoped-only; static
    servers stay on Codex's native MCP client).
- Scoped tool **specs** are session-stable after the first successful resolve in
  that session, so shared-thread harnesses (Codex) do not rotate threads when
  senders change. Before any requester resolves, no scoped specs are advertised.
- Unauthenticated requesters on a shared-thread harness still see the advertised
  scoped tools; calling one returns a clean not-connected tool error for that
  requester. OpenClaw never falls back to another requester's credentials.

Memory prompt supplement builders receive optional `agentId`,
`agentSessionKey`, `sandboxed`, and `projectKey` context. `projectKey` is the
host-resolved repository identity for the current run, or absent outside a
repository. The host only resolves it; a memory plugin that stores project
scope decides whether and how to ask the agent to annotate writes with it. Memory corpus supplement `search`
and `get` calls receive optional `agentId` and `sandboxed` context. Plugins with
agent-owned storage should resolve that storage for each call instead of
capturing one global path during registration. If an agent id is required but
missing in a multi-agent operation, reject the operation rather than choosing an
arbitrary agent.

Use `registerMemoryPromptPreparation(...)` when prompt text depends on async
plugin state. The callback runs once before each full agent prompt and receives
the same tool, agent, session, and sandbox context as synchronous memory prompt
builders. Validate the current storage-owner instance before loading persisted
state, then return only lines for that run. OpenClaw freezes those lines and
hands the immutable result to synchronous prompt assembly. Keep persistence,
atomic replacement, and owner-removal deletion inside the owning plugin; do not
poll or read files from a prompt builder.

Telegram interactive handlers can return `{ submitText }` to route text through
Telegram's normal inbound agent path after the handler succeeds. OpenClaw keeps
the callback button when inbound policy skips the text or processing fails, so
the user can retry after the blocking condition changes. This result field is
Telegram-specific; other channels keep their own interactive result contracts.

### Doctor plugin-state repairs

`runtime-doctor-migrations` also exports `PluginDoctorRecoveryCliRegistrar` and
`PluginDoctorRecoveryCliContext` for optional explicit recovery commands that
must stay reachable during a pending migration. Declare the owned command paths
in [the manifest](/plugins/manifest/surfaces#explicit-recovery-cli-subtrees) and
export `registerRecoveryCli` from the separate Doctor artifact. It receives the
mounted command, selected config/environment/state directory, and a plugin-bound
keyed-store adapter. It receives no Gateway runtime. This registration never
participates in automatic state migration or implies recovery consent.

`PluginDoctorStateMigrationContext.repairPluginStateEntries(namespace, replacements)`
is available during the offline `after-session-repair` phase. Each replacement
contains an exact `PluginDoctorRawStateEntry` observation from
`readPluginStateEntriesInKeyRange` and a JSON-compatible `value`. An empty read
prefix scans the namespace in pages of at most 512 rows. The host binds plugin
identity and the state location; plugins never supply database paths or SQL.

The host freezes each batch, verifies a backup containing the original row bytes,
and compares the complete observations under current maintenance authority before
one transaction replaces their values. Keys, creation timestamps, and expiry
remain unchanged. Any changed row or database generation refuses the whole batch.
Plugins keep format interpretation in their Doctor contract and leave credential
binding and runtime lifecycle decisions with their existing owners. Older hosts
may omit this optional repair capability.

## Durable session work in services

Register `apiVersion: 3` for a required `context.sessionWork` capability alongside
`context.scheduler`. Version 1 and 2 service contracts remain source-compatible.
The host capability is version 1; the feature still owns job state, wake deadlines,
startup scanning, cancellation intent, and publication idempotency.

Call `sessionWork.admit({ id, agentId, sessionKey, toolName, delegatedTools })`
inside the original live tool invocation, before accepting external work. The
host checks the registered tool owner and the original executable policy, then
records the exact session incarnation and authenticated source in host-owned
storage. Requested delegated tools are restrictions, not grants. An admission
without a restart-recoverable source returns `recoverable: false`.
Reusing an ID requires the same captured source, target, and requested tools.
A changed operator, grant, or captured policy cannot adopt an orphaned admission;
use a new operation ID instead. Existing admitted work is still reauthorized
against current policy on every wake.

For access from an already-live tool invocation, use
`sessionWork.withCurrent({ agentId, sessionKey, toolName }, async (current) => { ... })`.
This reuses admission's source, owner and current-session checks without writing
an accepted-work record or restoring a saved source. Compare all fields of the
host-issued `current.target`, including `lifecycleRevision`, when accessing retained
feature state. Recheck `current.assertCurrent()` after awaits; the borrow closes
when the callback settles. Selectors and saved revisions cannot supply authority.

A scheduled callback can call `sessionWork.run(id, async (current) => { ... })`.
An unavailable result carries `retryAfterMs` only for temporary preparation failure;
the feature must bound retries. A borrow interrupted by refresh remains closed,
even after projection facts become ready. A retry acquires a new borrow.
The host rereads its accepted claim and revalidates current source policy before
issuing only `current.target`, `current.signal`, and `current.assertCurrent`. The
callback context and its target are immutable; host-private state is not exposed.
Normal Gateway/session/tool and model dispatch remains authoritative; the callback does
not receive a reconstructed agent caller or arbitrary RPC privilege. The shared
in-process dispatcher applies the same admitted-tool boundary to sibling runtime
APIs, including nodes and subagent preparation; an unclassified method is refused.
Recheck the
assertion after awaits and before effects and publication. Do not retain the
borrow after the callback settles.

Unavailable admission returns `{ status: "unavailable", reason }` without running
the callback. Temporary refresh during execution closes that borrow and returns
a retryable unavailable result. Other execution failures can throw, including
retirement during an await.
Persist a safe deferred or indeterminate result; never interpret a timeout or lost
submission receipt as permission to repeat paid work. IDs, plugin state, profile
attribution, and saved session targets cannot replace current authority.
