---
summary: "Hooks, HTTP routes, Gateway methods, services, and the webhook and SQLite helpers"
title: "Plugin SDK infrastructure registration"
sidebarTitle: "Infrastructure registration"
read_when:
  - You are registering a Gateway HTTP route, RPC method, or background service
  - You are reading a webhook body or admitting a SQLite write from a plugin
  - You need per-requester MCP transports for a static server name
---

How to register hooks, Gateway HTTP routes, RPC methods, and background services, and
the SDK helpers they use. Part of the [Plugin SDK overview](/plugins/sdk-overview).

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

`registerGatewayAccessPolicy` accepts a version-2 policy: the `authorize` and optional
`resume` handlers plus `version: 2` and `bindLifetime(lifetime)`. Keep the `lifetime`
object. After your policy records that a grant is revoked or expired, await
`lifetime.terminateGrant(grantId)` to stop work that started under it.

| Result                                            | Meaning                                                             |
| ------------------------------------------------- | ------------------------------------------------------------------- |
| `{ status: "stopped" }`                           | The affected work settled.                                          |
| `{ status: "unconfirmed", workerIds?: string[] }` | Termination could not be confirmed. The access change still stands. |

The host does not repeat this after a restart. Renewing a grant keeps its ID and stops
nothing. Do not end a grant because its provider is unavailable. Version-1 policies
still work.

#### Shared responses for read-only methods

Read-only methods may share WebSocket responses with the registration options
`shareKey(caller, params)`, `shareInvalidationEvents`, and `shareMaxAgeMs`. Return
`null` when a request cannot share. The key must include every caller and
parameter dependency: identity, scopes, capabilities, agent, and account. Errors
are not cached. The default maximum age is one second, capped at five. Responses over
1 MiB are not shared.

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

`skipDirectory(entry)` keeps the directory entry but skips its contents. To protect
later reads or writes from path changes, use the root-bound file APIs.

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

`openclaw/plugin-sdk/file-access-runtime` exports `resolveFsObservationMode(env?)`,
`resolveFsObservationIntervalMs(env?)`, `admitObservationRoot`, `watch`, and the
`ObservationRoot`, `WatchOptions`, and `WatchSubscription` types. They follow the
host's [`CHOKIDAR_*` environment contract](/help/environment#filesystem-observation).
Use these instead of your own fs-safe copy. Pass the resolved mode and
`pollIntervalMs` to `watch`. When the native watch limit is reached,
`health.failure.operation` is `"watch"` and `health.failure.code` is `"watch-limit"`.

In a worker, `createFileWatchNotifier(output, onFailure)` sends JSON lines through your
writable stream. Call `send("change" | "unavailable" | "available")`. Pending
notifications are combined. Await `close()` before you stop the worker.

### Streaming file verification

`sha256File(pathOrHandle, { maxBytes, signal })` from
`openclaw/plugin-sdk/file-access-runtime` returns `{ bytes, digest }` without
loading the file into memory. It rejects files over the byte limit and symlinks. A
handle you pass stays open. The result does not protect against concurrent writes.

### Browser lifecycle cleanup

`closeTrackedBrowserTabsForSessions` from `openclaw/plugin-sdk/browser-maintenance`
accepts these optional checks:

| Check                                | Contract                                                                                             |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| `prepareCurrent(): Promise<boolean>` | Runs before each tab is claimed. `false` skips new tabs.                                             |
| `isCurrent()`                        | Synchronous owner check after preparation.                                                           |
| `sessionEntryCurrent`                | Limits cleanup to current sessions. Requires `prepareCurrent`, or cleanup is refused with a warning. |

The `SessionEntryCurrentPreparation` and `SessionEntryCurrentCheck` types come from
`openclaw/plugin-sdk/plugin-state-runtime`.

### SQLite write admission

