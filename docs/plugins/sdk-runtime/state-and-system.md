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
`stop(): Promise<void>`. Await `stop()` before the existing `close()` checkpoint
and the database handle's native close. Stopping closes timer admission and joins
accepted maintenance; it does not change transaction ownership or close the
database. Synchronous `close()` remains available for failed-open and process-exit
cleanup, where asynchronous joins cannot be completed.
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
    value, for example `{ mode: "restart", requiresRestart: true, reason }`,
    which records the writer intent without taking restart control away from the
    gateway.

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

    `enqueueSystemEvent(...)` is passive: it queues context without starting a
    turn. `enqueueSessionEvent(...)` admits immediate work through the ordinary
    session controller and returns a receipt. Acceptance confirms admission;
    settlement reports `completed`, `failed`, or `cancelled`, separately from
    whether a reply was delivered. Commit producer bookkeeping only after
    acceptance and inspect settlement before reporting completion.

    `captureSessionEventTarget(agentId, sessionKey)` returns an opaque handle
    bound to the original session generation and captured authority. Capture it
    before asynchronous work and pass it as `expectedTarget`; copied or
    fabricated handles are rejected. The runtime rechecks plugin and Gateway
    ownership across admission and effects. A reset or revoked target cannot be
    replaced silently with a new conversation.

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
    If your plugin requires internal events, set the enforced [package compatibility
    floors](/plugins/manifest/package-json) `openclaw.compat.pluginApi` and
    `openclaw.install.minHostVersion` to the first host release that ships internal
    presentation or later. If you support older hosts, skip the event when support
    is absent or uncertain. Do not probe by sending it or fall back to an ordinary
    event. The presence of `enqueueSessionEvent` alone does not establish support.

    To review a result in the original session without posting the event or the
    agent's automatic response to chat, set `presentation: "internal"` with a
    captured `expectedTarget` and a stable `idempotencyKey`. Omit `deliveryContext`
    and `createIfMissing`. The turn retains its normal tool permissions. The input
    and successful execution messages remain in the transcript for inspection.
    This is a display policy, not a confidentiality boundary. Explicit sends and
    approval requests are separate effects. Check `settled` for failure.

    Use `createIfMissing` only for authorized fresh
    ingress, not a completion bound to an earlier target. The runtime fixes the
    source to the plugin; callers cannot supply internal automation or operator
    authority. `receipt.cancel()` requests cancellation through the same owner.

    For a retryable notice, pass a stable `idempotencyKey` with an existing
    captured target. The host namespaces the key by the active plugin identity
    and looks for committed input only in the admitted session's current transcript.
    Different plugins or keys remain distinct,
    even when their text is identical. Reusing a pending key is refused; after
    its input commits, a retry settles with `status: "completed"`,
    `previouslyCommitted: true`, and `executionStarted: false` without starting
    another turn. This acknowledges the input only, not model completion or
    external delivery. The original turn or its recovery owner still owns those
    outcomes. Target, cancellation, and requester checks still apply before the
    receipt is exposed. After restart, capture the same stored session again;
    an old process's opaque handle is not reusable.

    The `openclaw/plugin-sdk/system-event-runtime` helpers resolve legacy session
    aliases at the SDK boundary. Pass a resolved `agentId` alongside `sessionKey`
    to `api.runtime.system.enqueueSystemEvent(...)` to retain the plugin runtime's
    lifecycle checks. Standalone callers can use
    `enqueueRoutedSystemEvent(text, { agentId, sessionKey })`. Read the same owner's
    events with `peekSystemEventEntries(sessionKey, agentId)`; this keeps `global`
    queues separate for each agent. Calls without an explicit owner retain
    configured-owner alias resolution and reject ambiguous agent selection.
    Explicit owners that cannot normalize to an agent ID are rejected.

    Heartbeat wake/run methods have been removed. Use ordinary
    [automation jobs](/automation/cron-jobs) for periodic work; see the
    [SDK removal mappings](/plugins/sdk-migration/removed-surfaces#heartbeat-executor-and-wake-helpers).

    `runCommandWithTimeout(...)` returns captured `stdout` and `stderr`, optional
    truncation counts, `code`, `signal`, `killed`, `termination`, and
    `noOutputTimedOut`. Timeout and no-output-timeout results report `code: 124`
    when the child process does not provide a non-zero exit code. Non-timeout
    signal exits can still return `code: null`, so use `termination` and
    `noOutputTimedOut` to distinguish timeout reasons.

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

    On an exec-completion continuation, `onAgentEvent` receives an optional,
    read-only `execSourceRunId` on the `lifecycle` event whose `data.phase` is
    `"start"`. It identifies the run that launched the command; `runId` still
    identifies the new continuation. The host preserves this fact across Gateway
    restarts when the command or queued result recorded it. Older records without
    the fact leave it absent. Ordinary turns and still-running notices leave it
    absent too. It is correlation only, not an authorization grant. The property
    is non-enumerable and is not included in serialized or wire events; existing
    listener visibility and session binding are unchanged.

    `onApprovalDecision` observes successful operator resolutions for active
    exec and plugin requests with an admitted run. A recorded decision can
    allow or deny an action. It does not prove execution. This subscription is
    local to the Gateway process. It has no history or replay. Timeouts,
    automatic reviews, and rejected resolution attempts emit no operator decision.

    Each event includes the run ID, session key, approval ID, decision, and
    decision time. The Gateway includes the session ID when the admitted run
    supplies it. For node policy approvals, the host binds the tool call ID.
    For exec and plugin approval RPCs, the requester supplies the tool call ID.
    Use it for correlation only.

    `reviewerId` is the authenticated profile ID or authenticated user ID.
    The user ID can be an email address.
    Channel relays, devices, and shared credentials do not identify a person.
    The Gateway omits this field for them. Limit access to the subscriber
    and its output. These events do not include tool arguments or prompt text.

  </Accordion>
  <Accordion title="api.runtime.logging">
    Logging.

    Generate private transport tokens with `generateSecureToken({ bytes: 32, redact: true })`
    from `openclaw/plugin-sdk/secure-random-runtime`. The object form requires at least
    16 random bytes and registers the generated value for exact diagnostic redaction
    before returning it. Existing numeric calls keep their ordinary ID behavior.
    This grants no credential access or request authority; preserve live protocol
    values and redact only at presentation boundaries.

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

    Gateway close joins accepted connection work and its custody finalizers before
    the SDK host fences new shared-state operations, including resident reads,
    with terminal `STATE_DATABASE_READ_ADMISSION_INVALIDATED` errors. Cancelling
    ingress or scheduler work does not revoke those finalizers' state admission.
    Accepted state operations finish before shared-state retirement. SDK retry runners
    do not retry this refusal or a retiring shared-state worker. Custom recovery
    loops can use `isStateDatabaseAdmissionClosedError` from
    `openclaw/plugin-sdk/retry-runtime` to stop at the same boundary.

    Keyed stores use the boot-selected `state` family engine. To open an additional
    physical state root, pass `env: { ...process.env, OPENCLAW_STATE_DIR: root }`
    in the store options. Every root retains the same keyed-store contract and,
    on PostgreSQL, gets its own anchor UUID and namespace from the engine owner.
    Declare the root through [`backupResources`](/plugins/manifest/surfaces#backupresources-reference)
    with `databaseFamily: "state"` so port, backup, update, and Doctor can discover
    it after the account is disabled. Never allocate PostgreSQL schemas in a plugin.

    For command-owned writes, `store.register(key, value, { assertCurrent })`
    and `store.delete(key, { assertCurrent })` carry the captured owner assertion
    through worker preparation and admission. The assertion remains in the host;
    it is never serialized into stored data. Revocation prevents a pending write
    from being admitted, while a write already accepted by the worker still
    settles normally.

    Keyed stores survive restarts and are isolated by the runtime-bound plugin id. Use `registerIfAbsent(...)` for atomic dedupe claims: it returns `true` when the key was missing or expired and registered, or `false` when a live value already exists without overwriting its value, creation time, or TTL. Use `observe(...)` with `compareAndApply(...)` when a mutation depends on the current value; the comparison and mutation run in one shared-state worker transaction. Each namespace owns its `maxEntries` retention policy and optional TTL expiry; there is no aggregate row limit across a plugin’s namespaces. JSON values are limited to 1 MiB of UTF-8 encoded JSON. By default, a write over `maxEntries` sheds the oldest live rows only from that namespace. Set `overflowPolicy: "reject-new"` for durable ownership records that must never be evicted: new keys fail at the namespace limit, while existing keys remain updateable. Growth in a sibling cache cannot reject or evict those ownership records. Existing databases need no migration or cleanup when upgrading; their stored rows are preserved.

    The Gateway keeps complete active namespace views in memory and updates them from committed write receipts before acknowledging a write. Ordinary reads reuse those views without SQL. Residency is bounded to 64 namespaces, 16 MiB of accounted data in total, and 8 MiB or 10,000 rows per namespace. Cold or evicted namespaces load on demand; oversized namespaces and transaction-local reads use SQL. Eviction never deletes durable rows. Synchronous compatibility writers publish to the same owner. A restart rebuilds the views from the database.

    Duplicate `registerIfAbsent(...)` claims can also use a resident namespace without requesting a writer when no expiry cleanup is due. The existing value, creation time, and TTL stay unchanged; missing or expired keys still use the atomic worker operation.

    Expired values become unavailable immediately at their TTL deadline. Namespace mutations remove expired rows in bounded batches; the Gateway does not run a periodic keyed-state expiry sweep. An inactive namespace may retain expired rows on disk until a later mutation, without making those values readable or counting them toward live capacity.

    To retain records without count-based eviction, use the async opener with `retention: "retained"` instead of `maxEntries`:

    ```typescript
    const history = api.runtime.state.openKeyedStoreV2<MyRecord>({
      namespace: "conversation-history",
      retention: "retained",
    });
    await history.register("room-a:0000000042", { value: "hello" });
    ```

    `OpenKeyedStoreOptions` remains the bounded option type. `OpenRetainedKeyedStoreOptions` describes retained settings, and `OpenAsyncKeyedStoreOptions` is the async opener's union. Synchronous openers accept bounded settings only.

    Retained stores use the existing shared-state table under an internal `@retained.` namespace prefix, which cannot collide with a valid caller-supplied namespace. They do not consume bounded-store row quotas. They reject `maxEntries`, `overflowPolicy`, default TTL, and per-write TTL; records remain until explicitly deleted or cleared. The per-value JSON limit still applies, and the plugin owns disk growth and deletion policy. Caller-supplied namespaces keep their existing validation and length limits.

    `entriesInKeyRange({ keyStartInclusive, keyEndExclusive, limit, order })` reads a lexical key range, including the lower bound and excluding the upper bound. Set `exclusiveStart: true` to continue an ascending scan after the last key. An optional `valueFilter: { path: "$.field.name", equals: "value" }` selects rows with a matching JSON string before applying the row limit. Paths accept dot-separated object field names made of ASCII letters, digits, and underscores and starting with a letter or underscore. `limit` must be a positive safe integer. `order` is `"asc"` by default or `"desc"`. Encode sortable keys when native identifiers do not sort lexically.

    Async `entries()` returns `PLUGIN_STATE_LIMIT_EXCEEDED` when the live namespace exceeds the worker read budget. Use keyed reads or small key ranges for growing stores.

    `moveEntriesFrom({ namespace, entries: [{ sourceKey, targetKey }] })` promotes at most 10,000 rows from a bounded namespace owned by the same plugin into the receiving retained store. One transaction rereads and moves the source records without decoding or rewriting their payloads. Existing destination records win, missing source records are no-ops, and a retry after a completed move has no additional effect. Live source records with TTL reject the whole operation; expired records are not revived. The returned number counts settled source rows. This operation does not create another table or require a Doctor step.

    These two methods remain optional in the public store type for existing adapters. A plugin using retained storage must require the host capabilities it needs; do not silently fall back to an evicting store or retry failed reads through a different path. Retained runtime handles reject operations after their owning capability closes.

    <Warning>
    Retained storage does not add a database-version fence. Older OpenClaw binaries still apply older cache and plugin-quota rules and must not write to expanded retained state. Before downgrading, restore a compatible pre-update backup; matching schema versions alone do not establish safe retention behavior.
    </Warning>

    `lookupMany(keys)` is an optional keyed-store capability for at most 10,000 exact keys per call. Results have the same length and order as the input, including duplicates. Each position is a `Result<T | undefined, PluginStateStoreError>`: `{ ok: true, value }` on success, including `value: undefined` for missing or expired keys, or `{ ok: false, error }` for corrupt stored JSON. An empty request returns `[]`. Keys use the same trimming and 512-byte UTF-8 limit as `lookup`; invalid keys or an oversized request fail with `PLUGIN_STATE_INVALID_INPUT` and operation `lookup` before reading. Database acquisition and query errors fail the whole call. Corrupt-JSON errors retain the `lookup` error code and operation in their per-key result. Inspect each result only when the reader reaches that position, and throw `result.error` if it is not `ok`; this lets a reader stop at an earlier missing or invalid chunk without raising a later corruption error. Each call uses one expiry cutoff and one complete resident view or SQL selection in the same plugin and namespace, without creating a missing database. Separate calls, including metadata reads, do not share a snapshot; chunked formats must retain their generation, digest, and reader-lifetime checks.

    Current host factories provide `lookupMany`, but the public store types keep it optional for existing third-party adapters and declared older host versions. A plugin supporting those hosts must check the method and use its existing sequential `lookup` path when absent; never retry a failed bulk read through that path. Matrix, Microsoft Teams, and Voice Call retain this compatibility until their declared minimum host supplies the capability. Do not import a new helper export from an older host just to detect this method.

    `count()` returns the number of live stored rows in the runtime-bound plugin and namespace without decoding their JSON values. A cold namespace may load raw rows into the bounded owner. A row expires when its expiry timestamp is at or before the call's cutoff. Counting does not delete expired rows, create a missing database, or join the writable database lifecycle. Corrupt JSON still occupies a live row and is counted; `lookup` and `entries` retain their decoding errors. Database acquisition and query failures propagate with operation `count`. A count and a later write are separate operations; the write remains responsible for enforcing capacity.

    Current host factories provide `count`, but it remains optional in the public async and synchronous store types for supported older hosts and adapters. Callers supporting those stores can use `store.count ? await store.count() : (await store.entries()).length`; synchronous callers omit `await`. The fallback retains the older store's enumeration and decoding behavior. Only fall back when the method is absent, never after a failed count.

    Use `openKeyedStoreV2<T>(...)` and await its methods. `openSyncKeyedStore<T>(...)` preserves released synchronous return values and errors through 2026-12-31, the final compatibility day. Removal ships in the first January 2027 stable release without a Plugin SDK major version. See [Synchronous keyed store migration](/plugins/sdk-runtime/state-and-system#synchronous-keyed-store-migration) and the [complete migration mapping](/plugins/sdk-migration/sqlite-async#keyed-state).

    `openBlobStore<TMetadata>(...)` stores bounded binary payloads in the shared state database without base64 or file sidecars. It requires per-entry, per-namespace byte, and row limits; copies byte arrays at the API boundary; and lists metadata without loading every BLOB. `register(...)` is an explicit upsert, including for expired keys. `registerIfAbsent(...)` provides collision-safe creation: an expired key remains occupied until its owner claims it with `deleteExpiredKey(key)` or `deleteExpired()`, preserving metadata needed to remove related named artifacts after the database commit. Any row with a TTL is transient and excluded from backup/restore even before it expires; omit TTL for durable, restorable state. Host fuses cap each BLOB at 100 MiB, each plugin at 512 MiB of physically stored BLOBs, and each plugin at 50,000 physically stored rows, including expired rows awaiting owner cleanup. Use `registerIfAbsent(...)` with `overflowPolicy: "reject-new"` when external materializations must not be silently orphaned by replacement or eviction.

    Current host blob stores return `PluginBlobStoreWithReceipts<TMetadata>`. Its `registerIfAbsentWithReceipt(...)` method returns the committed `{ createdAt, expiresAt? }` timestamps, or `undefined` when the key is occupied. Use this receipt to publish artifact timestamps without reading back the payload. `PluginBlobStore<TMetadata>` remains unchanged for existing adapters, and `registerIfAbsent(...)` still returns a boolean.

    Blob mutations use the shared-state worker and keep quota checks and changes in one transaction. `lookup` and `entries` use the retained read-only worker path. Missing stores stay absent. Ordinary unselected reads observe independently committed data; an unrelated cached native cursor can retain an older view. An explicitly selected snapshot keeps its private source through completion. Await all methods before publishing dependent artifacts or removing their storage. Shared reader admission is bounded: process inventories sequentially or with bounded concurrency, and join every started operation before reporting a batch failure or completing shutdown. Worker errors preserve `PluginBlobStoreError` classification, operation, path, and causal errors. Byte copying, metadata serialization, and complete result materialization still use caller memory; this is not a streaming BLOB API.

    `openChannelIngressQueue<TPayload>(...)` opens a persisted ingress queue scoped to the calling plugin, for buffering inbound events that need at-least-once processing across restarts. When stale-claim recovery uses `shouldRecover`, also provide `shouldRecoverCorrupt` if corrupt claimed payloads should be quarantined: its payload-independent claim identity lets the plugin preserve live owner and lane policy before the queue tombstones the row.

    On a host with metadata-aware claim refresh, `await queue.refreshClaim(claim, { metadata })` replaces the current claim’s metadata without changing its event payload or receive order. A successful write returns `true`; a stale claim returns `false` and writes nothing. A heartbeat that omits `metadata` leaves the checkpoint intact. Await writes before handing off or abandoning the claim. Completion clears the checkpoint with the payload.

    Do not use the presence of `refreshClaim` or a `true` result to detect metadata support. Older hosts can ignore `metadata` and report a successful heartbeat. Plugin-supplied queues can omit the method entirely. Only depend on checkpoint writes when your minimum host and queue implementation guarantee them. Older events without checkpoints still replay their original payload, but cannot recover context that was never saved.

    For a terminal failure, a queue with metadata cleanup support accepts `queue.fail(claim, { reason, omitMetadataKeys })` to remove selected top-level recovery fields in the same write. Set `omitMetadataKeysOnFailure` on the drain to supply the keys for every terminal claim failure. This requires a current claim, not just an event ID. Retry releases preserve the checkpoint. WhatsApp removes the saved group context and batch IDs on permanent failure while retaining the event and diagnostics. Older hosts do not guarantee this cleanup.

    For queued group turns, `GetReplyOptions.pendingGroupHistory.capture` receives a bounded, data-only snapshot of sender-tagged rows and omission information. The channel owns its checkpoint Promise and joins it before history consumption and turn adoption. A retained-row edit callback can return a Promise; the channel awaits it before settling the edit receipt so a required checkpoint failure keeps that receipt retryable. For editable rows, `pendingGroupHistory.parts` supplies original message IDs and text parts that share one row budget. Rebuild eligible inbound history from that snapshot with the current sender filter and history limit. Register it with the same sender map and edit handler as live rows. Set `pendingGroupHistory.truncated` if earlier rows were omitted. A zero limit renders no history. Ownership symbols and filter callbacks remain process-local.

    Sources with revocable per-event authority require `queue.enqueueAuthorized(id, payload, { assertCurrent, receivedAt?, laneKey?, metadata? })`. Its synchronous assertion is composed with the queue owner at transaction and final commit admission; the callback never crosses into stored JSON. The method is optional only for existing external queue implementations. A source requiring it must refuse when it is absent, not fall back to unguarded `enqueue`. Revoking one source does not retire the shared account queue.

    Host ingress queues provide `listUnsettled({ orderBy })`, returning `{ pending, claims }` from one snapshot in the shared-state broker, ordered with queue mutations. The shared drain uses this coherent view so a claim released during inspection cannot let a later event overtake its lane head. The method remains optional for existing external queue implementations until a separately announced compatibility window ends; only those implementations retain the separate `listPending`/`listClaims` path. A failed snapshot read never falls back to separate reads.

    Plugin-state leases were removed in 2026.8.1. Use plugin-scoped keyed stores (`openKeyedStoreV2`) for bounded durable state and their data-only commands for atomic database work.

    `openChannelIngressDrain(...)` opens the core channel-agnostic worker over that queue (or creates a queue when none is supplied). The drain owns stale-claim recovery, per-lane claim serialization, complete-at-adoption or complete-on-dispatch-return, retry/dead-letter disposition, optional pre-adoption supersede, and claim→adoption stall timeout. Wire claim ownership into reply generation with `turnAdoptionLifecycle` (via `bindIngressLifecycleToReplyOptions` from `plugin-sdk/channel-outbound`). Channel plugins keep accept-side enqueue, lane derivation, non-retryable classification, and any supersede authorization policy.

    Shared ingress monitors keep their drain alive during shutdown until completion,
    release, and failure writes that have already started settle. If a write fails
    while the drain still owns the claim, shutdown reports the error and retains
    that ownership.

    `openBlobStore`, `openKeyedStoreV2`, `openChannelIngressQueue`, and `openChannelIngressDrain` are available to every loaded plugin, including workspace plugins, `plugins.load.paths`, and linked installs. The retained `openKeyedStore` and `openSyncKeyedStore` compatibility openers have the same availability. The runtime binds each handle to the calling plugin instance and namespace. After a successor is published or that instance retires, old keyed and Blob handles and openers reject new operations, even while an admitted invocation of the old generation drains. Keyed and Blob operations check plugin lifetime when they start, including when queued work reaches the writer. Once admitted, replacement alone does not roll back the write; database authority and bound action or session checks still apply at commit. The existing writer ordering lets a successor's later write win, and committed writes keep their results. Namespace option consistency remains unchanged during replacement and staged activation. Existing quotas, retention and overflow policies, scope checks, and worker ownership still apply. This requires no provenance repair or data migration.

    `plugins inspect` and startup provenance warnings still report trust information. Trust remains required for hook agent turns and Gateway scope elevation; see [Plugin runtime trust refused](/tools/plugin#plugin-runtime-trust-refused) for those capabilities.

  </Accordion>
</AccordionGroup>

## Prepared keyed-state effect guards

`preparePluginStateRead(store, key)` from
`openclaw/plugin-sdk/plugin-state-runtime` prepares a current read for stores
created by the host. It returns `{ read, release }`; call `read()` immediately
before a tool, disclosure, or external send, and call `release()` in `finally`.
Preparation uses the state worker when the owner has no published row or absence.
The final read uses memory, follows committed replacements and deletions, and
honors expiry and runtime retirement.

Queued mutations deny reads of affected entries before commit. A write that can
evict other live entries denies the namespace; native and compound writes without
a captured scope retain database-wide denial. Independent keyed writes do not
deny unrelated binding reads. Known rollback preserves the
prior facts; compound binding cleanup publishes deletion or compensation before
releasing denial. An unknown outcome keeps effect guards denied for that database
identity until the host re-reads committed state through the state worker; a later
guarded call starts that confirmation, and a failed confirmation or a newer unknown
outcome keeps denial. Ordinary descriptive reads remain available.

Custom store adapters return `undefined` because the host cannot observe their
writers. Keep the adapter's authoritative reader for that case. A failed prepared
read is a denial, never permission to fall back to an older value. Preparation
and its receipt do not replace account, session-incarnation, or other independent
security checks.

For an ownership predicate that can survive metadata updates, use
`preparePluginStateGuard(store, key, assertValueCurrent)`. It returns
`{ assertCurrent, release }` without exposing row contents. The pure, synchronous
predicate must validate the complete domain ownership condition. Each assertion
checks the unexpired committed value and every overlapping pending effect.
Read-only observations and non-evicting CAS updates with no TTL change may preserve
the predicate. Replacements, deletions, unknown outcomes, and unclassified writes
remain denied. Release the guard when the effect owner's custody ends; retain all
independent session and account checks. Ordinary prepared reads keep their pending
write fences.

Retained synchronous effect guards can call `assertPluginStateReadAvailable(store)`
with the host-created async store before their native read. This checks the same
pending, unknown, and runtime state without depending on a cached row. Use it at
the effect boundary, not inside a writer's own admission callback.

## Synchronous keyed store migration

`api.runtime.state.openSyncKeyedStore` and `PluginStateSyncKeyedStore` are deprecated
as of September 11, 2026. The existing `createPluginStateSyncKeyedStore` factory is
the named `plugin-state-sync-keyed-store` compatibility adapter. Existing methods
remain supported during a stable deprecation period. Removal in a later stable
release requires a supported external-plugin migration.

Use `api.runtime.state.openKeyedStoreV2` with the same namespace and options, then
await its operations. The opener itself still returns a store synchronously.
Both interfaces use the same plugin-scoped data, so no data migration is needed.

Deferred runtime code without a bound plugin API can import
`createPluginStateKeyedStoreV2` from `openclaw/plugin-sdk/plugin-state-store-runtime`.
Pass the plugin ID, the same namespace options, and the owner's required
`{ assertCurrent }` capability, then await each operation.
Keep this import lazy because the factory loads the state database runtime.

```typescript
const store = api.runtime.state.openKeyedStoreV2<MyRecord>({
  namespace: "my-feature",
  maxEntries: 200,
});
await store.register("key-1", { value: "hello" });
const value = await store.lookup("key-1");
```

For writes on behalf of a current tool invocation or other revocable action,
bind the host-provided assertion together with the action's permission check:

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

The returned `PluginStateKeyedStore<T, 2>` is an immutable binding to the same
namespace, settings, and plugin lifetime. It exposes the data-only operations;
it has no `update`, `deleteIf`, or rebinding method. The assertion stays on the
host and is checked after reads and at both transaction and final commit
admission for writes, including bounded stores. Create a separate view for each
action; do not keep one caller's authority on a shared service. The legacy
`PluginStateKeyedStore<T>` keeps this capability optional for older hosts and
adapters through its optional `withCurrent` method. An action requiring that
capability must refuse when it is absent. The V2 opener binds the plugin lifetime
without requiring a separate action; its optional authority adds the action's
revocation checks. Worker completion includes committed fact installation.

`observe` and a comparison conflict return observations without committing the
requested mutation. Returning that data still requires current action authority.
Plugin replacement alone does not discard an admitted read or conflict result.

A refusal before the commit grant rolls back the mutation. Once commit is
authorized, later revocation does not turn the settled write into a refusal.
Recheck authority before the next external effect, and preserve the recorded
result; never retry a committed or unknown write to compensate for revocation.
Runtime adapters can use `hasSqliteWorkerOutcomeUnknown(error)` from
`openclaw/plugin-sdk/sqlite-runtime` to recognize unknown outcomes through
canonical error causes. For an unknown outcome, retire an uncertain cached view
instead of attempting a reconciliation read; rejection alone does not prove
that native work has stopped.

The async store's `update` updater and `deleteIf` predicate are deprecated
compatibility methods. They still run synchronously on the main thread inside
the transaction containing the authoritative read and mutation, and remain
supported through 2026-12-31, with removal in the first January 2027 stable
release. Actual legacy
calls emit one deprecation diagnostic per plugin and capability family per
Gateway process; importing the SDK does not warn. Synchronous methods still
commit and install their facts before returning.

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

Runtime-bound stores retain their plugin identity for diagnostics even when a
saved method is called outside the opening invocation.
Finish asynchronous planning before calling these methods; do not make their
callbacks async or replace atomic operations with separate lookups and writes.
Returning `undefined` from an updater leaves the entry unchanged. `update`,
`deleteIf`, `lookupMany`, and `count` remain optional in public store types, so preserve
capability checks for supported older hosts and third-party adapters.

Thread-binding adapters that preserve deprecated cache mutations can import
`warnPluginSdkDeprecation` from `openclaw/plugin-sdk/thread-bindings-session-runtime`.
Call it at the legacy operation with static `family`, `method`, and `replacement`
descriptions, plus the known `pluginId` and an accurate `compatibility` description.
It shares the host's warning budget; a cache mutation that defers persistence
must describe that timing rather than claim the write has already committed.

For new atomic mutations, use `observe` and `compareAndApply`, which are required
on V2 stores and optional only in the legacy structural store contract.
`observe(key)` prepares a mutation from the admitted resident view when available.
Its fallback uses canonical writable database admission and may create or open
state. It returns `{ value, comparison }`; use
`lookup` for a plain, noncreating read. No transaction remains open while the
caller prepares the next value.

`compareAndApply(key, comparison, intent, options?)` compares the current live row before
changing it in the same worker-owned transaction. The opaque comparison binds
the actual database, plugin, namespace, key, stored JSON bytes, creation time,
and expiry. It compares content and metadata; it is not an incarnation token or
permission to act. Another store or key rejects the comparison with
`PLUGIN_STATE_INVALID_INPUT`.

The optional `conditions` array contains up to 100 observations for other keys
in the same plugin's namespaces. The worker checks them in the destination's
transaction before applying the intent. A condition conflict returns the
destination's current observation; reread all dependent inputs before preparing
another attempt. This preserves a cross-key predicate without sending a closure
or holding a transaction open during asynchronous preparation.

The intent is explicit:

- `{ operation: "update", action: "set", value, ttlMs? }` writes a defined value
  and refreshes its creation time and TTL, even when the value is unchanged.
- `{ operation: "update", action: "keep" }` leaves the entry unchanged while
  retaining writable admission and the existing namespace expiry sweep.
- `{ operation: "delete", action: "delete" }` removes a matching live entry.
- `{ operation: "delete", action: "keep" }` retains writable admission without
  an expiry sweep or entry mutation.

The result is `{ status: "applied" }`, `{ status: "unchanged" }`, or
`{ status: "conflict", current }`. A conflict does not change plugin-state rows
and supplies a fresh observation. An entry that expires after observation
conflicts; missing and expired entries otherwise share logical-absence semantics.
Existing quotas, eviction order, validation, and store errors still apply.

On an explicit conflict, a plugin may recompute a named pure decision from
`current.value` and try again. Prepare clocks, randomness, and external effects
outside that decision. Never retry transport failures, unknown outcomes, or
arbitrary callbacks. When accepting a legacy store, check both optional methods
before using this capability; there is no safe fallback consisting of a separate
lookup and unconditional write.

To delete the same exact keys from one or two namespaces, use
`await store.deleteKeys(keys, { alsoFrom: peer })`. Omit the options to delete
from one store. Both stores must belong to the same plugin and physical state
database. The host checks both grants at commit and deletes matching rows,
including expired rows, in one transaction. Missing keys have no effect.
A call accepts up to 50,000 keys and applies the usual 512-byte key limit.
Check for `deleteKeys` when accepting older hosts or third-party store adapters.

For a complete operation spanning keys or namespaces, use the optional
`store.createOperation` capability. Its named plugin module runs inside the
existing shared-state worker, with all reads and writes in one synchronous
transaction. The factory captures the admitted plugin generation, physical state
source, namespace handles, and live action authority before any await.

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

The worker export accepts the typed command and a
`PluginStateOperationTransaction`. Its synchronous `lookup`, `lookupMany`,
`entries`, `set`, and `delete` methods address the captured stores by index.
Repeated reads share the transaction's row view; `lookupMany` selects uncached
keys together. Writes update that view and preserve existing JSON limits,
namespace quotas, eviction, and TTL rules. For a bounded store, pass
`{ evictSameKeysFrom: companionIndex }` to `set` to delete matching keys from a
second writable store whenever this write evicts rows for capacity. Both writes
commit together. Expiry and explicit deletes have their own lifecycles.
The host rejects writes outside
`writeStores`, retained transaction methods used after return, and Promise or
thenable handler results. A failure rolls back the whole operation.

Put operation entrypoints at the plugin package root as `*-operation-api.ts`
(or compiled JavaScript). They are captured with the admitted plugin generation
and included by the existing bundled and standalone plugin build owners. The
worker loads that captured module before entering the transaction. The captured
plugin owner resolves the top-level filename within its selected source or build
family, including `.js` references to TypeScript source. Paths and URLs are refused.
It does not rediscover a current plugin by id, serialize a closure, or open another
database owner. Plugins do not need a process-runtime import or their own knowledge
of source, bundled-build, and standalone-package directory layouts.

For bundled plugins, capture follows all operation entrypoints in the selected
source or build family and their actual imports. Packages compiled into those
files do not also need an installed runtime copy merely because the source
manifest declares them. External imports still need their runtime dependencies.
The entries share one captured generation, including their common dependencies,
and recovery retains those bytes until the last owning instance releases them.
Compiled entries can also capture shared chunks from their owning host package.
This also applies when Doctor loads the plugin during an update.

An empty `writeStores` array selects a noncreating read. Supply `missingValue`
when an absent physical database has a defined result, including explicit
`undefined`; the host returns that value without creating the database or
executing the handler. An absent source without `missingValue` refuses the call.

Read-only operations capture all resident namespace views together and carry their
raw rows to the worker handler. They require no SQL read transaction. If any view
is unavailable or the combined payload exceeds the worker message limit, the whole
operation uses one SQL snapshot instead. It never mixes resident and SQL views.
This applies to SQLite and PostgreSQL; both have one active Gateway writer.

Read-only operations may supply `ifEmpty: { store, value }` when an empty namespace
determines the result. Once the operation handler is prepared, a resident empty
view returns `value` without a worker request. Otherwise the worker checks emptiness
in the same snapshot used by the handler. The shortcut preserves namespace scope,
expiry, `watchStores`, and receipt invalidation. A write after an empty read is
observed by the next operation; callers must permit that ordinary read boundary.
This option cannot be combined with nonempty `writeStores`.

The Gateway owns online database mutation. Operation receipts use its in-process
write publications, pending-mutation invalidation, expiry, and lifecycle state.
They do not poll SQLite for foreign commits or reread rows on the main thread.
Call `receipt.assertCurrent()` immediately before a later external effect.
`watchStores` selects the namespaces on which that effect depends; unrelated
writes to other namespaces do not invalidate it. A queued mutation invalidates
older receipts before native commit. Unknown outcomes never authorize replay.
Accepted writes still settle when their caller closes; a returned historical
result does not grant permission for a new effect.

When composing a continuation with more store handles, pass its original
`sourceReceipt` in the factory's authority options. The host verifies that all
participants belong to that captured source before awaiting; a new environment
selection cannot redirect a recovery operation.

`createOperation` remains optional in version 1 and version 2 store types so
released hosts and third-party adapters remain source-compatible. Select a named
compatibility path only when the capability is absent, before awaiting. A worker,
authority, or module-loading failure never selects a synchronous fallback.
No schema, retention, durability, or minimum-host version change is required.

`registerIfAbsent` and the optional `deleteIfEqual(key, expected)` operation use
the shared-state worker. `deleteIfEqual` accepts a string, finite number,
boolean, or `null`, and compares it with the decoded live value in the same
transaction as deletion. Missing or expired entries return `false`; malformed
stored JSON remains a typed store error. These operations share existing data,
limits, and expiry rules with the legacy synchronous store.

`register`, `lookup`, `lookupMany`, `consume`, `delete`, `entries`, `count`, and `clear`
also use the selected state engine in the same worker. Reads preserve missing-store behavior
without creating a database. `lookupMany` returns one result per input key,
including duplicates and per-key corrupt-value errors. `consume` reads and
deletes atomically; a decode failure rolls back the deletion. Store creation,
input validation, and JSON serialization remain on the calling thread.

Callback-based `update` and `deleteIf` retain the native synchronous transaction;
do not replace either with a separate lookup and write. Worker errors retain `PluginStateStoreError` codes, operation, and path. OpenClaw
state errors use their existing codec; other native causes retain bounded causal
messages, error codes, and numeric `errno` values. Structured file logs include
the process ID, thread ID, and OpenClaw version that constructed the plugin-state
error in `owner`, plus nested cause details. Failures before command dispatch
are wrapped on the caller thread. Native cause codes appear as `errorCode` in these
records; the in-memory error keeps its original `code`. Existing log redaction
still applies. Arbitrary custom properties and original stacks do not cross the
worker boundary. `PLUGIN_STATE_OPEN_FAILED` can describe a rejected admission
before SQLite opens; inspect the cause and owner before diagnosing a file error.

Discord and Slack use scalar conditional deletion when relinquishing a presence
cooldown. On older hosts without that optional capability, they leave it to expire
instead of risking deletion of a newer reservation.

FaceTime persists pending dial snapshots in invocation order and uses worker
comparisons to clear only the matching dial. Helper dispatch waits for durable
intent, and shutdown joins accepted persistence. Its supported 2026.9.4 hosts
without comparisons retain atomic `deleteIf` cleanup; a failed worker operation
never selects that compatibility path. The namespace, stored records, and
retention remain unchanged, so this cutover requires no data migration.

Both legacy and versioned runtime openers are available to every loaded plugin.
Actual legacy operations warn as described above; opening a store does not warn.
Only the operations identified above execute on the worker. Callback execution,
stored data, and retention are unchanged during this migration.

## Per-agent SQLite writes

Bundled and official plugins that already use the private `sqlite-runtime`
facade use `openOpenClawAgentSqliteWorkerStoreV2` with required live authority.
Send serializable domain commands to its paired backend, explicitly await
`prepare()` when creation is required, and close the store after accepted work
settles. `executeExisting` preserves absence. See the
[native SQLite migration](/plugins/sdk-migration/how-to-migrate#replace-native-sqlite-runtime-writes).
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
before commit. See the [complete session migration table](/plugins/sdk-migration/how-to-migrate#await-session-transcript-persistence).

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
[Database schemas](/reference/database-schemas).
