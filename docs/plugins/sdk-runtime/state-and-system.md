---
summary: "Config snapshot, shared plugin state, system utilities, events, and logging"
read_when:
  - You need durable keyed or blob storage scoped to your plugin
  - You maintain a bundled or official plugin that writes through per-agent SQLite handles
  - You are buffering channel ingress across restarts
  - You need the config snapshot, system utilities, events, or a scoped logger
title: "Plugin runtime state and system"
sidebarTitle: "State and system"
---

The runtime config snapshot, durable plugin-scoped storage, system utilities, event subscriptions, and logging. Part of the [Plugin runtime helpers](/plugins/sdk-runtime) reference; [Config and utilities](/plugins/sdk-runtime/config-and-utilities#config-loading-and-writes) covers the wider config read and write guidance.

## SQLite maintenance lifetime

Plugin worker stores using `configureSqliteConnectionPragmas` from
`openclaw/plugin-sdk/plugin-state-runtime` receive a maintenance handle with
`stop(): Promise<void>`. Await `stop()` before calling `close()` and closing the
native database handle. `stop()` ends scheduled maintenance and waits for running
maintenance; it does not close the database. Synchronous `close()` remains
available for failed-open and process-exit cleanup.

## State, config, and system namespaces

<AccordionGroup>
  <Accordion title="api.runtime.config">
    Current runtime config snapshot and transactional config writes. Prefer
    config that was already passed into the active call path; use
    `current()` only when the handler needs the process snapshot directly.

    ```typescript
    const cfg = api.runtime.config.current();
    await api.runtime.config.mutateConfigFile({
      afterWrite: { mode: "auto" },
      mutate(draft) {
        draft.plugins ??= {};
      },
    });
    ```

    `mutateConfigFile(...)` and `replaceConfigFile(...)` return a `followUp`
    value, for example `{ mode: "restart", requiresRestart: true, reason }`. The
    Gateway still decides when to restart.

  </Accordion>
  <Accordion title="api.runtime.system">
    System-level utilities.

    ```typescript
    const expectedTarget = await api.runtime.system.captureSessionEventTarget(agentId, sessionKey);
    // Capture before asynchronous work so its completion keeps the original target.
    const text = await preparePluginEvent();
    const receipt = api.runtime.system.enqueueSessionEvent(text, {
      agentId,
      sessionKey,
      expectedTarget,
    });
    const admission = await receipt.accepted;
    if (!admission.ok) throw new Error(admission.error);
    const outcome = await receipt.settled;
    if (outcome.status !== "completed") throw new Error(outcome.error ?? outcome.status);
    const output = await api.runtime.system.runCommandWithTimeout(cmd, args, opts);
    const hint = api.runtime.system.formatNativeDependencyHint(pkg);
    ```

    `enqueueSystemEvent(...)` queues context without starting a turn.
    `enqueueSessionEvent(...)` starts a turn and returns a receipt: `accepted`
    confirms the turn was admitted, and `settled` reports `completed`, `failed`,
    or `cancelled`, independent of reply delivery. Record your own bookkeeping
    only after acceptance, and check settlement before reporting completion.

    `captureSessionEventTarget(agentId, sessionKey)` returns an opaque handle for
    the current session. Capture it before async work and pass it as
    `expectedTarget`; copied or fabricated handles are rejected. If the session was
    reset or access revoked, the event fails instead of going to a new
    conversation.

    Event options require `agentId` and `sessionKey`; optional fields are
    `contextKey`, `idempotencyKey`, `deliveryContext`, `abortSignal`, `expectedTarget`, and
    `createIfMissing: true`, plus `presentation: "internal"` for background follow-ups.

    A channel event that runs in a group conversation should pass the facts a
    message turn in that conversation carries: `groupSpace` (for example the
    guild or workspace id), `groupParentId` (the parent channel of a thread) and
    `groupChannel` (the channel name). Your `groups.resolveToolPolicy` adapter
    receives them, so the event turn runs under the same group tool policy as a
    message. Omit them for events outside a group conversation. Hosts released
    before these fields ignore them, so the event runs without the group policy
    there. If your event depends on that policy, set the compatibility floors
    described below to the first host release that ships these fields.

    **Check host support before enqueueing.** Older hosts, including the
    `2026.12.10` release, can accept the call while ignoring `presentation`
    and `idempotencyKey`, making the event visible and allowing duplicate runs.
    If your plugin requires internal events, set the [package compatibility
    floors](/plugins/manifest/package-json) `openclaw.compat.pluginApi` and
    `openclaw.install.minHostVersion` to the first host release that supports
    internal presentation. If you support older hosts, skip the event when
    support is absent or uncertain; do not probe by sending it or fall back to an
    ordinary event. The presence of `enqueueSessionEvent` does not prove support.

    To review a result in the original session without posting the event or the
    agent's response to chat, set `presentation: "internal"` with a captured
    `expectedTarget` and a stable `idempotencyKey`, and omit `deliveryContext` and
    `createIfMissing`. The turn keeps its normal tool permissions, and its
    messages stay in the transcript. This controls display only and is not
    confidential. Explicit sends and approval requests still happen. Check
    `settled` for failure.

    To let a trusted coordinator request revisions as the owner, include
    `workerRevisionAsUser: { sessionKey, sessionId }` on the internal review event.
    Use the key and ID of the worker whose result you're reviewing. The Gateway
    must [allow that coordinator to message workers as the owner](/concepts/session-tool#let-one-agent-start-sessions-as-you).
    Only `sessions_send` to that delegated worker can use the owner's profile.
    The review can't create another worker as the owner. Omit this field for
    ordinary agent messages. Older hosts ignore it.

    Use `createIfMissing` only for new authorized ingress, not for a completion
    tied to an earlier target. The event source is always the plugin.
    `receipt.cancel()` requests cancellation.

    For a retryable notice, pass a stable `idempotencyKey` with a captured
    target. Keys are scoped to the plugin and the session's current transcript.
    Reusing a key that is still pending is refused. After the input is recorded,
    a retry settles with `status: "completed"`, `previouslyCommitted: true`, and
    `executionStarted: false` without starting another turn. That confirms the
    input only, not model completion or delivery. After a restart, capture the
    target again; old handles do not work.

    Pass a resolved `agentId` with `sessionKey` to
    `api.runtime.system.enqueueSystemEvent(...)`. Standalone callers can use
    `enqueueRoutedSystemEvent(text, { agentId, sessionKey })` from
    `openclaw/plugin-sdk/system-event-runtime`, and read the same queue with
    `peekSystemEventEntries(sessionKey, agentId)`, which keeps `global` queues
    separate per agent. Without an explicit agent, configured aliases resolve the
    owner and ambiguous selection is rejected. An explicit owner that is not a
    valid agent ID is rejected.

    Heartbeat wake/run methods have been removed. Use ordinary
    [automation jobs](/automation/cron-jobs) for periodic work; see the
    [SDK removal mappings](/plugins/sdk-migration/removed-surfaces#heartbeat-executor-and-wake-helpers).

    `runCommandWithTimeout(...)` returns captured `stdout` and `stderr`, optional
    truncation counts, `code`, `signal`, `killed`, `termination`, and
    `noOutputTimedOut`. Timeouts report `code: 124` when the child gives no
    non-zero exit code. Other signal exits can return `code: null`; use
    `termination` and `noOutputTimedOut` to tell them apart.

  </Accordion>
  <Accordion title="api.runtime.events">
    Event subscriptions.

    ```typescript
    api.runtime.events.onAgentEvent((event) => {
      /* ... */
    });
    const stop = api.runtime.events.onApprovalDecision?.((event) => {
      // Read event.runId, event.data.approvalId and event.data.decision.
    });
    if (stop) api.lifecycle.onDispose(stop);
    api.runtime.events.onSessionTranscriptUpdate((update) => {
      /* ... */
    });
    ```

    On an exec-completion continuation, the `lifecycle` event with
    `data.phase: "start"` has an optional read-only `execSourceRunId`: the run that
    launched the command, while `runId` is the new continuation. It survives
    Gateway restarts when recorded. It is for correlation only, is
    non-enumerable, and is not serialized.

    `onApprovalDecision` reports successful operator decisions (allow or deny) on
    active exec and plugin approval requests with a run. A decision does not prove
    execution. The subscription is local to the Gateway process, with no history
    or replay. Timeouts, automatic reviews, and rejected attempts emit nothing.

    Each event includes the run ID, session key, approval ID, decision, and
    decision time, plus the session ID when available. The tool call ID comes from
    the host for node policy approvals and from the requester for exec and plugin
    approval RPCs; use it for correlation only.

    `reviewerId` is the authenticated profile ID or user ID, which can be an email
    address. It is omitted for channel relays, devices, and shared credentials.
    Limit access to the subscriber and its output. Events do not include tool
    arguments or prompt text.

  </Accordion>
  <Accordion title="api.runtime.logging">
    Logging.

    Generate private transport tokens with `generateSecureToken({ bytes: 32, redact: true })`
    from `openclaw/plugin-sdk/secure-random-runtime`. The object form requires at least
    16 bytes and registers the value for redaction in diagnostics. Numeric calls
    return an ordinary ID.

    ```typescript
    const verbose = api.runtime.logging.shouldLogVerbose();
    const childLogger = api.runtime.logging.getChildLogger({ plugin: "my-plugin" }, { level: "debug" });
    ```

  </Accordion>
  <Accordion title="api.runtime.state">
    State directory resolution and engine-aware keyed storage.

    ```typescript
    const stateDir = api.runtime.state.resolveStateDir(process.env);
    const store = api.runtime.state.openKeyedStoreV2<MyRecord>({
      namespace: "my-feature",
      maxEntries: 200,
      defaultTtlMs: 15 * 60_000,
    });

    await store.register("key-1", { value: "hello" });
    const claimed = await store.registerIfAbsent("dedupe-key", { value: "first" });
    const value = await store.lookup("key-1");
    await store.consume("key-1");
    await store.clear();

    const blobs = api.runtime.state.openBlobStore<MyBlobMetadata>({
      namespace: "rendered-artifacts",
      maxEntries: 100,
      maxBytesPerEntry: 4 * 1024 * 1024,
      maxBytesPerNamespace: 64 * 1024 * 1024,
      defaultTtlMs: 15 * 60_000,
    });
    await blobs.register(
      "artifact-1",
      new TextEncoder().encode("binary or text payload"),
      { contentType: "text/plain" },
    );
    const blob = await blobs.lookup("artifact-1");
    ```

    When the Gateway closes, it finishes accepted work, then rejects new state
    operations with `STATE_DATABASE_READ_ADMISSION_INVALIDATED`. SDK retry runners
    do not retry this error; custom retry loops can stop on it with
    `isStateDatabaseAdmissionClosedError` from `openclaw/plugin-sdk/retry-runtime`.

    Keyed stores use the configured `state` database engine. To open another
    state root, pass `env: { ...process.env, OPENCLAW_STATE_DIR: root }` in the
    store options; on PostgreSQL each root gets its own namespace. Declare the
    root through [`backupResources`](/plugins/manifest/surfaces#backupresources-reference)
    with `databaseFamily: "state"` so backup, update, and Doctor can find it.
    Never allocate PostgreSQL schemas in a plugin.

    For command-owned writes, pass the captured owner assertion:
    `store.register(key, value, { assertCurrent })` and
    `store.delete(key, { assertCurrent })`. It is never stored. Revocation blocks
    a pending write; a write already accepted still completes.

    Keyed stores survive restarts and are isolated per plugin.

    | Feature             | Behavior                                                                                                                                                                 |
    | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
    | `registerIfAbsent`  | Atomic dedupe claim. Returns `true` when the key was missing or expired and is now set, `false` when a live value exists (left unchanged, including creation time and TTL). |
    | `observe` + `compareAndApply` | For mutations that depend on the current value; compared and applied in one transaction.                                                                     |
    | `maxEntries`        | Per-namespace row limit. No limit across a plugin's namespaces.                                                                                                          |
    | Value size          | 1 MiB of UTF-8 encoded JSON.                                                                                                                                              |
    | Overflow            | By default, the oldest live rows in that namespace are evicted. `overflowPolicy: "reject-new"` rejects new keys at the limit while existing keys stay updatable.       |
    | TTL                 | Values become unavailable at their deadline. Expired rows are deleted during later writes to the namespace; there is no periodic sweep.                                   |

    Use `overflowPolicy: "reject-new"` for ownership records that must never be
    evicted. The Gateway serves reads of active namespaces from memory (up to 64
    namespaces, 16 MiB total, and 8 MiB or 10,000 rows per namespace) and falls
    back to SQL otherwise; this never deletes stored rows.

    To retain records without count-based eviction, use the async opener with `retention: "retained"` instead of `maxEntries`:

    ```typescript
    const history = api.runtime.state.openKeyedStoreV2<MyRecord>({
      namespace: "conversation-history",
      retention: "retained",
    });
    await history.register("room-a:0000000042", { value: "hello" });
    ```

    `OpenKeyedStoreOptions` is the bounded option type, `OpenRetainedKeyedStoreOptions` the retained one, and `OpenAsyncKeyedStoreOptions` the async opener's union. Synchronous openers accept bounded settings only.

    Retained stores do not count toward bounded-store limits. They reject `maxEntries`, `overflowPolicy`, default TTL, and per-write TTL; records stay until deleted or cleared. The per-value limit still applies, and the plugin manages disk growth.

    `entriesInKeyRange({ keyStartInclusive, keyEndExclusive, limit, order })` reads a lexical key range, including the lower bound and excluding the upper. Set `exclusiveStart: true` to continue an ascending scan after the last key. An optional `valueFilter: { path: "$.field.name", equals: "value" }` keeps rows whose JSON string matches, before the limit applies. Paths are dot-separated field names of ASCII letters, digits, and underscores, starting with a letter or underscore. `limit` must be a positive safe integer. `order` is `"asc"` (default) or `"desc"`. Encode keys so they sort lexically.

    Async `entries()` returns `PLUGIN_STATE_LIMIT_EXCEEDED` when the namespace is too large to read at once. Use keyed reads or small key ranges for growing stores.

    `moveEntriesFrom({ namespace, entries: [{ sourceKey, targetKey }] })` moves at most 10,000 rows from a bounded namespace of the same plugin into the retained store in one transaction. Existing destination records win, missing sources are skipped, and retries have no extra effect. Live source records with a TTL reject the whole call; expired records are not revived. It returns the number of source rows handled.

    These two methods are optional in the public store type. A plugin that needs retained storage must require them; do not fall back to an evicting store or retry failed reads another way. Handles reject after the plugin unloads.

    <Warning>
    Older OpenClaw versions apply older limits and must not write to retained state. Before downgrading, restore a compatible pre-update backup.
    </Warning>

    `lookupMany(keys)` reads up to 10,000 exact keys in one consistent read. Results match the input length and order, including duplicates. Each entry is `{ ok: true, value }` (with `value: undefined` for missing or expired keys) or `{ ok: false, error }` for corrupt stored JSON. An empty request returns `[]`. Keys follow the `lookup` rules (trimmed, at most 512 bytes UTF-8); invalid keys or too many keys fail with `PLUGIN_STATE_INVALID_INPUT` and operation `lookup`. Database errors fail the whole call. Check each result when you reach it and throw `result.error` if not `ok`, so an earlier missing chunk can stop the read before a later error. Separate calls are not one snapshot; chunked formats need their own generation or digest checks.

    `lookupMany` is optional in the public store types. To support older hosts or third-party adapters, check for it and use sequential `lookup` when it is absent, but never after a failed bulk read.

    `count()` returns the number of live rows in the namespace without decoding them. Rows with corrupt JSON count. It does not delete expired rows or create a missing database. Errors propagate with operation `count`. A later write still enforces capacity on its own.

    `count` is also optional in the public types. Callers supporting older stores can use `store.count ? await store.count() : (await store.entries()).length` (synchronous callers omit `await`), and only when the method is absent.

    Use `openKeyedStoreV2<T>(...)` and await its methods. `openSyncKeyedStore<T>(...)` keeps its synchronous behavior through 2026-12-31 and is removed in the first January 2027 stable release, without a Plugin SDK major version. See [Synchronous keyed store migration](/plugins/sdk-runtime/state-and-system#synchronous-keyed-store-migration) and the [complete migration mapping](/plugins/sdk-migration/sqlite-async#keyed-state).

    `openBlobStore<TMetadata>(...)` stores binary payloads in the state database. It requires per-entry byte, per-namespace byte, and row limits, copies byte arrays, and lists metadata without loading payloads. `register(...)` always writes, including over expired keys. `registerIfAbsent(...)` creates only when the key is free: an expired key stays occupied until the owner removes it with `deleteExpiredKey(key)` or `deleteExpired()`, so its metadata can be used to clean up related files. Rows with a TTL are excluded from backup and restore; omit the TTL for durable state. Hard limits are 100 MiB per blob, 512 MiB of stored blobs per plugin, and 50,000 stored rows per plugin, including expired rows. Use `registerIfAbsent(...)` with `overflowPolicy: "reject-new"` when external files must not be orphaned by replacement or eviction.

    Host blob stores return `PluginBlobStoreWithReceipts<TMetadata>`. Its `registerIfAbsentWithReceipt(...)` returns the committed `{ createdAt, expiresAt? }`, or `undefined` when the key is taken. `registerIfAbsent(...)` on `PluginBlobStore<TMetadata>` still returns a boolean.

    Await every blob method before publishing dependent files or removing storage. Process large inventories sequentially or with bounded concurrency, and wait for all started operations before reporting a batch failure or shutting down. Errors are `PluginBlobStoreError` with operation, path, and cause. Results are fully loaded into memory; this is not a streaming API.

    `openChannelIngressQueue<TPayload>(...)` opens a persisted ingress queue scoped to the plugin, for inbound events that need at-least-once processing across restarts. When stale-claim recovery uses `shouldRecover`, also provide `shouldRecoverCorrupt` to decide, from the claim alone, whether a corrupt claimed payload should be quarantined.

    `await queue.refreshClaim(claim, { metadata })` replaces the claim's metadata checkpoint without changing its payload or order. It returns `true` on success and `false` for a stale claim. Omitting `metadata` leaves the checkpoint unchanged. Await it before handing off or abandoning the claim; completion clears the checkpoint. Older hosts and plugin-supplied queues can ignore `metadata` or omit the method, so rely on checkpoints only when your minimum host guarantees them.

    `queue.fail(claim, { reason, omitMetadataKeys })` removes the listed top-level checkpoint fields on terminal failure; `omitMetadataKeysOnFailure` on the drain sets them for every terminal failure. It needs the current claim. Retries keep the checkpoint. Older hosts do not guarantee this cleanup.

    For queued group turns, `GetReplyOptions.pendingGroupHistory.capture` receives a bounded snapshot of sender-tagged history rows. The channel saves it and awaits that save before history is used. A retained-row edit callback can return a Promise, which the channel awaits so a failed save keeps the edit retryable. For editable rows, `pendingGroupHistory.parts` supplies original message IDs and text parts that share one row budget. Rebuild history from the snapshot with the current sender filter and history limit, and register it with the same sender map and edit handler as live rows. Set `pendingGroupHistory.truncated` when earlier rows were dropped. A zero limit renders no history.

    Sources whose per-event authority can be revoked must use `queue.enqueueAuthorized(id, payload, { assertCurrent, receivedAt?, laneKey?, metadata? })`; `assertCurrent` is checked at commit and never stored. If the method is absent, refuse instead of using `enqueue`. Revoking one source does not stop the shared account queue.

    Host ingress queues provide `listUnsettled({ orderBy })`, which returns `{ pending, claims }` from one snapshot. External queue implementations may still offer only `listPending` and `listClaims`. A failed snapshot read never falls back to separate reads.

    Plugin-state leases are not available. Use plugin-scoped keyed stores (`openKeyedStoreV2`) and their data-only operations for atomic work.

    `openChannelIngressDrain(...)` runs the shared worker over that queue (or creates one). It handles stale-claim recovery, one claim at a time per lane, completion at adoption or on dispatch return, retry and dead-letter, optional pre-adoption supersede, and a claim-to-adoption stall timeout. Connect it to reply generation with `turnAdoptionLifecycle` (via `bindIngressLifecycleToReplyOptions` from `plugin-sdk/channel-outbound`). The channel plugin handles enqueueing, lane keys, non-retryable classification, and supersede authorization. On shutdown, the drain waits for completion, release, and failure writes already in progress; a failed write is reported and the claim is kept.

    `openBlobStore`, `openKeyedStoreV2`, `openChannelIngressQueue`, `openChannelIngressDrain`, and the older `openKeyedStore` and `openSyncKeyedStore` are available to every loaded plugin, including workspace plugins, `plugins.load.paths`, and linked installs. Each handle is bound to the calling plugin's namespace.

    `plugins inspect` and startup warnings still report trust information. Trust is required for hook agent turns and Gateway scope elevation; see [Plugin runtime trust refused](/tools/plugin#plugin-runtime-trust-refused).

  </Accordion>
</AccordionGroup>

## Prepared keyed-state effect guards

`preparePluginStateRead(store, key)` from
`openclaw/plugin-sdk/plugin-state-runtime` prepares a current read for
host-created stores. It returns `{ read, release }`; call `read()` right before a
tool call, disclosure, or external send, and call `release()` in `finally`. The
read reflects committed replacements, deletions, expiry, and plugin unload.

While a write to the entry is queued, reads are denied. A write that can evict
other entries denies the whole namespace. After a write with an unknown outcome,
reads stay denied until the host confirms the committed state. Ordinary
descriptive reads are not affected.

Custom store adapters return `undefined`; use the adapter's own reader. A failed
prepared read is a denial, never permission to use an older value. Keep your
account, session, and other security checks.

For an ownership check that should survive metadata updates, use
`preparePluginStateGuard(store, key, assertValueCurrent)`. It returns
`{ assertCurrent, release }` without exposing the row. The synchronous predicate
must validate the complete ownership condition. Each assertion checks the
committed value and pending writes: reads and non-evicting compare-and-apply
updates that keep the TTL pass; replacements, deletions, and unknown outcomes
deny. Release the guard when the effect ends.

Synchronous effect guards can call `assertPluginStateReadAvailable(store)` with
the host-created async store before their native read, to check for pending or
unknown writes. Call it right before the effect, not inside a writer's own
admission callback.

## Synchronous keyed store migration

`api.runtime.state.openSyncKeyedStore` and `PluginStateSyncKeyedStore` are
deprecated. `createPluginStateSyncKeyedStore` is the
`plugin-state-sync-keyed-store` compatibility adapter. Existing methods keep
working through the deprecation period.

Use `api.runtime.state.openKeyedStoreV2` with the same namespace and options,
and await its operations. The opener still returns a store synchronously. Both
use the same data, so no data migration is needed.

Deferred runtime code without a plugin API can import
`createPluginStateKeyedStoreV2` from `openclaw/plugin-sdk/plugin-state-store-runtime`.
Pass the plugin ID, the namespace options, and the required `{ assertCurrent }`
capability, and await each operation. Import it lazily, because it loads the
state database runtime.

```typescript
const store = api.runtime.state.openKeyedStoreV2<MyRecord>({
  namespace: "my-feature",
  maxEntries: 200,
});
await store.register("key-1", { value: "hello" });
const value = await store.lookup("key-1");
```

For writes on behalf of a tool invocation or other revocable action, bind the
host-provided assertion with the action's permission check:

```typescript
const actionStore = api.runtime.state.openKeyedStoreV2<MyRecord>(
  {
    namespace: "my-feature",
    maxEntries: 200,
  },
  {
    assertCurrent: () => {
      context.assertInvocationCurrent();
      assertActionAllowed();
    },
  },
);
await actionStore.register("key-1", { value: "hello" });
```

The returned `PluginStateKeyedStore<T, 2>` is bound to that namespace, settings,
and plugin. It has data-only operations and no `update`, `deleteIf`, or
rebinding method. The assertion is checked after reads and before writes commit.
Create a separate store view per action; do not keep one caller's authority on a
shared service. On the older `PluginStateKeyedStore<T>`, this capability is the
optional `withCurrent` method; refuse when an action needs it and it is absent.

`observe` and a comparison conflict return data without writing, and also
require current authority.

A refusal before commit rolls back the write. Once a write is committed, later
revocation does not undo it; recheck authority before the next external effect.
Never retry a committed or unknown write. Adapters can detect unknown outcomes
with `hasSqliteWorkerOutcomeUnknown(error)` from
`openclaw/plugin-sdk/sqlite-runtime`; discard any cached view instead of
rereading.

The async store's `update` updater and `deleteIf` predicate are deprecated. They
run synchronously inside the transaction and are supported through 2026-12-31,
with removal in the first January 2027 stable release. Each plugin gets one
deprecation warning per capability family per Gateway process when it calls
them.

Do not make updater or predicate callbacks async, and do not replace atomic
operations with a separate lookup and write. Returning `undefined` from an
updater leaves the entry unchanged. `update`, `deleteIf`, `lookupMany`, and
`count` are optional in public store types, so keep capability checks for older
hosts and third-party adapters.

Thread-binding adapters that keep deprecated cache mutations can call
`warnPluginSdkDeprecation` from `openclaw/plugin-sdk/thread-bindings-session-runtime`
at the legacy operation, with static `family`, `method`, and `replacement`
strings, the `pluginId`, and an accurate `compatibility` description. A cache
mutation that persists later must say so instead of claiming the write
committed.

For new atomic mutations, use `observe` and `compareAndApply`, which are required
on V2 stores and optional on the older store type. `observe(key)` returns
`{ value, comparison }` and may create or open the state database; use `lookup`
for a plain read that does not. No transaction stays open while you prepare the
next value.

`compareAndApply(key, comparison, intent, options?)` compares the current row
with the observation and applies the intent in one transaction. The comparison
covers the value, creation time, and expiry; it is not permission to act. A
comparison from another store or key fails with `PLUGIN_STATE_INVALID_INPUT`.

The optional `conditions` array holds up to 100 observations of other keys in
the same plugin's namespaces, checked in the same transaction. On a condition
conflict, the destination's current observation is returned; reread all inputs
before trying again.

The intent is explicit:

- `{ operation: "update", action: "set", value, ttlMs? }` writes a value
  and refreshes its creation time and TTL, even when the value is unchanged.
- `{ operation: "update", action: "keep" }` leaves the entry unchanged but still
  removes expired rows in the namespace.
- `{ operation: "delete", action: "delete" }` removes a matching live entry.
- `{ operation: "delete", action: "keep" }` changes nothing.

The result is `{ status: "applied" }`, `{ status: "unchanged" }`, or
`{ status: "conflict", current }`. A conflict changes nothing and returns a
fresh observation. An entry that expires after observation conflicts; otherwise
missing and expired entries are treated alike. Quotas, eviction, validation, and
store errors apply as usual.

On a conflict, you may recompute a pure decision from `current.value` and try
again. Keep clocks, randomness, and external effects outside that decision.
Never retry transport failures or unknown outcomes. With an older store, check
for both methods first; a separate lookup and unconditional write is not a safe
fallback.

To delete the same keys from one or two namespaces, use
`await store.deleteKeys(keys, { alsoFrom: peer })`, or omit the options for one
store. Both stores must belong to the same plugin and state database. Matching
rows, including expired ones, are deleted in one transaction; missing keys are
ignored. A call accepts up to 50,000 keys of up to 512 bytes each. Check for
`deleteKeys` on older hosts and third-party adapters.

For one operation across keys or namespaces, use the optional
`store.createOperation`. It runs a named module from your plugin inside the
state worker, with all reads and writes in one synchronous transaction.

```typescript
type MoveOperations = {
  move: { input: { key: string }; output: boolean };
};
const operation = source.createOperation<MoveOperations>(
  [source, destination],
  {
    moduleName: "transfer-operation-api.js",
    exportName: "executeTransfer",
  },
  { assertCurrent },
);
const receipt = await operation.execute(
  { type: "move", input: { key } },
  { writeStores: [0, 1], watchStores: [1] },
);
receipt.assertCurrent();
```

The worker export receives the typed command and a
`PluginStateOperationTransaction`. Its synchronous `lookup`, `lookupMany`,
`entries`, `set`, and `delete` methods address the stores by index. Writes follow
the usual JSON limits, quotas, eviction, and TTL rules. For a bounded store, pass
`{ evictSameKeysFrom: companionIndex }` to `set` to delete the same keys from a
second writable store when this write evicts rows. The host rejects writes
outside `writeStores`, transaction methods used after return, and Promise
results. Any failure rolls back the whole operation.

Put operation entrypoints at the plugin package root as `*-operation-api.ts`
(or compiled JavaScript). Refer to them by file name, including `.js` names for
TypeScript sources; paths and URLs are rejected. The plugin build includes them
automatically.

An empty `writeStores` array makes the operation read-only and noncreating.
Supply `missingValue` to return a value (including `undefined`) when the
database does not exist; without it, the call is refused.

Read-only operations see one consistent snapshot. They may supply
`ifEmpty: { store, value }` to return `value` when that namespace is empty
without running the handler. This option cannot be combined with nonempty
`writeStores`.

Call `receipt.assertCurrent()` right before a later external effect.
`watchStores` selects the namespaces it depends on; writes elsewhere do not
invalidate it. A queued write invalidates older receipts. Unknown outcomes never
authorize a replay, and a returned result does not authorize a new effect.

When continuing with more stores, pass the original `sourceReceipt` in the
factory's authority options so all stores must come from the same source.

`createOperation` is optional in version 1 and version 2 store types. Use a
fallback only when the method is absent, never after a worker, authority, or
module-loading failure.

`registerIfAbsent` and the optional `deleteIfEqual(key, expected)` run in the
state worker. `deleteIfEqual` accepts a string, finite number, boolean, or
`null`, and compares it with the live value in the same transaction. Missing or
expired entries return `false`; corrupt JSON raises a typed store error.

`register`, `lookup`, `lookupMany`, `consume`, `delete`, `entries`, `count`, and
`clear` also run in the worker. Reads do not create a missing database. `consume`
reads and deletes atomically and rolls back on a decode failure.

Worker errors keep their `PluginStateStoreError` code, operation, and path,
plus bounded cause messages, codes, and numeric `errno`. File logs include the
process ID, thread ID, and OpenClaw version in `owner`, and native cause codes as
`errorCode`. Custom properties and original stacks are not preserved.
`PLUGIN_STATE_OPEN_FAILED` can mean the open was refused before SQLite started;
check the cause and owner before assuming a file error.

## Per-agent SQLite writes

Bundled and official plugins that use the private `sqlite-runtime` facade write
through `openOpenClawAgentSqliteWorkerStoreV2`. This is not a public SDK
entrypoint for third-party plugins. See the
[native SQLite migration](/plugins/sdk-migration/how-to-migrate#replace-native-sqlite-runtime-writes)
and [Database schemas](/reference/database-schemas).

SessionManager `appendModelChange` and `appendThinkingLevelChange` return
promises for their committed entry IDs, and AgentSession and extension
`setThinkingLevel` return `Promise<void>`. Await them before using the new model
or thinking state. Use `await SessionManager.appendMessageToTranscriptAsync(...)`
for ordinary, custom, or Bash execution messages; it resolves to the persisted
message ID. The synchronous `SessionManager.appendMessageToTranscript` is
deprecated (`session-manager-sync-persistence`), warns once per process, and can
block the calling thread. See the
[complete session migration table](/plugins/sdk-migration/how-to-migrate#await-session-transcript-persistence).

If view reconstruction or a dependent thinking change fails after an append
commits, the error keeps the committed entry so it is not replayed. After a failed
view reconstruction, the manager refuses further transcript access; discard it
and reopen the session. Do not retry the append.
