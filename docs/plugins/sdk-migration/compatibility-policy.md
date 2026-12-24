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

When a plugin API is replaced, the old form normally keeps working, warns, and names its replacement. It is removed in an announced stable release.

**Removal column values:**

| Value    | Meaning                                                                                                                                                       |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Jan 2027 | Synchronous SQLite window. Supported through **2026-12-31**, the final compatibility day. Removed in the **first January 2027 stable release**, no SDK major. |
| Later    | Deprecated. Removed in an announced later stable release, after a separately announced window and explicit maintainer approval. No date is set.               |
| Active   | Supported. No deprecation warning and no required migration. A break needs a separately approved and announced compatibility window.                          |

See the [synchronous SQLite APIs](/plugins/sdk-migration/sqlite-async) for the complete member list and the [removal timeline](/plugins/sdk-migration/removal-timeline) for dates.

Unless a record says otherwise:

- Deprecated methods keep their signatures, results, and timing until removal.
- Awaited replacements take the same arguments. Missing stores return an empty or `undefined` result, and read failures propagate.
- Warnings fire on use, not on import: once per plugin and API family (for SQLite, per method) in each Gateway process. The code is `DEP_PLUGIN_SDK` or `DEP_SESSION_PERSISTENCE` unless a record names another.
- A prepared value or snapshot never grants current session, channel, or caller authority.
- Migrations do not change schemas, stored data, or retention.

### Workspace memory cutover

OpenClaw 2026.12.18 and 2026.12.19 shipped five exports from
`openclaw/plugin-sdk/agent-workspace-runtime` that are absent from the newer host:
`AgentWorkspaceMemoryCopyV1`, `admitAgentWorkspaceMemoryResource`,
`listAgentWorkspaceMemoryResourceIds`, `normalizeMemoryArtifactRelativePath`, and
`withAgentWorkspaceMemoryCopy`.

OpenShell 2026.12.18 and 2026.12.19 import three of these names. Before switching
hosts, verify that the installed provider no longer imports them. If the plugin is
pinned or its update fails, keep the matching host and plugin together. A successful
host update alone does not confirm that the plugin can load.

Provider authors should use ordinary workspace access and own staged publication.
Calling the old copy callback directly does not preserve its validation and rollback
guarantees. This exception does not cover other exports or later SDK inventories.

### Session-controller cutover exception

These three approved breaks are immediate, with no alias or deprecation window:

| Change                                                                          | Effect                                                                                                                        |
| ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Session-keyed `setActiveEmbeddedRun(...)` needs a host-admitted harness attempt | Unadmitted calls throw `AgentHarnessPreflightError` with code `SESSION_CONTROLLER_ADMISSION_REQUIRED` and migration guidance. |
| Gateway handler context has no `chatAbortControllers` or `chatQueuedTurns` maps | Compose authorized Gateway methods and read session projections instead of mutating session ownership.                        |
| `AgentTurnStartOwner.observe()` uses `startDeadlineAtMs`, not `expiresAtMs`     | `startDeadlineAtMs` is the deadline for execution to start. It is optional and nullable.                                      |

