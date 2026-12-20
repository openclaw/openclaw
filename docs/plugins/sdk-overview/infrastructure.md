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

Telegram handlers registered with `api.registerInteractiveHandler(...)` can set
`textMode: "markdown"` or `textMode: "html"` on `respond.editMessage` and
`respond.reply` to format the response. Omitting `textMode` preserves literal
text. Older OpenClaw hosts ignore the option and display the supplied text
literally. If your plugin requires formatting, require a host that supports
`textMode`. A successful edit or reply alone cannot confirm support.

`api.registerLearnContribution(...)` adds a plugin to `/learn` turns:

| Field                                      | Contract                                                                                                                                                                                                                                                                                         |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `medium`                                   | `"skills"` or `"memory"`. Only the selected memory slot owner can register `"memory"`.                                                                                                                                                                                                           |
| `toolNames`                                | Tools the contribution writes with.                                                                                                                                                                                                                                                              |
| `requiredToolNames`                        | Optional tools that must all be allowed by the turn's tool policy.                                                                                                                                                                                                                               |
| `buildGuidance({ availableTools, media })` | Called when the contribution can learn. Returns `lines` for the prompt and `appendix` blocks after the closing instruction.                                                                                                                                                                      |
| `subcommands`                              | Optional `/learn <name> [args]` handlers. `matchArgs` selects the subcommand; `handle` returns `{ text }` to reply or `{ prompt }` to replace the turn's message. A `direct` subcommand changes state without a model turn, so only owners can run it and gateway clients need `operator.admin`. |
| `unavailableText`                          | Optional reply when a subcommand cannot run, or when `/learn` cannot learn and every contribution shares one medium and reply.                                                                                                                                                                   |

Gateway handlers can return a payload synchronously or asynchronously, for example
`api.registerGatewayMethod("example.status", async () => ({ status: "ready" }))`.
Any other return value completes the request successfully unless `respond(...)` was
already called. Returning `undefined` leaves completion to `respond(...)`.

Gateway methods default to `profileAccess: "required"`, which rejects a request
when authenticated-profile verification fails. Set `profileAccess: "independent"`
only for an audited method that neither reads nor mutates durable user or session
state. Operator scope is still checked separately.

### Gateway access-policy lifetime

`registerGatewayAccessPolicy` accepts a version-2 policy: the `authorize` and
optional `resume` handlers plus `version: 2` and `bindLifetime(lifetime)`. The host
calls `bindLifetime` once with a capability whose `terminateGrant(grantId)` stops
started work that carries that durable grant ID. Await it after the policy commits
a definitive revocation or expiration.

| Result                                            | Meaning                                                             |
| ------------------------------------------------- | ------------------------------------------------------------------- |
| `{ status: "stopped" }`                           | The affected work settled.                                          |
| `{ status: "unconfirmed", workerIds?: string[] }` | Termination could not be confirmed. The access change still stands. |

The host does not retry this Stop across a restart, and the capability rejects
calls after the plugin closes. Renewal keeps its grant ID and stops nothing.
Provider unavailability or plugin replacement is not grant termination. Version-1
policies remain supported; policies that own durable revocation should use version 2.

#### Shared responses for read-only methods

Read-only methods may share WebSocket responses with the registration options
`shareKey(caller, params)`, `shareInvalidationEvents`, and `shareMaxAgeMs`. Return
`null` when a request cannot share. The key must include every caller and
parameter dependency: identity, scopes, capabilities, agent, and account. Errors
are not cached. The default maximum age is one second, capped at five. The Gateway
keeps at most 16 responses, each up to 1 MiB.

Do not opt in mutations, subscriptions, connection-bound providers, or handlers
that perform extra caller-specific authorization or nested requests.

### Bounded directory inventories

`listDirectoryTreeStrict(root, options?)` and `listDirectoryTreeStrictSync(root, options?)`
from `openclaw/plugin-sdk/file-access-runtime` return `{ relativePath, dirent }`
entries in lexical order. They report symlinks without following them.

