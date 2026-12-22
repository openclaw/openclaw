---
summary: "Ordered steps for moving a plugin off the removed SDK compatibility layer"
read_when:
  - You are migrating a plugin to the modern plugin SDK right now
  - You need the ordered steps for config, middleware, approval, and import changes
title: "How to migrate a plugin"
sidebarTitle: "How to migrate"
---

Each section maps a deprecated API to its replacement. Part of the [Plugin SDK migration](/plugins/sdk-migration) guide. The [SQLite async migration](/plugins/sdk-migration/sqlite-async) page has the complete synchronous-to-async member list.

**Removal dates.** Deprecated synchronous SQLite APIs on this page are supported through **2026-12-31** and removed in the **first January 2027 stable release**, without a Plugin SDK major. Items marked **Later** are removed in an announced later stable release, after explicit breaking-release approval. See the [removal timeline](/plugins/sdk-migration/removal-timeline).

Rules for every section, unless it says otherwise:

- `+ Async` means: append `Async` to the method name, keep the arguments, and await the result before you publish it, start dependent work, or release the caller's authority.
- Never fall back to the synchronous API after an async failure. Never retry an uncertain write.
- Deprecated methods keep their released signatures and results until removal. They warn once per plugin and capability family per process (code `DEP_SESSION_PERSISTENCE` for session persistence). Importing a module does not warn.
- Support older hosts only through a documented capability check before work starts.
- Only the Doctor ingress and agent roster sections change stored state.

## Await durable session persistence