Reading a removed map or the old property fails with code `PLUGIN_CAPABILITY_REMOVED`. Follow the [session-controller migration](/plugins/sdk-migration#session-keyed-harness-registration) before you upgrade.

`abortAndDrainAgentHarnessRun` with `forceClear: true` revokes the captured writer's authority. `forceCleared: true` means cleanup succeeded; it stays false when the writer cannot be revoked safely. `drained` stays false while the backend is still settling.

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

The deprecated policy applies only to the original external request, including its queue time. It does not refresh on config changes and does not pass to a new delegation. The host calls the replacement adapters when execution starts, with current configuration and the authenticated sender, account, and conversation.

### Harness deletion companions

| Deprecated                                              | Replacement                                                                                                                    | Removal  |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | -------- |
| Unbound `AgentHarnessSessionDeletionMutation` callbacks | `createNativeSessionCommitFinalizer` from `openclaw/plugin-sdk/agent-harness-session-runtime` for best-effort external cleanup | Jan 2027 |

For durable deletion and context resets, the Gateway runs `commit` only after the change is confirmed and skips `rollback`. Offline maintenance, incognito deletion, and incognito resets can still roll back. A failed legacy callback logs a warning and does not undo the deletion. Cleanup must tolerate an absent session and be safe to retry.

### Retained helper contracts

| Surface                                                                                          | Status                                                                                                                                                                                                                                                                                |
| ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Question-reaction helpers in `openclaw/plugin-sdk/question-gateway-runtime`                      | Active. No removal date.                                                                                                                                                                                                                                                              |
| `openclaw/plugin-sdk/sandbox.resolveSandboxRuntimeStatus`                                        | Deprecated (Later). Await `resolveSandboxRuntimeStatusAsync`, or call `resolvePreparedSandboxRuntimeStatus` with a selected full session entry (or `null` for known absence). Warns once per plugin as `sandbox-runtime-status`.                                                      |
| Old transcript lock functions, `prepareMessageAfterIdempotencyCheck`, `beforeFreshMessageCommit` | Jan 2027. Records `transcript-lock-sync-message-preparation` and `transcript-strict-sync-message-preparation`. Use [`preparation.prepareMessage`, `preparation.source`, and `withSessionTranscriptWrite`](/plugins/sdk-migration/how-to-migrate#await-locked-transcript-preparation). |
| `text-chunking` `isInsideCode`                                                                   | Accepts positional `CodeRegion` inputs with `start` and `end`. `findCodeRegions` results also carry `block` metadata; your own ranges do not need it.                                                                                                                                 |

Mark runtime context on text messages with `runtimeContext: {}`, and map `runtimeContextCarrierRetained` to `runtimeContext.retained`. Workers through 2026.9.35 need `runtimeContextCarrier: true`, and 2026.10.1 reads either, so write both while your [plugin API floor](/plugins/manifest/package-json) includes 2026.9.7.

For new question integrations, declare [`agentPrompt.questionInputMode`](/plugins/sdk-channel-plugins#what-your-plugin-owns) or let the agent ask in plain text. Native controls use `questionGatewayRuntime.resolveOption` with `version: 2` and the verified channel, account, and sender identity in `caller`. It can return `denied`; keep the controls usable.

Entrypoints keep their shipped names: `inbound-envelope` uses `resolveStorePath`, `provider-catalog-runtime` exports `resolvePluginProviders` (synchronous), and `agent-runtime`'s `resolveThinkingDefaultWithRuntimeCatalog` accepts `loadModelCatalog`.

### Session header link helper

`createSessionHeaderLink` from `openclaw/plugin-sdk/control-ui` (2026.10.1) is deprecated. Plugins that use it still load, but the link never renders. Render a custom accessory instead. The `plugin-sdk-session-header-link` record allows removal after 2027-01-12.

### Private runtime facade exports

Some `openclaw/plugin-sdk/*` subpaths ship as JavaScript-only facades without a `types` export condition. They are not a typed third-party contract, and a missing named export stops the whole plugin from loading.

Exports that published external plugins import can be removed after 2027-01-15. Examples: `readApprovalReactionDeliveryMetadata` from `approval-reaction-runtime`, web-search credential setters from `provider-web-search`, and `wrapWebContent` from `provider-web-fetch`. Move to a typed public subpath or keep a plugin-local copy.

### Harness tool construction

| Deprecated (shipped 2026.9.8)                                        | Replacement                                                                                  | Removal  |
| -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | -------- |
| `createToolSurface`                                                  | `await params.hostCapabilities.createToolSurfaceAsync(options, bindingOptions?)` (harnesses) | Jan 2027 |
| `createOpenClawCodingTools` from `openclaw/plugin-sdk/agent-harness` | `await createOpenClawCodingToolsAsync(options?)` (non-harness callers)                       | Jan 2027 |

Each awaited call reads the current exec policy. If that read fails, exec approvals are denied by default. Do not retry through the synchronous factory.

### WebSocket options and constructors

`websocket-runtime` keeps the `ws.ClientOptions` alias and `WebSocket` constructor signatures. Status: Active.

### Gateway worker environment creation

`context.workerEnvironmentService.create` on `GatewayRequestHandlerOptions` (`core`, `gateway-runtime`) keeps its positional arguments: `profileId`, `idempotencyKey`, `machineClass?`, `executionMode?`, `projectPath?`, `signal?`, `os?`, and `runSetupScript?`. Status: Active.

### Gateway placement and publication readers

The Gateway context from `GatewayRequestHandlerOptions` (`core`, `gateway-runtime`) and `getPluginRuntimeGatewayRequestScope()` (`plugin-runtime`) keeps the deprecated synchronous signatures, but most of them now throw and name their replacement. Removal: Later. Custom service objects keep their own contracts.

- `workerSessionPlacementService` and `placementStandingGrants`: see [placement preparation](/plugins/sdk-migration/how-to-migrate#await-placement-preparation).
- `githubPublicationService` and the managed and personal OAuth methods: see [GitHub publication](/plugins/sdk-migration/how-to-migrate#await-github-publication-operations). The OAuth methods still return synchronous results.

### Approval callback timing

The deprecated `GatewayRequestHandlerOptions.sessionMutationCommitGuard` callback still runs before an approval commit, and a throw rolls back that write. It can inspect live host authority but not uncommitted rows. Use host-bound `api.runtime.gateway.request` approval methods instead.

### Channel pairing allowlists

| Deprecated (Oct 3, 2026)                                                   | Replacement                                                                        | Warning                          | Removal  |
| -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | -------------------------------- | -------- |
| `readChannelAllowFromStoreSync` from `openclaw/plugin-sdk/channel-pairing` | `await readChannelAllowFromStore` (same channel, environment, optional account ID) | `channel-pairing-sync-allowlist` | Jan 2027 |

Ingress blocks requests when the allowlist cannot be read.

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

### Progress card handoff

| Deprecated (Oct 6, 2026)                                                                               | Replacement                 | Removal |
| ------------------------------------------------------------------------------------------------------ | --------------------------- | ------- |
| `ReplyDispatchRuntimeInfo.adoptProgressContinuation(receipt)` from `openclaw/plugin-sdk/reply-runtime` | `adoptProgressDraft(draft)` | Later   |

With `adoptProgressDraft`, your adapter keeps the card and its rendering; the host pushes prepared items and retires the card once. The host no longer offers a receipt, so old adapters use ordinary waiting-reply delivery. See [progress card handoff](/plugins/sdk-channel-plugins/status-and-media#progress-card-handoff).

### Watched-session harness context

| Deprecated (Oct 3, 2026)                                                              | Replacement                                                 | Removal  |
| ------------------------------------------------------------------------------------- | ----------------------------------------------------------- | -------- |
| `buildWatchedSessionsHarnessContext` from `openclaw/plugin-sdk/agent-harness-runtime` | `await prepareWatchedSessionsHarnessContext` (same subpath) | Jan 2027 |

Pass the same prompt inputs and a required `assertCurrent` callback bound to the current host capability and attempt cancellation. It must throw when that authority is no longer current.

### Reply tool authority preparation

The synchronous fingerprint, projection, binding, and V2 queue methods on `EmbeddedRunAttemptParams.replyOperation` and `AgentHarnessAttemptParams.replyOperation` are deprecated (record `reply-tool-authority-sync-preparation`). Removal: Jan 2027. See [awaited reply tool authority](/plugins/sdk-migration/how-to-migrate#await-reply-tool-authority) for the replacements and the optional companions.

### Harness attempt result migration

`EmbeddedRunAttemptResult` from `openclaw/plugin-sdk/agent-harness-runtime` requires the `terminal` field. Source that constructs results with legacy fields such as `aborted`, `timedOut`, and `promptError` must migrate.

While you migrate, use `AgentHarnessAttemptResult` from the same subpath. That union accepts both shapes. Consumers must narrow it before they read it.

### Session observer and progress visibility

`context.sessionObserver.handleEvent`, `getCompanionSnapshot`, and `dispose`, the `PluginHookReplyDispatchEvent.shouldSendToolSummaries` and `shouldSendFullToolDetails` booleans, and `GetReplyOptions.onVerboseProgressVisibility` are deprecated (record `session-observer-progress-sync-reads`). Removal: Jan 2027. Use the [awaited replacements](/plugins/sdk-migration/how-to-migrate#await-session-observer-and-progress-visibility).

### Mention Inbox persistence

`mentionInbox.validateRecipients`, `list`, `dismiss`, `invalidate`, and `recordCommittedInput` are deprecated (record `mention-inbox-sync-persistence`). Removal: Later. `list` and `dismiss` return `UNAVAILABLE`, and `invalidate` throws. A queued `recordCommittedInput` can be lost on an abrupt exit. See [awaited Mention Inbox operations](/plugins/sdk-migration/how-to-migrate#await-mention-inbox-operations).

### Personal model-account control plane

The synchronous `modelAccountConnectService` methods `listLinks`, `link`, `unlink`, `list`, `select`, `status`, and `cancel` are deprecated (record `model-account-connect-sync-persistence`). Removal: Jan 2027. Use the matching `Async` methods; see [personal model-account operations](/plugins/sdk-migration/how-to-migrate#await-personal-model-account-operations).

### Awaited session persistence

The synchronous transcript APIs are deprecated under the `session-manager-sync-persistence`, `extension-session-sync-persistence`, and `provider-replay-sync-persistence` records. Removal: Jan 2027. Incognito sessions refuse them. See the [session persistence migration](/plugins/sdk-migration/how-to-migrate#await-session-transcript-persistence).

### Reply run-start transcript facts

| Deprecated (shipped 2026.9.8)                                                                                          | Replacement                                                                        | Removal  |
| ---------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | -------- |
| `onAgentRunStart(runId, executionIdentityToken?, options?) => unknown`, with optional fourth transcript-facts argument | `GetReplyOptions.onPreparedAgentRunStart` from `openclaw/plugin-sdk/reply-runtime` | Jan 2027 |

`onPreparedAgentRunStart` is also provided to `reply_dispatch` hooks. It receives one `PreparedAgentRunStart` with `runId`, optional `executionIdentityToken` and `options`, and required `transcriptStart` facts (`null` when there is no transcript). Prepare the transcript boundary before you call it.

Forward the complete object and return the callback's result synchronously. To take over completion, return `"reply-dispatch"` synchronously, not a Promise.

### Agent execution preparation compatibility

Active. `openclaw/plugin-sdk/sqlite-runtime.openOpenClawAgentSqliteWorkerStore` keeps the `prepare(source, signal?) => Promise<void>` contract and accepts the `v2026.9.9` execution object shape. Record: `agent-execution-preparation-released-signature`.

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

The private `agent-harness-session-runtime` subpath is not a public SDK. It keeps the forms that official harness packages from 2026.9.8 use. See [native session bindings](/plugins/sdk-migration/sqlite-async#conversation-and-native-session-bindings) for each replacement.

`resolvePreparedNativeSessionBinding` awaits its `readBinding` callback and returns `{ binding, authority, release }`. Call `release()` after final effects and cleanup. `NativeSessionGenerationOperationsV2` mutation callbacks accept `(expectedPreviousSessionId, authority)`. Use `authority.withCurrent` to admit synchronous native actions; `assertCurrent` checks lifecycle only.

### Model-provider result compatibility

`openclaw/plugin-sdk/models-provider-runtime` keeps the `ModelsProviderData` shape and `buildModelsProviderData` signature. Status: Active.

| API                                                         | Use                                                                                                                                                                         |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `buildPreparedModelsProviderData`                           | Forward model selections. The result includes the required `modelCatalog` with selected physical-route metadata. Carry prepared rows forward; do not rebuild them from IDs. |
| `getModelsRuntimeChoices(data, provider, model)`            | Runtime choices for a selected model. Omit `model` for the provider's browsing union, which does not authorize a runtime for every model.                                   |
| `prepareSyntheticAuth` with `nativeAuth: { runtime, mode }` | Publish native login presence. `mode` is `api-key`, `oauth`, or `token`.                                                                                                    |

Both builders can return partial results. `pendingProviders` lists providers still refreshing; call the builder again when the menu reopens. Pass `sessionEntry` when you browse for a session, so its profile preference, pin, and runtime override apply.

`getModelsRuntimeChoices` returns the eligible choices, an empty array when no runtime is permitted, or `undefined` when unknown. Do not replace an unknown result with a provider default; refresh the catalog instead.

`nativeAuth` applies only to the named runtime. It does not supply a bearer credential or authorize importing one.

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

Incognito targets refuse synchronous storage access with `IncognitoSessionSyncAccessError`; await the replacement it names.

### Memory read missing results

Memory managers return `status: "ok"` for successful excerpts, including empty files and ranges, and `status: "not_found"` when an allowed file is missing. New managers must emit `not_found`. A result without a status, from an older external manager, still counts as `status: "ok"`.

### Runtime config snapshot reads

| Deprecated                                                                                   | Replacement                                                                                                                | Removal  |
| -------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | -------- |
| `runtime-config-snapshot.getRuntimeConfig`, `memory-core-host-runtime-core.getRuntimeConfig` | `readRuntimeConfig` for a prepared snapshot, or `await captureRuntimeConfigAsyncReader()()` at a cold preparation boundary | Jan 2027 |

### Config record migrations

`mergeMissing(canonical, legacy)` from `openclaw/plugin-sdk/runtime-doctor-migrations` fills undefined fields without replacing authored values, arrays, nulls, or scalars.

- It fills nested records in place and assigns missing values by reference. Clone the input if the migration must not share it.
- It skips undefined values and `__proto__`, `prototype`, and `constructor` keys at each merged level, but does not sanitize newly assigned subtrees.

### Plugin state migration declarations

Bundled plugins list every migration under `doctorContract.stateMigrations` in `openclaw.plugin.json` and export the matching `stateMigrations` array from their doctor-contract artifact. Keep IDs, order, `doctorOnly` flags, and phases identical.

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
- **`collectBackupResources`:** never open a writable store or run the migration. When `requireLocalResources` is true, reject remote or unlisted data. Return an empty list when there are no extra resources; a missing callback gives an `undeclared-migration-resources` warning.
- **`defineLegacyJsonStateMigration`:** other read errors and invalid JSON become Doctor warnings. The source stays untouched so the operator can fix it and retry.
- **`defineRetiredPluginStateMigration`:** supply absolute candidate paths or `{ directory, prefix?, suffix }` selections. Doctor names the intermediate release and retained files.
- **`after-session-repair`:** the context provides `readPluginStateEntriesInKeyRange`, `readSessionIdentityEvidenceBatch`, and, during a repair, `deletePluginStateEntriesIfUnchanged`. Keep rows with unknown or ambiguous ownership.
- **Cron jobs:** `inspectCronJobs` returns the stored job definitions without creating storage. `repairCronJobs` works only during offline repair. It saves a SQLite backup, applies all changes in one transaction, and reports `changed` and `backupPath`. Keep ambiguous rows. Older hosts can omit both methods.

Deprecated but still supported for external plugins until after OpenClaw 2027.1: the setup-entry `legacyStateMigrations` option and feature flag, `setupFeatures.legacyStateMigrations`, `BundledChannelLegacyStateMigrationDetector`, and `ChannelPlugin.lifecycle.detectLegacyStateMigrations`.

### AuthStorage SQLite migration

| API                                         | Status                                                                                                                                                                                             |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `await AuthStorage.forAgentAsync(agentDir)` | Standard constructor. Persists provider-default credentials in the agent's auth-profile rows and never creates `auth.json`. Harness plugins receive the prepared instance as `params.authStorage`. |
| `AuthStorage.create(authPath)`              | Deprecated, Jan 2027. Emits `AUTH_STORAGE_CREATE_DEPRECATED`. The path only derives the owning agent directory; it reads and writes the auth-profile database, not the named JSON file.            |
| `FileAuthStorageBackend`                    | Internal, not exported from `openclaw/plugin-sdk/agent-sessions`. Emits `FILE_AUTH_STORAGE_BACKEND_DEPRECATED` and never reads or writes the legacy file.                                          |

### Auth display-path compatibility

`resolveAuthStorePathForDisplay` is supported through 2026-12-31 and removed in the first January 2027 stable release, with no public async replacement. Display provider and profile identifiers instead. Bundled plugins can await `AuthStorage.resolvePathForDisplayAsync` from the private `openclaw/plugin-sdk/agent-sessions` surface. `resolveProviderAuthProfileMetadataAsync` returns identifiers, not a path.

### Dated compatibility records

If a manifest field is still accepted, keep using it until docs and diagnostics say otherwise.

Unless the table lists a later date, these records came up for review on 2026-10-01. Each one stays until its condition in the last column is met.

| Compatibility code                                | Replacement                                                       | Removal condition                                                                            |
| ------------------------------------------------- | ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `plugin-sdk-broad-runtime-barrels`                | Focused capability subpaths                                       | No bundled or published imports of the seven enumerated broad barrels remain.                |
| `plugin-sdk-provider-owned-helper-shims`          | Provider-local auth/model/replay/OAuth/stream APIs                | Every enumerated helper is migrated in official providers and absent from published plugins. |
| `message-presentation-legacy-bridges`             | `MessagePresentation` and channel presentation renderers          | Producers and official channel packages no longer emit or read legacy interactive replies.   |
| `plugin-sdk-focused-compat-aliases`               | The focused replacement named by each `@deprecated` annotation    | Every enumerated alias has zero bundled and published readers.                               |
| `agent-harness-terminal-result-aliases`           | `AgentHarnessAttemptResult.terminal` and `visibleReplies`         | Harness plugins no longer read legacy terminal booleans or `sourceVisibleReplies`.           |
| `official-plugin-export-aliases`                  | Presentation renderers and host-owned Discord timeout behavior    | Minimum supported official plugin packages no longer import the aliases.                     |
| `memory-host-compatibility-aliases`               | Current memory cache/FTS tables                                   | Supported artifacts no longer pass table overrides, and legacy table data remains preserved. |
| `plugin-runtime-api-compat-aliases`               | Namespaced plugin APIs and focused runtime methods                | All enumerated flat API/runtime aliases have no readers.                                     |
| `plugin-provider-manifest-compat-aliases`         | Manifest-owned kind/setup metadata and model catalog registration | Providers no longer publish runtime kind or legacy catalog hooks.                            |
| `agent-harness-credential-prompt-string-argument` | Options object `{ controlToolsAvailable }`                        | Deprecated since 2026-09-09. Stays past 2026-11-30 until no published plugin uses it.        |

For `sourceVisibleReplies`, migrate to [`deliveryDefaults.visibleReplies`](/plugins/sdk-agent-harness/sessions-and-results#harness-delivery-defaults).

**Removed exports.** Update plugins that import these before you update the host.

| Removed                                                                                                                                 | Use instead                                                                                                                     |
| --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `DEFAULT_COPILOT_API_BASE_URL`, `deriveCopilotApiBaseUrlFromToken`, `resolveCopilotApiToken`, `CachedCopilotToken` from `provider-auth` | Registered auth hooks. The GitHub Copilot plugin owns authentication. `normalizeGithubCopilotDomain` stays available.           |
| Private memory-host `loadConfig` re-exports                                                                                             | `readRuntimeConfig` or caller-provided config; cold entrypoints await `captureRuntimeConfigAsyncReader()()`.                    |
| Eight stream and replay hook constants (below)                                                                                          | `buildProviderStreamFamilyHooks` from `provider-stream-family` or `buildProviderReplayFamilyHooks` from `provider-model-shared` |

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

The stream constants are removed from both `provider-stream` and `provider-stream-family`. These aliases stay: `MOONSHOT_THINKING_STREAM_HOOKS` (`provider-stream`, `provider-stream-family`), and `NATIVE_ANTHROPIC_REPLAY_HOOKS` and `PASSTHROUGH_GEMINI_REPLAY_HOOKS` (`provider-model-shared`).

### Published channel setup compatibility

These exports stay for published channel packages through `2026.7.1`. New and republished plugins should own their schemas and setup policy:

| Deprecated                               | Replacement                                                                 |
| ---------------------------------------- | --------------------------------------------------------------------------- |
| Channel-specific config schemas          | `buildChannelConfigSchema` from `openclaw/plugin-sdk/channel-config-schema` |
| `createLegacyCompatChannelDmPolicy`      | `createChannelDmPolicy` from `openclaw/plugin-sdk/channel-dm-policy`        |
| `promptLegacyChannelAllowFromForAccount` | `promptResolvedAllowFrom` from `openclaw/plugin-sdk/setup-runtime`          |

### Channel setup input field compatibility

`ChannelSetupInput` permanently types only the setup fields common to all channels. Channel-specific fields are deprecated, and each one is deleted when no published plugin reads it. Runtime input objects are unchanged. Record: `plugin-sdk-channel-setup-input-fields`.

Declare your channel's fields in a plugin-local type that intersects `ChannelSetupInput`, or narrow them through your setup schema. Declare `singleAccountKeysToMove`, with an empty array when you need no extra promotion keys.

<a id="verifying-readers" />

### Boundary report

From an OpenClaw checkout, `pnpm plugins:boundary-report` lists deprecated surfaces with their dates and blockers.

| Flag                                                    | Effect                                                                                             |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `--summary` (or `pnpm plugins:boundary-report:summary`) | Compact counts instead of full detail.                                                             |
| `--json`                                                | Machine-readable report.                                                                           |
| `--owner <id>`                                          | Filter to one compatibility owner.                                                                 |
| `--fail-on-eligible-compat`                             | Exit non-zero for dated `deprecated` records starting at 00:00 UTC on the day after `removeAfter`. |

A date in the report does not remove anything by itself.

### TTS preference resolution

| Deprecated                                       | Replacement                                                                                                            | Record                            | Removal  |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- | --------------------------------- | -------- |
| `resolveTtsPrefsPath(config)` (returns `string`) | `await resolveTtsPrefsPathAsync(config)` from `openclaw/plugin-sdk/agent-runtime` or `openclaw/plugin-sdk/tts-runtime` | `tts-preferences-sync-resolution` | Jan 2027 |

Explicit config and environment paths keep their precedence. `buildTtsSystemPromptHint(config, agentId, options)` stays synchronous when you pass prepared preferences. See [TTS prompts](/plugins/sdk-migration/async-transcript-and-tts#tts-prompts).

### Media legacy projection

The old parallel media fields, payload builders, hook metadata aliases, and template names are deprecated. Their review date was **2026-10-01**, and they stay until no published plugin uses them.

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
