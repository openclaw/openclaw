---
summary: "The external-plugin compatibility policy and the dated per-surface compatibility records"
read_when:
  - You need to know whether a compatibility surface is still supported
  - You are checking the removal condition for a specific retained contract
title: "Compatibility policy and records"
sidebarTitle: "Compatibility records"
---

The order compatibility work follows, and the per-surface records that say what is retained, why, and on what condition it can be removed. Part of the [Plugin SDK migration](/plugins/sdk-migration) guide.

## Compatibility policy

External-plugin compatibility work follows this order:

1. Add the new contract.
2. Keep the old behavior wired through a compatibility adapter.
3. Emit a diagnostic or warning naming the old path and replacement.
4. Cover both paths in tests.
5. Document the deprecation and migration path.
6. Remove only after the announced migration window, in the designated ordinary
   stable release.

**Removal column values** used in the tables below:

| Value    | Meaning                                                                                                                                                       |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Jan 2027 | Synchronous SQLite window. Supported through **2026-12-31**, the final compatibility day. Removed in the **first January 2027 stable release**, no SDK major. |
| Later    | Deprecated. Removed in an announced later stable release, after a separately announced window and explicit maintainer approval. No date is set.               |
| Active   | Supported. No deprecation warning and no required migration. A break needs a separately approved and announced compatibility window.                          |

Other compatibility records keep their own separately announced windows. See
the [synchronous SQLite APIs](/plugins/sdk-migration/sqlite-async) for the
complete member list.

Warning rules:

- Synchronous SQLite migrations warn once per plugin identity, deprecated
  capability family, and method per Gateway process. Other SDK writer
  migrations warn once per plugin identity and capability family.
- Warnings fire on actual legacy use, never on import, and survive plugin
  reloads. They name the invoked method, the replacement, the current
  compatibility promise, and the removal release.
- Unknown direct SDK consumers share one SDK-level budget with the same family
  and method rules.
- Diagnostics contain no database paths, credentials, payloads, or stack dumps.
- `SessionManager` and its extension and provider adapters share the
  session-persistence family, with a separate warning for each deprecated
  method.

Synchronous compatibility writers that keep native adapters commit before they
return. Retired adapters reject calls as their record states. Awaited mutations
complete only after the committed facts are installed.

Unless a record says otherwise, these migrations change no schema, stored data,
retention, or update behavior.

### Session-controller cutover exception

The session-controller cutover has three approved immediate breaks, with no
compatibility alias or deprecation window:

| Change                                                                          | Effect                                                                                                                                |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Session-keyed `setActiveEmbeddedRun(...)` needs a host-admitted harness attempt | Unadmitted calls throw `AgentHarnessPreflightError` with code `SESSION_CONTROLLER_ADMISSION_REQUIRED` and migration guidance.         |
| Gateway handler context has no `chatAbortControllers` or `chatQueuedTurns` maps | Compose authorized Gateway methods and read session projections instead of mutating session ownership.                                |
| `AgentTurnStartOwner.observe()` uses `startDeadlineAtMs`, not `expiresAtMs`     | `startDeadlineAtMs` is the controller's execution-start budget. It is optional and nullable. It is not an execution-authority expiry. |