| Condition                                                                                    | Result                                                                           |
| -------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Root is a symlink                                                                            | `ERR_DIRECTORY_WALK_ROOT_SYMLINK`                                                |
| Root is missing                                                                              | `ENOENT`                                                                         |
| `maxDepth` (default 64, immediate children are 1) or `maxEntries` (default 100,000) exceeded | `DirectoryWalkLimitError` (`ERR_DIRECTORY_WALK_LIMIT`), never a truncated result |

`skipDirectory(entry)` keeps the directory entry but prunes its descendants.
Unlike `walkDirectory` in `@openclaw/fs-safe/walk`, these never return partial
results. They do not protect later reads or writes from concurrent path
replacement; use the root-bound file APIs for that.

### Root-scoped file errors

`describeRootFileOpenFailure({ failure, subject, boundaryLabel, filePath })` from
`openclaw/plugin-sdk/file-access-runtime` describes a failed `openRootFile` as
missing, unreadable, or rejected by boundary/alias checks. If the existence of
outside paths must stay private, first reject them uniformly with `isPathInside`.

### File-watch capacity errors

`getFileWatchCapacityCode(error)` from `openclaw/plugin-sdk/file-access-runtime`
returns `EMFILE`, `ENFILE`, or `ENOSPC` for an error with `syscall: "watch"`, or
`undefined` otherwise. On a match, stop native retries and use another refresh path.

### Filesystem observation and worker notifications

`openclaw/plugin-sdk/file-access-runtime` also exports `resolveFsObservationMode(env?)`,
`resolveFsObservationIntervalMs(env?)`, `admitObservationRoot`, `watch`, and the
`ObservationRoot`, `WatchOptions`, and `WatchSubscription` types. They follow the
host's [`CHOKIDAR_*` environment contract](/help/environment#filesystem-observation).
Use these exports rather than your own fs-safe copy, which cannot observe the
host's roots. Pass the resolved mode and `pollIntervalMs` to `watch`. With fs-safe,
native watch capacity is `health.failure.operation === "watch"` and
`health.failure.code === "watch-limit"`.

For same-version workers, `createFileWatchNotifier(output, onFailure)` sends JSON
lines through a borrowed writable stream. Call
`send("change" | "unavailable" | "available")`; pending notifications are coalesced,
so this is current state, not an event history. Await `close()` before retiring the
worker. The stream stays caller-owned.

### Streaming file verification

`sha256File(pathOrHandle, { maxBytes, signal })` from
`openclaw/plugin-sdk/file-access-runtime` returns `{ bytes, digest }` without
loading the file into memory. It rejects files beyond the byte limit and final
symlinks in path inputs. A borrowed handle stays open at its original offset. The
result is not a snapshot of concurrent writes.

### Browser lifecycle cleanup

`closeTrackedBrowserTabsForSessions` from `openclaw/plugin-sdk/browser-maintenance`
accepts these optional checks:

| Check                                | Contract                                                                                                                     |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| `prepareCurrent(): Promise<boolean>` | Runs before each new cleanup claim. `false` skips new claims.                                                                |
| `isCurrent()`                        | Synchronous owner check after preparation.                                                                                   |
| `sessionEntryCurrent`                | Restricts claims and state writes to current session facts. Requires `prepareCurrent`, or cleanup is refused with a warning. |

Claimed tabs finish closing even if the caller changes. Artifacts advertise this
with `supportsSessionEntryCurrent: true`; guarded cleanup against an older artifact
leaves tabs open and warns. The `SessionEntryCurrentPreparation` and
`SessionEntryCurrentCheck` types come from `openclaw/plugin-sdk/plugin-state-runtime`.

### SQLite write admission

