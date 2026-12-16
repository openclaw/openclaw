# Plugin runtime helpers for first-party plugins

Contributor notes for SDK runtime helpers that only first-party or official plugins use. The public reference is [Plugin runtime helpers](https://docs.openclaw.ai/plugins/sdk-runtime).

## SQLite

- `startSqliteReadOnlyLocationAsync(path, { signal })` from the private `sqlite-runtime` facade imports an external SQLite database. Snapshot preparation, native flushes, and staging retirement run outside the Gateway thread. Await `preparation.result` to read its private `location`, and always await `preparation.startClose().result` in `finally`, including when preparation fails. Keep readers closed before disposal; cleanup failure rejects instead of reporting a successful import.
- `openOpenClawAgentSqliteWorkerStoreV2` from `sqlite-runtime` admits cold agent storage without a writable native handle. Its required live authority runs inside worker grants and must not read the same database or block. Put same-database predicates in the paired worker transaction. `prepare()` owns creation; `executeExisting` keeps missing storage absent. `terminalSignal` aborts with the terminal failure reason after accepted publications settle; retained consumers must stop reusing the store and reacquire through their admission owner. Idle retirement and `close()` do not abort the signal, and an aborted signal never authorizes replaying an acknowledged or unknown-outcome write.
- `readSqliteDatabaseWriteRevision` (from `sqlite-worker-runtime`): PostgreSQL owners that keep a snapshot across their own commit capture the revision under the writer lock and accept only that commit's advance. Read the scope token before the final revision check.

## Browser meetings

- `registerMeetingPluginRuntime` from `openclaw/plugin-sdk/meeting-plugin-entry` lets official plugins with a custom meeting entry share one runtime between Gateway handlers and the registered live-caption source; both wait for its initial transcript policy.
- The production-private `openclaw/plugin-sdk/meeting-config` subpath exports `resolveMeetingChromeConfig`, `resolveMeetingRealtimeConfig`, and `buildMeetingConfigAudioCommands`. They parse common Chrome, audio, realtime, and provider-map fields from object records without loading meeting engines or transports. The adapter keeps its format aliases, in-call timeout default, realtime instructions, and transcription-provider default.

## Media worker imports

- Official plugin sources use `resolveFfmpegBin` from the private `openclaw/plugin-sdk/media-ffmpeg` runtime. It uses the same trusted system paths as the media runtime and keeps media generation and agent runtimes out of source audio worker startup. It has a JavaScript-only host export; its declarations are excluded from the package. The official plugin publication builder emits `media-runtime` for this import, including worker entries, so published plugins work on hosts that predate `media-ffmpeg`.
- Official audio workers use `createRealtimeVoiceOutputActivityTracker` and `isRealtimeVoiceAudioAudible` from the private `openclaw/plugin-sdk/realtime-voice-playback` runtime to avoid loading voice session and agent runtimes from source. The publication builder emits the `openclaw/plugin-sdk/realtime-voice` host import for these helpers, including worker entries. The source facade has a JavaScript-only host export; its declarations are excluded from the package.

## Memory Core storage

Memory Core's private shadow-index owner uses
`stopMemorySqliteWalMaintenance(db)` from its existing
`memory-core-host-engine-storage` facade before draining its private queue and
closing the connection.

Memory Core's publication worker uses `stageMemoryIndexSchemaExtension(db)` from
the private `memory-core-host-engine-schema` facade before replacing derived
indexes in a managed transaction. Successful commit republishes the already
admitted memory table contracts, so a clean restart can reuse their seal without
repeating schema setup. Full-index publication supplies the replacement's FTS
availability; a missing required index leaves admission invalid for repair.
Rollback publishes no replacement receipt, and an unclean restart still performs
normal integrity and schema admission.

Memory Core's `MemorySearchManager.statusAsync({ includeCounts: false })` returns
in-process provider and index facts without database diagnostics. Query callers
can pass the same option to `readMemorySearchManagerStatus`; file, chunk, source,
storage, and embedding-cache counts are omitted by the built-in manager.
Calling `statusAsync()` retains the full diagnostic result, and legacy managers
keep the existing synchronous fallback.

## Keyed-state migration status for bundled plugins

Bundled caches, dedupe stores, and Discord/Telegram binding persistence open V2
receivers directly. The account-scoped conversation binding manager also returns
an async-only V2 receiver; its deprecated factory separately supplies synchronous
methods over the same owner. Native session initialization uses `linkAsync`,
including exact-identity rollback through the upstream-link worker.

Final ClickClack and Codex binding/revocation checks still use native reads where
compound binding settlement invalidates a fact without publishing its replacement.
The complete namespace owner retires uncertain views; cold or evicted namespaces
cannot supply authority until reloaded.
These security reads remain migration debt until the owner can publish every
replacement and deletion; they must continue to deny revoked actions immediately.

For bundled plugins, capture follows all operation entrypoints in the selected
source or build family and their actual imports. Packages compiled into those
files do not also need an installed runtime copy merely because the source
manifest declares them. External imports still need their runtime dependencies.
The entries share one captured generation, including their common dependencies,
and recovery retains those bytes until the last owning instance releases them.
Compiled entries can also capture shared chunks from their owning host package.
This also applies when Doctor loads the plugin during an update.

Discord and Slack use scalar conditional deletion when relinquishing a presence
cooldown. On older hosts without that optional capability, they leave it to expire
instead of risking deletion of a newer reservation.

FaceTime persists pending dial snapshots in invocation order and uses worker
comparisons to clear only the matching dial. Helper dispatch waits for durable
intent, and shutdown joins accepted persistence. Its supported 2026.9.4 hosts
without comparisons retain atomic `deleteIf` cleanup; a failed worker operation
never selects that compatibility path. The namespace, stored records, and
retention remain unchanged, so this cutover requires no data migration.

## Per-agent SQLite writes

Public summary: [State and system](https://docs.openclaw.ai/plugins/sdk-runtime/state-and-system#per-agent-sqlite-writes).

Bundled and official plugins that already use the private `sqlite-runtime`
facade use `openOpenClawAgentSqliteWorkerStoreV2` with required live authority.
Send serializable domain commands to its paired backend, explicitly await
`prepare()` when creation is required, and close the store after accepted work
settles. `executeExisting` preserves absence. See the
[native SQLite migration](https://docs.openclaw.ai/plugins/sdk-migration/how-to-migrate#replace-native-sqlite-runtime-writes).
This remains an internal runtime facade, not a typed public SDK entrypoint for
third-party plugins.

The deprecated `withOpenClawAgentDatabaseWrite` and raw-handle exports retain
their native callback ordering through the announced stable deprecation period. Awaiting their
admission does not move callbacks off the host. Actual legacy use shares the
per-plugin capability-family warning budget; explicit read-only inspection,
offline maintenance, and worker kernels keep their scoped contracts.

Asynchronous AgentSession message, model, compaction, and tree operations use
this admission for their transcript writes. Embedded prompt preparation, replay
repair, and tool-result cleanup await their writes before publishing dependent
results or disposing their resources. Model-selection hooks run after write
admission releases. SessionManager `appendModelChange` and
`appendThinkingLevelChange` return promises for their committed entry IDs;
AgentSession and extension `setThinkingLevel` return `Promise<void>`. Await these
operations before using the resulting model or thinking state. Other
SessionManager transcript writes use their awaited `Async` companions through
the same shared SQLite worker. They retain the caller's live write authority,
commit before dependent publication, and preserve the loaded view on failure
before commit. See the [complete session migration table](https://docs.openclaw.ai/plugins/sdk-migration/how-to-migrate#await-session-transcript-persistence).

Use `await SessionManager.appendMessageToTranscriptAsync(...)` for static appends
of ordinary, custom, or Bash execution messages. It resolves to the persisted
message ID after the worker commits. `SessionManager.appendMessageToTranscript`
retains its synchronous return contract for third-party plugins using the
v2026.9.5 API, emits a deprecation warning once per process, and can still perform
SQLite work on the calling thread. The `session-manager-sync-persistence` record
requires a later stable removal release with an announced migration window. Bundled production paths use awaited
operations.

Core failed-image settlement uses the internal `appendSessionTranscriptNote`
operation, which accepts a custom message and returns a promise for its persisted `messageId`, stored
`message`, the append owner's `appended` result, and a `currentTail` fact from the same snapshot.
The tail fact uses the transaction's visible leaf and generation: side metadata does not suppress a retry's publication, while a later visible entry does.
File-backed notes use the same shared agent worker and writer queue, reserving their turn
before asynchronous target preparation. The embedded runner awaits its failed-image note before publishing that stored message in live context or the
completed result when the owner appended it or confirms it is still the current tail after a lost reply. A duplicate result for an earlier append does not reintroduce a note omitted by compaction. Input and target capture precede awaited work; transaction and
publication checks retain the original writer and session binding. A known
commit followed by a publication failure retains its message ID and prevents
model fallback from replaying the append. Incognito notes use the same stored
append snapshot under their existing process-held native write owner until its
actor cutover; this path still performs caller-thread SQLite work. It leaves the
manager's loaded view unchanged and applies the same fresh-append/current-tail
publication rules. Detached notes continue through their in-memory manager owner.
Closing the underlying store revokes pending asynchronous notes and joins their target
preparation, accepted work, and cleanup before releasing the store.
Failed-image notes use the existing message idempotency key to survive redaction
and same-run retries. Existing unkeyed notes retain their run-metadata matching.

`SessionManager.openAsync`, `openBoundedAsync`, and `setSessionTargetAsync` capture `storePath`
as an absolute lexical locator before reading the transcript or invoking
`onTruncated`. Relative locators resolve against the process working directory
at entry; `getSessionTarget()` returns that captured locator. Later working
directory changes leave the manager bound to its original store. The binding also
captures the resolved state directory and supervisor mode; environment changes
cannot redirect later writes. Existing `sessions.json` and custom-store routing
and symlink spelling are preserved.

File-backed transcript writes execute through the underlying agent database
worker. Queued extension actions retain their original runtime and session
authority through transaction and commit admission. Runtime session hydration
uses the existing read worker. Deprecated third-party synchronous adapters and
incognito transcript persistence retain their native owners; the awaited API
does not move incognito storage off-thread before its separate worker cutover.

Committed metadata updates the bound session's model or thinking state alongside
transcript-view adoption, before asynchronous cleanup. Settings setters retain
their existing persistence queue. If view reconstruction, local publication, or
a dependent thinking change fails after the append commits, the error preserves
the committed entry and prevents model fallback from replaying it. A failed view
reconstruction makes the existing manager refuse further transcript access;
discard it and reopen through the session owner after resolving the read failure.
Retrying the append would duplicate a write that already committed.

The signature is `withOpenClawAgentDatabaseWrite(options, operation, expectedDatabase?)`.
`options` uses the existing agent database options, including the required
`agentId` and optional concrete `path`. The synchronous `operation` receives the
`OpenClawAgentDatabase`; the returned promise resolves to its result after the
operation settles. Without `expectedDatabase`, the helper also owns asynchronous
database-open admission. The helper captures the environment, selected state
directory, and database path before waiting, so changing the working directory does not retarget
a queued write. Opening or borrowing a handle alone does not admit a write.

For an already borrowed handle, pass its exact `DatabaseSync` as the third
argument. After waiting, the helper rejects a closed or replaced handle rather
than opening a replacement on its behalf. Keep the original borrow alive until
the operation settles. The caller still owns transactions and authorization.
For large native publications, `openOpenClawAgentSqliteWorkerStore(options, borrowedDb, { moduleUrl, input })`
retains the original borrowed handle and physical identity. Its
`run(operation, assertCurrent)` joins the existing agent writer queue and borrows
the shared agent executor for the complete operation. The module exports
`bindSqliteWorkerBackend(input, { databasePath, database, admit })`; it uses the
supplied connection and closes only its own temporary state. It must not open or
close the agent database. The operation receives only the bound backend's
`execute` method; finish it before calling `close()`. Client close revokes new work,
drains its accepted operations, and releases its original borrow. The shared
executor owns the native connection, lease, idle reuse, and final close.

A backend used with this owner requests `transaction` admission after BEGIN and
`commit` admission immediately before COMMIT through the supplied `admit` callback.
The host checks the underlying connection and current caller authority at
both points without waiting synchronously for the native transaction. An accepted
commit grant orders the commit before later revocation; an earlier refusal rolls
back. Callers must preserve committed or unknown outcomes and never replay them.
Private file owners can use `runSqliteWorkerStoreWrite` with their own admission
and lifetime; it does not supply the shared agent queue or lease.

`runSqliteWorkerStoreOperation(store, operation, undefined, assertCurrent)` retains
one existing worker actor and checks the supplied authority through broker
admission. Use it when a private store has prepared a command asynchronously;
checking only before worker opening leaves pending work authorized by an old
snapshot. This operation helper preserves accepted native settlement and does
not add a transaction/commit handshake to backends that do not implement one.

Worker backends can load module prerequisites asynchronously in `prepare(command)`.
Preparation carries captured state/runtime facts and performs no native work.
After it settles, `execute(command)` enters fresh synchronous authority scopes;
connection-bound execution revalidates authority before native work. Extension
loading, transactions, and domain callbacks remain synchronous. Agent connection policy, including TEMP
storage, belongs to the underlying connection owner and cannot be reset when a
publication binds.

Backends whose failure handling can leave an unusable native connection implement
synchronous `assertSettled()`. The broker calls it after a command returns or
throws. A failed assertion retires the Worker and waits for native exit before
releasing operation admission. Use `assertTransactionUsable(db)` to detect the
transaction owner's retained failure, and reject any surviving open transaction.
Ordinary failures that rolled back safely can still return their domain result.

For example, given an existing `borrowedDb`, a live-owner `assertCurrent()` check,
and synchronous `applyPreparedChanges(db)`:

```typescript
import {
  runSqliteImmediateTransactionSync,
  withOpenClawAgentDatabaseWrite,
} from "openclaw/plugin-sdk/sqlite-runtime";

await withOpenClawAgentDatabaseWrite(
  { agentId, path: databasePath },
  ({ db }) =>
    runSqliteImmediateTransactionSync(db, () => {
      assertCurrent();
      applyPreparedChanges(db);
    }),
  borrowedDb,
);
```

Prepare files, embeddings, network results, and hook decisions before requesting
write admission. Keep the admitted callback synchronous; do not return a promise
or hold admission across a provider call or an entire asynchronous hook. Recheck
applicable manager/run ownership and cancellation inside the callback, immediately
before mutation. Agent identity and handle equality are not authorization.

For preparation that can repeat after SQLite lock contention,
`runSqliteImmediateTransaction(db, prepare, options, admit)` accepts the same
owner's admission callback. `prepare` runs before admission and returns a
synchronous transaction callback. Pass `(write) =>
withOpenClawAgentDatabaseWrite(databaseOptions, write, borrowedDb)` as `admit`;
do not place asynchronous preparation inside the admitted callback. The helper
rechecks transaction state after waiting and never repeats a callback that
already entered its transaction.

`withOpenClawAgentDatabaseWrite` does not start a transaction, grant an authority
lease, or coordinate unrelated processes. Raw SQLite calls outside admission bypass it, and existing
synchronous APIs do not become asynchronous automatically. A rejected stale-owner
write must return to its lifecycle owner for recovery, not retry with a replacement
handle. For storage design and migration requirements, see
[Database schemas](https://docs.openclaw.ai/reference/database-schemas).
