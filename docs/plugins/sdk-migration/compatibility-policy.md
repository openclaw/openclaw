---
summary: "The external-plugin compatibility policy and the dated per-surface compatibility records"
read_when:
  - You need to know whether a compatibility surface is still supported
  - You are checking the removal condition for a specific retained contract
title: "Compatibility policy and records"
sidebarTitle: "Compatibility records"
---

What each retained contract still does, and when it can be removed. Part of the [Plugin SDK migration](/plugins/sdk-migration) guide.

## Compatibility policy

External-plugin compatibility work adds the new contract, keeps the old behavior through an adapter, warns with the old path and its replacement, tests both, and documents the migration. Removal follows the announced window, in the designated ordinary stable release.

**Removal column values:**

| Value    | Meaning                                                                                                                                                       |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Jan 2027 | Synchronous SQLite window. Supported through **2026-12-31**, the final compatibility day. Removed in the **first January 2027 stable release**, no SDK major. |
| Later    | Deprecated. Removed in an announced later stable release, after a separately announced window and explicit maintainer approval. No date is set.               |
| Active   | Supported. No deprecation warning and no required migration. A break needs a separately approved and announced compatibility window.                          |

See the [synchronous SQLite APIs](/plugins/sdk-migration/sqlite-async) for the complete member list and the [removal timeline](/plugins/sdk-migration/removal-timeline) for dates.

These rules apply unless a record says otherwise:

- Deprecated methods keep their signatures, results, and completion timing until removal. Synchronous writers commit before they return.
- Awaited replacements take the same arguments. Missing stores return the normal empty or `undefined` result without creating storage, and read failures propagate with no synchronous fallback.
- Warnings fire on legacy use, not on import: once per plugin, capability family, and (for SQLite) method per Gateway process. The code is `DEP_PLUGIN_SDK` or `DEP_SESSION_PERSISTENCE` unless a record names another, and the message names the replacement.
- Prepared facts and snapshots never grant or replace current session, channel, or caller authority.
- Migrations change no schema, stored data, retention, or update behavior.

### Session-controller cutover exception

These three approved breaks are immediate, with no alias or deprecation window:

| Change                                                                          | Effect                                                                                                                                |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Session-keyed `setActiveEmbeddedRun(...)` needs a host-admitted harness attempt | Unadmitted calls throw `AgentHarnessPreflightError` with code `SESSION_CONTROLLER_ADMISSION_REQUIRED` and migration guidance.         |
| Gateway handler context has no `chatAbortControllers` or `chatQueuedTurns` maps | Compose authorized Gateway methods and read session projections instead of mutating session ownership.                                |
| `AgentTurnStartOwner.observe()` uses `startDeadlineAtMs`, not `expiresAtMs`     | `startDeadlineAtMs` is the controller's execution-start budget. It is optional and nullable. It is not an execution-authority expiry. |