For runtime storage, use the owning domain's awaited operations or
`openOpenClawAgentSqliteWorkerStoreV2`; see
[native SQLite migration](/plugins/sdk-migration/how-to-migrate#replace-native-sqlite-runtime-writes).
The callback helper below is deprecated and supported through 2026-12-31.

`runSqliteImmediateTransaction(db, prepare, options?)` from
`openclaw/plugin-sdk/sqlite-runtime` waits for write admission without blocking the
event loop. The SQL still runs synchronously on the caller's thread.

- `prepare` is asynchronous and may run more than once. Read and plan there, then
  return a **synchronous** transaction callback that revalidates owner and row
  predicates before writing.
- Returning `undefined` from `prepare` skips the write. Otherwise the helper
  resolves to the callback's result. Callback and commit failures are not replayed.
- It rejects an already active transaction. Keep the handle alive until the
  promise settles.
- Retries use the connection's `busy_timeout`, which is not a total deadline.
  `options` takes the same diagnostics as `runSqliteImmediateTransactionSync`.

Inside a worker backend, `prepareSqliteQuerySync(db, build)` from
`openclaw/plugin-sdk/sqlite-worker-runtime` compiles a repeated Kysely query once
and binds fresh parameters per call. Discard it when you close the connection.

### Database engine adapters (experimental)

| Entrypoint                                           | Side        | Exports                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ---------------------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `openclaw/plugin-sdk/database-engine-runtime`        | Host only   | `resolveDatabaseEngineInput(config)` resolves the connection secret into a `DatabaseEngineInput` for the worker input. `openEngineWorkerStore` opens the worker store. `runEngineStoreOperation` wraps host-side operations with write admission and current-authority checks.                                                                                                                                                  |
| `openclaw/plugin-sdk/database-engine-worker-runtime` | Worker only | `openEngineStore` takes the SQLite handle, `StoreSchema`, resolved input, and the store's SQLite open and anchor-preparation callbacks, and returns an `EngineConnection`. `runEngineStoreReadSnapshot` reads snapshots; `runEngineWorkerWrite` writes. `jsonPathValue(connection, value, path, kind)` projects a JSON path as text, a number, or JSON text. Types: `EngineConnection`, `StoreSchema`, `DatabaseEngineAdapter`. |

`StoreSchema` declares the store ID, version, SQLite DDL, and optional generated
PostgreSQL DDL. A store without PostgreSQL DDL stays on SQLite. A selected
PostgreSQL store that fails admission never falls back. Open physical connections
only through `openEngineStore`. See the
[PostgreSQL operator guide](/gateway/postgresql).

For experimental search, call `admitStoreSearch` from the worker entrypoint with an
admitted store and its index declarations to get `TextIndex` and `VectorIndex`
handles. `FullTextCapability` supplies Kysely expressions and `VectorCapability`
owns candidate queries and index maintenance; you keep filters, limits, and scoring.
`fullText.rank(index, query, { postgres: { normalization: 0 } })` selects
unnormalized cover density. Omission uses document-length normalization (`2`), and
SQLite ignores the option. PostgreSQL ranks are not equivalent to SQLite ranks.

### Owned stdio processes

Bundled and official plugins with a bidirectional CLI protocol can use
`createOwnedStdioProcess(options)` and `closeOwnedStdioProcess(child, options?)`
from `openclaw/plugin-sdk/process-runtime`, typed by `OwnedStdioProcessOptions` and
`OwnedStdioProcess`. Creation resolves after startup and private-input delivery. A
launch that rejects with `OwnedStdioCleanupError` may have left resources open; any
other rejection means no child remains.

Pass the command and arguments together as `argv`, with optional `argv0`, `cwd`,
`env`, and `abortSignal`. `exactEnv: true` keeps a prepared environment and avoids a
shell wrapper. `windowsShell: true` keeps the Windows wrapper's shell launch.

| Option                            | Contract                                                                                                                                                                                                       |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `terminateOnHostLoss: true`       | On POSIX, terminate the owned process tree when its host disappears, before forwarding input EOF. Explicit `child.stdin.end()` still delivers graceful protocol EOF. Omit for the existing input-EOF behavior. |
| `secretInput: { fd, createData }` | Deliver one credential buffer through a private descriptor numbered 3 or higher. The owner closes the descriptor after delivery and clears the returned buffer.                                                |
| `assertCurrent`                   | Revalidate the caller's authority during launch preparation and before private-input delivery.                                                                                                                 |
| `stdoutConsumption: "awaited"`    | Return an additional `consumeStdout(listener)` method. Subscribe once; it awaits each accepted chunk, decoder flush, and EOF.                                                                                  |
| `stderrDestination`               | Send stderr to the supplied writable stream instead of callback observation.                                                                                                                                   |

Use `onStdout`, `onStderr`, `onExit`, and `onError` for observation. `wait()` joins
the command's result but does not prove that descendants stopped. To shut down,
await `closeOwnedStdioProcess(child)`: it sends input EOF, waits up to `graceMs`
(2,000 ms by default), then escalates through `SIGTERM` and `SIGKILL`.
`{ force: true }` goes straight to `SIGKILL`.

### Worker task admission

`WorkerTaskPool` from `openclaw/plugin-sdk/process-runtime` runs reusable
computation workers for bundled and official plugins. Inside workers, import
`serveWorkerTasks` and `WorkerTaskControl` from
`openclaw/plugin-sdk/worker-task-server`. The older serving exports in
`process-runtime` remain for released official plugins.

| Option or method                     | Contract                                                                                                                                                                                                                                                                                   |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `maxPendingTasks`, `maxPendingBytes` | Positive limits. Defaults: 128 outstanding tasks and 256 MiB of reported input.                                                                                                                                                                                                            |
| `run(input, { inputBytes })`         | Report retained input; omission counts as zero.                                                                                                                                                                                                                                            |
| `sharedCompute: true`                | For stateless work. Also shares a 128-task/256-MiB budget and CPU capacity with other participating pools.                                                                                                                                                                                 |
| `timeoutMs`                          | Includes host callbacks. Expiry aborts the callback's `signal` and retires the worker.                                                                                                                                                                                                     |
| `hostTimeout: "owner"`               | Suspends the pool clock during host callbacks when the owner enforces its own deadline and returns the remaining budget.                                                                                                                                                                   |
| `yieldSignal`                        | Asks an interactive task waiting on the host to checkpoint so queued work can run.                                                                                                                                                                                                         |
| `workerOptions`                      | Static Node.js Worker settings.                                                                                                                                                                                                                                                            |
| `prepareWorker()`                    | Runs once per Worker creation and returns `{ options, temporaryDirectory? }`. `options` shallowly override `workerOptions`: `env`, `workerData`, and `resourceLimits` replace the whole value. The pool deletes `temporaryDirectory` after the Worker exits, so keep persistent files out. |
| `retryFailedRetirements()`           | Retries workers whose native termination failed, without replaying work or closing the pool.                                                                                                                                                                                               |
| `close()`                            | Waits for pending file cleanup. Stop new admissions and drain tasks first.                                                                                                                                                                                                                 |

At capacity, `run()` rejects with `WorkerTaskError.code = "overloaded"`. Report the
operation as unsuccessful: do not substitute an empty result or fall back to
synchronous execution. Retry only after pressure drains and you recheck authority
and deadline.

Forward the callback signal into queued reads, writes, locks, and network requests.
A host-wait timeout emits `WORKER_HOST_CALLBACK_TIMEOUT` with the operation name.
`openclaw.worker.task` diagnostics include `hostWaitMs`, already counted in `runMs`.

`serveWorkerTasks` passes `WorkerTaskControl` as the third handler argument. Await
`control.runNativeSection(() => nativeOperation())` around each bounded native
operation that must finish before termination, and call `control.throwIfCancelled()`
between units of work. Do not fence a whole document, network calls, or user input:
a deadline cannot interrupt a stuck native call, and an unfenced worker is
terminated immediately.

### SQLite worker stores

For canonical agent databases, use `openOpenClawAgentSqliteWorkerStoreV2` with
`{ version: 2, assertCurrent }`. Call `prepare()` to create storage;
`executeExisting` leaves missing storage absent. See the
[migration example](/plugins/sdk-migration/how-to-migrate#replace-native-sqlite-runtime-writes).
Released raw native callbacks warn on use and are removed in the first January 2027
stable release.

Use `openSqliteWorkerStore<Operations>` from `openclaw/plugin-sdk/sqlite-runtime` to
move a feature's SQLite work off the event loop. Call it from the main application
thread with `{ moduleUrl, databasePath, input }`. `Operations` maps each operation to
its `{ input, output }` types, and `store.execute({ type, input }, { signal }?)`
returns the output promise. Only filesystem-backed databases work: empty paths,
SQLite URIs, `:memory:`, and the reserved incognito basename are refused.

- `moduleUrl` is a trusted module exporting
  `createSqliteWorkerBackend(input, { databasePath })`. Its factory opens the
  database and sets up the schema. Its **synchronous** `execute(command)` owns
  queries and transactions; `close()` may await cleanup.
- Send serializable domain commands and results, never SQL strings, callbacks, or
  Kysely builders.
- Declare build entries with
  [`openclaw.build.workerEntries`](/plugins/dependency-resolution#native-imports-from-a-standalone-source-build)
  and derive locations from `api.runtimeSource`.
- `existingOnly: true` returns `undefined` when the file is absent. The module must
  export `openExistingSqliteWorkerBackend(input, { databasePath })`, which opens
  with SQLite's read-only or existing-file mode and validates the schema without
  creating or migrating it. Later commands are not read-only.
- Abort signals remove only queued operations. `close()` drains accepted ones.
- Close and drain a database's clients before replacing or moving its file.

<Warning>
An error with `code: "outcome-unknown"` means the operation may have committed.
Inspect authoritative state before deciding what to do. The host never retries a
write automatically.
</Warning>

| Limit                     | Value                                                                        |
| ------------------------- | ---------------------------------------------------------------------------- |
| Shared workers            | Two to eight on Node; up to 64 dedicated on Bun                              |
| Open store clients        | 64                                                                           |
| Outstanding operations    | 128 per worker; overflow waits in FIFO order for up to ten seconds           |
| Queued and retained input | 256 MiB across workers                                                       |
| Input message             | 32 MiB; larger execute inputs arrive in 8 MiB chunks, factory input does not |
| Commands that can queue   | Up to 64 MiB; larger ones need an idle worker                                |
| Inline results            | Up to 64 MiB; larger results arrive in 8 MiB chunks                          |

Byte, message, and store limits reject immediately with `code: "overloaded"`.
Operations for one database execute in order on one connection.

### Computation worker entrypoints

For a plugin-owned worker, pass `package: { name, distWorkerPath }` to
`resolveRuntimeWorkerUrl` from `openclaw/plugin-sdk/process-runtime`: your
`package.json` name and a path relative to `dist`. Declare the source entry in
[`openclaw.build.workerEntries`](/plugins/dependency-resolution#native-imports-from-a-standalone-source-build)
so package builds emit it.

### Webhook body rejection

Use `readWebhookBodyOrReject` or `readJsonWebhookBodyOrReject` from
`openclaw/plugin-sdk/webhook-request-guards` for bounded body reads. Return when the
result is `{ ok: false }`; the helper already sent the error.

For a custom error after a body read, await
`sendHttpRequestRejection(req, res, statusCode, body, contentType?)` instead of
calling `res.end()` and destroying the request. Cleanup takes at most one second. A
disconnected peer or exhausted budget can prevent delivery. Rejections emit response
`close` without `finish`, so record healthy activity on `finish` with a
success-status check.

Gateway HTTP requests run in order on each connection; use separate connections for
concurrency. Call the release hook from `beginWebhookRequestPipelineOrReject` in
`finally`.

Channel listeners that own their `createServer` should serialize connections with
`runHttpConnectionRequest(req, run, res?)` from the same entrypoint. Pass the
`ServerResponse` unless the dispatch writes no response; without it, the next
request can start before the current response finishes.

#### Webhook routes and legacy listeners

Register webhook handlers with `registerPluginHttpRoute` from
`openclaw/plugin-sdk/webhook-ingress`. The Gateway owns the listener; the channel owns
signature verification and the bounded body read.

Shipped channels can keep an old port alive with `legacyListener: { port, host? }`:

- The Gateway forwards requests on that port to the same plugin route. The handler
  rejects unknown paths and methods. Core HTTP endpoints are never exposed there.
- It requires `auth: "plugin"`: the channel authenticates its own callback path,
  including under `/api/channels`. It grants no Gateway operator scopes.
- `getWebhookLegacyListener(req)` returns the `{ port, host? }` endpoint, or
  `undefined` for ordinary requests. Filter account targets by it when old ports
  distinguished accounts that share a path and secret.
- `health: { path, contentType? }` keeps an exact raw `200 ok` target on the legacy
  port. `timeouts: { headers, request, socket }` (milliseconds) keeps a shipped
  timeout profile. Registrations sharing an endpoint must declare the same profile.
- Register it only for an explicit `legacyWebhook` endpoint object. Omitted settings
  and `false` mean Gateway-only ingress.
- A bind failure warns without disabling the Gateway route. Stop registering the
  endpoint after the operator moves the callback to the Gateway port.

The private `openclaw/plugin-sdk/gateway-config-runtime` facade (bundled plugins only)
exports `classifyGatewayProbePath(pathname)`. Normalize input with
`new URL(rawPath, "http://localhost").pathname`. Results `live`, `ready`, and
`startup` are paths owned by Gateway checks, so choose another webhook path;
`namespace` and `outside` are not. It also exports `resolvePluginRoutePathContext` and
`isProtectedPluginRoutePathFromContext`. Move callbacks out of protected namespaces
before pointing them at the Gateway port.

#### Legacy listener migration in Doctor

Compose `createLegacyWebhookListenerDoctorContract` from
`openclaw/plugin-sdk/runtime-doctor-migrations` in your Doctor contract to preserve
authored ports and bind addresses. A legacy host without a port uses the channel's
shipped default. To retire a historical default:

- Export the helper's static `historicalWebhookListener` object
  (`{ channelId, port, host? }`, port 1 to 65535) from the config Doctor module and its
  `config-doctor-api` and `doctor-contract-api` entrypoints.
- Keep `doctorContract.configRepair: true` in the manifest.
- Set `preserveAuthoredActivation: true` only when authored listener settings used to
  imply channel activation.
- Return `historicalWebhookAccountIds` from `normalizeCompatibilityConfig`. An empty
  array means no eligible accounts, an `undefined` entry selects an accountless
  channel root, and `null` means eligibility cannot be decided in this process. Do not
  open listeners or create endpoints in the normalizer.
- Return listener guidance in `runConfigSequence().infoNotes`, problems in
  `warningNotes`, and applied repairs in `changeNotes`.

Doctor backs up the config, then pins existing accounts and records them in
`meta.migrations.webhookListeners`. Removing a pin while keeping that marker does not
recreate it. Retained host artifacts also expose `normalizeHistoricalWebhookConfig` for
missing plugins; external plugins need not implement it. See
[webhook migrations](/gateway/doctor/config-migrations#channel-webhook-listeners).

### Post-ack webhook work

Webhook routes that acknowledge a request before processing finishes must move that
work onto its own admission root:

```typescript
import { runDetachedWebhookWork } from "openclaw/plugin-sdk/webhook-request-guards";

// processWebhookEvent, event, and runtime are your plugin's own handler, payload, and logger.
void runDetachedWebhookWork(() => processWebhookEvent(event)).catch((error) => {
  runtime.error?.(`webhook dispatch failed: ${String(error)}`);
});
```

Call it synchronously while the HTTP request is still admitted. The callback starts in
the next microtask, so the handler can acknowledge first, and restart or suspension
drains wait for the work. You still handle rejections. Handlers that await all
processing before returning do not need this helper.

### Requester-scoped MCP connections

Keep the MCP server **identity** static (name, tool filter) in `mcp.servers`, a native
plugin's `mcpServers` manifest field, or a bundle manifest. Register a connection
resolver to give each trusted message requester their own transport:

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

- The context carries trusted host identity only: `requesterSenderId`, optional
  `agentAccountId` and `messageChannel`.
- One plugin owns one `serverName`; a duplicate registration from another plugin is
  rejected with an error diagnostic.
- Point every requester at the same logical service. Core does not check that endpoints
  serve identical tool schemas.
- Runs without a trusted `requesterSenderId` (cron, subagent, heartbeat, public gateway)
  never get requester-scoped servers, and there is no shared fallback connection.
- `resolve` is bounded at 10 seconds per server. A timeout or throw omits that server for
  the run.
- Connections are revalidated at most every 5 minutes per requester, so a revoked or
  rotated credential can stay in use for up to 5 minutes. A `null` result revokes it.
- Resolved `headers` are never logged or persisted.
- Requester-scoped servers do not create MCP App views.
- They never enter harness-native MCP client config (Codex `mcp_servers`, CLI
  `-c mcp_servers=…`). Harnesses deliver them as run-scoped tools; the Codex app-server
  uses `materializeRequesterScopedMcpToolsForHarnessRun`.
- Tool specs are advertised after the first successful resolve and stay stable for the
  session. Unauthenticated requesters on a shared thread still see them; calling one
  returns a not-connected tool error. OpenClaw never uses another requester's credentials.

### Memory prompts and interactive replies

Memory prompt supplement builders receive optional `agentId`, `agentSessionKey`,
`sandboxed`, and `projectKey` (the run's repository identity, absent outside a
repository). Corpus supplement `search` and `get` calls receive optional `agentId` and
`sandboxed`. Resolve agent-owned storage per call, and reject a multi-agent operation
that is missing its agent id.

Use `registerMemoryPromptPreparation(...)` when prompt text depends on async state. It
runs once before each full agent prompt with the same context and returns lines for that
run only. Do not poll or read files from a prompt builder.

Telegram interactive handlers can return `{ submitText }` to send text through the normal
inbound agent path. The callback button stays if processing is skipped or fails, so the
user can retry.

### Doctor plugin-state repairs

`runtime-doctor-migrations` also exports `PluginDoctorRecoveryCliRegistrar` and
`PluginDoctorRecoveryCliContext` for recovery commands that must work during a pending
migration. Declare the command paths in
[the manifest](/plugins/manifest/surfaces#explicit-recovery-cli-subtrees) and export
`registerRecoveryCli` from the Doctor artifact. It receives the mounted command, selected
config, environment, and state directory, and a plugin-bound keyed-store adapter, but no
Gateway runtime.

`PluginDoctorStateMigrationContext.repairPluginStateEntries(namespace, replacements)` is
available in the offline `after-session-repair` phase. Each replacement pairs an exact
`PluginDoctorRawStateEntry` from `readPluginStateEntriesInKeyRange` with a JSON-compatible
`value`. An empty read prefix scans the namespace in pages of up to 512 rows. The host
verifies a backup, then replaces all values in one transaction, keeping keys, creation
timestamps, and expiry. Any changed row refuses the whole batch. Older hosts may omit this
capability.

## Durable session work in services

Register `apiVersion: 3` to get `context.sessionWork` alongside `context.scheduler`.
Versions 1 and 2 remain supported. Your feature owns job state, wake deadlines, startup
scanning, cancellation, and publication idempotency.

| Method                                                                                   | Use                                                                                                                                                                                                                                                                             |
| ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sessionWork.admit({ id, agentId, sessionKey, toolName, delegatedTools })`               | Call inside the original live tool invocation, before accepting external work. Requested tools are restrictions, not grants. `recoverable: false` means the source cannot survive a restart. Reusing an ID requires the same source, target, and tools; otherwise use a new ID. |
| `sessionWork.withCurrent({ agentId, sessionKey, toolName }, async (current) => { ... })` | Access from a live tool invocation without recording accepted work. Compare every field of `current.target`, including `lifecycleRevision`, when reading retained state.                                                                                                        |
| `sessionWork.run(id, async (current) => { ... })`                                        | Call from a scheduled callback. The host revalidates current policy on every wake. The callback gets only `current.target`, `current.signal`, and `current.assertCurrent`, not an agent caller or arbitrary RPC access.                                                         |

Recheck `current.assertCurrent()` after awaits and before effects and publication, and do
not keep the borrow after the callback settles. Unavailable admission returns
`{ status: "unavailable", reason }` without running the callback; `retryAfterMs` appears
only for temporary failures, and you must bound retries. Other execution failures can
throw.

<Warning>
Persist a deferred or indeterminate result. Never treat a timeout or lost submission
receipt as permission to repeat paid work.
</Warning>
