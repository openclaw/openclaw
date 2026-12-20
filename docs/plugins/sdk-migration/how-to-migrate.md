---
summary: "Ordered steps for moving a plugin off the removed SDK compatibility layer"
read_when:
  - You are migrating a plugin to the modern plugin SDK right now
  - You need the ordered steps for config, middleware, approval, and import changes
title: "How to migrate a plugin"
sidebarTitle: "How to migrate"
---

Each section maps a deprecated API to its replacement. Part of the [Plugin SDK migration](/plugins/sdk-migration) guide. For the full synchronous SQLite member list, see [SQLite async migration](/plugins/sdk-migration/sqlite-async); for dates, see the [removal timeline](/plugins/sdk-migration/removal-timeline).

**Removal column values:**

| Value    | Meaning                                                                                                                                          |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Jan 2027 | Supported through **2026-12-31**, the final compatibility day. Removed in the **first January 2027 stable release**, without a Plugin SDK major. |
| Later    | Deprecated. Removed in an announced later stable release.                                                                                        |

Rules that apply to every table on this page:

- Await each replacement before you read or publish its result, start dependent work, or release the caller's authority.
- Never fall back to the synchronous API after an async failure or an uncertain write. Never retry an uncertain write.
- Unless a section says otherwise, deprecated methods keep their released signatures and results until removal, and warn once per plugin and capability family per process (code `DEP_SESSION_PERSISTENCE` for session persistence). Importing a module does not warn.
- Older-host adapters can select a legacy contract only through a documented capability check before work starts.
- The async replacements change no schemas, stored data, retention, or update behavior. The Doctor ingress and agent roster sections are the exceptions: they migrate stored state through Doctor.

## Await durable session persistence