Reading a removed map or the old property fails with code `PLUGIN_CAPABILITY_REMOVED`. Follow the [session-controller migration](/plugins/sdk-migration#session-keyed-harness-registration) before you upgrade.

`abortAndDrainAgentHarnessRun` with `forceClear: true` revokes the captured writer's authority. `forceCleared: true` means cleanup succeeded; it stays false when the writer cannot be revoked safely. `drained` stays false while the backend is still settling. The `recoveringModelAttempt` result is unchanged.

### Implicit default model

`resolveDefaultModelForAgent` from `openclaw/plugin-sdk/agent-runtime` and `runtime.modelConfig.resolveDefaultModelForAgent` return `undefined` when no model is configured. Handle that case, usually by telling the user to choose a model. This change has no alias.

| Deprecated                                           | Value                      | Record                              | Removal |
| ---------------------------------------------------- | -------------------------- | ----------------------------------- | ------- |
| `openclaw/plugin-sdk/agent-runtime.DEFAULT_PROVIDER` | `openai`                   | `plugin-sdk-implicit-default-model` | Later   |
| `runtime.agent.defaults`                             | The retired implicit model | `plugin-sdk-implicit-default-model` | Later   |

`DEFAULT_PROVIDER` is only the provider assumed for a legacy bare model id. Do not run either value as a fallback model.

### Channel prepared tool policy

| Deprecated                                                                                     | Replacement                                                                                                    | Warning                            | Removal |
| ---------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | ---------------------------------- | ------- |
| `BuildChannelInboundEventContextParams.access.toolPolicy`, `MsgContext.ConversationToolPolicy` | `security.resolveDirectToolPolicy` (direct conversations) or `groups.resolveToolPolicy` (shared conversations) | `DEP_CHANNEL_PREPARED_TOOL_POLICY` | Later   |

Deprecated as of October 12, 2026, and source-compatible. The `stable-deprecation-period` gate does not itself authorize removal.

- **Deprecated field:** the policy applies only to the original external request, including its queue time. It does not refresh on config changes and is not passed to a new delegation.
- **Replacement adapters:** the host calls them when execution is admitted, with current configuration and the authenticated sender, account, and conversation. A delegated execution resolves policy again for its original requester.

A plugin with a restriction from an external authority must define its original-request lifetime with that authority.

### Harness deletion companions

| Deprecated                                              | Replacement                                                                                                                    | Removal  |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | -------- |
| Unbound `AgentHarnessSessionDeletionMutation` callbacks | `createNativeSessionCommitFinalizer` from `openclaw/plugin-sdk/agent-harness-session-runtime` for best-effort external cleanup | Jan 2027 |

For durable deletion and context resets, the Gateway runs `commit` only after the change is confirmed and skips `rollback`. Offline maintenance, incognito deletion, and incognito resets can still roll back. A failed legacy callback logs a warning and does not undo the deletion. Cleanup must tolerate an absent session and be safe to retry. For reversible plugin state that must settle with the deletion, use the native session binding lifecycle.

### Retained helper contracts

| Surface                                                                                          | Status                                                                                                                                                                                                                                                                                |
| ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Question-reaction helpers in `openclaw/plugin-sdk/question-gateway-runtime`                      | Retained without a contract change. No removal date. Bundled channels do not use them.                                                                                                                                                                                                |
| `openclaw/plugin-sdk/sandbox.resolveSandboxRuntimeStatus`                                        | Deprecated (Later). Await `resolveSandboxRuntimeStatusAsync`, or call `resolvePreparedSandboxRuntimeStatus` with a selected full session entry (or `null` for known absence). Warns once per plugin as `sandbox-runtime-status`.                                                      |
| Old transcript lock functions, `prepareMessageAfterIdempotencyCheck`, `beforeFreshMessageCommit` | Jan 2027. Records `transcript-lock-sync-message-preparation` and `transcript-strict-sync-message-preparation`. Use [`preparation.prepareMessage`, `preparation.source`, and `withSessionTranscriptWrite`](/plugins/sdk-migration/how-to-migrate#await-locked-transcript-preparation). |
| `text-chunking` `isInsideCode`                                                                   | Accepts positional `CodeRegion` inputs with `start` and `end`. `findCodeRegions` results also carry `block` metadata; your own ranges do not need it.                                                                                                                                 |

Mark runtime context on text messages with `runtimeContext: {}`, and map `runtimeContextCarrierRetained` to `runtimeContext.retained`. Workers through 2026.9.35 need `runtimeContextCarrier: true`, and 2026.10.1 reads either, so write both while your [plugin API floor](/plugins/manifest/package-json) includes 2026.9.7.

For new question integrations, declare [`agentPrompt.questionInputMode`](/plugins/sdk-channel-plugins#what-your-plugin-owns) or let the agent ask in plain text. Native controls use `questionGatewayRuntime.resolveOption` with `version: 2` and the verified channel, account, and sender identity in `caller`. It can return `denied`; keep the controls usable.

Entrypoints keep their shipped names: `inbound-envelope` uses `resolveStorePath`, `provider-catalog-runtime` exports `resolvePluginProviders`, and `agent-runtime`'s `resolveThinkingDefaultWithRuntimeCatalog` accepts `loadModelCatalog`. `resolvePluginProviders` returns its array synchronously. Finish calls that use those providers before the host closes.

**Older-host fallbacks.** Bundled Discord, llama.cpp, and Voice Call keep plugin-local fallbacks for 2026.9.2 hosts. Remove a fallback only when the declared plugin API floor no longer includes 2026.9.2, and test built imports against that minimum host first.

### Session header link helper

`createSessionHeaderLink` from `openclaw/plugin-sdk/control-ui` (2026.10.1) is deprecated. Plugins that use it still load, but the link never renders. Render a custom accessory instead. The `plugin-sdk-session-header-link` record allows removal after 2027-01-12.

### Private runtime facade exports

Some `openclaw/plugin-sdk/*` subpaths ship as JavaScript-only facades without a `types` export condition. They are not a typed third-party contract, and a missing named export stops the whole plugin from loading.

Exports with published external importers are listed in the `plugin-sdk-private-runtime-shipped-exports` record, which allows removal after 2027-01-15. Examples: `readApprovalReactionDeliveryMetadata` from `approval-reaction-runtime`, web-search credential setters from `provider-web-search`, and `wrapWebContent` from `provider-web-fetch`. Move to a typed public subpath or keep a plugin-local copy.

### External-content wrapping helpers

`wrapExternalContent` and `wrapWebContent` (from `security-runtime`, `provider-web-fetch` and `provider-web-search`) and `externalContentStamp` are deprecated. Plugins that call them still load, but the wrappers return the text unchanged apart from special-token stripping, and search results no longer need the stamp. `buildResponsesSearchPayload` ignores `source`. Removal is after 2027-01-15. Return the text directly.

### Harness tool construction

| Deprecated (shipped 2026.9.8)                                        | Replacement                                                                                  | Removal  |
| -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | -------- |
| `createToolSurface`                                                  | `await params.hostCapabilities.createToolSurfaceAsync(options, bindingOptions?)` (harnesses) | Jan 2027 |
| `createOpenClawCodingTools` from `openclaw/plugin-sdk/agent-harness` | `await createOpenClawCodingToolsAsync(options?)` (non-harness callers)                       | Jan 2027 |

Each awaited call reads fresh exec policy. Ordinary exec-approval read errors use conservative deny defaults. Migration errors and authority loss reject construction; do not retry through the synchronous factory.

### WebSocket options and constructors

`websocket-runtime` keeps the `ws.ClientOptions` alias and `WebSocket` constructor signatures shipped in 2026.9.6. An incompatible change needs an approved, versioned SDK migration.

### Gateway worker environment creation

`context.workerEnvironmentService.create` on `GatewayRequestHandlerOptions` (`core`, `gateway-runtime`) keeps its 2026.9.5 positional arguments: `profileId`, `idempotencyKey`, `machineClass?`, `executionMode?`, `projectPath?`, `signal?`, `os?`, and `runSetupScript?`. Changing this needs an approved SDK migration.

### Gateway placement and publication readers

The Gateway context from `GatewayRequestHandlerOptions` (`core`, `gateway-runtime`) and `getPluginRuntimeGatewayRequestScope()` (`plugin-runtime`) keeps deprecated signatures until their announced removal release. Their native synchronous database paths are retired.

| Deprecated                                                                                           | Behavior now                                                                                                         | Replacement                                                                                         |
| ---------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `workerSessionPlacementService.get`, `getMany`                                                       | Read only committed in-process entries. A cold or invalidated entry throws. Absence is returned only when published. | `await getAsync`, `await getManyAsync`                                                              |
| `list`, `listForReconcile`, `listPendingWorkspaceResults`, `getWorkspaceResultReconcilingSessionIds` | Throw with the `Async` replacement name                                                                              | The matching `Async` method                                                                         |
| `retireSessionPlacement`, `clearLocalTurnClaimsAfterRestart`                                         | Throw with the `Async` replacement name                                                                              | The matching `Async` method                                                                         |
| `placementStandingGrants.resolveBinding`, `retain`, `validate`                                       | Throw migration-directed errors                                                                                      | The `Async` methods; `resolveAsync` combines binding and retained-parent validation                 |
| `githubPublicationService.deferOrphanedRequests()`                                                   | Keeps its `void` signature but fails at invocation                                                                   | `await deferOrphanedRequestsAsync()`                                                                |
| Other deprecated publication methods                                                                 | Keep signatures for migration discovery and fail with replacement guidance                                           | See [GitHub publication](/plugins/sdk-migration/how-to-migrate#await-github-publication-operations) |
| `githubPublicationService.read(requestId)`, `personalStatus(...)`                                    | Throw                                                                                                                | `await readAsync`, `await personalStatusAsync`, same arguments                                      |

Immediately before transport, await `consumeAsync`, then call synchronous `consume` for the final receipt and expiry check. Custom service objects keep their own contracts. See [placement preparation](/plugins/sdk-migration/how-to-migrate#await-placement-preparation).

These OAuth methods still return their synchronous results:

| Deprecated                                           | Replacement                                      |
| ---------------------------------------------------- | ------------------------------------------------ |
| Managed OAuth `cancelAuthorization`, `retireProfile` | `cancelAuthorizationAsync`, `retireProfileAsync` |
| Personal OAuth `cancelAuthorization`, `disconnect`   | `cancelAuthorizationAsync`, `disconnectAsync`    |

### Approval callback timing

The deprecated `GatewayRequestHandlerOptions.sessionMutationCommitGuard` callback keeps its signature for approval requests. It runs before the commit, and a throw rolls back that write. It can inspect live host authority but not tentative rows. Use host-bound `api.runtime.gateway.request` approval methods instead.

### Channel pairing allowlists

| Deprecated (Oct 3, 2026)                                                   | Replacement                                                                        | Warning                          | Removal  |
| -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | -------------------------------- | -------- |
| `readChannelAllowFromStoreSync` from `openclaw/plugin-sdk/channel-pairing` | `await readChannelAllowFromStore` (same channel, environment, optional account ID) | `channel-pairing-sync-allowlist` | Jan 2027 |

Account normalization, entry ordering, and ingress policy are unchanged. Ingress blocks requests on read failure.

### Inbound envelope timestamps

| Deprecated (shipped 2026.9.8)                                           | Replacement                                                                                                                                | Removal  |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | -------- |
| `readSessionUpdatedAt` (SDK subpath or `runtime.channel.session`)       | `await readSessionUpdatedAtAsync` from `openclaw/plugin-sdk/session-store-runtime` or `runtime.channel.session`                            | Jan 2027 |
| Synchronous envelope APIs and callback-based `inbound-envelope` helpers | `await createChannelInboundEnvelopeBuilderAsync` or `resolveInboundSessionEnvelopeContextAsync` from `openclaw/plugin-sdk/channel-inbound` | Jan 2027 |
| `dispatchInboundDirectDmWithRuntime`                                    | `dispatchInboundDirectDm`                                                                                                                  | Jan 2027 |

Resolve the route through `resolveAgentRoute` from `openclaw/plugin-sdk/routing` first. Create a fresh builder for each inbound message; its formatter is synchronous. `previousTimestamp: null` still suppresses timestamps for history entries.

### Combined session-store reads

<a id="session-transcript-search-views" />

| Deprecated                           | Replacement                                                                                       | Removal  |
| ------------------------------------ | ------------------------------------------------------------------------------------------------- | -------- |
| `loadCombinedSessionStoreForGateway` | `await loadCombinedSessionStoreForGatewayAsync` from `openclaw/plugin-sdk/session-transcript-hit` | Jan 2027 |

The async method returns the same full entries and excludes incognito sessions.

### Progress card handoff

| Deprecated (Oct 6, 2026)                                                                               | Replacement                 | Removal |
| ------------------------------------------------------------------------------------------------------ | --------------------------- | ------- |
| `ReplyDispatchRuntimeInfo.adoptProgressContinuation(receipt)` from `openclaw/plugin-sdk/reply-runtime` | `adoptProgressDraft(draft)` | Later   |

With `adoptProgressDraft`, progress adapters keep the card and its rendering; the host pushes prepared items and retires the card once. See [progress card handoff](/plugins/sdk-channel-plugins/status-and-media#progress-card-handoff). The receipt type stays source-compatible, but the host never offers a receipt, so old adapters keep ordinary waiting-reply delivery.

### Watched-session harness context

| Deprecated (Oct 3, 2026)                                                              | Replacement                                                 | Removal  |
| ------------------------------------------------------------------------------------- | ----------------------------------------------------------- | -------- |
| `buildWatchedSessionsHarnessContext` from `openclaw/plugin-sdk/agent-harness-runtime` | `await prepareWatchedSessionsHarnessContext` (same subpath) | Jan 2027 |

Pass the same prompt inputs and a required `assertCurrent` callback bound to the current host capability and attempt cancellation. It must throw when that authority is no longer current.

### Reply tool authority preparation

The `reply-tool-authority-sync-preparation` record (October 4, 2026) covers the synchronous fingerprint, projection, binding, and V2 queue methods on `EmbeddedRunAttemptParams.replyOperation` and `AgentHarnessAttemptParams.replyOperation`. They shipped in 2026.9.8. Removal: Jan 2027. Use the [awaited reply tool authority](/plugins/sdk-migration/how-to-migrate#await-reply-tool-authority).

- Snapshot literals with only `fingerprint` and `project` stay valid. Awaited companions are optional for snapshots, external V2 backends, question claims and cancellation, and custom question dispatchers.
- An earlier prepared fingerprint never replaces current authority.
- Legacy V1 backends keep unbound run-owned input. Caller-bound input needs V2.
- Native session binding authorities keep `withCurrent`. Optional `withPreparedCurrent` adds fresh tool policy.

### Harness attempt result migration

`EmbeddedRunAttemptResult` from `openclaw/plugin-sdk/agent-harness-runtime` requires the `terminal` field (2026.8.1 and later). Source that constructs results with legacy fields such as `aborted`, `timedOut`, and `promptError` must migrate.

While you migrate, use `AgentHarnessAttemptResult` from the same subpath. That union accepts both shapes, and the host normalizes legacy results. Consumers must narrow it before they read it.

### Session observer and progress visibility

The `session-observer-progress-sync-reads` record (October 4, 2026) covers `context.sessionObserver.handleEvent`, `getCompanionSnapshot`, and `dispose`, the `PluginHookReplyDispatchEvent.shouldSendToolSummaries` and `shouldSendFullToolDetails` booleans, and `GetReplyOptions.onVerboseProgressVisibility`. Removal: Jan 2027. The ACP hook helper still accepts boolean-only events. Use the [awaited replacements](/plugins/sdk-migration/how-to-migrate#await-session-observer-and-progress-visibility).

### Mention Inbox persistence

The `mention-inbox-sync-persistence` record keeps five TypeScript signatures until their announced stable removal release: `mentionInbox.validateRecipients`, `list`, `dismiss`, `invalidate`, and `recordCommittedInput`. `list` and `dismiss` return `UNAVAILABLE`, and `invalidate` throws. A queued `recordCommittedInput` can be lost on an abrupt exit. See [awaited Mention Inbox operations](/plugins/sdk-migration/how-to-migrate#await-mention-inbox-operations).

### Personal model-account control plane

The `model-account-connect-sync-persistence` record (October 3, 2026) covers the synchronous `modelAccountConnectService` methods `listLinks`, `link`, `unlink`, `list`, `select`, `status`, and `cancel`. The `{ owner: string; assertCurrent: () => void }` action shape stays. Removal: Jan 2027. Use the matching `Async` methods; see [personal model-account operations](/plugins/sdk-migration/how-to-migrate#await-personal-model-account-operations).

### Awaited session persistence

The `session-manager-sync-persistence`, `extension-session-sync-persistence`, and `provider-replay-sync-persistence` records (October 1, 2026) cover the synchronous transcript contracts. Removal: Jan 2027. Synchronous incognito persistence refuses access and names its replacement. See the [session persistence migration](/plugins/sdk-migration/how-to-migrate#await-session-transcript-persistence).

### Reply run-start transcript facts

| Deprecated (shipped 2026.9.8)                                                                                          | Replacement                                                                        | Removal  |
| ---------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | -------- |
| `onAgentRunStart(runId, executionIdentityToken?, options?) => unknown`, with optional fourth transcript-facts argument | `GetReplyOptions.onPreparedAgentRunStart` from `openclaw/plugin-sdk/reply-runtime` | Jan 2027 |

`onPreparedAgentRunStart` is also provided to `reply_dispatch` hooks. It receives one `PreparedAgentRunStart` with `runId`, optional `executionIdentityToken` and `options`, and required `transcriptStart` facts (`null` when there is no transcript). Prepare the transcript boundary before you call it.

Forward the complete object and return the callback's result synchronously. To take completion ownership, return `"reply-dispatch"` synchronously; a Promise does not transfer ownership.

### Agent execution preparation compatibility

Record `agent-execution-preparation-released-signature`: Active. `openclaw/plugin-sdk/sqlite-runtime.openOpenClawAgentSqliteWorkerStore` keeps the `prepare(source, signal?) => Promise<void>` contract from `v2026.10.1-beta.1`, and accepts the `v2026.9.9` execution object shape. `capturePreparedGenerationClaim` stays in parameter-derived types.

### ACP metadata binding compatibility

| Surface in `openclaw/plugin-sdk/acp-runtime`                                                            | Status                                                                                                                                 |
| ------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| One-argument `readAcpSessionEntryAsync` (`v2026.9.8`)                                                   | Active (`acp-session-metadata-released-signatures`)                                                                                    |
| ACP manager `loadSessionEntryAsync` and `upsertSessionMeta` one-argument callbacks with Promise results | Active (`acp-session-metadata-released-signatures`)                                                                                    |
| Synchronous `readAcpSessionEntry` (`v2026.9.4`)                                                         | Deprecated (Jan 2027). Await `readAcpSessionEntryAsync`. Warns once per plugin and ACP-session family per process as `DEP_PLUGIN_SDK`. |

### Memory session binding compatibility

Record `memory-session-released-signatures`: Active. `openclaw/plugin-sdk/memory-core-host-engine-sessions` keeps `buildSessionEntry(path, options?)`, `listSessionTranscriptCorpusEntriesForAgent(agentId, options?)`, and `readSessionResetRecallCutoff(scope)`, with their Promise results and the synchronous `onTranscriptMessage(message, observedAt)` observer. Pass `options.config` to corpus discovery to use your prepared config instead of the host's.

### Session upstream-link writes

| Deprecated (released `v2026.9.8`)                                                             | Replacement                            | Removal  |
| --------------------------------------------------------------------------------------------- | -------------------------------------- | -------- |
| `upsertSessionUpstreamLink` from `openclaw/plugin-sdk/session-catalog`                        | `await upsertSessionUpstreamLinkAsync` | Jan 2027 |
| `deleteSessionUpstreamLink` from `openclaw/plugin-sdk/session-catalog`                        | `await deleteSessionUpstreamLinkAsync` | Jan 2027 |
| `prepare().link(input)` on the production-private `agent-harness-session-runtime` initializer | `await linkAsync`                      | Jan 2027 |

Record: `session-upstream-links-sync-persistence`. See [await session upstream links](/plugins/sdk-migration/how-to-migrate#await-session-upstream-links).

### Native session generation authority

The production-private `agent-harness-session-runtime` subpath keeps the contracts used by official harness packages released with 2026.9.8. It is not a public SDK.

| Deprecated                                                                | Replacement                                                                                |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `captureNativeSessionGenerationAuthority`                                 | `await retainNativeSessionGenerationAuthority`                                             |
| `resolveNativeSessionBinding`, `resolveNativeSessionBindingWithAuthority` | `await resolvePreparedNativeSessionBinding`                                                |
| `NativeSessionGenerationOperations` (two-argument `adopt` and `reclaim`)  | `NativeSessionGenerationOperationsV2`, `await reclaimNativeSessionGenerationWithAuthority` |

`resolvePreparedNativeSessionBinding` awaits its `readBinding` callback and returns `{ binding, authority, release }`. Release the capture after final effects and cleanup. `NativeSessionGenerationOperationsV2` mutation callbacks accept `(expectedPreviousSessionId, authority)`. Use `authority.withCurrent` to admit synchronous native actions; `assertCurrent` checks lifecycle only.

### Model-provider result compatibility

`openclaw/plugin-sdk/models-provider-runtime` keeps the `ModelsProviderData` shape and `buildModelsProviderData` signature from `v2026.7.1-2` until an approved SDK-breaking boundary.

| API                                                         | Use                                                                                                                                                                         |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `buildPreparedModelsProviderData`                           | Forward model selections. The result includes the required `modelCatalog` with selected physical-route metadata. Carry prepared rows forward; do not rebuild them from IDs. |
| `getModelsRuntimeChoices(data, provider, model)`            | Runtime choices for a selected model. Omit `model` for the provider's browsing union, which does not authorize a runtime for every model.                                   |
| `prepareSyntheticAuth` with `nativeAuth: { runtime, mode }` | Publish native login presence. `mode` is `api-key`, `oauth`, or `token`.                                                                                                    |

Both builders can return partial results. `pendingProviders` lists providers still refreshing; call the builder again when the menu reopens. Pass `sessionEntry` when you browse for a session, so its profile preference, pin, and runtime override apply.

`getModelsRuntimeChoices` returns the eligible choices, an empty array when no runtime is permitted, or `undefined` when unknown: no observation, the older result shape, or `data.isCurrent()` reports retired data. Never replace a result with a provider default. Refresh retired data through its catalog, and revalidate the selection through the normal command owner.

`nativeAuth` applies only to the named runtime. It does not supply a bearer credential or authorize importing one. Use the optional `pluginRoot` context to resolve the declared dependency from that plugin's installation.

### Memory session inventory readers

Replacements are in `openclaw/plugin-sdk/memory-core-host-engine-sessions` unless noted.

| Deprecated                                   | Replacement                                                                         | Removal  |
| -------------------------------------------- | ----------------------------------------------------------------------------------- | -------- |
| `loadArchivedSessions` (Oct 1, 2026)         | `await loadArchivedSessionsAsync`                                                   | Jan 2027 |
| `resolveMemorySessionTargets` (Oct 1, 2026)  | `await resolveMemorySessionTargetsAsync`                                            | Jan 2027 |
| `loadMemorySessionMetadata`                  | `await loadMemorySessionMetadataAsync`, `await loadMemorySessionMetadataBatchAsync` | Jan 2027 |
| Synchronous batch transcript statistics      | `await readTranscriptStatsBatchReadOnlyAsync`                                       | Jan 2027 |
| Synchronous individual transcript statistics | `await readTranscriptStatsAsync` from `session-store-runtime`                       | Jan 2027 |
| `statSessionEntrySync`                       | `await statSessionEntry`                                                            | Jan 2027 |

Incognito targets refuse synchronous storage access with `IncognitoSessionSyncAccessError`; await the replacement it names. Archive discovery returns nothing for incognito, and private transcripts are not added to the durable Memory corpus.

### Memory read missing results

Memory managers return `status: "ok"` for successful excerpts, including empty files and ranges, and `status: "not_found"` when an allowed file is missing. A statusless result from an older external manager is treated as `status: "ok"` until an announced stable removal release. New producers must emit `not_found`.

### Runtime config snapshot reads

| Deprecated                                                                                   | Replacement                                                                                                                | Removal  |
| -------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | -------- |
| `runtime-config-snapshot.getRuntimeConfig`, `memory-core-host-runtime-core.getRuntimeConfig` | `readRuntimeConfig` for a prepared snapshot, or `await captureRuntimeConfigAsyncReader()()` at a cold preparation boundary | Jan 2027 |

### Config record migrations

`mergeMissing(canonical, legacy)` from `openclaw/plugin-sdk/runtime-doctor-migrations` fills undefined fields without replacing authored values, arrays, nulls, or scalars.

- It fills nested records in place and assigns missing values by reference. Clone the input if the migration must not share it.
- It skips undefined values and `__proto__`, `prototype`, and `constructor` keys at each merged level, but does not sanitize newly assigned subtrees.

### Plugin state migration declarations

Bundled plugins list every migration under `doctorContract.stateMigrations` in `openclaw.plugin.json` and export the matching `stateMigrations` array from their doctor-contract artifact. Keep IDs, order, `doctorOnly` flags, and phases identical. Copied-state planning refuses migrations from installed external plugins. The legacy value `true` still works for non-planning Doctor flows.

From `openclaw/plugin-sdk/runtime-doctor-migrations`:

| Helper or field                                                                      | Use                                                                                                                                                                                                |
| ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `definePluginDoctorMigrationFromPlans(...)`                                          | Plan-based migrations. Keeps move, copy, preview, and plugin-state import behavior.                                                                                                                |
| `sqliteOnly: { family: "state" }` on `PluginDoctorStateMigration`                    | Legacy SQLite migrations (or another configurable database family). Optional `postgresNote` explains retained legacy artifacts or rebuilding from authoritative sources.                           |
| `collectBackupResources` callback                                                    | Read-only backup inventory. Return absolute paths with kind `sqlite`, `file`, or `directory`, including destinations that do not exist yet.                                                        |
| `defineLegacyJsonStateMigration(...)`                                                | Single-file imports. Skips missing sources (`ENOENT`) and values the plugin parser rejects with `null`.                                                                                            |
| `defineRetiredPluginStateMigration({ id, label, intermediateVersion, findSources })` | Formats outside the [supported upgrade window](/gateway/doctor/config-migrations#retention-policy). Optional `recoveryInstructions`; `assertSupportedState(input, sources?)` at runtime admission. |
| `phase: "after-session-repair"`                                                      | Migrations that need repaired session ownership evidence.                                                                                                                                          |
| `inspectCronJobs`, `repairCronJobs(inventory, changes)` context methods              | Explicit cron migrations for trusted bundled and official plugins.                                                                                                                                 |

- **`sqliteOnly`:** before a port to PostgreSQL, the host refuses pending work with `openclaw doctor --fix` guidance. When the family already uses PostgreSQL, the host skips the migration.
- **`collectBackupResources`:** never open a writable store or run the migration. When `requireLocalResources` is true, reject remote or unlisted data. Return an explicit empty list when there are no extra resources; a missing callback gives an `undeclared-migration-resources` warning.
- **`defineLegacyJsonStateMigration`:** other read errors and invalid JSON become Doctor warnings. The source stays untouched so the operator can fix it and retry.
- **`defineRetiredPluginStateMigration`:** supply absolute candidate paths or `{ directory, prefix?, suffix }` selections. It checks existence without parsing. Doctor names the intermediate release and retained files.
- **`after-session-repair`:** Doctor detects these, and `--fix` applies them after session repair. The context provides `readPluginStateEntriesInKeyRange`, `readSessionIdentityEvidenceBatch`, and, during a repair, `deletePluginStateEntriesIfUnchanged`. Keep rows with unknown or ambiguous ownership.
- **Cron jobs:** `inspectCronJobs` returns raw definitions from every partition without creating storage. `repairCronJobs` works only during offline repair. It saves a verified SQLite backup, rechecks the definitions, and applies all changes in one transaction, reporting `changed` and `backupPath`. Keep ambiguous rows. Older hosts can omit both methods.

These helpers follow the [native-plugin trust model](/plugins/architecture#execution-model): plugins run with host privileges and are not isolated from each other.

Deprecated but still supported for external plugins: the setup-entry `legacyStateMigrations` option and feature flag, `setupFeatures.legacyStateMigrations`, `BundledChannelLegacyStateMigrationDetector`, and `ChannelPlugin.lifecycle.detectLegacyStateMigrations`. The adapter is removed after OpenClaw 2027.1 only when a published-plugin sweep finds no remaining users.

### AuthStorage SQLite migration

| API                                         | Status                                                                                                                                                                                             |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `await AuthStorage.forAgentAsync(agentDir)` | Standard constructor. Persists provider-default credentials in the agent's auth-profile rows and never creates `auth.json`. Harness plugins receive the prepared instance as `params.authStorage`. |
| `AuthStorage.create(authPath)`              | Deprecated, Jan 2027. Emits `AUTH_STORAGE_CREATE_DEPRECATED`. The path only derives the owning agent directory; it reads and writes the auth-profile database, not the named JSON file.            |
| `FileAuthStorageBackend`                    | Internal, not exported from `openclaw/plugin-sdk/agent-sessions`. Emits `FILE_AUTH_STORAGE_BACKEND_DEPRECATED` and never reads or writes the legacy file.                                          |

### Auth display-path compatibility

`resolveAuthStorePathForDisplay` is supported through 2026-12-31 and removed in the first January 2027 stable release, with no public async replacement. Display provider and profile identifiers instead. Bundled plugins can await `AuthStorage.resolvePathForDisplayAsync` from the private `openclaw/plugin-sdk/agent-sessions` surface. `resolveProviderAuthProfileMetadataAsync` returns identifiers, not a path.

### Dated compatibility records

If a manifest field is still accepted, keep using it until docs and diagnostics say otherwise. Existing plugins should not break during ordinary minor releases.

Unless the table lists a later date, these records use 2026-10-01 as the earliest review date. Removal still needs the condition in the last column. The October 1 families are `removal-pending` while those migrations are unverified.

| Compatibility code                                | Replacement                                                       | Removal condition                                                                                                    |
| ------------------------------------------------- | ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `plugin-sdk-broad-runtime-barrels`                | Focused capability subpaths                                       | No bundled or published imports of the seven enumerated broad barrels remain.                                        |
| `plugin-sdk-provider-owned-helper-shims`          | Provider-local auth/model/replay/OAuth/stream APIs                | Every enumerated helper is migrated in official providers and absent from published plugins.                         |
| `message-presentation-legacy-bridges`             | `MessagePresentation` and channel presentation renderers          | Producers and official channel packages no longer emit or read legacy interactive replies.                           |
| `plugin-sdk-focused-compat-aliases`               | The focused replacement named by each `@deprecated` annotation    | Every enumerated alias has zero bundled and published readers.                                                       |
| `agent-harness-terminal-result-aliases`           | `AgentHarnessAttemptResult.terminal` and `visibleReplies`         | Harness plugins no longer read legacy terminal booleans or `sourceVisibleReplies`.                                   |
| `official-plugin-export-aliases`                  | Presentation renderers and host-owned Discord timeout behavior    | Minimum supported official plugin packages no longer import the aliases.                                             |
| `memory-host-compatibility-aliases`               | Current memory cache/FTS tables                                   | Supported artifacts no longer pass table overrides, and legacy table data remains preserved.                         |
| `plugin-runtime-api-compat-aliases`               | Namespaced plugin APIs and focused runtime methods                | All enumerated flat API/runtime aliases have no readers.                                                             |
| `plugin-provider-manifest-compat-aliases`         | Manifest-owned kind/setup metadata and model catalog registration | Providers no longer publish runtime kind or legacy catalog hooks.                                                    |
| `agent-harness-credential-prompt-string-argument` | Options object `{ controlToolsAvailable }`                        | Deprecated since 2026-09-09; removal is pending after 2026-11-30 until a published-plugin sweep verifies migrations. |

For `sourceVisibleReplies`, migrate to [`deliveryDefaults.visibleReplies`](/plugins/sdk-agent-harness/sessions-and-results#harness-delivery-defaults). July 2026 `@openclaw/codex` plugins still use the old field.

**Removed exports.** Update plugins that import these before you update the host. The removals do not change stored config, credentials, cache entries, or session data.

| Removed                                                                                                                                 | Use instead                                                                                                                                                                                                                                |
| --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `DEFAULT_COPILOT_API_BASE_URL`, `deriveCopilotApiBaseUrlFromToken`, `resolveCopilotApiToken`, `CachedCopilotToken` from `provider-auth` | Registered auth hooks. The GitHub Copilot plugin owns authentication and account endpoint resolution, not the retired `/v2/token` exchange. `normalizeGithubCopilotDomain` stays available. The plugin's authentication flow is unchanged. |
| Private memory-host `loadConfig` re-exports                                                                                             | `readRuntimeConfig` or caller-provided config; cold entrypoints await `captureRuntimeConfigAsyncReader()()`.                                                                                                                               |
| Eight stream and replay hook constants (below)                                                                                          | `buildProviderStreamFamilyHooks` from `provider-stream-family` or `buildProviderReplayFamilyHooks` from `provider-model-shared`                                                                                                            |

| Removed constant                   | Constructor argument               |
| ---------------------------------- | ---------------------------------- |
| `GOOGLE_THINKING_STREAM_HOOKS`     | `"google-thinking"`                |
| `KILOCODE_THINKING_STREAM_HOOKS`   | `"kilocode-thinking"`              |
| `MINIMAX_FAST_MODE_STREAM_HOOKS`   | `"minimax-fast-mode"`              |
| `OPENAI_RESPONSES_STREAM_HOOKS`    | `"openai-responses-defaults"`      |
| `OPENROUTER_THINKING_STREAM_HOOKS` | `"openrouter-thinking"`            |
| `TOOL_STREAM_DEFAULT_ON_HOOKS`     | `"tool-stream-default-on"`         |
| `ANTHROPIC_BY_MODEL_REPLAY_HOOKS`  | `{ family: "anthropic-by-model" }` |
| `OPENAI_COMPATIBLE_REPLAY_HOOKS`   | `{ family: "openai-compatible" }`  |

The stream constants are removed from both `provider-stream` and `provider-stream-family`. These hook aliases stay, because published `2026.7.1` and `2026.7.33` through `2026.7.35` packages import them:

| Alias                             | Subpaths                                    | Published readers         |
| --------------------------------- | ------------------------------------------- | ------------------------- |
| `MOONSHOT_THINKING_STREAM_HOOKS`  | `provider-stream`, `provider-stream-family` | Moonshot providers        |
| `NATIVE_ANTHROPIC_REPLAY_HOOKS`   | `provider-model-shared`                     | Anthropic Vertex provider |
| `PASSTHROUGH_GEMINI_REPLAY_HOOKS` | `provider-model-shared`                     | Kilocode provider         |

### Published channel setup compatibility

Published Slack, Discord, Signal, and Microsoft Teams packages through `2026.7.1` import channel config schemas from `openclaw/plugin-sdk/bundled-channel-config-schema`. Slack and Discord also import two helpers from `openclaw/plugin-sdk/setup-runtime`. All six exports stay until the minimum supported versions of these plugins no longer import them. New and republished plugins should own their schemas and setup policy:

| Deprecated                               | Replacement                                                                 |
| ---------------------------------------- | --------------------------------------------------------------------------- |
| Channel-specific config schemas          | `buildChannelConfigSchema` from `openclaw/plugin-sdk/channel-config-schema` |
| `createLegacyCompatChannelDmPolicy`      | `createChannelDmPolicy` from `openclaw/plugin-sdk/channel-dm-policy`        |
| `promptLegacyChannelAllowFromForAccount` | `promptResolvedAllowFrom` from `openclaw/plugin-sdk/setup-runtime`          |

### Channel setup input field compatibility

`ChannelSetupInput` permanently types only the cross-channel setup envelope. Channel-specific fields stay typed in a deprecated tier, and each one is deleted when no published plugin reads it. Runtime input objects are unchanged.

Declare your channel's fields in a plugin-local type that intersects `ChannelSetupInput`, or narrow them through your setup schema. Declare `singleAccountKeysToMove`, with an empty array when you need no extra promotion keys. Six common keys and the setup-only `rooms` key remain in the shared fallback.

Record `plugin-sdk-channel-setup-input-fields` (owner `channel`) has `removeAfter: 2026-10-01`, which starts a review.

#### Verifying readers

1. Page through `https://clawhub.ai/api/v1/packages?family=code-plugin&limit=100` with each `nextCursor`, and keep packages whose `categories` include `channels`.
2. Add npm candidates from `npm search --json --searchlimit=1000 "openclaw channel plugin"`. Add source-only candidates from GitHub code searches for `openclaw/plugin-sdk/channel-setup`, `openclaw/plugin-sdk/setup`, and `openclaw/plugin-sdk/core`.
3. Resolve each candidate's latest published version. Run `npm pack <package>@<version> --json --pack-destination <temp-dir>`, unpack it, and inspect shipped `dist` JavaScript and declarations for direct or destructured field reads. Download the ClawHub artifact when a package has no npm release.
4. Record package, version, field or promotion key, and matching file. A field or key is deletable only when no published plugin artifact reads it. Keep the reader names in the code comments beside the retained field and key lists synchronized with the sweep.

#### Boundary report

Audit the migration queue with `pnpm plugins:boundary-report`. `pnpm plugins:boundary-report:ci` runs with the compatibility fail flag.

| Flag                                                    | Effect                                                                                             |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `--summary` (or `pnpm plugins:boundary-report:summary`) | Compact counts instead of full detail.                                                             |
| `--json`                                                | Machine-readable report.                                                                           |
| `--owner <id>`                                          | Filter to one compatibility owner.                                                                 |
| `--fail-on-eligible-compat`                             | Exit non-zero for dated `deprecated` records starting at 00:00 UTC on the day after `removeAfter`. |

| Record state                         | When it changes                                                                                                                 |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| `deprecated` with `removeAfter`      | `removeAfter` is the final compatibility day. `2026-09-01` becomes eligible at `2026-09-02T00:00:00Z` and trips the fail flag.  |
| `removal-pending` with `removeAfter` | Due for review at 00:00 UTC on its `removeAfter` date. Reported with blockers. Does not trip the fail flag.                     |
| `stable-deprecation-period` gate     | The owner prepares an ordinary stable release window. `removeAfter` stays unset until the final date is approved and announced. |
| Neither `removeAfter` nor a gate     | Reported as `no-date` and stays ineligible.                                                                                     |

No state authorizes automatic removal, and reader references in the report are triage signals, not published-artifact proof.

### TTS preference resolution

| Deprecated                                       | Replacement                                                                                                            | Record                            | Removal  |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- | --------------------------------- | -------- |
| `resolveTtsPrefsPath(config)` (returns `string`) | `await resolveTtsPrefsPathAsync(config)` from `openclaw/plugin-sdk/agent-runtime` or `openclaw/plugin-sdk/tts-runtime` | `tts-preferences-sync-resolution` | Jan 2027 |

Explicit config and environment paths keep their precedence. `buildTtsSystemPromptHint(config, agentId, options)` stays synchronous; pass prepared preferences to avoid state-store reads. The async `maybeApplyTtsToPayload` prepares preferences when none are supplied. Removal also requires migration of published plugin readers. See [TTS prompts](/plugins/sdk-migration/async-transcript-and-tts#tts-prompts).

### Media legacy projection

The `media-legacy-projection` record covers the old parallel media fields, payload builders, hook metadata aliases, and template names. Its `removeAfter` date is **2026-10-01**, and it stays `removal-pending` until a published-plugin sweep is clean.

| Deprecated                                                                                                                                   | Replacement                                                                                                                         |
| -------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `MediaPath`, `MediaUrl`, `MediaType`, `MediaPaths`, `MediaUrls`, `MediaTypes`, `MediaTranscribedIndexes`, `MediaWorkspaceDir`, `MediaStaged` | Ordered facts from `toInboundMediaFacts` (`openclaw/plugin-sdk/channel-inbound`)                                                    |
| Singular and plural media properties in hook `event.metadata`                                                                                | `event.media` in `inbound_claim` and `message_received` hooks                                                                       |
| `{{MediaPath}}`, `{{MediaUrl}}`, `{{MediaType}}`, `{{MediaDir}}`                                                                             | `{{AttachmentPath}}`, `{{AttachmentUrl}}`, `{{AttachmentContentType}}`, `{{AttachmentDir}}`; `{{AttachmentIndex}}` for position     |
| `openclaw/plugin-sdk/agent-media-payload` and `buildAgentMediaPayload(...)`                                                                  | `getAgentScopedMediaLocalRoots(...)` or `getAgentScopedMediaLocalRootsForSources(...)` from `openclaw/plugin-sdk/media-local-roots` |
| `buildChannelInboundMediaPayload` (`channel-inbound`)                                                                                        | Pass ordered media facts directly. The export stays for this window; the `buildChannelTurnMediaPayload` alias is removed.           |

```ts
import { toInboundMediaFacts } from "openclaw/plugin-sdk/channel-inbound";

const media = toInboundMediaFacts([
  { path: saved.path, url: nativeUrl, contentType: saved.contentType, messageId },
]);

const ctx = finalizeInboundContext({ Body: caption, media });
```

If remote media is not staged locally, `event.mediaStagingPending` is set. Use `event.originalMedia` for identity and diagnostics, and wait for `event.media`.

### Cron store path resolution

| Deprecated                                       | Replacement                                                                                 | Record                 | Removal  |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------- | ---------------------- | -------- |
| `resolveCronStorePath(storePath?)` (synchronous) | `await resolveCronStorePathAsync(storePath?)` from `openclaw/plugin-sdk/cron-store-runtime` | `cron-store-sync-path` | Jan 2027 |

Resolve the path before you call `loadCronStore` or `saveCronStore`. An explicit path still takes precedence.

### Web search provider lists

| Deprecated                                    | Replacement                                              | Removal  |
| --------------------------------------------- | -------------------------------------------------------- | -------- |
| `runtime.webSearch.listProviders({ config })` | `await runtime.webSearch.listProvidersAsync({ config })` | Jan 2027 |