Reading a removed map or the old observation property fails with code
`PLUGIN_CAPABILITY_REMOVED` and names the removed capability. Follow the
[session-controller migration](/plugins/sdk-migration#session-keyed-harness-registration)
before you upgrade. This exception does not change other records, including
Gateway placement and publication services, opaque model-request generation
identity, or the `recoveringModelAttempt` result from
`abortAndDrainAgentHarnessRun`.

`abortAndDrainAgentHarnessRun` with `forceClear: true` revokes the captured
writer's authority. `forceCleared: true` means cleanup succeeded. `drained`
stays false while the backend is still settling. Cleanup keeps committed
outcomes and successor sessions. If the writer cannot be revoked safely,
`forceCleared` stays false.

### Implicit default model

`resolveDefaultModelForAgent` from `openclaw/plugin-sdk/agent-runtime` and
`runtime.modelConfig.resolveDefaultModelForAgent` return `undefined` when no
model is configured. A plugin that needs a model must handle that case, usually
by telling the user to choose one. This return-type change has no alias.

| Deprecated                                           | Value                      | Record                              | Removal |
| ---------------------------------------------------- | -------------------------- | ----------------------------------- | ------- |
| `openclaw/plugin-sdk/agent-runtime.DEFAULT_PROVIDER` | `openai`                   | `plugin-sdk-implicit-default-model` | Later   |
| `runtime.agent.defaults`                             | The retired implicit model | `plugin-sdk-implicit-default-model` | Later   |

`DEFAULT_PROVIDER` is only the provider assumed for a legacy bare model id.
Neither value is a configured model. Do not run one as a fallback.

### Channel prepared tool policy

| Deprecated                                                                                     | Replacement                                                                                                    | Warning                            | Removal |
| ---------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | ---------------------------------- | ------- |
| `BuildChannelInboundEventContextParams.access.toolPolicy`, `MsgContext.ConversationToolPolicy` | `security.resolveDirectToolPolicy` (direct conversations) or `groups.resolveToolPolicy` (shared conversations) | `DEP_CHANNEL_PREPARED_TOOL_POLICY` | Later   |

The fields are deprecated as of October 12, 2026 and stay source-compatible.
The `stable-deprecation-period` gate does not itself authorize removal, and the
synchronous SQLite cutoff does not apply.

- **Deprecated field:** the supplied policy applies to the original external
  request only, including its time in the queue. It does not refresh when
  configuration changes, is not copied into requester provenance, and is not
  passed to a new delegation.
- **Replacement adapters:** the host calls them at execution admission with
  current configuration and the authenticated sender, account, and
  conversation. A newly admitted delegated execution resolves policy again for
  its original requester at the destination. These callbacks do not change the
  spawned-child authority envelope contract.

Bundled Telegram direct messages use `security.resolveDirectToolPolicy`. X guest
mentions use `groups.resolveToolPolicy`. A plugin with a restriction from an
external authority must define its original-request lifetime with that
authority. The deprecated field does not grant an indefinite restriction over
descendant work.

### Harness deletion companions

| Deprecated                                              | Replacement                                                                                                                    | Removal  |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | -------- |
| Unbound `AgentHarnessSessionDeletionMutation` callbacks | `createNativeSessionCommitFinalizer` from `openclaw/plugin-sdk/agent-harness-session-runtime` for best-effort external cleanup | Jan 2027 |

For durable deletion and context resets, the Gateway runs the opaque `commit`
callback only after the worker confirms the change. It skips `rollback` because a
failed transaction leaves the companion untouched. Offline maintenance,
incognito deletion and incognito resets can still roll back. Each hook warns
once per plugin per process; worker adaptation warns separately. A failed legacy callback logs a cleanup warning
and does not undo the deletion. A process exit after the commit can leave
cleanup unfinished, so cleanup must tolerate an absent session and be safe to
retry. For reversible plugin-state changes that must settle with session
deletion, use the native session binding lifecycle.

### Retained helper contracts

| Surface                                                                                          | Status                                                                                                                                                                                                                                                                                |
| ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Question-reaction helpers in `openclaw/plugin-sdk/question-gateway-runtime`                      | Retained without a contract change. No removal date. Bundled channels do not use them.                                                                                                                                                                                                |
| `openclaw/plugin-sdk/sandbox.resolveSandboxRuntimeStatus`                                        | Deprecated (Later). Await `resolveSandboxRuntimeStatusAsync`, or call `resolvePreparedSandboxRuntimeStatus` with a selected full session entry (or `null` for known absence). Warns once per plugin as `sandbox-runtime-status`.                                                      |
| Old transcript lock functions, `prepareMessageAfterIdempotencyCheck`, `beforeFreshMessageCommit` | Jan 2027. Records `transcript-lock-sync-message-preparation` and `transcript-strict-sync-message-preparation`. Use [`preparation.prepareMessage`, `preparation.source`, and `withSessionTranscriptWrite`](/plugins/sdk-migration/how-to-migrate#await-locked-transcript-preparation). |
| `text-chunking` `isInsideCode`                                                                   | Accepts positional `CodeRegion` inputs with `start` and `end`. `findCodeRegions` results also carry `block` metadata; your own ranges do not need it.                                                                                                                                 |

Mark runtime context on text messages with `runtimeContext: {}`; the object
marks context even without `retained`. Map `runtimeContextCarrierRetained` to
`runtimeContext.retained`; the old retention flag alone does not mark context.
Workers through 2026.9.35 need `runtimeContextCarrier: true` and 2026.10.1 reads
either, so write both while the [plugin API floor](/plugins/manifest/package-json)
includes 2026.9.7.

For new question integrations, declare native question input through
[`agentPrompt.questionInputMode`](/plugins/sdk-channel-plugins#what-your-plugin-owns)
or let the agent ask in plain text. Native controls use
`questionGatewayRuntime.resolveOption` with `version: 2` and the verified
channel, account, and sender identity in `caller`. This path honors the
question creator's strict-collaboration setting and can return `denied`; keep
the controls usable after denial. The operator-level resolver and reaction
contracts are unchanged.

The old transcript lock form keeps its original transaction ordering for
durable targets and warns once per plugin. Incognito and actor-bound targets
reject it with an actionable replacement error.

Retained entrypoints keep their shipped caller names: `inbound-envelope` uses
`resolveStorePath`, `provider-catalog-runtime` exports
`resolvePluginProviders`, and `agent-runtime`'s
`resolveThinkingDefaultWithRuntimeCatalog` accepts `loadModelCatalog`.

`resolvePluginProviders` stays synchronous and returns the provider array.
Finish calls that use those providers before the host closes. Keeping the array
does not authorize use after host retirement, and a lookup through a released
inspection is refused. Callers outside an OpenClaw host keep the standalone
process lifetime; process exit does not guarantee asynchronous plugin disposal.

**Older-host fallbacks.** Remove each fallback only when the declared plugin API
floor no longer includes 2026.9.2. Test built plugin imports against that
minimum host before you change unconditional SDK imports.

| Plugin     | Fallback kept for 2026.9.2 hosts                                                                                                                                                    |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Discord    | Plugin-local prepared-expiry and DM-policy helpers. They keep timestamp validation, idle-first expiry ties, and root/account DM-policy validation through the older SDK validators. |
| llama.cpp  | Plugin-local live-catalog outcome helper. It keeps ready, authentication-rejected, and unavailable outcomes with credential-profile attribution.                                    |
| Voice Call | Local HTTP rejection responses in the realtime upgrade handler, because that SDK has no `websocket-runtime` subpath. Rejection bytes flush before the socket is destroyed.          |

The Discord and llama.cpp fallbacks do not retry or suppress errors from an
available newer helper.

### Session header link helper

`createSessionHeaderLink` from `openclaw/plugin-sdk/control-ui` shipped in
OpenClaw 2026.10.1 and is deprecated. Hosts do not pass `props.session` to
`session-header` accessories, so the helper mounts but its link never renders.
Plugins built against 2026.10.1 keep loading. Render a custom accessory instead.
The `plugin-sdk-session-header-link` record allows removal after 2027-01-12.

### Private runtime facade exports

Some `openclaw/plugin-sdk/*` subpaths ship as JavaScript-only runtime facades
without a `types` export condition. They are not a typed third-party contract.
A missing named export fails ESM linking, and the whole plugin stops loading.

Exports with published external importers are deprecated under the
`plugin-sdk-private-runtime-shipped-exports` record, which lists each
`subpath.name` surface and allows removal after 2027-01-15. Examples:
`readApprovalReactionDeliveryMetadata` from `approval-reaction-runtime`,
web-search credential setters from `provider-web-search`, and `wrapWebContent`
from `provider-web-fetch`. Move to a typed public subpath that exports the
helper, or keep a plugin-local copy.

### Harness tool construction

| Deprecated (shipped 2026.9.8)                                        | Replacement                                                                                  | Removal  |
| -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | -------- |
| `createToolSurface`                                                  | `await params.hostCapabilities.createToolSurfaceAsync(options, bindingOptions?)` (harnesses) | Jan 2027 |
| `createOpenClawCodingTools` from `openclaw/plugin-sdk/agent-harness` | `await createOpenClawCodingToolsAsync(options?)` (non-harness callers)                       | Jan 2027 |

The synchronous contracts keep their arguments, array results, and completion
timing. Each awaited construction reads fresh exec policy and binds tools to the
admitted host. Ordinary exec-approval read errors use conservative deny
defaults. Migration errors and authority loss reject construction; do not retry
through the synchronous factory.

### WebSocket options and constructors

`websocket-runtime` keeps the `ws.ClientOptions` alias and `WebSocket`
constructor signatures shipped in OpenClaw 2026.9.6. A source-incompatible
change to this contract needs an approved, versioned SDK migration.

### Gateway worker environment creation

`GatewayRequestHandlerOptions` from `core` and `gateway-runtime` keeps the
worker-environment creation contract shipped in OpenClaw 2026.9.5. When
`context.workerEnvironmentService` is available, its `create` method accepts
positional arguments in this order: `profileId`, `idempotencyKey`,
`machineClass?`, `executionMode?`, `projectPath?`, `signal?`, `os?`, and
`runSetupScript?`. Duplicate-safe retries and caller cancellation keep their
behavior across host upgrades. Changing this contract needs an approved SDK
migration.

### Gateway placement and publication readers

The Gateway context from `GatewayRequestHandlerOptions` (`core`,
`gateway-runtime`) and `getPluginRuntimeGatewayRequestScope()`
(`plugin-runtime`) keeps deprecated placement signatures until their announced
stable removal release. The native synchronous database paths are retired.

| Deprecated                                                                                           | Behavior now                                                                                                         | Replacement                                                                                         |
| ---------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `workerSessionPlacementService.get`, `getMany`                                                       | Read only committed in-process entries. A cold or invalidated entry throws. Absence is returned only when published. | `await getAsync`, `await getManyAsync`                                                              |
| `list`, `listForReconcile`, `listPendingWorkspaceResults`, `getWorkspaceResultReconcilingSessionIds` | Throw with the `Async` replacement name                                                                              | The matching `Async` method                                                                         |
| `retireSessionPlacement`, `clearLocalTurnClaimsAfterRestart`                                         | Throw with the `Async` replacement name                                                                              | The matching `Async` method                                                                         |
| `placementStandingGrants.resolveBinding`, `retain`, `validate`                                       | Throw migration-directed errors                                                                                      | The `Async` methods; `resolveAsync` combines binding and retained-parent validation                 |
| `githubPublicationService.deferOrphanedRequests()`                                                   | Keeps its `void` signature but fails at invocation                                                                   | `await deferOrphanedRequestsAsync()`                                                                |
| Other deprecated publication methods                                                                 | Keep signatures for migration discovery and fail with replacement guidance                                           | See [GitHub publication](/plugins/sdk-migration/how-to-migrate#await-github-publication-operations) |

Rejected placement calls neither query SQLite nor queue work. Legacy placement
reads and writes share their per-plugin capability-family warning. Immediately
before transport, await `consumeAsync`, then call synchronous `consume` for the
final receipt and expiry check. Current placement, pairing, parent approval, and
caller authority are still required at the effect. Custom released service
objects keep their own compatibility contracts; the built-in Gateway never falls
back to native SQL. See [placement preparation](/plugins/sdk-migration/how-to-migrate#await-placement-preparation).

`read(requestId)` and `personalStatus(...)` also throw; await `readAsync` and
`personalStatusAsync` with the same arguments. Each method in the
`github-publication` warning family warns once per plugin per Gateway process.
These deprecated methods keep their synchronous results until the same removal
gate:

| Deprecated                                                            | Replacement                                      |
| --------------------------------------------------------------------- | ------------------------------------------------ |
| GitHub publication opaque requester and synchronous lifecycle methods | V2 request and lifecycle methods                 |
| Managed OAuth `cancelAuthorization`, `retireProfile`                  | `cancelAuthorizationAsync`, `retireProfileAsync` |
| Personal OAuth `cancelAuthorization`, `disconnect`                    | `cancelAuthorizationAsync`, `disconnectAsync`    |

Follow the [V2 request and lifecycle migration](/plugins/sdk-migration/how-to-migrate#await-github-publication-operations)
for required host capabilities and callback ordering. The placement reader
warning policy stays separate.

### Approval callback timing

The deprecated `GatewayRequestHandlerOptions.sessionMutationCommitGuard`
callback keeps its signature for approval requests and runs at the precommit
boundary. A throw rejects and rolls back that write. The callback can inspect
live host authority. It cannot see tentative rows through a host database
connection. Use host-bound `api.runtime.gateway.request` approval methods
instead. Legacy use shares the `native-approval-callback` warning budget.

### Channel pairing allowlists

| Deprecated (Oct 3, 2026)                                                   | Replacement                                                                        | Warning                          | Removal  |
| -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | -------------------------------- | -------- |
| `readChannelAllowFromStoreSync` from `openclaw/plugin-sdk/channel-pairing` | `await readChannelAllowFromStore` (same channel, environment, optional account ID) | `channel-pairing-sync-allowlist` | Jan 2027 |

Both APIs shipped in OpenClaw 2026.9.8. The synchronous API keeps its signature
and behavior. Account normalization, entry ordering, and ingress policy gates
are unchanged. A missing store returns an empty allowlist without creating
storage. Read failures propagate, and ingress still blocks requests on read
failure. Prepared entries do not replace current message or channel authority.

### Inbound envelope timestamps

| Deprecated (shipped 2026.9.8)                                           | Replacement                                                                                                                                | Removal  |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | -------- |
| `readSessionUpdatedAt` (SDK subpath or `runtime.channel.session`)       | `await readSessionUpdatedAtAsync` from `openclaw/plugin-sdk/session-store-runtime` or `runtime.channel.session`                            | Jan 2027 |
| Synchronous envelope APIs and callback-based `inbound-envelope` helpers | `await createChannelInboundEnvelopeBuilderAsync` or `resolveInboundSessionEnvelopeContextAsync` from `openclaw/plugin-sdk/channel-inbound` | Jan 2027 |
| `dispatchInboundDirectDmWithRuntime`                                    | `dispatchInboundDirectDm`                                                                                                                  | Jan 2027 |

Both `readSessionUpdatedAt` paths emit the same warning. `readSessionUpdatedAtAsync`
returns `undefined` for a missing store without creating or migrating a
database. Read failures propagate, with no synchronous fallback.

Resolve the route through `resolveAgentRoute` from `openclaw/plugin-sdk/routing`
before preparing the envelope. Create a fresh builder for each inbound message
at its formatting boundary. The returned formatter is synchronous and reuses
that message's prepared timestamp. `previousTimestamp: null` still suppresses
timestamps for history entries. Prepared timestamps never replace current
channel or session authority. Existing synchronous signatures and callback
timing are unchanged.

### Combined session-store reads

| Deprecated                           | Replacement                                                                                       | Removal  |
| ------------------------------------ | ------------------------------------------------------------------------------------------------- | -------- |
| `loadCombinedSessionStoreForGateway` | `await loadCombinedSessionStoreForGatewayAsync` from `openclaw/plugin-sdk/session-transcript-hit` | Jan 2027 |

The async method keeps the full-entry result and excludes incognito sessions.
Each call sees committed in-process writes; its returned view keeps the facts
captured for that call. The synchronous method warns and keeps its signature and
behavior. Bundled Memory search uses the async method.

### Progress card handoff

| Deprecated (Oct 6, 2026)                                                                               | Replacement                 | Removal |
| ------------------------------------------------------------------------------------------------------ | --------------------------- | ------- |
| `ReplyDispatchRuntimeInfo.adoptProgressContinuation(receipt)` from `openclaw/plugin-sdk/reply-runtime` | `adoptProgressDraft(draft)` | Later   |

With `adoptProgressDraft`, editable progress adapters keep the card and its
rendering; the host pushes prepared items and retires the card once. See
[progress card handoff](/plugins/sdk-channel-plugins/status-and-media#progress-card-handoff).

The receipt type shipped in OpenClaw 2026.9.8 stays source-compatible. The host
never offers a receipt, so a published adapter that checks for it keeps ordinary
waiting-reply delivery. Telegram, the only bundled adopter, uses the draft
handoff.

### Watched-session harness context

| Deprecated (Oct 3, 2026)                                                              | Replacement                                                 | Removal  |
| ------------------------------------------------------------------------------------- | ----------------------------------------------------------- | -------- |
| `buildWatchedSessionsHarnessContext` from `openclaw/plugin-sdk/agent-harness-runtime` | `await prepareWatchedSessionsHarnessContext` (same subpath) | Jan 2027 |

Pass the same prompt inputs and a required `assertCurrent` callback bound to the
current host capability and attempt cancellation. The callback must throw when
that authority is no longer current; preparation checks it before reads and
before it discloses the context. The awaited helper keeps prompt bytes,
ordering, limits, tool availability, and visibility gates. The synchronous
helper keeps its `string | undefined` result and warns on legacy calls.

### Reply tool authority preparation

The October 4, 2026 `reply-tool-authority-sync-preparation` record keeps the
synchronous fingerprint, projection, and binding methods reachable through
`EmbeddedRunAttemptParams.replyOperation` and
`AgentHarnessAttemptParams.replyOperation`, including their V2 types and the
original V2 queue method. These shipped in OpenClaw 2026.9.8. Removal: Jan 2027.

| Contract                                                       | Retained behavior                                                                                                                                   |
| -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Snapshot literals with only `fingerprint` and `project`        | Still valid; the awaited companions are optional.                                                                                                   |
| External V2 implementations                                    | Can add the optional awaited queue companion from [awaited reply tool authority](/plugins/sdk-migration/how-to-migrate#await-reply-tool-authority). |
| Legacy external V2 injection backends and question dispatchers | Keep fresh native policy checks. An earlier prepared fingerprint never replaces current authority.                                                  |
| Supplied Talk control adapters                                 | Keep fully rendered steering and follow-up input, including prepared context and the transcript recorder.                                           |
| Legacy V1 backends                                             | Keep unbound run-owned input. Caller-bound input still needs V2.                                                                                    |
| Question claims and cancellation                               | Keep their synchronous assertions, with optional awaited companions.                                                                                |
| Native session binding authorities                             | Keep `withCurrent`. The optional `withPreparedCurrent` composes fresh tool policy with native lineage admission.                                    |
| Custom question dispatchers                                    | Keep `authority.assertCurrent` and can add the optional awaited companion.                                                                          |
| Commit guards for store-bound secret answers                   | Still recheck their original session owner.                                                                                                         |

Legacy preparation and injection fallbacks warn. SQL-free prepared projections
and live effect assertions do not warn merely because the methods exist.

### Harness attempt result migration

`EmbeddedRunAttemptResult` from `openclaw/plugin-sdk/agent-harness-runtime`
requires the `terminal` field (OpenClaw 2026.8.1 and later). Source that
constructs results with legacy fields such as `aborted`, `timedOut`, and
`promptError` must migrate; keeping the alias name does not make those
constructors compile.

While you migrate a legacy result producer, use `AgentHarnessAttemptResult`
from the same subpath. That union accepts the legacy fields and the current
result, and the host normalizes legacy results. New producers construct
`terminal`. Consumers of the union must narrow the result before they read it.

### Session observer and progress visibility

The October 4, 2026 `session-observer-progress-sync-reads` record keeps the
synchronous contracts shipped in 2026.9.8. Removal: Jan 2027. Core and bundled
callers use the [awaited replacements](/plugins/sdk-migration/how-to-migrate#await-session-observer-and-progress-visibility).

| Contract                                                                 | Retained behavior                                  |
| ------------------------------------------------------------------------ | -------------------------------------------------- |
| `context.sessionObserver.handleEvent`, `getCompanionSnapshot`, `dispose` | Synchronous signatures and completion behavior.    |
| `PluginHookReplyDispatchEvent.shouldSendToolSummaries`                   | Live boolean getter.                               |
| `PluginHookReplyDispatchEvent.shouldSendFullToolDetails`                 | Dispatch-time boolean.                             |
| `GetReplyOptions.onVerboseProgressVisibility`                            | Receives a synchronous getter.                     |
| ACP hook helper                                                          | Accepts boolean-only events from external callers. |

Legacy observers and visibility callbacks emit migration warnings.

### Mention Inbox persistence

The `mention-inbox-sync-persistence` record keeps these five TypeScript
signatures until their announced stable removal release. Their native
synchronous persistence adapters were retired in October 2026.

| Deprecated                                 | Behavior now                                                                                                                                                                                         | Replacement                                                        |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `mentionInbox.validateRecipients(...)`     | Still validates recipients synchronously                                                                                                                                                             | `await validateRecipientsAsync`; check `result.ok`                 |
| `mentionInbox.list(client)`                | Returns `UNAVAILABLE` with migration guidance                                                                                                                                                        | `listAsync` with its synchronous result-publication callback       |
| `mentionInbox.dismiss(client, ids)`        | Returns `UNAVAILABLE` with migration guidance                                                                                                                                                        | `dismissAsync` with its synchronous result-publication callback    |
| `mentionInbox.invalidate(sessionKey)`      | Throws with the same guidance                                                                                                                                                                        | `await invalidateAsync`                                            |
| `mentionInbox.recordCommittedInput(input)` | Defers only during a managed transaction on the Inbox database connection (rollback there discards it); otherwise queues immediately. Orderly shutdown drains the queue; an abrupt exit can lose it. | `await recordCommittedInputAsync` after the source message commits |

`list`, `dismiss`, and `invalidate` do not read, change, or schedule database
work. Legacy calls emit one `DEP_SESSION_PERSISTENCE` warning per plugin and
capability family per process, with one SDK-level family warning for unscoped
calls. Awaited operations keep exact-ID matching and finish persistence before
they resolve. See [awaited Mention Inbox operations](/plugins/sdk-migration/how-to-migrate#await-mention-inbox-operations).

### Personal model-account control plane

The October 3, 2026 `model-account-connect-sync-persistence` record keeps the
seven synchronous `modelAccountConnectService` methods shipped in 2026.9.8:
`listLinks`, `link`, `unlink`, `list`, `select`, `status`, and `cancel`. They keep
their arguments, return envelopes, and immediate completion. The action shape
`{ owner: string; assertCurrent: () => void }` stays source-compatible. Removal:
Jan 2027.

Use the matching `Async` methods; see
[awaited personal model-account operations](/plugins/sdk-migration/how-to-migrate#await-personal-model-account-operations).
Synchronous calls emit one `DEP_SESSION_PERSISTENCE` warning per plugin and
capability family per process. RPC schemas and credential storage are unchanged.

### Awaited session persistence

The October 1, 2026 records `session-manager-sync-persistence`,
`extension-session-sync-persistence`, and `provider-replay-sync-persistence`
keep the shipped synchronous transcript contracts. Removal: Jan 2027.
Synchronous `SessionManager` methods and their extension and provider adapters
share one warning per plugin and session-persistence family per process.
Synchronous incognito persistence refuses access and names its awaited
replacement.

Use the [awaited session persistence migration](/plugins/sdk-migration/how-to-migrate#await-session-transcript-persistence)
for the method mapping, extension calls, and versioned provider replay types.

### Reply run-start transcript facts

| Deprecated (shipped 2026.9.8)                                                                                          | Replacement                                                                        | Removal  |
| ---------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | -------- |
| `onAgentRunStart(runId, executionIdentityToken?, options?) => unknown`, with optional fourth transcript-facts argument | `GetReplyOptions.onPreparedAgentRunStart` from `openclaw/plugin-sdk/reply-runtime` | Jan 2027 |

`onPreparedAgentRunStart` is also provided to `reply_dispatch` hooks. It receives
one `PreparedAgentRunStart` object with `runId`, optional
`executionIdentityToken` and `options`, and required `transcriptStart` facts (or
`null` when there is no transcript). Prepare the transcript boundary through the
awaited runtime before invoking the callback. The facts do not grant session or
write authority.

Forward the complete object and return the callback's result synchronously. To
take completion ownership, return `"reply-dispatch"` synchronously; a Promise
does not transfer ownership.

Released `onAgentRunStart` callbacks and producers that omit later arguments
stay supported. Legacy invocation emits one `DEP_SESSION_PERSISTENCE` warning
per plugin and callback family per process.

### Agent execution preparation compatibility

Record `agent-execution-preparation-released-signature`: Active.

The execution object accepted by
`openclaw/plugin-sdk/sqlite-runtime.openOpenClawAgentSqliteWorkerStore` keeps the
`prepare(source, signal?) => Promise<void>` contract published in
`v2026.10.1-beta.1` and unchanged in `v2026.10.3`. Two-argument implementations
stay supported. The publication source also accepts the execution object shape
shipped in `v2026.9.9`. The `v2026.10.1-beta.1` shape keeps its callable
`capturePreparedGenerationClaim` method in parameter-derived types. Plugins do
not need internal native-adoption capabilities.

### ACP metadata binding compatibility

| Surface in `openclaw/plugin-sdk/acp-runtime`                                                            | Status                                                                                                                                 |
| ------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| One-argument `readAcpSessionEntryAsync` (`v2026.9.8`)                                                   | Active (`acp-session-metadata-released-signatures`)                                                                                    |
| ACP manager `loadSessionEntryAsync` and `upsertSessionMeta` one-argument callbacks with Promise results | Active (`acp-session-metadata-released-signatures`)                                                                                    |
| Synchronous `readAcpSessionEntry` (`v2026.9.4`)                                                         | Deprecated (Jan 2027). Await `readAcpSessionEntryAsync`. Warns once per plugin and ACP-session family per process as `DEP_PLUGIN_SDK`. |

Plugins do not supply internal incognito actor bindings.

### Memory session binding compatibility

Record `memory-session-released-signatures`: Active.

`openclaw/plugin-sdk/memory-core-host-engine-sessions` keeps the readers
published in `v2026.9.8`: `buildSessionEntry(path, options?)`,
`listSessionTranscriptCorpusEntriesForAgent(agentId, options?)`, and
`readSessionResetRecallCutoff(scope)`. Their Promise results and synchronous
`onTranscriptMessage(message, observedAt)` observer are unchanged. Internal
incognito actor sources are not plugin arguments.

Corpus discovery accepts `options.config` to use the caller's prepared config
and session store instead of the host's global runtime snapshot. Callers that
omit it use the prepared host runtime config.

### Session upstream-link writes

| Deprecated (released `v2026.9.8`)                                                             | Replacement                            | Removal  |
| --------------------------------------------------------------------------------------------- | -------------------------------------- | -------- |
| `upsertSessionUpstreamLink` from `openclaw/plugin-sdk/session-catalog`                        | `await upsertSessionUpstreamLinkAsync` | Jan 2027 |
| `deleteSessionUpstreamLink` from `openclaw/plugin-sdk/session-catalog`                        | `await deleteSessionUpstreamLinkAsync` | Jan 2027 |
| `prepare().link(input)` on the production-private `agent-harness-session-runtime` initializer | `await linkAsync`                      | Jan 2027 |

The record is `session-upstream-links-sync-persistence`. The synchronous methods
keep their immediate return values and completion timing, and emit migration
warnings. See [await session upstream links](/plugins/sdk-migration/how-to-migrate#await-session-upstream-links).

### Native session generation authority

The production-private `agent-harness-session-runtime` subpath keeps the
contracts used by official harness packages released with OpenClaw 2026.9.8.
This keeps installed harnesses working across host upgrades without making the
private subpath a public SDK.

| Deprecated                                                               | Retained behavior                                                                            | Replacement                                                                                |
| ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `captureNativeSessionGenerationAuthority`                                | Returns `state`, `previousSessionId`, `assertHostCurrent`, and `assertCurrent` synchronously | `await retainNativeSessionGenerationAuthority`                                             |
| `resolveNativeSessionBinding`                                            | Returns `{ binding, assertCurrent }`                                                         | `await resolvePreparedNativeSessionBinding`                                                |
| `resolveNativeSessionBindingWithAuthority`                               | Keeps the synchronous `readBinding` callback                                                 | `await resolvePreparedNativeSessionBinding`                                                |
| `NativeSessionGenerationOperations` (two-argument `adopt` and `reclaim`) | Supplied assertion still checks durable session lineage after an awaited operation           | `NativeSessionGenerationOperationsV2`, `await reclaimNativeSessionGenerationWithAuthority` |

`resolvePreparedNativeSessionBinding` returns `{ binding, authority, release }`
and awaits its `readBinding` callback. Release the capture after final effects
and terminal cleanup; borrowed authorities do not extend its lifetime. Each
`NativeSessionGenerationOperationsV2` mutation callback accepts
`(expectedPreviousSessionId, authority)` and carries that authority into binding
storage. Use `authority.withCurrent` for synchronous native action admission;
its ordinary `assertCurrent` checks lifecycle only.

The legacy methods share the `native-session-binding` warning. They stay until
the announced later stable release, migration of supported published official
harness readers, and explicit maintainer approval.

### Model-provider result compatibility

`openclaw/plugin-sdk/models-provider-runtime` keeps the `ModelsProviderData`
construction shape and `buildModelsProviderData` return signature published in
`v2026.7.1-2`, including typed adapters that return that shape, until an
approved SDK-breaking boundary.

| API                                                         | Use                                                                                                                                                                         |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `buildPreparedModelsProviderData`                           | Forward model selections. The result includes the required `modelCatalog` with selected physical-route metadata. Carry prepared rows forward; do not rebuild them from IDs. |
| `getModelsRuntimeChoices(data, provider, model)`            | Runtime choices for a selected model. Omit `model` for the provider's browsing union, which does not authorize a runtime for every model.                                   |
| `prepareSyntheticAuth` with `nativeAuth: { runtime, mode }` | Publish native login presence. `mode` is `api-key`, `oauth`, or `token`.                                                                                                    |

Both builders return the published menu rows without waiting for full discovery.
Results can be partial; `pendingProviders` lists providers still refreshing. Keep
known choices usable and call the builder again when the menu reopens. A menu
read is not a complete-inventory guarantee; use the catalog's explicit refresh
operation to request acquisition.

`getModelsRuntimeChoices` results:

| Result         | Meaning                                                                                                                        |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Nonempty array | The model's eligible runtime choices.                                                                                          |
| Empty array    | The current observation permits no runtime for that model.                                                                     |
| `undefined`    | Unknown: no observation, the caller supplied the older result shape, or `data.isCurrent()` reports the prepared owner retired. |

Do not replace any result with a provider default or a runtime inferred from its
name. Refresh retired data through its owning catalog before you select again.
Pass `sessionEntry` to the builder when browsing for a session so its profile
preference, profile pin, and runtime override apply. Revalidate the selection
through the normal command owner; a displayed choice does not authorize a
retired generation or bypass a session lock.

`nativeAuth` facts apply only to the named runtime in the prepared generation.
They do not supply a provider bearer credential or authorize importing one into
an OpenClaw profile. The optional `pluginRoot` context comes from the plugin
loader; use it to resolve the declared dependency from that plugin's
installation.

### Memory session inventory readers

All replacements are in `openclaw/plugin-sdk/memory-core-host-engine-sessions`
unless noted. The archive and selector readers warn once per plugin and reader
family. The metadata and statistics helpers warn on main-thread use, with one
shared Memory session warning per plugin for `loadMemorySessionMetadata`.

| Deprecated                                   | Replacement                                                                         | Removal  |
| -------------------------------------------- | ----------------------------------------------------------------------------------- | -------- |
| `loadArchivedSessions` (Oct 1, 2026)         | `await loadArchivedSessionsAsync`                                                   | Jan 2027 |
| `resolveMemorySessionTargets` (Oct 1, 2026)  | `await resolveMemorySessionTargetsAsync`                                            | Jan 2027 |
| `loadMemorySessionMetadata`                  | `await loadMemorySessionMetadataAsync`, `await loadMemorySessionMetadataBatchAsync` | Jan 2027 |
| Synchronous batch transcript statistics      | `await readTranscriptStatsBatchReadOnlyAsync`                                       | Jan 2027 |
| Synchronous individual transcript statistics | `await readTranscriptStatsAsync` from `session-store-runtime`                       | Jan 2027 |
| `statSessionEntrySync`                       | `await statSessionEntry`                                                            | Jan 2027 |

The replacements keep selection, ordering, missing-store behavior, and result
shapes. The synchronous selector can still query participant rows on the
calling thread. `statSessionEntrySync` warns when it reads SQLite on the host;
with supplied transcript statistics it stays a synchronous projection without
database access.

Incognito:

- Incognito targets refuse synchronous storage access with
  `IncognitoSessionSyncAccessError`. Await
  `resolveMemorySessionTargetsAsync`, `loadArchivedSessionsAsync`, or
  `buildSessionEntry` as the error names.
- Entry, reset-cutoff, corpus, and selector reads use the incognito memory
  namespace, including calls without an explicit actor binding. Missing state
  returns the normal missing result without creating a session.
- Archive discovery returns no durable artifacts for incognito. Private
  transcripts are not added to the durable Memory ingestion corpus.

The released durable synchronous full-row session getter keeps its separate
compatibility contract.

### Memory read missing results

Memory managers return `status: "ok"` for successful excerpts and
`status: "not_found"` when an allowed file is missing. Empty files and empty
ranges stay distinct from missing files.

At registration, a statusless result from an older external memory manager is
treated as a successful read and becomes `status: "ok"`, including empty
results without range metadata. Only an explicit `status: "not_found"` reports
absence. New producers must emit that status for missing files. Statusless
input normalization stays until an announced stable removal release.

### Runtime config snapshot reads

| Deprecated                                                                                   | Replacement                                                                                                                | Removal  |
| -------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | -------- |
| `runtime-config-snapshot.getRuntimeConfig`, `memory-core-host-runtime-core.getRuntimeConfig` | `readRuntimeConfig` for a prepared snapshot, or `await captureRuntimeConfigAsyncReader()()` at a cold preparation boundary | Jan 2027 |

The deprecated methods keep their synchronous cold-load contract. Legacy use
emits one `DEP_SESSION_PERSISTENCE` warning per plugin and runtime-config family
per process. The stored-config format is unchanged.

### Config record migrations

Use `mergeMissing(canonical, legacy)` from
`openclaw/plugin-sdk/runtime-doctor-migrations` to fill undefined fields without
replacing authored values.

- Fills existing nested records in place and keeps authored arrays, nulls, and
  scalars.
- Assigns missing values by reference. Clone the input yourself if the
  migration must not share it.
- Skips undefined source values and `__proto__`, `prototype`, and `constructor`
  keys at each merged level. It does not recursively sanitize newly assigned
  subtrees.

### Plugin state migration declarations

Bundled plugins list every migration under `doctorContract.stateMigrations` in
`openclaw.plugin.json` and export the matching `stateMigrations` array from
their doctor-contract artifact. Keep the IDs, order, `doctorOnly` flags, and
phases identical. Read-only Doctor planning uses these descriptors without
loading the plugin.

Copied-state planning refuses migrations from installed external plugin
artifacts, including manifests with descriptor arrays, until candidate
validation binds those artifacts separately. The legacy value `true` still
locates their dynamic contract for non-planning Doctor flows.

Migration helpers from `openclaw/plugin-sdk/runtime-doctor-migrations`:

| Helper or field                                                                      | Use                                                                                                                                                                                                |
| ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `definePluginDoctorMigrationFromPlans(...)`                                          | Plan-based migrations. Keeps move, copy, preview, and plugin-state import behavior.                                                                                                                |
| `sqliteOnly: { family: "state" }` on `PluginDoctorStateMigration`                    | Legacy SQLite migrations (or another configurable database family). Optional `postgresNote` explains retained legacy artifacts or rebuilding from authoritative sources.                           |
| `collectBackupResources` callback                                                    | Read-only backup inventory. Return absolute paths with kind `sqlite`, `file`, or `directory`, including destinations that do not exist yet.                                                        |
| `defineLegacyJsonStateMigration(...)`                                                | Single-file imports. Skips missing sources (`ENOENT`) and values the plugin parser rejects with `null`.                                                                                            |
| `defineRetiredPluginStateMigration({ id, label, intermediateVersion, findSources })` | Formats outside the [supported upgrade window](/gateway/doctor/config-migrations#retention-policy). Optional `recoveryInstructions`; `assertSupportedState(input, sources?)` at runtime admission. |
| `phase: "after-session-repair"`                                                      | Migrations that need repaired session ownership evidence.                                                                                                                                          |
| `inspectCronJobs`, `repairCronJobs(inventory, changes)` context methods              | Explicit cron migrations for trusted bundled and official plugins.                                                                                                                                 |

`sqliteOnly`: the host runs detection before porting that family to PostgreSQL
and refuses pending work with `openclaw doctor --fix` guidance. When the
family's effective engine is already PostgreSQL, the host skips detection,
repair, and backup-resource callbacks. Migrations without this declaration keep
their existing behavior.

`collectBackupResources`: never open a writable store or run the migration
during inventory. When `requireLocalResources` is true, reject remote or
unlisted data instead of reporting an incomplete inventory as complete. A plugin
without a callback gets one typed `undeclared-migration-resources` warning, and
its extra migration resources cannot be verified. Declare an explicit empty list
when a migration changes only core-captured state or has no data resources.
Malformed declarations and invalid inventories still fail. Collection does not
capture or restore data, authorize a migration, or replace an updater's
required capture checks.

`defineLegacyJsonStateMigration`: other read errors and invalid JSON reach
Doctor's detection or migration warnings. The source stays untouched so the
operator can fix it and retry.

`defineRetiredPluginStateMigration`: the plugin supplies absolute candidate
paths or immediate directory selections `{ directory, prefix?, suffix }`. The
helper checks existence without parsing or changing source bytes. Missing paths
are ignored; other read errors are failures. Doctor reports a refusal that names
the intermediate release and retained files. Use `recoveryInstructions` when the
bridge needs an owner-specific step beyond Doctor. A caller with a selected file
can pass that path to `assertSupportedState`. Keep account and workspace
discovery in the plugin.

`after-session-repair`: ordinary Doctor detects these migrations; `--fix`
applies them after session repair. The context provides bounded
`readPluginStateEntriesInKeyRange` and `readSessionIdentityEvidenceBatch` reads,
plus `deletePluginStateEntriesIfUnchanged` during a fenced repair only. Keep
unknown or ambiguous ownership and delete only the observed raw rows.

Cron jobs: `inspectCronJobs` does not create storage and returns raw
definitions, row IDs, ordering, validation findings, and store keys for every
persisted partition. `repairCronJobs` is available only during offline repair.
It saves a verified shared-state SQLite backup, rechecks the inspected
definitions, then applies all selected replacements or deletions in one
transaction. A replacement keeps the row ID, partition, ordering, and runtime
state. The result reports `changed` and the retained `backupPath`; a no-op
creates no backup. Plugins classify their own historical jobs and keep ambiguous
rows. Older hosts can omit these methods, so check availability. These helpers
follow the [native-plugin trust model](/plugins/architecture#execution-model):
eligible plugins run with host privileges, and the API does not isolate mutually
untrusted native plugins.

Deprecated but supported through one doctor-pipeline adapter for external
plugins: the setup-entry `legacyStateMigrations` option and feature flag,
`setupFeatures.legacyStateMigrations`,
`BundledChannelLegacyStateMigrationDetector`, and
`ChannelPlugin.lifecycle.detectLegacyStateMigrations`. The adapter is removed
after OpenClaw 2027.1 only when a published-plugin reader sweep finds no
remaining users.

### AuthStorage SQLite migration

| API                                         | Status                                                                                                                                                                                             |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `await AuthStorage.forAgentAsync(agentDir)` | Standard constructor. Persists provider-default credentials in the agent's auth-profile rows and never creates `auth.json`. Harness plugins receive the prepared instance as `params.authStorage`. |
| `AuthStorage.create(authPath)`              | Deprecated, Jan 2027. Emits `AUTH_STORAGE_CREATE_DEPRECATED`. The path only derives the owning agent directory; it reads and writes the auth-profile database, not the named JSON file.            |
| `FileAuthStorageBackend`                    | Internal, not exported from `openclaw/plugin-sdk/agent-sessions`. Emits `FILE_AUTH_STORAGE_BACKEND_DEPRECATED` and never reads or writes the legacy file.                                          |

### Auth display-path compatibility

Public physical database-path displays are retired after 2026-12-31. External
plugins should display provider and profile identifiers instead. There is no
public async replacement for `resolveAuthStorePathForDisplay`; the synchronous
helper is supported through 2026-12-31 and removed in the first January 2027
stable release.

Bundled plugins can await `AuthStorage.resolvePathForDisplayAsync` from the
private `openclaw/plugin-sdk/agent-sessions` surface. It picks the agent-local
database when that auth store exists, otherwise the shared store.
`resolveProviderAuthProfileMetadataAsync` returns profile and account
identifiers, not the selected database path, so it is not an equivalent
replacement. The bundled Hermes migration uses
`resolvePathForDisplayAsync` for auth and secret preview targets
(`database-path#profileId`).

If a manifest field is still accepted, keep using it until docs and diagnostics
say otherwise. New code should prefer the documented replacement. Existing
plugins should not break during ordinary minor releases.

The dated compatibility registry also tracks shipped annotations that do not
belong to one legacy subpath. Unless the table lists a later date, these records
use 2026-10-01 as the earliest review date. Removal still needs the condition in
the last column. The October 1 families are `removal-pending` while those
migrations are unverified; their original dates are unchanged.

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

The deprecated `sourceVisibleReplies` delivery default stays supported for July
2026 `@openclaw/codex` plugins. Migrate to
[`deliveryDefaults.visibleReplies`](/plugins/sdk-agent-harness/sessions-and-results#harness-delivery-defaults).
Published-plugin checks must include supported older versions, because updates
can keep an older or linked plugin package.

**Removed exports.** Update plugins that import these before you update the
host. These removals do not change stored config, credentials, cache entries, or
session data.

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

The stream constants are removed from both `provider-stream` and
`provider-stream-family`. The constructors keep their behavior.

These hook aliases stay, with a reader-dependent removal condition, because
published `2026.7.1` and `2026.7.33` through `2026.7.35` packages import them:

| Alias                             | Subpaths                                    | Published readers         |
| --------------------------------- | ------------------------------------------- | ------------------------- |
| `MOONSHOT_THINKING_STREAM_HOOKS`  | `provider-stream`, `provider-stream-family` | Moonshot providers        |
| `NATIVE_ANTHROPIC_REPLAY_HOOKS`   | `provider-model-shared`                     | Anthropic Vertex provider |
| `PASSTHROUGH_GEMINI_REPLAY_HOOKS` | `provider-model-shared`                     | Kilocode provider         |

### Published channel setup compatibility

Slack, Discord, Signal, and Microsoft Teams packages published through
`2026.7.1` import channel-specific config schemas from
`openclaw/plugin-sdk/bundled-channel-config-schema`. The published Slack and
Discord packages also import `createLegacyCompatChannelDmPolicy` and
`promptLegacyChannelAllowFromForAccount` from
`openclaw/plugin-sdk/setup-runtime`.

These exports stay as deprecated runtime compatibility adapters. New and
republished plugins should own their config schemas and setup policy locally:

| Deprecated                               | Replacement                                                                 |
| ---------------------------------------- | --------------------------------------------------------------------------- |
| Channel-specific config schemas          | `buildChannelConfigSchema` from `openclaw/plugin-sdk/channel-config-schema` |
| `createLegacyCompatChannelDmPolicy`      | `createChannelDmPolicy` from `openclaw/plugin-sdk/channel-dm-policy`        |
| `promptLegacyChannelAllowFromForAccount` | `promptResolvedAllowFrom` from `openclaw/plugin-sdk/setup-runtime`          |

Keep all six exports until the minimum supported published versions of these
plugins no longer import them.

### Channel setup input field compatibility

`ChannelSetupInput` permanently types only the cross-channel setup envelope.
Channel-specific fields stay typed in a deprecated compatibility tier so
existing external plugins still compile while authors move those fields into
plugin-local setup input types.

OpenClaw does not ship major releases. A registry sweep on 2026-07-22 inspected
426 published out-of-tree channel plugins and removed 21 fields with no readers.
The 22 retained fields each have a known published reader. Each further field is
deleted as soon as no published plugin reads it. The same sweep removed 23
legacy undeclared-adapter promotion keys. Six common keys and the setup-only
`rooms` key remain; that set also shrinks as published plugins declare
`singleAccountKeysToMove`.

The shared type has no index signature. Plugin-owned keys can still be present
on runtime input objects; declare them in a plugin-local intersection or narrow
them through the owning plugin's setup schema.

| `code`                                  | `owner`   | `replacement`                                                                                    | Removal condition                                                     |
| --------------------------------------- | --------- | ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------- |
| `plugin-sdk-channel-setup-input-fields` | `channel` | Intersect `ChannelSetupInput` with a plugin-local type that declares the owning channel's fields | Delete a field when the published-plugin registry sweep has no reader |

Declare `singleAccountKeysToMove`, including an empty array when the plugin
needs no extra promotion keys, so the shared fallback can be retired one key at
a time.

#### Verifying readers

1. Page through `https://clawhub.ai/api/v1/packages?family=code-plugin&limit=100` with each `nextCursor`, and keep packages whose `categories` include `channels`.
2. Add npm candidates from `npm search --json --searchlimit=1000 "openclaw channel plugin"`. Add source-only candidates from GitHub code searches for `openclaw/plugin-sdk/channel-setup`, `openclaw/plugin-sdk/setup`, and `openclaw/plugin-sdk/core`.
3. Resolve each candidate's latest published version. Run `npm pack <package>@<version> --json --pack-destination <temp-dir>`, unpack it, and inspect shipped `dist` JavaScript and declarations for direct or destructured field reads. Download the ClawHub artifact when a package has no npm release.
4. Record package, version, field or promotion key, and matching file. A field or key is deletable only when no published plugin artifact reads it. Keep the reader names in the code comments beside the retained field and key lists synchronized with the sweep.

This is a source and type compatibility record only. The registry entry has
`removeAfter: 2026-10-01`, but setup input runtime objects and behavior are
unchanged. The date starts a review; each field stays until its published
artifact reader count is zero.

Audit the current migration queue with `pnpm plugins:boundary-report`:

| Flag                                                    | Effect                                                                                             |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `--summary` (or `pnpm plugins:boundary-report:summary`) | Compact counts instead of full detail.                                                             |
| `--json`                                                | Machine-readable report.                                                                           |
| `--owner <id>`                                          | Filter to one compatibility owner.                                                                 |
| `--fail-on-eligible-compat`                             | Exit non-zero for dated `deprecated` records starting at 00:00 UTC on the day after `removeAfter`. |

`pnpm plugins:boundary-report:ci` runs with the compatibility fail flag.

| Record state                         | When it changes                                                                                                                 |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| `deprecated` with `removeAfter`      | `removeAfter` is the final compatibility day. `2026-09-01` becomes eligible at `2026-09-02T00:00:00Z` and trips the fail flag.  |
| `removal-pending` with `removeAfter` | Due for review at 00:00 UTC on its `removeAfter` date. Reported with blockers. Does not trip the fail flag.                     |
| `stable-deprecation-period` gate     | The owner prepares an ordinary stable release window. `removeAfter` stays unset until the final date is approved and announced. |
| Neither `removeAfter` nor a gate     | Reported as `no-date` and stays ineligible.                                                                                     |

No state authorizes automatic removal. The replacement and deprecation must ship
in stable first. The report shows the date or named gate, counts local code and
doc references, lists `removal-pending` records with their blockers and
surface-token reader references, and summarizes the private memory-host SDK
bridge. Reader references are triage signals, not published-artifact proof.

### TTS preference resolution

| Deprecated                                       | Replacement                                                                                                            | Record                            | Removal  |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- | --------------------------------- | -------- |
| `resolveTtsPrefsPath(config)` (returns `string`) | `await resolveTtsPrefsPathAsync(config)` from `openclaw/plugin-sdk/agent-runtime` or `openclaw/plugin-sdk/tts-runtime` | `tts-preferences-sync-resolution` | Jan 2027 |

Explicit config and environment paths keep their precedence. The synchronous
call warns when it needs legacy resolution. It uses only a machine path the
async resolver already admitted; before that, it falls back to the default path
after checking explicit config and the environment. It never opens SQLite.
`buildTtsSystemPromptHint(config, agentId, options)` keeps its synchronous
return value; pass prepared preferences to keep it free of state-store reads.
The async `maybeApplyTtsToPayload` prepares preferences when none are supplied.
Removal also requires migration of published plugin readers. See
[TTS prompts](/plugins/sdk-migration/async-transcript-and-tts#tts-prompts).

### Media legacy projection

The `media-legacy-projection` record covers the old parallel media fields,
payload builders, hook metadata aliases, and media template names. Its approved
`removeAfter` date is **2026-10-01**. Removal also requires a clean
published-plugin artifact sweep, so the record is `removal-pending` with the
original date kept until that proof is complete.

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

If remote media is not staged locally, use `event.originalMedia` for identity
and diagnostics and wait for `event.media`. `event.mediaStagingPending`
identifies that state.

### Cron store path resolution

| Deprecated                                       | Replacement                                                                                 | Record                 | Removal  |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------- | ---------------------- | -------- |
| `resolveCronStorePath(storePath?)` (synchronous) | `await resolveCronStorePathAsync(storePath?)` from `openclaw/plugin-sdk/cron-store-runtime` | `cron-store-sync-path` | Jan 2027 |

Resolve the path before you call `loadCronStore` or `saveCronStore`. An explicit
path still takes precedence. Legacy calls emit one `DEP_PLUGIN_SDK` warning per
plugin and capability family. Stored cron data and partition selection are
unchanged.

### Session transcript search views

| Deprecated                                            | Replacement                                                                                                        | Removal  |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | -------- |
| `loadCombinedSessionStoreForGateway(config, options)` | `await loadCombinedSessionStoreForGatewayAsync(config, options)` from `openclaw/plugin-sdk/session-transcript-hit` | Jan 2027 |

The async method reads the same complete session entries and excludes incognito
sessions. The synchronous method keeps its return shape and warns. See also
[combined session-store reads](#combined-session-store-reads).

### Web search provider lists

| Deprecated                                    | Replacement                                              | Removal  |
| --------------------------------------------- | -------------------------------------------------------- | -------- |
| `runtime.webSearch.listProviders({ config })` | `await runtime.webSearch.listProvidersAsync({ config })` | Jan 2027 |

The async method applies the existing provider selection rules. The synchronous
method keeps its return shape and emits one `DEP_PLUGIN_SDK` warning per plugin
and capability family. Offline CLI and Doctor preparation keep native
synchronous discovery.