Use the async `SessionManager` methods for durable sessions, including `openAsync`, `openModelContextAsync`, `readSessionContextAsync`, and `appendMessageAsync`. See [Await session transcript persistence](#await-session-transcript-persistence) for the full table.

| Deprecated                                                                                    | Replacement                                                                                                             | Removal |
| --------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ------- |
| `readCodexSessionContext`                                                                     | Reader from `createCodexSessionContextReader`                                                                           | Later   |
| `validateCodexSessionTranscriptReadAdmission`, `validateCodexSessionTranscriptContextVersion` | Validation through the owner passed to `createCodexSessionContextReader`                                                | Later   |
| `withCodexSessionTranscriptMirrorWriteLock`                                                   | `withCodexSessionTranscriptMirrorWrite`                                                                                 | Later   |
| Opaque `AgentHarnessSessionDeletionMutation.commit` callbacks                                 | `createNativeSessionBindingLifecycleV2` (stored bindings) or `createNativeSessionCommitFinalizer` (post-commit effects) | Later   |

Actor-bound and incognito targets reject the synchronous Codex helpers.

## Await GitHub publication operations

Use `githubPublicationService` from the Gateway context (`GatewayRequestHandlerOptions` in `core` or `gateway-runtime`, or the current `plugin-runtime` request scope). There is no GitHub-specific SDK subpath.

| Deprecated method                                                    | Replacement                                                    |
| -------------------------------------------------------------------- | -------------------------------------------------------------- |
| `requestForSession`                                                  | `requestForSessionV2`                                          |
| `requestForClaim`                                                    | `requestForClaimV2`                                            |
| `requestPersonalForSession`                                          | `requestPersonalForSessionV2`                                  |
| `confirmPersonal`                                                    | `confirmPersonalV2`                                            |
| `deferClaimPreparation`                                              | `await deferClaimPreparationAsync`                             |
| `deferOrphanedRequests`                                              | `await deferOrphanedRequestsAsync`                             |
| `listUnreportedResults`                                              | `await listUnreportedResultsAsync`                             |
| `markReported`                                                       | `await markReportedAsync`                                      |
| `read`                                                               | `await readAsync`                                              |
| `personalStatus`                                                     | `await personalStatusAsync`                                    |
| `githubOAuthService.cancelAuthorization(requestId)`                  | `await githubOAuthService.cancelAuthorizationAsync(requestId)` |
| `githubOAuthService.retireProfile(profileId)`                        | `await githubOAuthService.retireProfileAsync(profileId)`       |
| `githubOAuthService.personal.cancelAuthorization(action, requestId)` | `await personal.cancelAuthorizationAsync(action, requestId)`   |
| `githubOAuthService.personal.disconnect(action)`                     | `await personal.disconnectAsync(action)`                       |

- Deprecated publication methods keep their TypeScript signatures but fail at invocation with the replacement name. Each method in the `github-publication` family warns once per plugin per Gateway process; unscoped callers share one warning per method. See the [SQLite compatibility timeline](/plugins/sdk-migration/removal-timeline) for removal.
- The OAuth and personal compatibility methods keep their synchronous results (`boolean`, `void`), complete synchronously, and warn on use.
- V2 request methods require `GitHubPublicationRequesterV2`; personal methods require `PersonalGitHubSessionActionV2`. Prepare them with `prepareGitHubPublicationRequesterV2` or `preparePersonalGitHubSessionActionV2` from `openclaw/plugin-sdk/gateway-runtime`, passing the admitted handler options and session. Forward the original object; do not build one from request parameters, a saved snapshot, or JSON.
- Await deferral and reporting before dependent reads or shutdown.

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

For personal publication, call `await preparePersonalGitHubSessionActionV2(options, { sessionKey, agentId })`, pass its `action` to `requestPersonalForSessionV2` or `confirmPersonalV2`, and release it in the same `try`/`finally`. A claimed profile ID does not grant access.

## Replace native SQLite runtime writes

Plugins that use the internal `sqlite-runtime` facade send data-only commands through `openOpenClawAgentSqliteWorkerStoreV2` with a `{ version: 2, assertCurrent }` capability.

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

There is no async raw-SQL callback replacement; host closures are not serialized.

| Deprecated (`sqlite-runtime`)                                                                                                                                                                                           | Removal |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| Writable raw open/borrow helpers, native query helpers, transaction callbacks, `withOpenClawAgentDatabaseAsync`, `withOpenClawAgentDatabaseRuntime`, `withOpenClawAgentDatabaseWrite`, `runOpenClawAgentWriteAdmission` | Later   |

Worker backends use `sqlite-worker-runtime`. External-database reads must open with `readOnly: true`. Doctor, import, and reset writes require the Gateway to be stopped. Test-labeled SQLite and state barrels are fixture contracts, not runtime write APIs.

## Use worker-owned approval requests

Use host-bound `api.runtime.gateway.request` for approval requests, reads, history, grant operations, resolution, and waiting. Released opaque approval commit guards keep their synchronous signature and run before the worker commits; a thrown callback rolls back the write. They cannot query uncommitted worker rows. The guards are deprecated; removal: Later.

## Await plugin state and conversation bindings

| Deprecated                                              | Replacement                                                                                                                                                                                              | Removal |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| Synchronous keyed stores                                | `api.runtime.state.openKeyedStoreV2<T>(options, assertCurrent?)`, or `createPluginStateKeyedStoreV2(pluginId, options, authority)` from `openclaw/plugin-sdk/plugin-state-store-runtime` (import lazily) | Later   |
| Opaque `update`/`deleteIf` callbacks                    | `observe` + `compareAndApply`                                                                                                                                                                            | Later   |
| Synchronous account-scoped binding managers             | `createAccountScopedConversationBindingManagerV2` from `openclaw/plugin-sdk/thread-bindings-runtime`                                                                                                     | Later   |
| Synchronous adapter registrations                       | `registerSessionBindingAdapterV2`; service methods `listBySessionAsync`, `resolveByConversationAsync`, `touchAsync`                                                                                      | Later   |
| `resolveConversationRouteOwner`                         | `prepareConversationRouteOwnersAsync`                                                                                                                                                                    | Later   |
| `prepareConversationRouteOwners` (unreleased sync hook) | Removed. Use `prepareConversationRouteOwnersAsync`.                                                                                                                                                      | Removed |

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

The optional fourth `compareAndApply` argument adds same-plugin conditions on other namespace/key observations. On conflict, prepare every dependent input again; `current` describes only the destination. For transcript callbacks, use [locked transcript preparation](#await-locked-transcript-preparation).

For route ownership, await the `inspectBindings(refs)` callback during preparation, then return one synchronous resolver per input and call the returned reader inside it. Do not keep the callback after returning. Discord, Matrix, Slack, and Telegram use this contract.

When state-backed reads feed a channel, move its config and security adapters to the [async channel hooks](/plugins/sdk-channel-plugins). Keep the synchronous signatures for older hosts.

## Migrate inspection, authorization, and approval factories

| SDK subpath                               | Synchronous API                                    | Replacement                                             |
| ----------------------------------------- | -------------------------------------------------- | ------------------------------------------------------- |
| `conversation-binding-inspection-runtime` | `inspectConversationBinding`                       | `inspectConversationBindingAsync`                       |
| `command-auth-native`                     | `resolveCommandAuthorization`                      | `resolveCommandAuthorizationAsync`                      |
| `command-auth-native`                     | `resolveStoredModelOverride`                       | `resolveStoredModelOverrideAsync`                       |
| `command-auth-native`                     | `resolveCommandArgMenu`                            | `resolveCommandArgMenuAsync`                            |
| `exec-approvals-runtime`                  | `loadExecApprovals`                                | `loadExecApprovalsReadOnlyAsync`                        |
| `approval-delivery-runtime`               | `createApproverRestrictedNativeApprovalCapability` | `createApproverRestrictedNativeApprovalCapabilityAsync` |
| `approval-handler-runtime`                | `createChannelApprovalNativeRuntimeAdapter`        | `createChannelApprovalNativeRuntimeAdapterAsync`        |
| `approval-handler-adapter-runtime`        | `createLazyChannelApprovalNativeRuntimeAdapter`    | `createLazyChannelApprovalNativeRuntimeAdapterAsync`    |

Removal: Later. Approval factories still return adapters synchronously; the host awaits their eligibility callbacks.

When another awaited check separates a binding read from execution, use `prepareConversationBindingInspections(refs)` from `openclaw/plugin-sdk/conversation-binding-inspection-runtime`: await it, call `inspect()` synchronously right before the effect, and call `dispose()` in `finally`.

## Await session-backed approval routing

Append `Async` to each deprecated name to get its replacement:

| SDK subpath                 | Deprecated APIs                                                                                                                                                                                                                                                                                                                                                       |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `approval-native-runtime`   | `createNativeApprovalChannelRouteGates`, `createChannelNativeOriginTargetResolver`, `resolveExecApprovalSessionTarget`, `resolveApprovalRequestSessionTarget`, `resolveApprovalRequestOriginTarget`, `resolveApprovalRequestAccountId`, `resolveApprovalRequestChannelAccountId`, `doesApprovalRequestMatchChannelAccount`, `doesApprovalRequestSelectChannelAccount` |
| `approval-client-runtime`   | `createChannelExecApprovalProfile`                                                                                                                                                                                                                                                                                                                                    |
| `approval-delivery-runtime` | `createApproverRestrictedNativeApprovalCapabilityFromForwardingRoutes`                                                                                                                                                                                                                                                                                                |

Removal: Later. The `approval-runtime` facade also exposes the replacements. Factories return adapters synchronously; await their routing and eligibility methods.

For several routing decisions, call `resolveApprovalRequestSessionDeliveryAsync` once and pass its `sessionDelivery` (type `ApprovalRequestSessionDelivery`; `null` means no delivery facts) to the async helpers. Use `createChannelApproverDmTargetResolverAsync` and `createNativeApprovalForwardingFallbackSuppressorAsync` when callbacks need async routing. Delivery facts select a route; they do not authorize an approval.

## Await Gateway approval publication

| Deprecated                        | Replacement                                                         | Removal |
| --------------------------------- | ------------------------------------------------------------------- | ------- |
| `publishRequested(kind, request)` | `await context.approvalEvents.publishRequestedAsync(kind, request)` | Later   |

If an older host supplies only `publishRequested`, select it before dispatch; never retry a failed async publication through it. If any subscriber needs async eligibility, the old method throws a migration error before sending.

## Workspace mutation guards

Await `api.runtime.agent.ensureAgentWorkspace({ dir, guard: { assertHost } })`. Prepare database-derived inputs first; `assertHost` must check caller authority synchronously without SQLite access.

| Deprecated                                 | Replacement        | Removal |
| ------------------------------------------ | ------------------ | ------- |
| `beforePersistentApply: () => void` option | `guard.assertHost` | Later   |

The legacy callback runs once on the host before each worker mutation dispatch; throwing stops that apply. SQLite reads in it still work but warn once per process. `guard.assertHost` is also rechecked at commit, so prefer it for live revocation.

## Await Mention Inbox operations

Replace `validateRecipients(client, input, profileIds)` with `await mentionInbox.validateRecipientsAsync(client, input, profileIds)` and check `result.ok` before using the returned profile IDs. The older method still validates synchronously.

| Deprecated                                  | Replacement                              | Legacy behavior                                                                                                   |
| ------------------------------------------- | ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `context.mentionInbox.list(client)`         | `listAsync(client, publish)`             | Returns `UNAVAILABLE` naming the replacement                                                                      |
| `context.mentionInbox.dismiss(client, ids)` | `dismissAsync(client, ids, publish)`     | Returns `UNAVAILABLE` naming the replacement                                                                      |
| `recordCommittedInput(input)`               | `await recordCommittedInputAsync(input)` | Defers only inside a managed transaction on the Inbox database connection; otherwise queues the write immediately |
| `invalidate(sessionKey)`                    | `await invalidateAsync(sessionKey)`      | Throws a migration error                                                                                          |

Removal: Later. The legacy methods share one `DEP_SESSION_PERSISTENCE` warning per plugin per process; unscoped calls share one SDK-level warning. A queued legacy recording can be lost on abrupt process exit.

`listAsync` and `dismissAsync` call `publish` synchronously with the authorized result. Send the Gateway response inside that callback without awaiting more work:

```ts
await mentionInbox.listAsync(client, (result) => {
  respond(result.ok, result.ok ? result.value : undefined, result.ok ? undefined : result.error);
});
```

Await the returned promise before releasing request resources. Call `recordCommittedInputAsync` outside any synchronous SQLite transaction, after the source message commits.

## Await personal model-account operations

`modelAccountConnectService` on the Gateway context. Keep the existing arguments; pass the current owner and a live `assertCurrent`.

| Synchronous method | Awaited replacement |
| ------------------ | ------------------- |
| `listLinks`        | `listLinksAsync`    |
| `link`             | `linkAsync`         |
| `unlink`           | `unlinkAsync`       |
| `list`             | `listAsync`         |
| `select`           | `selectAsync`       |
| `status`           | `statusAsync`       |
| `cancel`           | `cancelAsync`       |

The synchronous methods shipped in 2026.9.8. Removal: Later, with explicit breaking-release approval. Each warns once per plugin and capability family per process with `DEP_SESSION_PERSISTENCE`, including across plugin reloads. Results never include credentials.

## Await skill-command discovery

| Deprecated                      | Replacement (`openclaw/plugin-sdk/skill-commands-runtime`)      | Removal |
| ------------------------------- | --------------------------------------------------------------- | ------- |
| `listSkillCommandsForAgents`    | `prepareSkillCommandsForAgents` (also in `command-auth-native`) | Later   |
| `listSkillCommandsForWorkspace` | `prepareSkillCommandsForWorkspace`                              | Later   |

Await preparation before you register commands or publish a menu. For a shared native menu, pass a `Set<string>` as `collectReservedNames` to `prepareSkillCommandsForAgents`, then pass that set as `reservedSecondaryNames` to `mergeNativeCommandSpecs`. This stops a plugin from taking a shortcut that belongs to other agents' skills.

## Await placement preparation

The native synchronous adapters are retired. Deprecated signatures stay until a separately announced stable release.

| Deprecated `workerSessionPlacementService` method | Awaited replacement                            |
| ------------------------------------------------- | ---------------------------------------------- |
| `get`                                             | `getAsync`                                     |
| `getMany`                                         | `getManyAsync`                                 |
| `list`                                            | `listAsync`                                    |
| `listForReconcile`                                | `listForReconcileAsync`                        |
| `listPendingWorkspaceResults`                     | `listPendingWorkspaceResultsAsync`             |
| `getWorkspaceResultReconcilingSessionIds`         | `getWorkspaceResultReconcilingSessionIdsAsync` |
| `retireSessionPlacement`                          | `retireSessionPlacementAsync`                  |
| `clearLocalTurnClaimsAfterRestart`                | `clearLocalTurnClaimsAfterRestartAsync`        |

`get` and `getMany` return only committed in-process entries; cold entries throw with migration guidance. The other synchronous methods always throw. Placement activation callbacks receive the committed placement; use it instead of reading again.

| Deprecated `placementStandingGrants` method | Awaited replacement   |
| ------------------------------------------- | --------------------- |
| `resolveBinding`                            | `resolveBindingAsync` |
| `retain`                                    | `retainAsync`         |
| `validate`                                  | `validateAsync`       |

The synchronous grant methods throw migration errors. `resolveAsync` combines binding and parent validation. Await `consumeAsync` before transport handoff, then call `consume` synchronously at the effect. The async methods are optional on the interface for custom implementations.

`workerPlacementDispatchService.getAdmittedDeviceSessionCounts` has the awaited companion `getAdmittedDeviceSessionCountsAsync`.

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

Legacy V1 backends accept only run-owned input; input bound to a caller, operator, or source requires V2. Sinks without a consuming boundary keep the synchronous `compatAssertCurrent()` check before the effect.

The synchronous fingerprint, projection, binding, and injection methods are deprecated under `reply-tool-authority-sync-preparation`. Removal: Later, with explicit approval. Prepared synchronous projections and the final authority assertion stay supported and do not warn. Never use an earlier hash as permission after an await.

## Prepare harness tool surfaces

| Deprecated                             | Replacement (`openclaw/plugin-sdk/agent-harness-tool-runtime`) | Removal |
| -------------------------------------- | -------------------------------------------------------------- | ------- |
| `createAgentHarnessToolSurfaceRuntime` | `await createAgentHarnessToolSurfaceRuntimeAsync(params)`      | Later   |

The returned runtime keeps synchronous `compactTools` and `cleanup`.

## Prepare session catalog identities

This section covers bundled integrations. For raw events in an external plugin, await `loadTranscriptEvents` from `openclaw/plugin-sdk/session-store-runtime`. All helpers below are from `openclaw/plugin-sdk/session-transcript-runtime`:

| Deprecated                                 | Replacement                                                                               | Removal |
| ------------------------------------------ | ----------------------------------------------------------------------------------------- | ------- |
| `readSessionTranscriptCatalogTitle`        | `await readSessionTranscriptCatalogTitleAsync({ agentId, sessionKey, storePath, entry })` | Later   |
| `createSessionCatalogSourceActorProjector` | `await prepareSessionCatalogSourceActorProjector({ pluginId, sourceDomain, actors })`     | Later   |
| `createSessionCatalogGitHubLinker`         | `await prepareSessionCatalogGitHubLinker({ participants, owners })`                       | Later   |

- Prepare again for each page after transport work, then project and disclose without another await. A profile change during preparation rejects the page.
- The linker's synchronous `linkParticipant` and `resolveOwner` keep every verified GitHub account and login; source exports use only the primary account.
- With concurrent hosts, call each linker's `assertCurrent` before you publish a host or the aggregate result.
- Recheck the source's sharing policy before disclosure. `runtime.agent.session.listSessionEntries` accepts `sessionKeys` (exact keys), `includeParticipants: false` (skip participant hydration), and `captureSource(assertCurrent)` (rejects a replaced store at the same path).

## Replace unbound native session deletion callbacks

For harness `withSessionDeletion` and `withSessionContextReset`, pass factory participants from `openclaw/plugin-sdk/agent-harness-session-runtime` to `run`:

| Deprecated callback                                                   | Replacement                                                                                |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Direct callbacks that remove and restore a stored native binding      | The participant supplied by `createNativeSessionBindingLifecycleV2(...).withDeletion(...)` |
| Direct callbacks that only finalize cleanup after the session commits | `createNativeSessionCommitFinalizer({ commit, rollback })`                                 |

Use `wrapNativeSessionDeletionMutation` to add live-authority or settlement hooks to either participant. For durable deletion and context resets, unbound callbacks run only after the worker acknowledges the commit, their rollback is skipped, and cleanup failures warn without undoing deletion. Offline maintenance and incognito deletion or resets can still roll back. Each hook warns once per plugin per process; worker adaptation warns separately. Removal: Later. See [deletion companions](/plugins/sdk-migration/compatibility-policy#harness-deletion-companions).

## Await session upstream links

| Deprecated                                                     | Replacement                                                               | Resolves to                                          |
| -------------------------------------------------------------- | ------------------------------------------------------------------------- | ---------------------------------------------------- |
| `upsertSessionUpstreamLink`                                    | `upsertSessionUpstreamLinkAsync`                                          | `boolean`                                            |
| `deleteSessionUpstreamLink`                                    | `deleteSessionUpstreamLinkAsync`                                          | `"deleted"`, `"absent"`, `"changed"`, or `undefined` |
| `initialization.link(input)` (`agent-harness-session-runtime`) | `await initialization.linkAsync(input)` before `initialization.bind(...)` | —                                                    |

Import from `openclaw/plugin-sdk/session-catalog`. The synchronous contracts shipped in `v2026.9.8`; removal: Later. Pass `assertCommitAllowed` when the write depends on live authority; it must be synchronous and must not query the shared-state database. Await rollback cleanup before you release the initializer.

## Await session and transcript readers

From `openclaw/plugin-sdk/session-store-runtime`, same arguments. Runtime session aliases use the same names.

| Deprecated reader                        | Awaited replacement                           |
| ---------------------------------------- | --------------------------------------------- |
| `getSessionEntry`                        | `getSessionEntryAsync`                        |
| `getConversationSession`                 | `getConversationSessionAsync`                 |
| `listSessionEntries`                     | `listSessionEntriesAsync`                     |
| `readAmbientTranscriptWatermark`         | `readAmbientTranscriptWatermarkAsync`         |
| `loadTranscriptEventsSync`               | `loadTranscriptEvents`                        |
| `resolveTranscriptSessionKeyBySessionId` | `resolveTranscriptSessionKeyBySessionIdAsync` |

For historical transcripts, use the exact session-key resolver: a session ID lookup is not equivalent after session replacement. See [awaited transcript and TTS helpers](/plugins/sdk-migration/async-transcript-and-tts).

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

| Deprecated           | Replacement                                                                                                | Removal |
| -------------------- | ---------------------------------------------------------------------------------------------------------- | ------- |
| `listSessionEntries` | `listSessionEntriesAsync` (`session-store-runtime` or `api.runtime.agent.session.listSessionEntriesAsync`) | Later   |

Pass an explicit `agentId`, and optionally `storePath` and `env`. The async listing is read-only, never creates a missing agent database, and omits detached snapshots such as saved skill prompts. It does not accept `readOnly`, snapshot hydration, or source-capture options. Use `getSessionEntryAsync` for a complete entry.

## Await transcript statistics

| Deprecated                             | Replacement                                                                                | Removal  |
| -------------------------------------- | ------------------------------------------------------------------------------------------ | -------- |
| `readTranscriptStatsSync`              | `await readTranscriptStatsAsync(scope)` (`session-store-runtime`)                          | Later    |
| `readTranscriptStatsBatchReadOnlySync` | `await readTranscriptStatsBatchReadOnlyAsync(scopes)` (`memory-core-host-engine-sessions`) | Later    |
| `statSessionEntrySync`                 | `await statSessionEntry(path, options)` (`memory-core-host-engine-sessions`)               | Jan 2027 |

Batch results keep input order and duplicate IDs, return zero counts for missing transcripts, and return `null` for unavailable stores. Kernels already inside database workers can keep the synchronous reads without a warning. Passing prepared statistics to `statSessionEntrySync` does not query SQLite.

`buildSessionEntry` with an `onTranscriptMessage` observer can hold full message payloads. Memory engines that need only pages, the entry hash, or provenance should use `streamSessionEntry` or `streamSessionEntries` without that observer; they deliver about 1 MiB of rendered lines at a time.

## Prepare session entry changes

Use `prepareSessionEntryPatch` or `applySessionEntryPatch` from `openclaw/plugin-sdk/session-store-runtime`, or `api.runtime.agent.session.prepareSessionEntryPatch`. Writes drop the type-only `SessionEntry.pendingDeliveryNotice`; `pendingFinalDelivery` tracks pending replies.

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

A conflict rejects without replaying `prepare`.

| Deprecated                                     | Replacement                                          | Removal |
| ---------------------------------------------- | ---------------------------------------------------- | ------- |
| `patchSessionEntry`, `updateSessionStoreEntry` | `prepareSessionEntryPatch`, `applySessionEntryPatch` | Later   |
| `updateLastRoute.assertCommitAllowed`          | `updateLastRouteWithAuthority`                       | Later   |

`upsertSessionEntry` and `updateAmbientTranscriptWatermark` keep their names and results. Incognito sessions use the actor's memory backend.

## Await locked transcript preparation

These helpers are for bundled integrations; the subpath is private-local. External plugins can post a notice through the host with [background session notices](/plugins/sdk-runtime#background-session-notices).

| Deprecated                                                                        | Replacement (`openclaw/plugin-sdk/session-transcript-runtime`) | Removal  |
| --------------------------------------------------------------------------------- | -------------------------------------------------------------- | -------- |
| `withSessionTranscriptWriteLock`                                                  | `withSessionTranscriptWrite`                                   | Jan 2027 |
| `prepareMessageAfterIdempotencyCheck`, `prepareMessageAfterIdempotencyCheckAsync` | `preparation.prepareMessage`                                   | Jan 2027 |
| `beforeFreshMessageCommit`                                                        | `preparation.source`                                           | Jan 2027 |
| `withCodexSessionTranscriptMirrorWriteLock` (`codex-session-transcript-runtime`)  | `withCodexSessionTranscriptMirrorWrite`                        | Jan 2027 |

Durable targets keep legacy behavior with one warning per plugin. Incognito and actor-bound targets reject the legacy form with an error naming `withSessionTranscriptWrite` and `preparation.prepareMessage` / `preparation.source`.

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

| Deprecated synchronous method                                             | Awaited replacement                                                                   | Resolved result                                                            |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `appendMessage`                                                           | `appendMessageAsync`                                                                  | Persisted message entry ID                                                 |
| `appendMessageWithTranscriptAnchor`                                       | `appendMessageWithTranscriptAnchorAsync`                                              | Append result, including the entry ID and transcript anchor                |
| `appendCompaction`                                                        | `appendCompactionAsync`                                                               | Compaction entry ID                                                        |
| `appendResetBoundary`                                                     | `appendResetBoundaryAsync`                                                            | Reset entry ID                                                             |
| `appendCustomEntry`                                                       | `appendCustomEntryAsync`                                                              | Custom entry ID                                                            |
| `appendSessionInfo`                                                       | `appendSessionInfoAsync`                                                              | Session-info entry ID                                                      |
| `appendCustomMessageEntry`                                                | `appendCustomMessageEntryAsync`                                                       | Custom-message entry ID                                                    |
| `appendLeafControl`                                                       | `appendLeafControlAsync`                                                              | Leaf-control record                                                        |
| `appendLabelChange`                                                       | `appendLabelChangeAsync`                                                              | Label entry ID                                                             |
| `branch`                                                                  | `branchAsync`                                                                         | `void`; prepares the selected branch                                       |
| `branchWithSummary`                                                       | `branchWithSummaryAsync`                                                              | Branch-summary entry ID                                                    |
| `removeTrailingEntries`                                                   | `removeTrailingEntriesAsync`                                                          | Number of removed entries                                                  |
| `persist`                                                                 | `persistAsync`                                                                        | Existing raw persistence result; does not add the entry to the loaded tree |
| `prepareTranscriptRewrite`                                                | `prepareTranscriptRewriteAsync`                                                       | Prepared rewrite; await its `commit(...)` as well                          |
| `SessionManager.appendMessageToTranscript`                                | `SessionManager.appendMessageToTranscriptAsync`                                       | Persisted message entry ID                                                 |
| `open`, `openBounded`, `openDetachedBounded`, `openModelContext` (static) | `openAsync`, `openBoundedAsync`, `openDetachedBoundedAsync`, `openModelContextAsync`  | Hydrated manager                                                           |
| `setSessionTarget`, `reloadPersistedTranscript`                           | `setSessionTargetAsync`, `reloadPersistedTranscriptAsync`                             | `void`                                                                     |
| `SessionManager.readSessionContext(target, read)`                         | `await SessionManager.readSessionContextAsync(target, read, { admission?, signal? })` | Consumer result; full-fidelity messages                                    |
| `SessionPendingInputReceipt.complete(outcome)`                            | `await completeAsync(outcome)`                                                        | —                                                                          |
| Recorder `completeProcessing(outcome)`                                    | `await completeProcessingAsync(outcome)`                                              | —                                                                          |
| `resolveCurrentTurnEntryId()` option `includeOmittedCustomMessages`       | Walk the view from `await openAsync(target)`                                          | —                                                                          |

Compatibility records:

| Record                              | Covers                           | Deprecated      | Removal  |
| ----------------------------------- | -------------------------------- | --------------- | -------- |
| `session-manager-sync-persistence`  | Synchronous persistence methods  | October 1, 2026 | Jan 2027 |
| `session-manager-sync-context-read` | Synchronous `readSessionContext` | October 4, 2026 | Later    |

Both use the `stable-deprecation-period` gate and warn with `DEP_SESSION_PERSISTENCE`. Incognito sessions reject the deprecated methods before storage access, with an error naming the replacement.

Unchanged: synchronous getters read the prepared view; `inMemory()` and `fromEntries()` stay synchronous; `appendModelChange`, `appendThinkingLevelChange`, and `createBranchedSession` already return promises; `resetLeaf()` stays synchronous and is not deprecated. `resetLeafAsync(): Promise<void>` orders a reset with queued writes. See [session transcript hydration](/plugins/sdk-runtime/agent#session-transcript-hydration) for read limits and cancellation.

- `persistAsync` does not add the entry to the loaded tree. Prefer the append methods, or await `reloadPersistedTranscriptAsync()` before reading.
- For a rewrite, await both `prepareTranscriptRewriteAsync()` and its `commit(rewrittenEntryIds)`.
- After `finishPendingInput(disposition)`, await `waitForPendingInputSettlement()` when available before releasing session admission.
- Codex history: `captureCodexSessionContextReader(target, signal?)` from `openclaw/plugin-sdk/codex-session-transcript-runtime` returns a reader for incognito targets and `undefined` for durable targets. The synchronous Codex reader and validators refuse incognito targets.
- Plugins that project durable history in their own worker can await `readCodexSessionContextProjection(target, project, signal?)` and return `{ value, version }`.

### Await extension session changes

| Deprecated method             | Awaited replacement                                | Resolved result                     |
| ----------------------------- | -------------------------------------------------- | ----------------------------------- |
| `ExtensionAPI.appendEntry`    | `ExtensionAPI.appendEntryAsync(customType, data?)` | Persisted entry ID                  |
| `ExtensionAPI.setSessionName` | `ExtensionAPI.setSessionNameAsync(name)`           | `void`                              |
| `ExtensionAPI.setLabel`       | `ExtensionAPI.setLabelAsync(entryId, label)`       | `void`; `undefined` removes a label |
| `AgentSession.setSessionName` | `AgentSession.setSessionNameAsync(name)`           | `void`                              |

Record: `extension-session-sync-persistence`, `stable-deprecation-period` gate, `DEP_SESSION_PERSISTENCE` warning.

Custom extension hosts supply `ExtensionActionsV2` through `ExtensionRunner.bindCoreAsync(...)`. `ExtensionRuntimeV2` requires those actions. The original `ExtensionActions`, `ExtensionRuntime`, `bindCore(...)`, and `createExtensionRuntime()` stay source-compatible. A new async API called without an async binding rejects with a `bindCoreAsync` migration error.

### Await provider replay metadata

| Deprecated                                     | Replacement                                                                                                                              |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `ProviderPlugin.sanitizeReplayHistory`         | `sanitizeReplayHistoryAsync` with `ProviderSanitizeReplayHistoryContextV2`                                                               |
| `ProviderReplaySessionState.appendCustomEntry` | `ProviderReplaySessionStateV2.appendCustomEntryAsync(customType, data): Promise<string>`                                                 |
| `sanitizeGoogleGeminiReplayHistory`            | `sanitizeGoogleGeminiReplayHistoryAsync(ctx)` from `openclaw/plugin-sdk/provider-model-shared`, or `buildProviderReplayFamilyHooks(...)` |

Record: `provider-replay-sync-persistence`; removal: Later. The host prefers the async hook and does not retry a failed async hook through the legacy one. The awaited Gemini helper propagates metadata write failures; the legacy adapter stays best-effort.

## Await session observer and progress visibility

| Deprecated                                   | Replacement                                                                                  |
| -------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `context.sessionObserver.handleEvent(event)` | `await context.sessionObserver.handleEventAsync(event)`                                      |
| `getCompanionSnapshot(sessionKey, agentId?)` | `await getCompanionSnapshotAsync(sessionKey, agentId?)`                                      |
| `dispose()`                                  | `await disposeAsync()`                                                                       |
| Reply-dispatch booleans                      | `await event.shouldSendToolSummariesAsync()`, `await event.shouldSendFullToolDetailsAsync()` |
| `onVerboseProgressVisibility`                | `onVerboseProgressVisibilityAsync` (receives `() => Promise<boolean>`)                       |

Removal: Later, with explicit breaking-release approval. Connection visibility and removal stay synchronous. The visibility methods are optional on the event type; on older hosts, report a missing capability instead of using a cached boolean. When both channel callbacks exist, the async one wins. Recheck cancellation after awaiting the getter.

## Managed node workspace acquisition

| Deprecated                                            | Replacement                                                                           |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `context.acquireManagedWorkspace(request)` (2026.9.4) | `await context.acquireManagedWorkspaceAsync(request)`; release its lease in `finally` |

Removal requires an explicitly approved and completed stable migration window; the `stable-deprecation-period` gate alone does not authorize it. Plugins that need the async companion should report an unavailable host capability instead of falling back.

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

    Results include a typed `followUp` summary. `pnpm check:deprecated-api-usage` and `pnpm check:no-runtime-action-load-config` guard bundled plugins and repo runtime code.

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

    `api.pluginConfig` is registration-scoped, not a live getter; replacing `resolveLivePluginConfigObject(...)` needs the current config from the runtime boundary. `markdown-table-runtime` is a private, JavaScript-only host export. Talk config, cron-store operations, context-visibility config resolution, and dangerous-name checks have no typed-public mapping: adapt plugin-owned behavior or request a focused public contract.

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
| Deprecated (also on `memory-core-host-runtime-core`) | `getRuntimeConfig(options?)`; synchronous cold load; removal: Later           |

Prefer config supplied by the handler or tool context.

## Await strict transcript message preparation

For `appendSessionTranscriptMessageByIdentityStrict` and `appendSessionTranscriptMessageByIdentity`, use `preparation.prepareMessage` and `preparation.source` with the same [preparation semantics](/plugins/sdk-migration/how-to-migrate#await-locked-transcript-preparation) as `withSessionTranscriptWrite`. Strict appends still require an exact session ID. The synchronous preparation and before-commit callbacks keep durable-target behavior until removal (Later) and are refused for incognito and actor-bound targets.

## Await auth-profile and provider-availability operations

Same arguments; await the result before publishing model choices, registering availability, or using a stored credential.

| SDK subpath                              | Synchronous API                                                              | Awaited replacement                                                                    |
| ---------------------------------------- | ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `provider-auth`                          | `ensureAuthProfileStore`                                                     | `ensureAuthProfileStoreAsync`                                                          |
| `provider-auth`                          | `ensureAuthProfileStoreForLocalUpdate`                                       | `ensureAuthProfileStoreForLocalUpdateAsync`                                            |
| `provider-auth`                          | `upsertAuthProfile`                                                          | `upsertAuthProfileAsync`                                                               |
| `provider-auth`, `provider-auth-api-key` | `upsertApiKeyProfile`                                                        | `upsertApiKeyProfileAsync`                                                             |
| `provider-auth`                          | `isProviderApiKeyConfigured`                                                 | `isProviderApiKeyConfiguredAsync`                                                      |
| `provider-auth`                          | `isProviderAuthProfileConfigured`                                            | `isProviderAuthProfileConfiguredAsync`                                                 |
| `provider-auth`                          | `listUsableProviderAuthProfileIds`                                           | `listUsableProviderAuthProfileIdsAsync`                                                |
| `provider-auth-runtime`                  | `resolveProviderAuthProfileMetadata`                                         | `resolveProviderAuthProfileMetadataAsync`                                              |
| `agent-runtime`                          | `loadAuthProfileStoreWithoutExternalProfiles`                                | `loadAuthProfileStoreWithoutExternalProfilesAsync`                                     |
| `agent-runtime`                          | `replaceRuntimeAuthProfileStoreSnapshots`                                    | `replaceRuntimeAuthProfileStoreSnapshotsAsync`                                         |
| `agent-runtime`                          | `loadAuthProfileStoreForSecretsRuntime`                                      | `loadAuthProfileStoreForRuntimeAsync`                                                  |
| `agent-runtime`                          | `findPersistedAuthProfileCredential`                                         | `findPersistedAuthProfileCredentialAsync`                                              |
| `agent-runtime`                          | `resolvePersistedAuthProfileOwnerAgentDir`                                   | `resolvePersistedAuthProfileOwnerAgentDirAsync`                                        |
| `agent-runtime`                          | `saveAuthProfileStore`                                                       | `updateAuthProfileStoreWithLock` (`provider-auth`)                                     |
| `agent-harness-runtime`                  | `resolveModelAuthMode`                                                       | `resolveModelAuthModeAsync`                                                            |
| `models-provider-runtime`                | `formatModelsAvailableHeader`                                                | `formatModelsAvailableHeaderAsync`                                                     |
| `image-generation-core`                  | `resolveCapabilityModelCandidates`                                           | `resolveCapabilityModelCandidatesAsync`                                                |
| `provider-selection-runtime`             | `resolveConfiguredCapabilityProvider`                                        | `resolveConfiguredCapabilityProviderAsync`                                             |
| `realtime-voice`                         | `resolveConfiguredRealtimeVoiceProvider`                                     | `resolveConfiguredRealtimeVoiceProviderAsync`                                          |
| `tts-runtime`, `agent-runtime`           | `getTtsProvider`                                                             | `getTtsProviderAsync`                                                                  |
| `tts-runtime`                            | `isTtsProviderConfigured`                                                    | `isTtsProviderConfiguredAsync`                                                         |
| `tts-runtime`                            | `resolveExplicitTtsOverrides`                                                | `resolveExplicitTtsOverridesAsync`                                                     |
| `agent-sessions`                         | `AuthStorage.forAgent`, `AuthStorage.create`                                 | `AuthStorage.forAgentAsync`                                                            |
| `agent-sessions`                         | `AuthStorage.reload`                                                         | `AuthStorage.reloadAsync`                                                              |
| `agent-sessions`                         | `AuthStorage.set`                                                            | `AuthStorage.setAsync`                                                                 |
| `agent-sessions`                         | `AuthStorage.remove`, `AuthStorage.logout`                                   | `AuthStorage.removeAsync`, `AuthStorage.logoutAsync`                                   |
| `agent-sessions`                         | `ModelRegistry.create`                                                       | `ModelRegistry.createAsync`                                                            |
| `agent-sessions`                         | `ModelRegistry.refresh`                                                      | `ModelRegistry.refreshAsync`                                                           |
| `agent-sessions`                         | `ModelRegistry.unregisterProvider`                                           | `ModelRegistry.unregisterProviderAsync`                                                |
| Injected runtime                         | `api.runtime.agent.resolveCliBackendDispatchEligibility`                     | `api.runtime.agent.resolveCliBackendDispatchEligibilityAsync`                          |
| Injected runtime                         | `api.runtime.modelAuth.ensureAuthProfileStore`, `isProviderApiKeyConfigured` | `api.runtime.modelAuth.ensureAuthProfileStoreAsync`, `isProviderApiKeyConfiguredAsync` |
| Capability provider hook                 | `isConfigured`                                                               | `isConfiguredAsync(context): Promise<boolean>`                                         |
| Realtime voice provider hook             | `resolveConfig`                                                              | `resolveConfigAsync(context)`                                                          |

The synchronous APIs shipped in 2026.10.1. Removal: Jan 2027. Synchronous auth storage entrypoints warn once per plugin and capability family. Legacy `isConfigured` and `resolveConfig` hooks stay supported; the async hook wins when both exist and is not retried through the legacy one.

- `resolveAuthStorePathForDisplay` is deprecated through 2026-12-31. External plugins should display provider/profile identifiers instead; there is no public async path replacement. Bundled plugins can use the private `AuthStorage.resolvePathForDisplayAsync` (it keeps locators such as `<selected-database-path>#<profile-id>`).
- `ensureAuthProfileStoreAsync` is also on the broad `agent-runtime` subpath; import it from `provider-auth`.
- For secret resolution, call `loadAuthProfileStoreForRuntimeAsync` with `readOnly: true` and `allowKeychainPrompt: false`. `loadAuthProfileStoreForSecretsRuntimeAsync` is not a public export.
- `loadAuthProfileStoreWithoutExternalProfilesAsync` reads persisted facts without runtime external-profile overlays.
- `resolveProviderAuthProfileMetadataAsync` returns optional `profileId` and OAuth `accountId`, or an empty object. It returns no path.
- `findPersistedAuthProfileCredentialAsync({ agentDir, profileId })` resolves to the credential or `undefined`. `resolvePersistedAuthProfileOwnerAgentDirAsync({ agentDir, profileId })` returns `undefined` for the shared/default owner. Their synchronous forms stay available for checks at the effect.
- `upsertApiKeyProfileAsync` resolves to the profile ID. A store returned for local update is a snapshot; write through the owner API.
- `updateAuthProfileStoreWithLock` gives the updater the current store; change only the intended profiles and return whether it changed.
- `AuthStorage.forAgentAsync(agentDir, config)`: `get`, `list`, and `has` read the prepared view; `getApiKey` refreshes it; `login` and `getApiKey` keep their async signatures. Async instances reject synchronous mutation methods. Migrate `AuthStorage.create(path)` by passing the path's agent directory.
- `ModelRegistry.createAsync(authStorage, modelsJsonPath, options)`; for already captured plugin catalogs, `ModelRegistry.fromCapturedSources` with `options.pluginCatalogs` builds synchronously.
- `resolveConfiguredCapabilityProviderAsync` accepts awaited `resolveProviderConfig` and `isProviderConfigured` callbacks.
- Availability labels describe configured choices, not service health. The model request still validates credentials before its external effect.