For runtime storage, use the owning domain's awaited operations or
`openOpenClawAgentSqliteWorkerStoreV2`; see
[native SQLite migration](/plugins/sdk-migration/how-to-migrate#replace-native-sqlite-runtime-writes).
The callback helper below is deprecated and supported through 2026-12-31.

`runSqliteImmediateTransaction(db, prepare, options?)` from
`openclaw/plugin-sdk/sqlite-runtime` waits for write access without blocking the event
loop. The SQL still runs synchronously on the caller's thread.

- `prepare` is asynchronous and may run more than once. Read and plan there, then
  return a **synchronous** transaction callback that checks the owner and rows again
  before writing.
- Returning `undefined` skips the write. Callback and commit failures are not retried.
- It rejects an already active transaction. Keep the handle open until the promise
  settles.

Inside a worker backend, `prepareSqliteQuerySync(db, build)` from
`openclaw/plugin-sdk/sqlite-worker-runtime` compiles a repeated Kysely query once.
Discard it when you close the connection.

### Database engine adapters (experimental)

| Entrypoint                                           | Side        | Exports                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ---------------------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `openclaw/plugin-sdk/database-engine-runtime`        | Host only   | `resolveDatabaseEngineInput(config)` resolves the connection secret into a `DatabaseEngineInput` for the worker input. `openEngineWorkerStore` opens the worker store. `runEngineStoreOperation` wraps host-side operations with write admission and current-authority checks.                                                                                                                                                  |
| `openclaw/plugin-sdk/database-engine-worker-runtime` | Worker only | `openEngineStore` takes the SQLite handle, `StoreSchema`, resolved input, and the store's SQLite open and anchor-preparation callbacks, and returns an `EngineConnection`. `runEngineStoreReadSnapshot` reads snapshots; `runEngineWorkerWrite` writes. `jsonPathValue(connection, value, path, kind)` projects a JSON path as text, a number, or JSON text. Types: `EngineConnection`, `StoreSchema`, `DatabaseEngineAdapter`. |

`StoreSchema` declares the store ID, version, SQLite DDL, and optional generated
PostgreSQL DDL. A store without PostgreSQL DDL stays on SQLite. A PostgreSQL store that
cannot be opened never falls back. See the
[PostgreSQL operator guide](/gateway/postgresql).

For experimental search, call `admitStoreSearch` from the worker entrypoint to get
`TextIndex` and `VectorIndex` handles. `FullTextCapability` supplies Kysely expressions
and `VectorCapability` handles candidate queries and index maintenance. On PostgreSQL,
`fullText.rank(index, query, { postgres: { normalization: 0 } })` turns off
document-length normalization (the default is `2`). PostgreSQL and SQLite ranks are not
comparable.

### Owned stdio processes

Bundled and official plugins with a bidirectional CLI protocol can use
`createOwnedStdioProcess(options)` and `closeOwnedStdioProcess(child, options?)`
from `openclaw/plugin-sdk/process-runtime`, typed by `OwnedStdioProcessOptions` and
`OwnedStdioProcess`. A launch that rejects with `OwnedStdioCleanupError` may have left
resources open. Any other rejection means no child remains.

Pass the command and arguments together as `argv`, with optional `argv0`, `cwd`,
`env`, and `abortSignal`. `exactEnv: true` keeps a prepared environment and avoids a
shell wrapper. `windowsShell: true` keeps the Windows wrapper's shell launch.

| Option                            | Contract                                                                                                                      |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `terminateOnHostLoss: true`       | On POSIX, terminate the process tree when its host disappears.                                                                |
| `secretInput: { fd, createData }` | Deliver one credential buffer through a private descriptor numbered 3 or higher.                                              |
| `assertCurrent`                   | Check the caller's authority during launch and before private input is delivered.                                             |
| `stdoutConsumption: "awaited"`    | Return an additional `consumeStdout(listener)` method. Subscribe once; it awaits each accepted chunk, decoder flush, and EOF. |
| `stderrDestination`               | Send stderr to the supplied writable stream instead of callback observation.                                                  |

Observe `onStdout`, `onStderr`, `onExit`, and `onError`. `wait()` returns the command result.
On Windows, `jobKillOnClose: true` means a Job owned the tree at launch.
To verify tree cleanup, check for `status: "confirmed"` from the optional `waitForExtinction()`.

Await `closeOwnedStdioProcess(child)` for EOF, then `SIGTERM` and `SIGKILL` if
needed. Each wait uses `graceMs` (default 2,000 ms). `{ force: true }` skips to `SIGKILL`.

### Worker task admission

`WorkerTaskPool` from `openclaw/plugin-sdk/process-runtime` runs computation workers
for bundled and official plugins. Inside workers, import `serveWorkerTasks` and
`WorkerTaskControl` from `openclaw/plugin-sdk/worker-task-server`.

| Option or method                     | Contract                                                                                                                                                                                                                                                    |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `maxPendingTasks`, `maxPendingBytes` | Positive limits. Defaults: 128 outstanding tasks and 256 MiB of reported input.                                                                                                                                                                             |
| `run(input, { inputBytes })`         | Run a task. Report its input size; omission counts as zero.                                                                                                                                                                                                 |
| `sharedCompute: true`                | For stateless work. Shares a 128-task and 256-MiB budget and CPU capacity with other pools that use it.                                                                                                                                                     |
| `timeoutMs`                          | Includes host callbacks. Expiry aborts the callback's `signal` and stops the worker.                                                                                                                                                                        |
| `hostTimeout: "owner"`               | Pauses the timeout during host callbacks when your code enforces its own deadline and returns the remaining budget.                                                                                                                                         |
| `yieldSignal`                        | Asks an interactive task that waits on the host to checkpoint so queued work can run.                                                                                                                                                                       |
| `workerOptions`                      | Static Node.js Worker settings.                                                                                                                                                                                                                             |
| `prepareWorker()`                    | Runs once per Worker and returns `{ options, temporaryDirectory? }`. `env`, `workerData`, and `resourceLimits` replace the whole value in `workerOptions`. The pool deletes `temporaryDirectory` when the Worker exits, so keep persistent files elsewhere. |
| `retryFailedRetirements()`           | Retries stopping workers that failed to terminate.                                                                                                                                                                                                          |
| `close()`                            | Waits for file cleanup. Stop new tasks and drain running ones first.                                                                                                                                                                                        |

At capacity, `run()` rejects with `WorkerTaskError.code = "overloaded"`. Report the
operation as failed. Do not return an empty result or run it synchronously. Check
authority and the deadline again before you retry.

Pass the callback signal to queued reads, writes, locks, and network requests. A host-wait
timeout emits `WORKER_HOST_CALLBACK_TIMEOUT` with the operation name.

`serveWorkerTasks` passes `WorkerTaskControl` as the third handler argument. Wrap each
short native operation that must finish before termination in
`await control.runNativeSection(() => nativeOperation())`, and call
`control.throwIfCancelled()` between units of work. Do not wrap a whole document, a
network call, or user input.

### SQLite worker stores

For agent databases, use `openOpenClawAgentSqliteWorkerStoreV2` with
`{ version: 2, assertCurrent }`. Call `prepare()` to create storage;
`executeExisting` leaves missing storage absent. See the
[migration example](/plugins/sdk-migration/how-to-migrate#replace-native-sqlite-runtime-writes).
The older native database callbacks warn on use and are removed in the first January
2027 stable release.

Use `openSqliteWorkerStore<Operations>` from `openclaw/plugin-sdk/sqlite-runtime` to
move a feature's SQLite work off the event loop. Call it from the main application
thread with `{ moduleUrl, databasePath, input }`. `Operations` maps each operation to
its `{ input, output }` types, and `store.execute({ type, input }, { signal }?)`
returns the output promise. Only filesystem-backed databases work: empty paths,
SQLite URIs, `:memory:`, and the reserved incognito basename are refused.

- `moduleUrl` is a trusted module that exports
  `createSqliteWorkerBackend(input, { databasePath })`. Its factory opens the
  database and sets up the schema. Its **synchronous** `execute(command)` runs
  queries and transactions; `close()` may await cleanup.
- Send serializable commands and results, never SQL strings, callbacks, or Kysely
  builders.
- Declare build entries with
  [`openclaw.build.workerEntries`](/plugins/dependency-resolution#native-imports-from-a-standalone-source-build)
  and derive locations from `api.runtimeSource`.
- `existingOnly: true` returns `undefined` when the file is absent. The module must
  export `openExistingSqliteWorkerBackend(input, { databasePath })`, which opens the
  file without creating or migrating it. Later commands are not read-only.
- Abort signals remove only queued operations. `close()` waits for accepted ones.
  Close every client before you replace or move the file.

<Warning>
An error with `code: "outcome-unknown"` means the operation may have committed.
Check the stored data before you decide what to do. The host never retries a write
automatically.
</Warning>

| Limit                  | Value                                                                |
| ---------------------- | -------------------------------------------------------------------- |
| Open store clients     | 64                                                                   |
| Outstanding operations | 128 per worker; more wait up to ten seconds                          |
| Queued input           | 256 MiB across workers                                               |
| Input message          | 32 MiB for factory input; larger `execute` inputs are sent in chunks |
| Commands that queue    | Up to 64 MiB; larger ones need an idle worker                        |

Byte, message, and store limits reject with `code: "overloaded"`. Operations for one
database run in order.

### Computation worker entrypoints

For a plugin-owned worker, pass `package: { name, distWorkerPath }` to
`resolveRuntimeWorkerUrl` from `openclaw/plugin-sdk/process-runtime`: your
`package.json` name and a path relative to `dist`. Declare the source entry in
[`openclaw.build.workerEntries`](/plugins/dependency-resolution#native-imports-from-a-standalone-source-build)
so package builds emit it.

### Webhook body rejection

Use `readWebhookBodyOrReject` or `readJsonWebhookBodyOrReject` from
`openclaw/plugin-sdk/webhook-request-guards`. Return on `{ ok: false }`; the helper
already sent the error.

If you omit `timeoutMs`, each request checks the installed [operation timeout](/gateway/configuration-reference#operation-timeouts),
then `OPENCLAW_TIMEOUTS`, then the profile default.

| `profile`                | Operation key            | Default                                |
| ------------------------ | ------------------------ | -------------------------------------- |
| `"pre-auth"`             | `webhook.body.pre-auth`  | 5,000 ms; settings can only shorten it |
| `"post-auth"` or omitted | `webhook.body.post-auth` | 30,000 ms                              |

A positive, finite `timeoutMs` overrides both sources, even above the pre-auth cap. Use
`profile: "pre-auth"` before verification. `WEBHOOK_BODY_READ_DEFAULTS` contains
fixed values, not live settings. Passing one explicitly disables inheritance.

For custom errors, await `sendHttpRequestRejection(req, res, statusCode, body, contentType?)`
instead of calling `res.end()` and destroying the request. Rejections emit `close`
without `finish`. Record healthy activity on `finish` only for successful responses.

Gateway requests run serially per connection. Use separate connections for concurrency.
Call the `beginWebhookRequestPipelineOrReject` release hook in `finally`.

With your own `createServer`, use `runHttpConnectionRequest(req, run, res?)` from the
same entrypoint. Pass `res` unless you write no response.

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

Do not use a path that belongs to Gateway checks. Bundled plugins can test a path with
`classifyGatewayProbePath(pathname)` from the private
`openclaw/plugin-sdk/gateway-config-runtime`, after normalizing it with
`new URL(rawPath, "http://localhost").pathname`. `live`, `ready`, and `startup` are taken;
`namespace` and `outside` are not. It also exports `resolvePluginRoutePathContext` and
`isProtectedPluginRoutePathFromContext`. Move callbacks out of protected namespaces
before you point them at the Gateway port.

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

Doctor backs up the config, then writes explicit endpoints for existing accounts and
records them in `meta.migrations.webhookListeners`. If the operator later removes an
endpoint, Doctor does not add it again. See
[webhook migrations](/gateway/doctor/config-migrations#channel-webhook-listeners).

### Post-ack webhook work

A webhook route that replies before processing finishes must run that work through this
helper:

```typescript
import { runDetachedWebhookWork } from "openclaw/plugin-sdk/webhook-request-guards";

// processWebhookEvent, event, and runtime are your plugin's own handler, payload, and logger.
void runDetachedWebhookWork(() => processWebhookEvent(event)).catch((error) => {
  runtime.error?.(`webhook dispatch failed: ${String(error)}`);
});
```

Call it synchronously, before the HTTP request ends. The work starts right after your
handler replies, and a Gateway restart waits for it. You still handle rejections.
Handlers that await all processing before returning do not need it.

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
- Requester-scoped servers do not create MCP App views and never enter a harness's native
  MCP config. Harnesses get them as run-scoped tools; the Codex app-server uses
  `materializeRequesterScopedMcpToolsForHarnessRun`.
- After the first successful resolve, tool specs stay visible for the session. A requester
  who is not connected still sees them, and a call returns a not-connected tool error.
  OpenClaw never uses another requester's credentials.

### Memory prompts and interactive replies

Memory prompt supplement builders receive optional `agentId`, `agentSessionKey`,
`sandboxed`, and `projectKey` (the run's repository identity, absent outside a
repository). Corpus supplement `search` and `get` calls receive optional `agentId` and
`sandboxed`. Resolve agent-owned storage per call, and reject a multi-agent operation
that is missing its agent id.

Use `registerMemoryPromptPreparation(...)` when prompt text depends on async state. It
runs once before each full agent prompt with the same context and returns lines for that
run only. Do not poll or read files from a prompt builder.

Telegram interactive handlers can return `{ submitText }` to send text to the agent. The
button stays if processing fails, so the user can retry.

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
makes a backup, then replaces all values in one transaction and keeps keys, creation
times, and expiry. If any row changed, nothing is written. Older hosts may lack this
method.

## Durable session work in services

Register `apiVersion: 3` to get `context.sessionWork` alongside `context.scheduler`.
Versions 1 and 2 still work. Your feature stores its own job state and deadlines, and
handles startup scanning, cancellation, and duplicate publication.

| Method                                                                                   | Use                                                                                                                                                                                                                                                                             |
| ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sessionWork.admit({ id, agentId, sessionKey, toolName, delegatedTools })`               | Call inside the original live tool invocation, before accepting external work. Requested tools are restrictions, not grants. `recoverable: false` means the source cannot survive a restart. Reusing an ID requires the same source, target, and tools; otherwise use a new ID. |
| `sessionWork.withCurrent({ agentId, sessionKey, toolName }, async (current) => { ... })` | Access from a live tool invocation without recording accepted work. Compare every field of `current.target`, including `lifecycleRevision`, when reading retained state.                                                                                                        |
| `sessionWork.run(id, async (current) => { ... })`                                        | Call from a scheduled callback. The host revalidates current policy on every wake. The callback gets only `current.target`, `current.signal`, and `current.assertCurrent`, not an agent caller or arbitrary RPC access.                                                         |

Recheck `current.assertCurrent()` after awaits and before effects and publication. Do not
keep `current` after the callback ends. When work cannot run, the call returns
`{ status: "unavailable", reason }`. `retryAfterMs` appears only for temporary failures;
limit your retries. Other failures can throw.

<Warning>
Persist a deferred or indeterminate result. Never treat a timeout or lost submission
receipt as permission to repeat paid work.
</Warning>