Use the async `SessionManager` methods in [Await session transcript persistence](#await-session-transcript-persistence).

| Deprecated                                                                                    | Replacement                                                                                |
| --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `readCodexSessionContext`                                                                     | Reader from `createCodexSessionContextReader`                                              |
| `validateCodexSessionTranscriptReadAdmission`, `validateCodexSessionTranscriptContextVersion` | Validation through the owner passed to `createCodexSessionContextReader`                   |
| Opaque `AgentHarnessSessionDeletionMutation.commit` callbacks                                 | [Native session deletion participants](#replace-unbound-native-session-deletion-callbacks) |

Actor-bound and incognito targets reject the synchronous Codex helpers.

## Await GitHub publication operations

Use `githubPublicationService` from the Gateway context (`GatewayRequestHandlerOptions` in `core` or `gateway-runtime`, or the current `plugin-runtime` request scope).

| Deprecated method                                                                                                   | Replacement                                      | Until removal                                |
| ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ | -------------------------------------------- |
| `requestForSession`, `requestForClaim`, `requestPersonalForSession`, `confirmPersonal`                              | Append `V2`                                      | Fail at invocation with the replacement name |
| `deferClaimPreparation`, `deferOrphanedRequests`, `listUnreportedResults`, `markReported`, `read`, `personalStatus` | + `Async`                                        | Fail at invocation with the replacement name |
| `githubOAuthService.cancelAuthorization(requestId)`, `retireProfile(profileId)`                                     | `cancelAuthorizationAsync`, `retireProfileAsync` | Keep synchronous results and warn            |
| `githubOAuthService.personal.cancelAuthorization(action, requestId)`, `disconnect(action)`                          | `cancelAuthorizationAsync`, `disconnectAsync`    | Keep synchronous results and warn            |

V2 request methods require `GitHubPublicationRequesterV2`, and personal methods require `PersonalGitHubSessionActionV2`. Prepare them from the admitted handler options and forward the original object. Do not build one from request parameters, a saved snapshot, or JSON.

```ts
import {
  prepareGitHubPublicationRequesterV2,
  type GatewayRequestHandlerOptions,
} from "openclaw/plugin-sdk/gateway-runtime";

type Publications = NonNullable<
  GatewayRequestHandlerOptions["context"]["githubPublicationService"]
>;
type PublicationInput = Omit<
  Parameters<Publications["requestForSessionV2"]>[0],
  "requester" | "sessionKey"
> & { sessionKey: string };

async function publish(options: GatewayRequestHandlerOptions, input: PublicationInput) {
  const service = options.context.githubPublicationService;
  if (!service) throw new Error("GitHub publication is unavailable.");
  const prepared = await prepareGitHubPublicationRequesterV2(options, {
    agentId: input.agentId,
    sessionKey: input.sessionKey,
  });
  try {
    return await service.requestForSessionV2({ ...input, requester: prepared.requester });
  } finally {
    prepared.release();
  }
}
```

For personal publication, call `await preparePersonalGitHubSessionActionV2(options, { sessionKey, agentId })` from the same subpath, pass its `action` to the personal method, and release it in the same way. A claimed profile ID does not grant access.

## Replace native SQLite runtime writes

Replace `sqlite-runtime` raw open/borrow helpers, native queries, and transaction callbacks (including `withOpenClawAgentDatabaseAsync`, `withOpenClawAgentDatabaseRuntime`, `withOpenClawAgentDatabaseWrite`, and `runOpenClawAgentWriteAdmission`) with data-only commands:

```ts
// Before
await withOpenClawAgentDatabaseWrite(options, ({ db }) => updateRows(db, input));

// After: the paired worker backend owns updateRows and its transaction.
const store = await openOpenClawAgentSqliteWorkerStoreV2(
  options,
  { version: 2, assertCurrent: owner.assertCurrent },
  { moduleUrl: workerUrl, input: backendOptions },
);
try {
  await store.prepare();
  await store.execute({ type: "updateRows", input }, owner.assertCurrent);
} finally {
  await store.close();
}
```

| Method                                                              | Use                                                            |
| ------------------------------------------------------------------- | -------------------------------------------------------------- |
| `execute`                                                           | One transaction for backend binding and the command            |
| `executeExisting`                                                   | Same, but never creates a missing database                     |
| `store.run((scope) => scope.execute(command), owner.assertCurrent)` | Separate admissions when binding commits schema initialization |

Put native SQL in the paired worker backend, using `sqlite-worker-runtime`. There is no async raw-SQL callback replacement. Open external databases with `readOnly: true`. Doctor, import, and reset writes require the Gateway to be stopped. See the [raw SQLite mapping](/plugins/sdk-migration/sqlite-async#debug-proxy-capture-and-raw-sqlite).

## Use worker-owned approval requests

Use host-bound `api.runtime.gateway.request` for approval requests, reads, history, grants, resolution, and waiting. The deprecated approval commit guards (removal: Later) still run synchronously before the worker commits. A throw rolls back the write. They cannot query uncommitted worker rows.

## Await plugin state and conversation bindings

| Deprecated                                             | Replacement                                                                                                                                                                                              |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Synchronous keyed stores                               | `api.runtime.state.openKeyedStoreV2<T>(options, assertCurrent?)`, or `createPluginStateKeyedStoreV2(pluginId, options, authority)` from `openclaw/plugin-sdk/plugin-state-store-runtime` (import lazily) |
| Opaque `update`/`deleteIf` callbacks                   | `observe` + `compareAndApply`                                                                                                                                                                            |
| Synchronous account-scoped binding managers            | `createAccountScopedConversationBindingManagerV2` from `openclaw/plugin-sdk/thread-bindings-runtime`                                                                                                     |
| Synchronous adapter registrations                      | `registerSessionBindingAdapterV2`; service methods `listBySessionAsync`, `resolveByConversationAsync`, `touchAsync`                                                                                      |
| `resolveConversationRouteOwner`                        | `prepareConversationRouteOwnersAsync` (removal: Later)                                                                                                                                                   |
| `prepareConversationRouteOwners` (unreleased, removed) | `prepareConversationRouteOwnersAsync`                                                                                                                                                                    |

The opener returns synchronously; await every operation. `consume` and `registerIfAbsent` stay atomic.

```typescript
// Legacy
await legacyStore.update("counter", (value) => (value ?? 0) + 1);

// Worker-owned: prepare outside the transaction and handle a conflict.
const observed = await store.observe("counter");
const result = await store.compareAndApply("counter", observed.comparison, {
  operation: "update",
  action: "set",
  value: (observed.value ?? 0) + 1,
});
if (result.status === "conflict") {
  // Recompute from current observations or report the conflict.
}
```

The optional fourth `compareAndApply` argument adds conditions on other keys of the same plugin. On conflict, prepare every dependent input again; `current` describes only the destination.

For route ownership, await the `inspectBindings(refs)` callback during preparation, then return one synchronous resolver per input and call the returned reader inside it. Do not keep the callback after you return.

When state-backed reads feed a channel, move its config and security adapters to the [async channel hooks](/plugins/sdk-channel-plugins). Keep the synchronous signatures for older hosts.

## Migrate inspection, authorization, and approval factories

| SDK subpath                               | + `Async`                                                                            |
| ----------------------------------------- | ------------------------------------------------------------------------------------ |
| `conversation-binding-inspection-runtime` | `inspectConversationBinding`                                                         |
| `command-auth-native`                     | `resolveCommandAuthorization`, `resolveStoredModelOverride`, `resolveCommandArgMenu` |
| `approval-delivery-runtime`               | `createApproverRestrictedNativeApprovalCapability`                                   |
| `approval-handler-runtime`                | `createChannelApprovalNativeRuntimeAdapter`                                          |
| `approval-handler-adapter-runtime`        | `createLazyChannelApprovalNativeRuntimeAdapter`                                      |

For `loadExecApprovals` in `exec-approvals-runtime`, use `loadExecApprovalsReadOnlyAsync`. Approval factories still return adapters synchronously; the host awaits their eligibility callbacks.

When another awaited check separates a binding read from execution, use `prepareConversationBindingInspections(refs)` from `openclaw/plugin-sdk/conversation-binding-inspection-runtime`: await it, call `inspect()` synchronously right before the effect, and call `dispose()` in `finally`.

## Await session-backed approval routing

Append `Async` to each deprecated name to get its replacement:

| SDK subpath                 | Deprecated APIs                                                                                                                                                                                                                                                                                                                                                       |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `approval-native-runtime`   | `createNativeApprovalChannelRouteGates`, `createChannelNativeOriginTargetResolver`, `resolveExecApprovalSessionTarget`, `resolveApprovalRequestSessionTarget`, `resolveApprovalRequestOriginTarget`, `resolveApprovalRequestAccountId`, `resolveApprovalRequestChannelAccountId`, `doesApprovalRequestMatchChannelAccount`, `doesApprovalRequestSelectChannelAccount` |
| `approval-client-runtime`   | `createChannelExecApprovalProfile`                                                                                                                                                                                                                                                                                                                                    |
| `approval-delivery-runtime` | `createApproverRestrictedNativeApprovalCapabilityFromForwardingRoutes`                                                                                                                                                                                                                                                                                                |

The `approval-runtime` facade also exposes the replacements. Factories return adapters synchronously; await their routing and eligibility methods.

For several routing decisions, call `resolveApprovalRequestSessionDeliveryAsync` once and pass its `sessionDelivery` (type `ApprovalRequestSessionDelivery`; `null` means no delivery facts) to the async helpers. Use `createChannelApproverDmTargetResolverAsync` and `createNativeApprovalForwardingFallbackSuppressorAsync` when callbacks need async routing. Delivery facts select a route; they do not authorize an approval.

## Await Gateway approval publication

Replace `publishRequested(kind, request)` with `await context.approvalEvents.publishRequestedAsync(kind, request)`. If an older host supplies only `publishRequested`, select it before dispatch. The old method throws a migration error before sending if any subscriber needs async eligibility.

## Workspace mutation guards

In `api.runtime.agent.ensureAgentWorkspace({ dir, guard: { assertHost } })`, use `guard.assertHost` instead of the `beforePersistentApply: () => void` option. Prepare database-derived inputs first. `assertHost` must check caller authority synchronously without SQLite access. It is rechecked at commit; the legacy callback runs only once, before each worker mutation dispatch.

## Await Mention Inbox operations

| Deprecated `context.mentionInbox` method        | Replacement                                                 | Until removal (Later)                                                                                        |
| ----------------------------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `validateRecipients(client, input, profileIds)` | + `Async`; check `result.ok` before you use the profile IDs | Still validates synchronously                                                                                |
| `list(client)`                                  | `listAsync(client, publish)`                                | Returns `UNAVAILABLE`                                                                                        |
| `dismiss(client, ids)`                          | `dismissAsync(client, ids, publish)`                        | Returns `UNAVAILABLE`                                                                                        |
| `recordCommittedInput(input)`                   | + `Async`                                                   | Defers inside a managed Inbox transaction; otherwise queues the write, which an abrupt process exit can lose |
| `invalidate(sessionKey)`                        | + `Async`                                                   | Throws a migration error                                                                                     |

`listAsync` and `dismissAsync` call `publish` synchronously with the authorized result. Send the Gateway response inside that callback without awaiting more work:

```ts
await mentionInbox.listAsync(client, (result) => {
  respond(result.ok, result.ok ? result.value : undefined, result.ok ? undefined : result.error);
});
```

Await the returned promise before releasing request resources. Call `recordCommittedInputAsync` outside any synchronous SQLite transaction, after the source message commits.

## Await personal model-account operations

On `modelAccountConnectService` in the Gateway context, use + `Async` for `listLinks`, `link`, `unlink`, `list`, `select`, `status`, and `cancel`. Pass the current owner and a live `assertCurrent`. Results never include credentials.

## Await skill-command discovery

| Deprecated                      | Replacement (`openclaw/plugin-sdk/skill-commands-runtime`)      |
| ------------------------------- | --------------------------------------------------------------- |
| `listSkillCommandsForAgents`    | `prepareSkillCommandsForAgents` (also in `command-auth-native`) |
| `listSkillCommandsForWorkspace` | `prepareSkillCommandsForWorkspace`                              |

Await preparation before you register commands or publish a menu. For a shared native menu, pass a `Set<string>` as `collectReservedNames` to `prepareSkillCommandsForAgents`, then pass that set as `reservedSecondaryNames` to `mergeNativeCommandSpecs`. This stops a plugin from taking a shortcut that belongs to other agents' skills.

## Await placement preparation

Removal: Later. Use + `Async` for these methods:

| Owner                           | Methods                                                                                                                                                            | Until removal                                                |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------ |
| `workerSessionPlacementService` | `get`, `getMany`                                                                                                                                                   | Return only committed in-process entries; cold entries throw |
| `workerSessionPlacementService` | `list`, `listForReconcile`, `listPendingWorkspaceResults`, `getWorkspaceResultReconcilingSessionIds`, `retireSessionPlacement`, `clearLocalTurnClaimsAfterRestart` | Throw                                                        |
| `placementStandingGrants`       | `resolveBinding`, `retain`, `validate`                                                                                                                             | Throw                                                        |

`workerPlacementDispatchService.getAdmittedDeviceSessionCounts` has the awaited companion `getAdmittedDeviceSessionCountsAsync`. Placement activation callbacks receive the committed placement; use it instead of reading again. `placementStandingGrants.resolveAsync` combines binding and parent validation. Await `consumeAsync` before transport handoff, then call `consume` synchronously at the effect. The async grant methods are optional on the interface for custom implementations.

## Await reply tool authority

`replyOperation` on harness attempt parameters (`openclaw/plugin-sdk/agent-harness-runtime`):

| Deprecated                        | Replacement                            | Resolves to           |
| --------------------------------- | -------------------------------------- | --------------------- |
| `bindToolAuthoritySnapshot`       | `bindToolAuthoritySnapshotAsync`       | `void`                |
| `projectToolAuthorityFingerprint` | `projectToolAuthorityFingerprintAsync` | `string \| undefined` |
| `bindToolAuthorityRoute`          | `bindToolAuthorityRouteAsync`          | `string`              |

Optional companions for implementers:

| Interface                                 | Async companion                                                                              | Notes                                                                                                                                                                                          |
| ----------------------------------------- | -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tool-authority snapshot provider          | `fingerprintAsync`, `projectAsync`                                                           | Legacy two-method snapshot objects remain accepted                                                                                                                                             |
| V2 injection backend                      | `queueMessageAsync`                                                                          | Takes `{ prepareCurrent(): Promise<void>; assertCurrent(): void; compatAssertCurrent(): void }` in place of the assertion argument. Forward it unchanged when delegating to built-in steering. |
| `NativeSessionBindingAuthority`           | `withPreparedCurrent(consume, preparations)`                                                 | `withCurrent` is unchanged. Optional per-item `onRefused(error)` may return `"discarded"`.                                                                                                     |
| Pending-question sink                     | `claimPendingUserInputAnswerAsync`, `cancelPendingUserInputAsync`                            | Pass the preparation as `authority.toolAuthorityPreparation`                                                                                                                                   |
| Custom question dispatcher (`version: 2`) | Await `assertCurrentAsync` after transport preparation, then call `assertCurrent` before I/O | Older dispatchers that only call `assertCurrent` still work                                                                                                                                    |

Legacy V1 backends accept only run-owned input; input bound to a caller, operator, or source requires V2. Prepared synchronous projections and the final authority assertion stay supported. Never use an earlier hash as permission after an await. Record: `reply-tool-authority-sync-preparation`.

## Prepare harness tool surfaces

Replace `createAgentHarnessToolSurfaceRuntime` with `await createAgentHarnessToolSurfaceRuntimeAsync(params)` from `openclaw/plugin-sdk/agent-harness-tool-runtime`. The returned `compactTools` and `cleanup` stay synchronous.

## Prepare session catalog identities

For bundled integrations. External plugins that need raw events await `loadTranscriptEvents` from `openclaw/plugin-sdk/session-store-runtime`. These helpers are from `openclaw/plugin-sdk/session-transcript-runtime`:

| Deprecated                                 | Replacement                                                                               |
| ------------------------------------------ | ----------------------------------------------------------------------------------------- |
| `readSessionTranscriptCatalogTitle`        | `await readSessionTranscriptCatalogTitleAsync({ agentId, sessionKey, storePath, entry })` |
| `createSessionCatalogSourceActorProjector` | `await prepareSessionCatalogSourceActorProjector({ pluginId, sourceDomain, actors })`     |
| `createSessionCatalogGitHubLinker`         | `await prepareSessionCatalogGitHubLinker({ participants, owners })`                       |

- Prepare again for each page after transport work, then project and disclose without another await. A profile change during preparation rejects the page.
- With concurrent hosts, call each linker's `assertCurrent` before you publish a host or the aggregate result. Its `linkParticipant` and `resolveOwner` stay synchronous.
- Recheck the source's sharing policy before disclosure. `runtime.agent.session.listSessionEntries` accepts `sessionKeys` (exact keys), `includeParticipants: false` (skip participant hydration), and `captureSource(assertCurrent)` (rejects a replaced store at the same path).

## Replace unbound native session deletion callbacks

For harness `withSessionDeletion` and `withSessionContextReset`, pass factory participants from `openclaw/plugin-sdk/agent-harness-session-runtime` to `run`:

| Deprecated callback                                                   | Replacement                                                                                |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Direct callbacks that remove and restore a stored native binding      | The participant supplied by `createNativeSessionBindingLifecycleV2(...).withDeletion(...)` |
| Direct callbacks that only finalize cleanup after the session commits | `createNativeSessionCommitFinalizer({ commit, rollback })`                                 |

Use `wrapNativeSessionDeletionMutation` to add live-authority or settlement hooks to either participant. See [deletion companions](/plugins/sdk-migration/compatibility-policy#harness-deletion-companions) for commit and rollback behavior.

## Await session upstream links

| Deprecated                                                     | Replacement                                                               | Resolves to                                          |
| -------------------------------------------------------------- | ------------------------------------------------------------------------- | ---------------------------------------------------- |
| `upsertSessionUpstreamLink`                                    | `upsertSessionUpstreamLinkAsync`                                          | `boolean`                                            |
| `deleteSessionUpstreamLink`                                    | `deleteSessionUpstreamLinkAsync`                                          | `"deleted"`, `"absent"`, `"changed"`, or `undefined` |
| `initialization.link(input)` (`agent-harness-session-runtime`) | `await initialization.linkAsync(input)` before `initialization.bind(...)` | —                                                    |

Import from `openclaw/plugin-sdk/session-catalog`. When the write depends on live authority, pass a synchronous `assertCommitAllowed` that does not query the shared-state database. Await rollback cleanup before you release the initializer.

## Await session and transcript readers

From `openclaw/plugin-sdk/session-store-runtime` or the runtime session aliases, use + `Async` for `getSessionEntry`, `getConversationSession`, `listSessionEntries`, `readAmbientTranscriptWatermark`, and `resolveTranscriptSessionKeyBySessionId`. Replace `loadTranscriptEventsSync` with `loadTranscriptEvents`.

For historical transcripts, use the session-key resolver: a session ID lookup is not equivalent after session replacement. See [awaited transcript and TTS helpers](/plugins/sdk-migration/async-transcript-and-tts).

## Await debug proxy capture

From `openclaw/plugin-sdk/proxy-capture`:

| Deprecated                                                                             | Replacement                                                                                                                        |
| -------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `DebugProxyCaptureStore`, `getDebugProxyCaptureStore`, `acquireDebugProxyCaptureStore` | `await acquireDebugProxyCaptureStoreAsync`; `await lease.release()` in `finally`                                                   |
| `closeDebugProxyCaptureStore`                                                          | `await lease.release()`                                                                                                            |
| `DebugProxyCaptureReader`, `createDebugProxyCaptureReader`                             | `AsyncDebugProxyCaptureReader`, `createDebugProxyCaptureReaderAsync` (factory stays sync; await `getSessionEvents` and `readBlob`) |
| `initializeDebugProxyCapture`, `captureHttpExchange`, `captureWsEvent`                 | `initializeDebugProxyCaptureAsync`, `captureHttpExchangeAsync`, `captureWsEventAsync` (also on capture contexts)                   |
| `finalizeDebugProxyCapture`                                                            | `await finalizeDebugProxyCaptureAsync` at shutdown                                                                                 |

The async reader does not create an absent database.

## Await session metadata listings

Replace `listSessionEntries` with `listSessionEntriesAsync` (`session-store-runtime` or `api.runtime.agent.session`).

Pass an explicit `agentId`, and optionally `storePath` and `env`. The async listing is read-only, never creates a missing agent database, and omits detached snapshots such as saved skill prompts. It does not accept `readOnly`, snapshot hydration, or source-capture options. Use `getSessionEntryAsync` for a complete entry.

## Await transcript statistics

| Deprecated                             | Replacement                                                                                |
| -------------------------------------- | ------------------------------------------------------------------------------------------ |
| `readTranscriptStatsSync`              | `await readTranscriptStatsAsync(scope)` (`session-store-runtime`)                          |
| `readTranscriptStatsBatchReadOnlySync` | `await readTranscriptStatsBatchReadOnlyAsync(scopes)` (`memory-core-host-engine-sessions`) |
| `statSessionEntrySync`                 | `await statSessionEntry(path, options)` (`memory-core-host-engine-sessions`)               |

Batch results keep input order and duplicate IDs, return zero counts for missing transcripts, and return `null` for unavailable stores.

`buildSessionEntry` with an `onTranscriptMessage` observer can hold full message payloads. Memory engines that need only pages, the entry hash, or provenance should use `streamSessionEntry` or `streamSessionEntries` without that observer; they deliver about 1 MiB of rendered lines at a time.

## Prepare session entry changes

Replace `patchSessionEntry` and `updateSessionStoreEntry` with `prepareSessionEntryPatch` or `applySessionEntryPatch` from `openclaw/plugin-sdk/session-store-runtime`, or `api.runtime.agent.session.prepareSessionEntryPatch`. Replace `updateLastRoute.assertCommitAllowed` with `updateLastRouteWithAuthority`.

```ts
// Legacy
await patchSessionEntry({
  ...target,
  update: async (entry) => ({ displayName: await chooseTitle(entry) }),
  assertCommitAllowed: assertLegacyOwner,
});

// Prepare outside SQLite. Commit only if the entry is unchanged.
await prepareSessionEntryPatch({
  ...target,
  prepare: async (entry) => ({ displayName: await chooseTitle(entry) }),
  authority: { kind: "host", assertCurrent: assertLiveOwner },
});

// Already prepared data.
await applySessionEntryPatch({
  ...target,
  expected: { sessionId, lifecycleRevision },
  patch: { displayName: title },
  preserveActivity: true,
});
```

| Option                                       | Effect                                                                    |
| -------------------------------------------- | ------------------------------------------------------------------------- |
| `prepare` returns `null`                     | Suppresses the write                                                      |
| `expected`                                   | Checks session and lifecycle at commit; `expected: null` requires absence |
| `fallbackEntry`                              | Row to create when absent                                                 |
| `replaceEntry: true`                         | The patch is a complete replacement                                       |
| `authority: { kind: "host", assertCurrent }` | Live ownership check without database access                              |
| `authority: { kind: "source", source }`      | Pass an existing host source assertion unchanged                          |

A conflict rejects without replaying `prepare`. Writes drop the type-only `SessionEntry.pendingDeliveryNotice`; `pendingFinalDelivery` tracks pending replies. `upsertSessionEntry` and `updateAmbientTranscriptWatermark` are unchanged.

## Await locked transcript preparation

These helpers are for bundled integrations; the subpath is private-local. External plugins can post a notice through the host with [background session notices](/plugins/sdk-runtime#background-session-notices).

| Deprecated                                                                        | Replacement (`openclaw/plugin-sdk/session-transcript-runtime`) |
| --------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| `withSessionTranscriptWriteLock`                                                  | `withSessionTranscriptWrite`                                   |
| `prepareMessageAfterIdempotencyCheck`, `prepareMessageAfterIdempotencyCheckAsync` | `preparation.prepareMessage`                                   |
| `beforeFreshMessageCommit`                                                        | `preparation.source`                                           |
| `withCodexSessionTranscriptMirrorWriteLock` (`codex-session-transcript-runtime`)  | `withCodexSessionTranscriptMirrorWrite`                        |

Incognito and actor-bound targets reject the legacy form with an error that names the replacement.

```ts
// Legacy
await withSessionTranscriptWriteLock(target, async (transcript) => {
  await transcript.appendMessage({
    message,
    prepareMessageAfterIdempotencyCheck: redactMessageSync,
  });
});

// Replacement
await withSessionTranscriptWrite(target, async (transcript) => {
  const result = await transcript.appendMessage({
    message,
    idempotencyLookup: "scan",
    preparation: {
      prepareMessage: async (candidate) => redactMessage(candidate),
      source: sourceAuthority,
    },
  });
  if (result?.appended) {
    await transcript.publishUpdate({ messageId: result.messageId });
  }
});
```

- `prepareMessage` runs after duplicate detection. Returning `undefined` suppresses a fresh append. Replays skip preparation.
- If the transcript changes during preparation, the write is refused and not replayed. Keep visible side effects out of preparation; publish only from an acknowledged result.
- Each append commits on its own. A callback failure does not roll back earlier appends but discards queued notifications.
- `appendSessionTranscriptMessagesByIdentity` stays an atomic batch of prepared messages and does not accept `preparation`.
- Pass source capabilities through wrappers with `composeSessionTranscriptWriteAssertion`, not a database-reading lambda. Keep the source owner alive until the scope settles.

## Await session transcript persistence

Use the awaited `SessionManager` methods from `openclaw/plugin-sdk/agent-sessions`:

```typescript
import { SessionManager } from "openclaw/plugin-sdk/agent-sessions";

const manager = await SessionManager.openAsync(target);
const entryId = await manager.appendCustomEntryAsync("plugin-checkpoint", {
  stage: "ready",
});
await manager.appendLabelChangeAsync(entryId, "Ready");
```

Use + `Async` for these synchronous methods:

| Methods                                                                                                                                                                    | Async result                                                                                                                                             |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `appendMessage`, `appendCompaction`, `appendResetBoundary`, `appendCustomEntry`, `appendSessionInfo`, `appendCustomMessageEntry`, `appendLabelChange`, `branchWithSummary` | The new entry ID                                                                                                                                         |
| `SessionManager.appendMessageToTranscript` (static)                                                                                                                        | The persisted message entry ID                                                                                                                           |
| `appendMessageWithTranscriptAnchor`                                                                                                                                        | Append result with the entry ID and transcript anchor                                                                                                    |
| `appendLeafControl`                                                                                                                                                        | Leaf-control record                                                                                                                                      |
| `branch`, `setSessionTarget`, `reloadPersistedTranscript`                                                                                                                  | `void`                                                                                                                                                   |
| `removeTrailingEntries`                                                                                                                                                    | Number of removed entries                                                                                                                                |
| `persist`                                                                                                                                                                  | Raw persistence result. Does not add the entry to the loaded tree; prefer the append methods, or await `reloadPersistedTranscriptAsync()` before reading |
| `prepareTranscriptRewrite`                                                                                                                                                 | Prepared rewrite. Also await its `commit(rewrittenEntryIds)`                                                                                             |
| `open`, `openBounded`, `openDetachedBounded`, `openModelContext` (static)                                                                                                  | Hydrated manager                                                                                                                                         |
| `SessionPendingInputReceipt.complete(outcome)`, recorder `completeProcessing(outcome)`                                                                                     | Settled input                                                                                                                                            |

Replace `SessionManager.readSessionContext(target, read)` with `await SessionManager.readSessionContextAsync(target, read, { admission?, signal? })`, which reads full-fidelity messages. Instead of `resolveCurrentTurnEntryId()` with `includeOmittedCustomMessages`, walk the view from `await openAsync(target)`.

- **Records:** `session-manager-sync-persistence` (October 1, 2026) and `session-manager-sync-context-read` (October 4, 2026). Both warn with `DEP_SESSION_PERSISTENCE`. Incognito sessions reject the deprecated methods.
- **Unchanged:** synchronous getters on the prepared view, `inMemory()`, `fromEntries()`, and `resetLeaf()`. `appendModelChange`, `appendThinkingLevelChange`, and `createBranchedSession` already return promises. Use `resetLeafAsync()` to order a reset with queued writes.
- After `finishPendingInput(disposition)`, await `waitForPendingInputSettlement()` when available before you release session admission.
- **Codex history** (`openclaw/plugin-sdk/codex-session-transcript-runtime`): `captureCodexSessionContextReader(target, signal?)` returns a reader for incognito targets and `undefined` for durable targets. To project durable history in your own worker, await `readCodexSessionContextProjection(target, project, signal?)` and return `{ value, version }`.

See [session transcript hydration](/plugins/sdk-runtime/agent#session-transcript-hydration) for read limits and cancellation.

### Await extension session changes

| Deprecated                    | Replacement                                        | Result                              |
| ----------------------------- | -------------------------------------------------- | ----------------------------------- |
| `ExtensionAPI.appendEntry`    | `ExtensionAPI.appendEntryAsync(customType, data?)` | Persisted entry ID                  |
| `ExtensionAPI.setSessionName` | `ExtensionAPI.setSessionNameAsync(name)`           | `void`                              |
| `ExtensionAPI.setLabel`       | `ExtensionAPI.setLabelAsync(entryId, label)`       | `void`; `undefined` removes a label |
| `AgentSession.setSessionName` | `AgentSession.setSessionNameAsync(name)`           | `void`                              |

Record: `extension-session-sync-persistence`.

Custom extension hosts supply `ExtensionActionsV2` through `ExtensionRunner.bindCoreAsync(...)`; `ExtensionRuntimeV2` requires those actions. Without that binding, a new async API rejects with a `bindCoreAsync` migration error. The original `ExtensionActions`, `ExtensionRuntime`, `bindCore(...)`, and `createExtensionRuntime()` stay source-compatible.

### Await provider replay metadata

| Deprecated                                     | Replacement                                                                                                                              |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `ProviderPlugin.sanitizeReplayHistory`         | `sanitizeReplayHistoryAsync` with `ProviderSanitizeReplayHistoryContextV2`                                                               |
| `ProviderReplaySessionState.appendCustomEntry` | `ProviderReplaySessionStateV2.appendCustomEntryAsync(customType, data): Promise<string>`                                                 |
| `sanitizeGoogleGeminiReplayHistory`            | `sanitizeGoogleGeminiReplayHistoryAsync(ctx)` from `openclaw/plugin-sdk/provider-model-shared`, or `buildProviderReplayFamilyHooks(...)` |

Record: `provider-replay-sync-persistence`. The host prefers the async hook and does not retry it through the legacy one. The awaited Gemini helper propagates metadata write failures; the legacy adapter is best-effort.

## Await session observer and progress visibility

| Deprecated                                   | Replacement                                                                                  |
| -------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `context.sessionObserver.handleEvent(event)` | `await context.sessionObserver.handleEventAsync(event)`                                      |
| `getCompanionSnapshot(sessionKey, agentId?)` | `await getCompanionSnapshotAsync(sessionKey, agentId?)`                                      |
| `dispose()`                                  | `await disposeAsync()`                                                                       |
| Reply-dispatch booleans                      | `await event.shouldSendToolSummariesAsync()`, `await event.shouldSendFullToolDetailsAsync()` |
| `onVerboseProgressVisibility`                | `onVerboseProgressVisibilityAsync` (receives `() => Promise<boolean>`)                       |

The visibility methods are optional on the event type. On older hosts, report a missing capability instead of using a cached boolean. When both channel callbacks exist, the async one wins. Recheck cancellation after you await the getter.

## Managed node workspace acquisition

Replace `context.acquireManagedWorkspace(request)` with `await context.acquireManagedWorkspaceAsync(request)`, and release its lease in `finally`. If the host lacks the async method, report an unavailable capability instead of falling back.

## Migrate durable ingress files through Doctor

Keep legacy file readers in the plugin's `PluginDoctorStateMigration`. Declare source directories and the destination database in `collectBackupResources`. Detection is read-only; runtime consumers use shared SQLite ingress queues.

During repair, trusted channel plugins get `context.channelIngressQueues`. Require `assertCurrent` and `importLegacyEntries` before changing state. Helpers from `openclaw/plugin-sdk/runtime-doctor-migrations`:

| Helper                                                                                    | Use                                                                                                            |
| ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `resolveLegacyMigrationSourcePath`                                                        | Normalize interrupted claim filenames during discovery; deduplicate and pass `claimPaths` to the backup helper |
| `backupLegacyStateSource({ filePath, assertCurrent })`                                    | Before parsing: writes an exact-byte `.migrated` backup and returns the snapshot plus guarded cleanup          |
| `decodeUtf8Input(bytes, sourceLabel)`                                                     | Decode legacy text. On `Utf8InputError`, leave the source untouched, warn, and continue other migrations       |
| `importLegacyEntries({ accountId, entries })`                                             | Each item has `entry` and `sources` (`sourcePath`, `sha256`, `size`). Conflicting rows keep their source files |
| `backup.removeSource(() => { result.markSourcesRemoved([backup.snapshot.sourcePath]); })` | After a successful import or prior receipt. The callback must be synchronous                                   |

Report unresolved conflicts with `openclaw doctor --fix` guidance. After a confirmed commit, cleanup-only failures may return `warningDisposition: "recoverable"`. Do not implement import as runtime `enqueue` followed by `fail`.

## Agent roster config

Author rosters as `agents.entries`, keyed by agent ID, in roster order. Read `cfg.agents.entries`, or use `listAgentIds` and `resolveAgentConfig` from `openclaw/plugin-sdk/agent-runtime`. Select owners explicitly, such as `agents.defaults.systemAgent.agentId`. Run `openclaw doctor --fix` to migrate stored configs.

| Rejected                                                                                 | Use instead                                                            |
| ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `agents.list`                                                                            | `agents.entries`                                                       |
| Entry `id` field, boolean entry `default` marker                                         | Entry key; explicit owner settings                                     |
| Entry `agentRuntime`                                                                     | `models[ref].agentRuntime` (`resolveAgentConfig` no longer returns it) |
| Entry `compaction`                                                                       | `agents.defaults.compaction`                                           |
| `agents.defaults.imageGenerationModel`, `videoGenerationModel`, `musicGenerationModel`   | `mediaModels.image`, `mediaModels.video`, `mediaModels.music`          |
| `agents.defaults.envelopeTimezone`, `envelopeTimestamp`, `envelopeElapsed`, `timeFormat` | `userTimezone` with built-in envelope and time formatting              |
| `agents.defaults.promptOverlays`                                                         | `plugins.entries.openai.config.personality`                            |
| `agents.defaults.agentRuntime`                                                           | `models[ref].agentRuntime`                                             |

Current Doctor refuses a stored `agents.defaults.agentRuntime`; [upgrade through OpenClaw 2026.9.5](/install/updating#upgrading-very-old-versions) first.

Plugins built against SDK releases through 2026.9.x can still read the untyped, non-enumerable runtime `agents.list` projection from [#113146](https://github.com/openclaw/openclaw/pull/113146). It is not serialized or copied by `structuredClone`, adds no warnings, and is scheduled for removal after January 2, 2027. Config mutation drafts must use `agents.entries`.

## How to migrate

<Steps>
  <Step title="Migrate runtime config load/write helpers">
    `api.runtime.config.loadConfig()` and `api.runtime.config.writeConfigFile(...)` are removed from the plugin runtime. Prefer config passed into the call path. Long-lived handlers can use `api.runtime.config.current()`; long-lived agent tools read `ctx.getRuntimeConfig()` inside `execute`.

    ```typescript
    await api.runtime.config.mutateConfigFile({
      afterWrite: { mode: "auto" },
      mutate(draft) {
        draft.plugins ??= {};
      },
    });
    ```

    | `afterWrite`                            | Use                                                            |
    | --- | --- |
    | `{ mode: "auto" }`                      | Default reload planning                                        |
    | `{ mode: "restart", reason: "..." }`    | The change needs a clean Gateway restart                       |
    | `{ mode: "none", reason: "..." }`       | The caller owns the follow-up and suppresses the reload planner |

    Results include a typed `followUp` summary.

    `openclaw/plugin-sdk/config-runtime` is removed. Use the narrow subpath:

    | Need | Import |
    | --- | --- |
    | Config types such as `OpenClawConfig` | `openclaw/plugin-sdk/config-contracts` |
    | Plugin-entry config lookup | `api.pluginConfig` |
    | Config merging | Plugin-local logic at the config boundary |
    | Current runtime snapshot reads | `openclaw/plugin-sdk/runtime-config-snapshot` |
    | Config writes | `openclaw/plugin-sdk/config-mutation` |
    | Session store helpers | `openclaw/plugin-sdk/session-store-runtime` |
    | Markdown table config | `api.runtime.channel.text.resolveMarkdownTableMode` |
    | Channel group policy, mention requirements, and sender tool policy | `openclaw/plugin-sdk/channel-policy` |
    | Provider-default group-policy fallback helpers | `openclaw/plugin-sdk/runtime-group-policy` |
    | Secret input resolution | `openclaw/plugin-sdk/secret-input-runtime` |
    | Model/session overrides | `openclaw/plugin-sdk/model-session-runtime` |
    | `TtsMode`, `TtsPersonaConfig`, `TtsPersonaFallbackPolicy`, `SessionResetMode` | `openclaw/plugin-sdk/config-contracts` (unchanged) |

    `api.pluginConfig` is registration-scoped, not a live getter. To replace `resolveLivePluginConfigObject(...)`, read the current config from the runtime boundary. `markdown-table-runtime` is a private, JavaScript-only host export. Talk config, cron-store operations, context-visibility config resolution, and dangerous-name checks have no typed-public mapping: adapt plugin-owned behavior or request a focused public contract.

  </Step>

  <Step title="Migrate embedded tool-result extensions to middleware">
    Replace `api.registerEmbeddedExtensionFactory(...)` tool-result handlers with runtime-neutral middleware:

    ```typescript
    // Codex-native tool results are relayed for observation only; the Codex
    // PostToolUse hook cannot replace a native tool response.
    api.registerAgentToolResultMiddleware(async (event) => {
      return compactToolResult(event);
    }, {
      runtimes: ["openclaw", "codex"],
    });
    ```

    Declare every targeted runtime in the manifest:

    ```json
    {
      "contracts": {
        "agentToolResultMiddleware": ["openclaw", "codex"]
      }
    }
    ```

    Installed plugins can register middleware only when explicitly enabled and every runtime is declared. Undeclared registrations are rejected.

  </Step>

  <Step title="Migrate approval-native handlers to capability facts">
    | Legacy | Replacement |
    | --- | --- |
    | `approvalCapability.handler.loadRuntime(...)` | `approvalCapability.nativeRuntime` |
    | `ChannelPlugin.approvals` (removed) and approval hooks on `plugin.auth` | Delivery, native, render, and auth fields on `approvalCapability` |
    | Channel-owned runtime objects (clients, tokens, Bolt apps) | Register through `openclaw/plugin-sdk/channel-runtime-context` |

    `plugin.auth` stays for channel login/logout only. Do not send reroute notices from native approval handlers; core sends them. When passing `channelRuntime` into `createChannelManager(...)`, provide a real `createPluginRuntime().channel`; partial stubs are rejected. See [Channel Plugins](/plugins/sdk-channel-plugins).

  </Step>

  <Step title="Audit Windows wrapper fallback behavior">
    `openclaw/plugin-sdk/windows-spawn` rejects unresolved Windows `.cmd`/`.bat` wrappers unless you pass `allowShellFallback: true`:

    ```typescript
    const program = applyWindowsSpawnProgramPolicy({
      candidate,
      // Only for trusted callers that accept shell-mediated fallback.
      allowShellFallback: true,
    });
    ```

    Otherwise leave it unset and handle the thrown error.

  </Step>

  <Step title="Find deprecated imports">
    ```bash
    grep -r "plugin-sdk/compat" my-plugin/
    grep -r "plugin-sdk/infra-runtime" my-plugin/
    grep -r "plugin-sdk/config-runtime" my-plugin/
    grep -r "plugin-sdk/channel-lifecycle" my-plugin/
    grep -r "plugin-sdk/channel-message" my-plugin/
    grep -r "plugin-sdk/channel-reply-pipeline" my-plugin/
    grep -r "openclaw/extension-api" my-plugin/
    ```
  </Step>

  <Step title="Replace with focused imports">
    Check the exported name, not only the path. Some functions are renamed, and some helpers have no public replacement:

    ```typescript
    // Before
    import {
      createChannelReplyPipeline,
      createPluginRuntimeStore,
    } from "openclaw/plugin-sdk/compat";

    // After
    import {
      createChannelMessageReplyPipeline as createChannelReplyPipeline,
    } from "openclaw/plugin-sdk/channel-outbound";
    import { createPluginRuntimeStore } from "openclaw/plugin-sdk/runtime-store";
    ```

    See [Removed channel facade mappings](/plugins/sdk-migration/import-paths#retained-channel-facade-mappings) for the other functions and types.

    `openclaw/extension-api` helpers move to the injected runtime:

    | Old import | Modern equivalent |
    | --- | --- |
    | `runEmbeddedAgent` | `api.runtime.agent.runEmbeddedAgent` |
    | `resolveAgentDir` | `api.runtime.agent.resolveAgentDir` |
    | `resolveAgentWorkspaceDir` | `api.runtime.agent.resolveAgentWorkspaceDir` |
    | `resolveAgentIdentity` | `api.runtime.agent.resolveAgentIdentity` |
    | `resolveThinkingDefault` | `api.runtime.agent.resolveThinkingDefault` |
    | `resolveAgentTimeoutMs` | `api.runtime.agent.resolveAgentTimeoutMs` |
    | `ensureAgentWorkspace` | `api.runtime.agent.ensureAgentWorkspace` |
    | session store helpers | `api.runtime.agent.session.*` |

  </Step>

  <Step title="Replace broad infra-runtime imports">
    `openclaw/plugin-sdk/infra-runtime` is removed. Mappings are per symbol:

    | Need | Typed-public import or injected API |
    | --- | --- |
    | Immediate session event producers | `api.runtime.system.captureSessionEventTarget` and `enqueueSessionEvent` |
    | Passive system event producers | `api.runtime.system.enqueueSystemEvent` |
    | System event snapshot inspection and consumption | `openclaw/plugin-sdk/system-event-runtime` |
    | Periodic monitoring | Ordinary [automation jobs](/automation/cron-jobs) |
    | Channel activity telemetry | `api.runtime.channel.activity.record` and `.get` |
    | `createDedupeCache`, `resolveGlobalDedupeCache` | `openclaw/plugin-sdk/dedupe-runtime` |
    | Safe local-file/media paths, regular-file checks, and symlink-parent checks | `openclaw/plugin-sdk/security-runtime` (itself a deprecated broad barrel) |
    | `fetchWithSsrFGuard`, pinned-dispatcher helpers, `LookupFn`, `SsrFPolicy` | `openclaw/plugin-sdk/ssrf-runtime` |
    | Approval request/resolution types | `openclaw/plugin-sdk/approval-runtime` |
    | Approval reply payload and command helpers | `openclaw/plugin-sdk/approval-reply-runtime` |
    | `collectErrorGraphCandidates`, `extractErrorCode`, `formatErrorMessage`, `formatUncaughtError`, `readErrorName`, `toErrorObject` | `openclaw/plugin-sdk/error-runtime` |
    | `generateSecureToken`, `generateSecureUuid` | `openclaw/plugin-sdk/core` |
    | `parseFiniteNumber`, `parseStrictFiniteNumber`, `parseStrictInteger`, `parseStrictNonNegativeInteger`, `parseStrictPositiveInteger` | `openclaw/plugin-sdk/string-coerce-runtime` |
    | `consumeSystemEventEntries` | `consumeSelectedSystemEventEntries`; inspect with `peekSystemEventEntries` (`system-event-runtime`) |
    | `commandRequiresSecurityAuditSuppressionApproval` | Removed, no replacement. Suppression follows ordinary exec policy. |
    | `heartbeat-runtime` | Removed. See [executor removal mappings](/plugins/sdk-migration/removed-surfaces#heartbeat-executor-and-wake-helpers). |

    No typed-public mapping: `hasErrnoCode`, `isErrno`, `stringifyNonErrorCause`, `ErrorKind`, `detectErrorKind`, some timer/expiry/hex/fraction/integer helpers, pending-delivery drain, transport readiness, concurrency, and file locking. `delivery-queue-runtime`, `fetch-runtime`, `runtime-fetch`, and `file-lock` are JavaScript-only host exports. Adapt plugin-owned behavior or request a focused public contract.

    - `fetchWithSsrFGuard` takes an options object and returns `{ response, finalUrl, release, ... }`; call `release`. `ssrf-runtime` does not export `PinnedDispatcherPolicy`, `GuardedFetchOptions`, or `GuardedFetchResult`; `dedupe-runtime` does not export `DedupeCache` or `DedupeCacheOptions`.
    - System event snapshots carry an opaque `id` per queued occurrence. Preserve it through copies and serialization when consuming. It is not valid across restarts. ID-less callers fall back to structural matching.
    - File-lock nesting is owner-scoped: pass the same `reentrantOwner` only for nested acquisitions in one logical operation. Never use a process-wide constant.

  </Step>

  <Step title="Migrate channel route helpers">
    Use `openclaw/plugin-sdk/channel-route`. The old names remain as aliases:

    | Old helper | Modern helper |
    | --- | --- |
    | `channelRouteIdentityKey(...)` | `channelRouteDedupeKey(...)` |
    | `channelRouteKey(...)` | `channelRouteCompactKey(...)` |

    The helpers normalize `{ channel, to, accountId, threadId }`. Channel plugins use `messaging.targetResolver.resolveTarget(...)` for target-ID normalization and directory-miss fallback, `messaging.inferTargetChatType(...)` for an early peer kind, and `messaging.resolveOutboundSessionRoute(...)` for native session and thread identity.

  </Step>

  <Step title="Build and test">
    ```bash
    pnpm build
    pnpm test my-plugin/
    ```
  </Step>
</Steps>

## Read prepared runtime config

From `openclaw/plugin-sdk/runtime-config-snapshot`:

| Use                                                  | API                                                                           |
| ---------------------------------------------------- | ----------------------------------------------------------------------------- |
| Hot reads in runtime handlers                        | `readRuntimeConfig()`; throws a missing-preparation error before config loads |
| Cold preparation                                     | `await captureRuntimeConfigAsyncReader()()`                                   |
| Deprecated (also on `memory-core-host-runtime-core`) | `getRuntimeConfig(options?)`; synchronous cold load                           |

Prefer config supplied by the handler or tool context.

## Await strict transcript message preparation

For `appendSessionTranscriptMessageByIdentityStrict` and `appendSessionTranscriptMessageByIdentity`, use `preparation.prepareMessage` and `preparation.source` with the same [semantics](#await-locked-transcript-preparation) as `withSessionTranscriptWrite`. Strict appends still require an exact session ID. Incognito and actor-bound targets refuse the synchronous callbacks.

## Await auth-profile and provider-availability operations

Await the result before you publish model choices, register availability, or use a stored credential. Use + `Async` for:

| SDK subpath                  | Methods                                                                                                                                                                                                                                          |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `provider-auth`              | `ensureAuthProfileStore`, `ensureAuthProfileStoreForLocalUpdate`, `upsertAuthProfile`, `upsertApiKeyProfile` (also `provider-auth-api-key`), `isProviderApiKeyConfigured`, `isProviderAuthProfileConfigured`, `listUsableProviderAuthProfileIds` |
| `provider-auth-runtime`      | `resolveProviderAuthProfileMetadata`                                                                                                                                                                                                             |
| `agent-runtime`              | `loadAuthProfileStoreWithoutExternalProfiles`, `replaceRuntimeAuthProfileStoreSnapshots`, `findPersistedAuthProfileCredential`, `resolvePersistedAuthProfileOwnerAgentDir`                                                                       |
| `agent-harness-runtime`      | `resolveModelAuthMode`                                                                                                                                                                                                                           |
| `models-provider-runtime`    | `formatModelsAvailableHeader`                                                                                                                                                                                                                    |
| `image-generation-core`      | `resolveCapabilityModelCandidates`                                                                                                                                                                                                               |
| `provider-selection-runtime` | `resolveConfiguredCapabilityProvider`                                                                                                                                                                                                            |
| `realtime-voice`             | `resolveConfiguredRealtimeVoiceProvider`                                                                                                                                                                                                         |
| `tts-runtime`                | `getTtsProvider` (also `agent-runtime`), `isTtsProviderConfigured`, `resolveExplicitTtsOverrides`                                                                                                                                                |
| `agent-sessions`             | `AuthStorage.forAgent`, `reload`, `set`, `remove`, `logout`; `ModelRegistry.create`, `refresh`, `unregisterProvider`                                                                                                                             |
| Injected runtime             | `api.runtime.agent.resolveCliBackendDispatchEligibility`; `api.runtime.modelAuth.ensureAuthProfileStore`, `isProviderApiKeyConfigured`                                                                                                           |
| Provider hooks               | Capability `isConfigured(context)`; realtime voice `resolveConfig(context)`                                                                                                                                                                      |

These names differ:

| Deprecated                              | Replacement                                                                                                                                                        |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `saveAuthProfileStore`                  | `updateAuthProfileStoreWithLock` (`provider-auth`). The updater gets the current store; change only the intended profiles and return whether it changed.           |
| `loadAuthProfileStoreForSecretsRuntime` | `loadAuthProfileStoreForRuntimeAsync` with `readOnly: true` and `allowKeychainPrompt: false`. `loadAuthProfileStoreForSecretsRuntimeAsync` is not a public export. |
| `AuthStorage.create(path)`              | `AuthStorage.forAgentAsync` with the path's agent directory                                                                                                        |
| `resolveAuthStorePathForDisplay`        | None. Display provider and profile identifiers; see [auth display paths](/plugins/sdk-migration/compatibility-policy#auth-display-path-compatibility).             |

Legacy `isConfigured` and `resolveConfig` hooks stay supported. The async hook wins when both exist and is not retried through the legacy one.

- `loadAuthProfileStoreWithoutExternalProfilesAsync` reads persisted facts without runtime external-profile overlays.
- `resolveProviderAuthProfileMetadataAsync` returns optional `profileId` and OAuth `accountId`, or an empty object.
- `findPersistedAuthProfileCredentialAsync({ agentDir, profileId })` resolves to the credential or `undefined`. `resolvePersistedAuthProfileOwnerAgentDirAsync({ agentDir, profileId })` returns `undefined` for the shared/default owner. Their synchronous forms stay available for checks at the effect.
- `upsertApiKeyProfileAsync` resolves to the profile ID. A store returned for local update is a snapshot; write through the owner API.
- `AuthStorage.forAgentAsync(agentDir, config)`: `get`, `list`, and `has` read the prepared view; `getApiKey` refreshes it. Async instances reject synchronous mutation methods.
- `ModelRegistry.createAsync(authStorage, modelsJsonPath, options)`; for already captured plugin catalogs, `ModelRegistry.fromCapturedSources` with `options.pluginCatalogs` builds synchronously.
- `resolveConfiguredCapabilityProviderAsync` accepts awaited `resolveProviderConfig` and `isProviderConfigured` callbacks.
- Availability labels describe configured choices, not service health. The model request still validates credentials before its external effect.
