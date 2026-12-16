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

For the [synchronous SQLite APIs](/plugins/sdk-migration/sqlite-async), the final
compatibility day is **2026-12-31**. Removal ships in the **first January 2027
stable release**, without a Plugin SDK major version. Other compatibility
records retain their own separately announced windows.

Synchronous SQLite migrations emit one runtime warning per plugin identity,
deprecated capability family, and method per Gateway process. Other SDK writer
migrations retain one warning per plugin identity and capability family. Warnings
occur on actual legacy use, never import, and survive plugin reloads. They name
the invoked method, supported replacement, current compatibility promise, and
removal release. Unknown direct SDK consumers share an SDK-level budget with the
same family and method rules. Diagnostics contain no database paths, credentials,
payloads, or stack dumps. This policy replaces the earlier no-new-runtime-warnings
rule for these migrations; unrelated documentation-only records retain their own
policy.

Synchronous compatibility writers that retain native adapters still commit before
returning. Retired adapters reject calls as documented in their records below.
Awaited mutations complete only after committed facts have been installed.
SessionManager and its extension/provider adapters share the session-persistence
family, with a separate warning for each deprecated method.

### Session-controller cutover exception

The session-controller cutover has three explicitly approved immediate breaks,
without compatibility aliases or a deprecation window:

- Session-keyed `setActiveEmbeddedRun(...)` requires a host-admitted harness
  attempt. Unadmitted calls throw `AgentHarnessPreflightError` with code
  `SESSION_CONTROLLER_ADMISSION_REQUIRED` and migration guidance.
- Gateway handler context no longer exposes mutable `chatAbortControllers` or
  `chatQueuedTurns` maps. Compose authorized Gateway methods and read session
  projections instead of mutating session ownership.
- `AgentTurnStartOwner.observe()` replaces `expiresAtMs` with
  `startDeadlineAtMs`, which describes the controller's execution-start budget.
  It is optional and nullable; it is not an execution-authority expiry.

Reading a removed map or the old observation property fails with code
`PLUGIN_CAPABILITY_REMOVED` and identifies the removed capability. Follow the
[session-controller migration](/plugins/sdk-migration#session-keyed-harness-registration)
before upgrading. This exception does not change other compatibility records,
including Gateway placement and publication services, opaque model-request
generation identity, or the `recoveringModelAttempt` result from
`abortAndDrainAgentHarnessRun`.

With `forceClear: true`, `abortAndDrainAgentHarnessRun` asks the session controller
to revoke the captured writer's authority. `forceCleared: true` records that
successful cleanup; `drained` remains false while the backend is still settling.
Cleanup preserves committed outcomes and successor sessions. If the writer cannot
be safely revoked, `forceCleared` stays false and its custody remains retained.

### Implicit default model

OpenClaw no longer picks a model when config names none. As of November 21, 2026,
`resolveDefaultModelForAgent` from `openclaw/plugin-sdk/agent-runtime` and
`runtime.modelConfig.resolveDefaultModelForAgent` return `undefined` when no model
is configured; a plugin that needs a model must handle that case, usually by telling
the user to choose one. This return-type change ships without an alias because
returning a model nobody configured was the defect.

`openclaw/plugin-sdk/agent-runtime.DEFAULT_PROVIDER` and `runtime.agent.defaults`
are deprecated under the `plugin-sdk-implicit-default-model` record. They keep
their values (`openai` and the retired implicit model) until a later stable release,
after a separately announced deprecation window and explicit maintainer approval
for removal. `DEFAULT_PROVIDER` remains only the provider assumed for a legacy bare
model id. Neither value is a configured model; do not run one as a fallback.

### Channel prepared tool policy

`BuildChannelInboundEventContextParams.access.toolPolicy` and
`MsgContext.ConversationToolPolicy` are deprecated as of October 12, 2026.
They remain source-compatible until a **later stable release**, after a separately
announced deprecation window and explicit maintainer approval for removal. No
removal date is set; the `stable-deprecation-period` gate does not itself authorize
removal. The synchronous SQLite cutoff does not apply to these fields. Legacy use
emits the bounded `DEP_CHANNEL_PREPARED_TOOL_POLICY` warning.

The compatibility adapter retains the supplied policy for the **original external
request**, including time waiting in its queued turn. That snapshot does not
refresh when configuration changes. It remains local to that execution and is not
copied into requester provenance or passed to a new delegation.

Move configuration-derived policy to `security.resolveDirectToolPolicy` for direct
conversations or `groups.resolveToolPolicy` for shared conversations. The host calls
these adapters at execution admission with current configuration and preserved
authenticated sender, account, and conversation facts. An admitted execution keeps
that prepared policy; a newly admitted delegated execution resolves policy again
for its original requester at the destination. These callbacks do not change the
separate spawned-child authority envelope contract.

Bundled Telegram direct messages use `security.resolveDirectToolPolicy`; X guest
mentions use their existing `groups.resolveToolPolicy` adapter. External
plugins still supplying the deprecated field retain snapshot behavior, so fresh
configuration at admission requires migrating that producer. A plugin with a
restriction supplied by an external authority must define its original-request
lifetime with that authority; the deprecated field does not grant an indefinite
restriction over descendant work.

### Harness deletion companions

Unbound `AgentHarnessSessionDeletionMutation` callbacks are deprecated. During
Gateway operation, OpenClaw commits file-backed session deletion in its worker before
calling the opaque `commit` callback. It does not invoke the opaque `rollback`
callback when that database transaction fails, because the companion has not
been changed. Legacy use emits one deprecation warning per plugin and callback
family. Removing the unbound callback contract requires an announced stable-release window.

Wrap best-effort external cleanup in `createNativeSessionCommitFinalizer` from
`openclaw/plugin-sdk/agent-harness-session-runtime`. A failed legacy callback is
logged as a cleanup warning; it does not undo an acknowledged session deletion.
A process exit after the session commit can leave companion cleanup unfinished,
so cleanup must tolerate an absent session and be safe to retry.

Use the existing native session binding lifecycle for reversible plugin-state
changes that must settle with session deletion. Its worker receipt and rollback
preserve those storage guarantees. Initializer rollback is marked complete only
after the same receipt acknowledges deletion. Explicit stopped-owner Doctor/CLI
maintenance retains its admitted native transaction, as does the process-local
incognito owner during its separate migration.

### Retained helper contracts

For a user message that carries runtime context, replace `runtimeContextCarrier: true`
with `runtimeContext: {}`. Move `runtimeContextCarrierRetained` to
`runtimeContext.retained`. When both formats are present, the entire
`runtimeContext` object wins, even when it omits `retained`. The old retention
flag alone does not mark a message as runtime context.

Keep both deprecated fields together until the minimum supported plugin API
excludes 2026.9.7. Check the [plugin API range](/plugins/manifest/package-json)
before removing either field.

The question-reaction helpers in `openclaw/plugin-sdk/question-gateway-runtime`
remain available for existing third-party plugins without a contract change. Bundled
channels no longer use question reactions. New integrations should declare
native question input through
[`agentPrompt.questionInputMode`](/plugins/sdk-channel-plugins#what-your-plugin-owns)
or let the agent ask in plain text. Native controls use `questionGatewayRuntime.resolveOption` with `version: 2` and the verified channel, account, and sender identity in `caller`. This hosted path honors the question creator’s strict-collaboration setting and can return `denied`; keep the controls usable after denial. The existing operator-level resolver and reaction contracts are unchanged. No removal date has been announced.

`openclaw/plugin-sdk/sandbox.resolveSandboxRuntimeStatus` is deprecated. Await
`resolveSandboxRuntimeStatusAsync` for a session lookup, or use
`resolvePreparedSandboxRuntimeStatus` with an already selected full session entry
(or `null` for acknowledged absence). The synchronous adapter retains its old
behavior and emits one bounded `sandbox-runtime-status` warning per plugin. It
will be removed in a later release after stable deprecation. Bundled execution
paths prepare policy through the session worker and retain its authority through the effect;
this migration changes no schema, retention, or update behavior.

Transcript append and lock preparation now uses
[`preparation.prepareMessage`, `preparation.source`, and `withSessionTranscriptWrite`](/plugins/sdk-migration/how-to-migrate#await-locked-transcript-preparation).
The `transcript-lock-sync-message-preparation` and
`transcript-strict-sync-message-preparation` records retain the old lock functions,
`prepareMessageAfterIdempotencyCheck`, and `beforeFreshMessageCommit` for durable
targets with their original transaction ordering. One deprecation warning is
emitted per plugin for this family. Incognito and actor-bound targets reject the
old form with an actionable replacement error. The old exports and fields remain
available to compile existing plugins through **2026-12-31** and will be removed
in the **first January 2027 stable release**. Incognito targets use the memory actor. Durable stored data, schema,
retention, and update behavior are unchanged.

Discord and llama.cpp retain their declared OpenClaw 2026.9.2 host support.
They use the newer prepared-expiry, DM-policy refinement, and live-catalog outcome
helpers when those exports are available, with plugin-local fallbacks for the
2026.9.2 SDK. The fallbacks preserve Discord's timestamp validation, idle-first
expiry ties, and root/account DM-policy validation through the older SDK
validators, and llama.cpp's ready, authentication-rejected, and unavailable catalog outcomes
with credential-profile attribution. They do not retry or suppress errors from
an available newer helper. Remove these fallbacks only when the declared plugin
API floor no longer includes 2026.9.2; test built plugin imports against that
minimum host before changing unconditional SDK imports.

Voice Call also retains its declared 2026.9.2 host support. Its realtime upgrade
handler keeps the two HTTP rejection responses local because that SDK has no
`websocket-runtime` subpath. Rejection bytes flush before the socket is destroyed,
and socket errors retain their normal cleanup behavior. Remove this local
transport compatibility code only when the declared plugin API floor excludes
2026.9.2.

Retained compatibility entrypoints keep their shipped caller names:
`inbound-envelope` uses `resolveStorePath`, `provider-catalog-runtime` exports
`resolvePluginProviders`, and `agent-runtime`'s
`resolveThinkingDefaultWithRuntimeCatalog` accepts `loadModelCatalog`.

`resolvePluginProviders` remains synchronous and returns the existing provider
array. When it borrows from an owned inspection, the Gateway lifecycle or
executable CLI invocation retains the backing resources until its actual work
and cleanup finish. Finish calls using those providers before the host closes;
keeping the array does not authorize use after host retirement. A released
inspection stays retired, and a new lookup through that inspection is refused.
Callers outside an OpenClaw host retain the standalone process lifetime of this
SDK contract; process exit does not guarantee asynchronous plugin disposal.

Inspection release relinquishes the inspection's own claim. If an SDK host
still borrows the same source, final disposal belongs to that host. The host
reports later disposal failures during teardown; they cannot retroactively
change an already returned inspection result. Internal provider resolvers do
not acquire this compatibility lifetime.

`text-chunking` retains positional `CodeRegion` inputs with `start` and `end`
offsets for `isInsideCode`. Regions returned by `findCodeRegions` additionally
include parser-owned `block` metadata; callers supplying their own ranges do not
need to provide it.

### Session header link helper

`createSessionHeaderLink` from `openclaw/plugin-sdk/control-ui` shipped in
OpenClaw 2026.10.1 and is deprecated. Session conversation links were retired,
so hosts no longer pass `props.session` to `session-header` accessories. The
helper still mounts, but its link never renders. Plugins built against
2026.10.1 keep loading. Render a custom accessory instead. The
`plugin-sdk-session-header-link` record allows removal after 2027-01-12.

### Private runtime facade exports

Some `openclaw/plugin-sdk/*` subpaths ship as JavaScript-only runtime facades
without a `types` export condition. They are not a typed third-party contract,
but published plugins still import named helpers from them, and a missing name
fails ESM linking so the whole plugin stops loading. OpenClaw 2026.10.5 betas
removed some of these names. Exports with published external importers are
restored and deprecated under the `plugin-sdk-private-runtime-shipped-exports`
record, which lists each `subpath.name` surface and allows removal after
2027-01-15. Examples include `readApprovalReactionDeliveryMetadata` from
`approval-reaction-runtime`, web-search credential setters from
`provider-web-search`, and `wrapWebContent` from `provider-web-fetch`. Move to
a typed public subpath that exports the helper, or keep a plugin-local copy.

### Harness tool construction

Harnesses should await `params.hostCapabilities.createToolSurfaceAsync(options,
bindingOptions?)`. Each construction reads fresh exec policy through the existing
worker, then binds tools to the exact admitted host. Ordinary exec-approval read
errors use conservative deny defaults. Migration errors and authority loss reject
construction; callers must not retry through the synchronous factory.
The public `createOpenClawCodingToolsAsync(options?)` factory from
`openclaw/plugin-sdk/agent-harness` provides the same awaited preparation for
non-harness callers. Harnesses use the host capability to retain its source
authority and private bindings.

The synchronous `createToolSurface` and `createOpenClawCodingTools` contracts
shipped in OpenClaw 2026.9.8 remain available with their existing arguments,
array results, and completion timing. TypeScript marks them deprecated for
removal in a later stable release after the announced window, subject to explicit maintainer
approval. Bundled callers use the awaited factories. This migration changes no
stored data, schema, retention, or update behavior.

### WebSocket options and constructors

`websocket-runtime` retains the `ws.ClientOptions` alias and `WebSocket`
constructor signatures shipped in OpenClaw 2026.9.6. Host-internal TLS type
corrections must not change plugin callback typing or constructor overloads.
A source-incompatible correction to this public contract requires an approved,
versioned SDK migration.

### Gateway worker environment creation

`GatewayRequestHandlerOptions` from `core` and `gateway-runtime` retains the
worker-environment creation contract shipped in OpenClaw 2026.9.5. When
`context.workerEnvironmentService` is available, its `create` method accepts
positional arguments in this order: `profileId`, `idempotencyKey`, `machineClass?`,
`executionMode?`, `projectPath?`, `signal?`, `os?`, and `runSetupScript?`.
Retries that avoid duplicate effects and caller cancellation keep their existing behavior across
host upgrades. Changing this contract requires an explicitly approved SDK
migration.

### Gateway placement and publication readers

The Gateway context exposed by `GatewayRequestHandlerOptions` from `core` and
`gateway-runtime`, and by `getPluginRuntimeGatewayRequestScope()` from
`plugin-runtime`, retains deprecated placement signatures until their separately
announced ordinary stable removal release. Placement reads and writes now use the existing shared-state
workers; the native synchronous database paths are retired.

`workerSessionPlacementService.get` and `getMany` read only committed in-process
receipts. A cold or invalidated entry throws with instructions to await `getAsync`
or `getManyAsync`; absence is returned only when the owner has published that fact.
Synchronous inventory methods (`list`, `listForReconcile`,
`listPendingWorkspaceResults`, and `getWorkspaceResultReconcilingSessionIds`) and
mutations (`retireSessionPlacement` and `clearLocalTurnClaimsAfterRestart`) throw
with their `Async` replacement. These calls neither query SQLite nor queue work.
Legacy placement reads and writes share their per-plugin capability-family warning.

The built-in `placementStandingGrants.resolveBinding`, `retain`, and `validate`
methods likewise throw migration-directed errors. Await their `Async` replacements;
`resolveAsync` can combine binding and retained-parent validation. Immediately
before transport, await `consumeAsync`, then use synchronous `consume` for the final
receipt and expiry check without SQLite. Current placement, pairing, parent approval,
and caller authority remain required at the effect. Custom released service objects
retain their own explicitly selected compatibility contracts; the built-in Gateway
never falls back to native SQL. See [placement preparation](/plugins/sdk-migration/how-to-migrate#await-placement-preparation).

`githubPublicationService.deferOrphanedRequests()` retains its `void` signature
but now fails at invocation; use `await deferOrphanedRequestsAsync()` to defer
orphaned requests. Other deprecated publication methods likewise retain their
signatures only for migration discovery and fail with replacement guidance.

GitHub publication's opaque requester, `personalStatus`, and synchronous lifecycle methods, plus
managed OAuth `cancelAuthorization` and `retireProfile`, and personal OAuth
`cancelAuthorization` and `disconnect`, share the
`github-publication` runtime warning budget. The OAuth methods retain
their synchronous results until the same removal gate; migrate managed OAuth to
`cancelAuthorizationAsync` and `retireProfileAsync`, and personal OAuth to
`cancelAuthorizationAsync` and `disconnectAsync`. Publication status readers use
`await personalStatusAsync(...)` with the same arguments. Follow the
[V2 request and lifecycle migration](/plugins/sdk-migration/how-to-migrate#await-github-publication-operations)
for required host capabilities and callback ordering. This does not change the
warning policy of the placement reader family.

### Approval callback timing

The deprecated `GatewayRequestHandlerOptions.sessionMutationCommitGuard` callback
keeps its signature for approval requests, but now runs at the worker's precommit
boundary. A throw rejects and rolls back that write. The callback can inspect live
host authority; it cannot observe tentative worker rows through a host database
connection or depend on the former host transaction view. Use host-bound
`api.runtime.gateway.request` approval methods instead. Legacy use shares the
`native-approval-callback` warning budget. Boot orphan cleanup and terminal pruning
remain synchronous boot-admission work. Schemas, retained decisions, durability,
and update behavior are unchanged.

### Channel pairing allowlists

`readChannelAllowFromStoreSync` from `openclaw/plugin-sdk/channel-pairing` is
deprecated as of October 3, 2026. Await `readChannelAllowFromStore` from the same
subpath with the same channel, environment, and optional account ID. Both APIs
shipped in OpenClaw 2026.9.8; the synchronous API keeps its signature and native
behavior until an announced later stable release and explicit maintainer approval.

The async API and bundled channel callers read current allowlist rows in the
shared-state worker. Account normalization, entry ordering, and ingress policy
gates are unchanged. A missing store returns an empty allowlist without creating
storage; boot and Doctor own initialization and migrations. Read failures
propagate to the caller, and ingress still blocks requests on read failure. Prepared
entries do not replace current message or channel authority. No schema, retention,
or update migration is required. Synchronous allowlist reads emit the bounded
`channel-pairing-sync-allowlist` deprecation warning.

### Inbound envelope timestamps

Await `readSessionUpdatedAtAsync` from `openclaw/plugin-sdk/session-store-runtime`
or `runtime.channel.session.readSessionUpdatedAtAsync`. The existing session
reader captures the physical store and reads current activity in its worker.
Missing stores return `undefined` without creating or migrating a database.
Read failures propagate; there is no synchronous fallback.

From `openclaw/plugin-sdk/channel-inbound`, await
`createChannelInboundEnvelopeBuilderAsync` or `resolveInboundSessionEnvelopeContextAsync`
at the message's formatting boundary. Resolve the route through `resolveAgentRoute`
from `openclaw/plugin-sdk/routing` before preparing its envelope.
Create a fresh builder for each inbound message. Its returned formatter is
synchronous and reuses that message's prepared timestamp; `previousTimestamp: null`
still suppresses timestamps for history entries. Prepared timestamps describe
activity and never replace current channel or session authority.

The synchronous timestamp and envelope APIs shipped in OpenClaw 2026.9.8 remain
deprecated compatibility until an announced later stable release and explicit maintainer
approval. Calling `readSessionUpdatedAt` through either the SDK subpath or
`runtime.channel.session` emits the same deprecation warning. The compatibility
window includes the callback-based `inbound-envelope` helpers and
`dispatchInboundDirectDmWithRuntime`; bundled callers use the awaited preparation
and `dispatchInboundDirectDm`. Existing synchronous signatures and callback timing
remain unchanged. No schema, stored data, retention, or update migration is required.

### Combined session-store reads

Await `loadCombinedSessionStoreForGatewayAsync` from
`openclaw/plugin-sdk/session-transcript-hit`. It preserves the full-entry result
and excludes incognito sessions while reading durable stores and foreign parent
metadata in the database workers. Each call observes committed in-process writes;
its returned view retains the facts captured for that call.

The synchronous `loadCombinedSessionStoreForGateway` emits a deprecation warning
and keeps its existing signature and behavior during its deprecation period. It
will be removed in a later release after stable deprecation. Bundled Memory search
uses the async method.
No schema, retained data, or update migration is required.

### Progress card handoff

`ReplyDispatchRuntimeInfo.adoptProgressContinuation(receipt)` from
`openclaw/plugin-sdk/reply-runtime` is deprecated as of October 6, 2026. Editable
progress adapters use `adoptProgressDraft(draft)` instead: they keep the card and
its rendering, and the host pushes prepared items and retires the card once. See
[progress card handoff](/plugins/sdk-channel-plugins/status-and-media#progress-card-handoff).

The receipt type shipped in OpenClaw 2026.9.8 stays source-compatible until an
announced later stable release with explicit removal approval. The host never
offers it, so a published adapter that checks for it keeps ordinary waiting-reply
delivery and the host never receives a receipt. Telegram, the only bundled
adopter, uses the draft handoff. No schema, stored data, retention, or update
migration is required.

### Watched-session harness context

`buildWatchedSessionsHarnessContext` from
`openclaw/plugin-sdk/agent-harness-runtime` is deprecated as of October 3, 2026.
Await `prepareWatchedSessionsHarnessContext` from the same subpath, passing the
same prompt inputs and a required `assertCurrent` callback bound to the current
host capability and attempt cancellation. The callback must throw when that
authority is no longer current; preparation checks it before reads and again
before disclosing the prepared context.

The awaited helper reads watched-session and session-entry facts in the existing
database workers. It preserves prompt bytes, ordering, limits, tool availability,
and visibility gates, and never falls back to caller-thread database reads.
Bundled harnesses use the awaited helper. The released synchronous helper keeps
its `string | undefined` result and behavior until an announced later stable release and
explicit maintainer approval. JSDoc and the compatibility registry record
the deprecation, and legacy calls emit a bounded migration warning. No schema
migration or update change is needed.

### Reply tool authority preparation

The October 4, 2026 `reply-tool-authority-sync-preparation` record retains the
synchronous fingerprint, projection, and binding methods reachable through
`EmbeddedRunAttemptParams.replyOperation` and `AgentHarnessAttemptParams.replyOperation`,
including their V2 types. These contracts shipped in OpenClaw 2026.9.8.
Existing snapshot literals containing only `fingerprint` and `project` remain
valid; their awaited companions are optional.

The record also retains the original V2 queue method. External implementations can add
the optional awaited queue companion described in
[awaited reply tool authority](/plugins/sdk-migration/how-to-migrate#await-reply-tool-authority).
Legacy external V2 injection backends retain fresh native policy checks; an earlier
prepared fingerprint never replaces current authority.
Supplied Talk control adapters retain fully rendered steering and follow-up input,
including prepared context and the transcript recorder, even when they ignore
optional preparation callbacks. The built-in runtime prepares that input inside
its queue reservation to preserve ordering across awaited policy reads.
Legacy V1 backends retain unbound run-owned input; caller-bound input still
requires V2. Worker preparation does not change that distinction.
Legacy ordinary queue preparation stays inside its FIFO reservation, with
synchronous final checks outside worker grants. Complete worker preparations
bind their final policy and target reads to enqueue; cleanup or notification
failure after enqueue preserves input custody and cannot authorize replay.
Question claims and cancellation retain their existing synchronous assertions,
with optional awaited companions for prepared backends.
Native session binding authorities retain their original `withCurrent` contract.
The optional `withPreparedCurrent` companion composes fresh tool policy with native
lineage admission; older authority implementations remain valid and use the full
synchronous compatibility check.

Custom question dispatchers retain their original `authority.assertCurrent`
callback and can add the optional awaited companion. Legacy external V2
dispatchers retain fresh native policy checks. Retained commit guards for
store-bound secret answers still recheck their original session owner.

Removal requires an announced later stable release and explicit maintainer
approval. TypeScript annotations and migration documentation cover the whole
contract; legacy preparation and injection fallbacks also emit bounded warnings.
SQL-free prepared projections and live effect assertions are shared with the
supported path and do not warn merely because those methods exist. Stored data,
schema, retention, and update behavior are unchanged.

### Harness attempt result migration

In OpenClaw 2026.8.1, `EmbeddedRunAttemptResult` from
`openclaw/plugin-sdk/agent-harness-runtime` requires the current `terminal`
field. Source written against the 2026.7 direct alias must migrate when it
constructs results with legacy fields such as `aborted`, `timedOut`, and
`promptError`; retaining the alias name does not make those old constructors
source-compatible.

Use `AgentHarnessAttemptResult` from the same subpath while migrating a
legacy result producer. That union accepts both the legacy fields and the
current-format result, and the host lifecycle normalizes legacy results before
core consumes them. New producers should construct `terminal`; consumers of
the union must narrow the result before reading it. The current
`EmbeddedRunAttemptResult` contract keeps `terminal` required.

### Session observer and progress visibility

The October 4, 2026 `session-observer-progress-sync-reads` record retains the
synchronous observer methods and progress visibility contracts shipped in
2026.9.8. `context.sessionObserver.handleEvent`, `getCompanionSnapshot`, and
`dispose` retain their synchronous signatures and completion behavior.
`PluginHookReplyDispatchEvent.shouldSendToolSummaries` remains a live boolean
getter, `shouldSendFullToolDetails` remains a dispatch-time boolean, and
`GetReplyOptions.onVerboseProgressVisibility` still receives a synchronous getter.

Core and bundled callers use the [awaited replacements](/plugins/sdk-migration/how-to-migrate#await-session-observer-and-progress-visibility).
The released ACP hook helper still accepts boolean-only events from external
callers; host-created events provide fresh awaited predicates. Deprecated native
reads remain compatibility debt until an announced later stable release and explicit
maintainer approval. JSDoc and the compatibility registry record the
deprecation, and use of legacy observers or visibility callbacks emits bounded
migration warnings. Schemas, retained data, and update behavior are unchanged.

### Mention Inbox persistence

The `mention-inbox-sync-persistence` record retains the TypeScript signatures of
`mentionInbox.list(client)`, `mentionInbox.dismiss(client, ids)`,
`mentionInbox.recordCommittedInput(input)`, and `mentionInbox.invalidate(sessionKey)`
until their separately announced ordinary stable removal release. Their native synchronous persistence adapters
were retired on October 11, 2026 so Gateway database work runs only in workers.
`list` and `dismiss` now return an `UNAVAILABLE` result with migration guidance;
`invalidate` throws an error with the same guidance. These rejected calls do not
read, mutate, or schedule database work. Legacy `recordCommittedInput` queues the
worker operation after any enclosing transaction commits; rollback discards it.
Await `recordCommittedInputAsync` for completion. Queued recording drains during
orderly shutdown; abrupt termination can lose an accepted legacy submission.

Use `listAsync` and `dismissAsync` with their synchronous result-publication
callbacks, and await `recordCommittedInputAsync` and `invalidateAsync`; see
[awaited Mention Inbox operations](/plugins/sdk-migration/how-to-migrate#await-mention-inbox-operations).
Core and bundled callers use these worker-backed methods. Legacy calls emit one
`DEP_SESSION_PERSISTENCE` warning per plugin and capability family per process,
with one SDK-level family warning for unscoped calls. Awaited operations retain
exact-ID matching and complete persistence before resolving. Schemas, retained
data, retention, and update behavior are unchanged.

### Personal model-account control plane

The October 3, 2026 `model-account-connect-sync-persistence` record retains the
seven synchronous `modelAccountConnectService` methods shipped in 2026.9.8:
`listLinks`, `link`, `unlink`, `list`, `select`, `status`, and `cancel`. They remain
available through the Gateway Plugin SDK context with their existing arguments,
return envelopes, and immediate completion until an announced later stable release and
explicit maintainer approval. In particular, the released action shape
`{ owner: string; assertCurrent: () => void }` remains source-compatible.

Core and bundled callers use the corresponding `Async` methods; see
[awaited personal model-account operations](/plugins/sdk-migration/how-to-migrate#await-personal-model-account-operations).
Synchronous calls emit one `DEP_SESSION_PERSISTENCE` warning per plugin and
capability family per process; unscoped callers share one family warning. The compatibility
adapters retain native database access during this window. RPC schemas,
credential storage, retention, and update behavior are unchanged.

### Awaited session persistence

The October 1, 2026 records `session-manager-sync-persistence`,
`extension-session-sync-persistence`, and `provider-replay-sync-persistence`
retain the shipped synchronous transcript contracts as named third-party
compatibility adapters. Their final compatibility day is 2026-12-31, with
removal in the first January 2027 stable release and no Plugin SDK major version.
Existing exports and immediate return values remain
available while plugins migrate; synchronous SessionManager methods and their extension/provider adapters share
one warning per plugin and session-persistence family per process.

Use the [awaited session persistence migration](/plugins/sdk-migration/how-to-migrate#await-session-transcript-persistence)
for the complete method mapping, extension calls, and versioned provider replay
types. Bundled code uses the awaited contracts. File-backed writes reuse the
shared worker writer; incognito uses the session actor's memory backend.
Synchronous incognito persistence refuses access and names its awaited
replacement. Schemas, persisted bytes, and supported update paths are unchanged.
Removal follows the announced window and the shipped-surface gates.

### Reply run-start transcript facts

`GetReplyOptions.onPreparedAgentRunStart` from
`openclaw/plugin-sdk/reply-runtime`, also provided to `reply_dispatch` hooks,
receives one `PreparedAgentRunStart` object containing `runId`, optional
`executionIdentityToken` and `options`, and required `transcriptStart` facts (or
`null` when there is no transcript). Prepare the transcript boundary through the
awaited runtime before invoking the callback. The facts describe the transcript
boundary and do not grant session or write authority.

Bundled runtimes and callback wrappers use this contract so the Gateway does not
read SQLite while handling the notification. Forward the complete object and
return the callback's result synchronously. Completion ownership requires
returning `"reply-dispatch"` synchronously; a Promise does not transfer ownership.

The deprecated `onAgentRunStart` retains the callback shipped in OpenClaw
2026.9.8: `(runId, executionIdentityToken?, options?) => unknown`, including the
optional fourth transcript-facts argument. Released callbacks and producers that
omit later arguments remain supported. Legacy invocation emits one
`DEP_SESSION_PERSISTENCE` warning per plugin and callback family per process.
The Gateway's omitted-facts synchronous read stays until an announced later stable
release and explicit maintainer approval. Schemas, retained data, and update
behavior are unchanged.

### Agent execution preparation compatibility

The execution object accepted by
`openclaw/plugin-sdk/sqlite-runtime.openOpenClawAgentSqliteWorkerStore` retains the
`prepare(source, signal?) => Promise<void>` contract published in
`v2026.10.1-beta.1`. Existing callers and two-argument implementations remain
supported. The publication source also accepts the execution object shape shipped
in `v2026.9.9`. The `v2026.10.1-beta.1` shape retains its callable
`capturePreparedGenerationClaim` method in parameter-derived types; internal
native-adoption capabilities are not required from plugins. Ordinary preparation
and host admission reuse a completed native generation and its published schema
facts. The two-argument contract is also unchanged in `v2026.10.3`.

The `agent-execution-preparation-released-signature` compatibility record is
active, with no deprecation warning or required migration. Breaking the released
contract requires a separately approved and announced compatibility window. Schemas,
stored data, and update behavior are unchanged.

### ACP metadata binding compatibility

`openclaw/plugin-sdk/acp-runtime` retains the one-argument
`readAcpSessionEntryAsync` callable published in `v2026.9.8`. The returned ACP
manager's `loadSessionEntryAsync` and `upsertSessionMeta` injection callbacks also
keep their released one-argument signatures and Promise results. Plugins do not
supply internal incognito actor bindings.

The `acp-session-metadata-released-signatures` compatibility record is active:
these APIs remain supported, with no deprecation warning or required migration.
Worker activation must preserve them; changing these released contracts requires
a separately approved and announced compatibility window.

The synchronous `readAcpSessionEntry` export remains available for the
`v2026.9.4` contract, but is deprecated. Await `readAcpSessionEntryAsync` to read
through the existing worker. Bundled callers have migrated. Legacy use emits
one `DEP_PLUGIN_SDK` warning per plugin and ACP-session family per process;
removal will follow in a later stable release after deprecation ships. The asynchronous signatures
above remain supported without warnings. This changes no schema or stored data.

### Memory session binding compatibility

`openclaw/plugin-sdk/memory-core-host-engine-sessions` retains the readers
published in `v2026.9.8`: `buildSessionEntry(path, options?)`,
`listSessionTranscriptCorpusEntriesForAgent(agentId, options?)`, and
`readSessionResetRecallCutoff(scope)`. Their Promise results and synchronous
`onTranscriptMessage(message, observedAt)` observer remain unchanged. Internal
incognito actor sources are not plugin arguments.

Corpus discovery accepts `options.config` to use the caller's prepared config
and session store without reading the host's global runtime snapshot. Memory
Core passes its manager or dreaming config through this option. Callers that
omit it continue to use the prepared host runtime config.

The `memory-session-released-signatures` compatibility record is active. These
APIs remain supported without warnings or a required migration.

### Session upstream-link writes

`openclaw/plugin-sdk/session-catalog` retains the synchronous
`upsertSessionUpstreamLink` and `deleteSessionUpstreamLink` contracts released in
`v2026.9.8`, including their immediate return values and completion timing. The
production-private `agent-harness-session-runtime` initializer also retains its
synchronous `prepare().link(input)` method for released official harnesses.

The `session-upstream-links-sync-persistence` compatibility record deprecates
those methods, and legacy calls emit bounded migration warnings. Core and bundled callers await
`upsertSessionUpstreamLinkAsync`, `deleteSessionUpstreamLinkAsync`, or the
initializer's `linkAsync`. The synchronous contracts remain until an announced
later stable release and explicit maintainer approval. See
[await session upstream links](/plugins/sdk-migration/how-to-migrate#await-session-upstream-links).

### Native session generation authority

The production-private `agent-harness-session-runtime` subpath retains the
contracts consumed by official harness packages released with OpenClaw 2026.9.8.
`captureNativeSessionGenerationAuthority` still returns `state`,
`previousSessionId`, `assertHostCurrent`, and `assertCurrent` synchronously.
`resolveNativeSessionBinding` still returns `{ binding, assertCurrent }`, and
`NativeSessionGenerationOperations` keeps its two-argument `adopt` and `reclaim`
callbacks. Their supplied assertion continues to check durable session lineage
after an awaited operation.

Current harness code awaits `retainNativeSessionGenerationAuthority`,
`resolvePreparedNativeSessionBinding`, or
`reclaimNativeSessionGenerationWithAuthority`. The resolver returns
`{ binding, authority, release }` and awaits its `readBinding` callback. Release
the capture after final effects and terminal cleanup; borrowed authorities do
not extend its lifetime.
`NativeSessionGenerationOperationsV2` requires each
mutation callback to accept `(expectedPreviousSessionId, authority)` and carry
that authority into binding storage. Use `authority.withCurrent` for synchronous
native action admission; its ordinary `assertCurrent` checks lifecycle only.
Durable lineage reads use the session worker.

`resolveNativeSessionBindingWithAuthority` is also deprecated: it retains the
synchronous `readBinding` callback for released harnesses. Use the prepared
resolver when binding reads use worker-owned plugin state.

These legacy methods share the bounded `native-session-binding` deprecation
warning. They remain until the
announced later stable release, migration of supported published official harness readers,
and explicit maintainer approval. This preserves installed harnesses
across host upgrades without extending the private subpath into a public SDK.

### Model-provider result compatibility

`openclaw/plugin-sdk/models-provider-runtime` preserves the `ModelsProviderData`
construction shape and `buildModelsProviderData` return signature published in
`v2026.7.1-2`, including typed adapters that return that shape. These contracts
remain supported until an explicitly approved SDK-breaking boundary.

Call `buildPreparedModelsProviderData` when forwarding model selections. Its
result includes the required `modelCatalog` with
the selected physical-route metadata. Both builders use one metadata producer;
callers must carry prepared rows forward rather than reconstructing them from IDs.

Both builders return the currently published menu rows without waiting for full
discovery. Results may be partial while acquisition continues in the background;
`pendingProviders` identifies providers still refreshing. Keep known choices usable
and call the builder again when the menu is reopened. Awaiting a menu builder is
not a complete-inventory guarantee. Use the catalog's explicit refresh operation
when requesting inventory acquisition rather than treating a menu read as one.

Use `getModelsRuntimeChoices(data, provider, model)` from the same SDK subpath
for a selected model. A nonempty array contains that model's eligible runtime
choices. An empty array means the current observation permits no runtime for
that model. `undefined` means the choice is unknown: the model has no observation,
the caller supplied the older result shape, or `data.isCurrent()` reports that
the prepared owner has retired. Do not replace either result with a provider
default or a runtime inferred from its name. Refresh retired data through its
owning catalog before selecting again.

Omitting `model` returns the provider's browsing union. That union does not
authorize a runtime for every model in the provider. Pass `sessionEntry` to the
builder when browsing for a session so its profile preference, explicit profile
pin, and runtime override participate in the choices. Keep the prepared physical
row and revalidate the selection through the normal command owner; a displayed
choice is not authority to use a retired generation or bypass a session lock.

Provider plugins can publish native login presence through `prepareSyntheticAuth`
with `nativeAuth: { runtime, mode }`, where `mode` is `api-key`, `oauth`, or
`token`. These facts apply only to the named runtime in the prepared generation.
They do not supply a provider bearer credential or authorize importing one into
an OpenClaw profile. The optional `pluginRoot` context comes from the plugin
loader; use it to resolve the declared dependency from that plugin's installation.

### Memory session inventory readers

`loadArchivedSessions` and `resolveMemorySessionTargets` from
`openclaw/plugin-sdk/memory-core-host-engine-sessions` are deprecated as of
October 1, 2026. Await `loadArchivedSessionsAsync` and
`resolveMemorySessionTargetsAsync` from the same subpath. The replacements
run durable archive and selector reads in the retained session worker and
preserve selection, ordering, missing-store behavior, and result shapes.
Incognito reads use committed facts from the session actor's memory backend.

Bundled memory search and memory-forget use the awaited readers. The synchronous
exports retain their durable signatures and behavior for existing consumers until removal
in an announced later stable release. Deprecation is communicated through JSDoc and the
compatibility registry, and a runtime warning once per plugin and reader family.
The retained synchronous selector can still query participant rows on the calling
thread; its awaited replacement keeps that work in the session worker.

Memory entry, reset-cutoff, corpus, and selector reads capture the incognito
memory namespace, including calls without an explicit actor binding. Missing
state returns the normal missing result without creating a session; a closed
handle cannot reopen it. Archive discovery returns no durable artifacts for
incognito. Private transcripts are not added to the durable Memory ingestion
corpus.

The synchronous `loadMemorySessionMetadata` helper is deprecated. Await
`loadMemorySessionMetadataAsync` and `loadMemorySessionMetadataBatchAsync`
instead; bundled ingestion resolves each store batch in the existing history
worker. The synchronous helper retains its signature through the deprecation
period and may be removed in a later release. Main-thread calls emit one shared Memory session deprecation warning
per plugin. Batch transcript statistics now offer
`readTranscriptStatsBatchReadOnlyAsync`; `session-store-runtime` offers
`readTranscriptStatsAsync` for individual transcripts. Their synchronous
predecessors retain their signatures until an announced later stable release and warn
on main-thread use. Worker-local statistics kernels remain synchronous.
Use `statSessionEntry` for awaited file or transcript metadata. The deprecated
`statSessionEntrySync` warns when it reads SQLite on the host; supplying prepared
transcript statistics remains a synchronous projection without database access.
Synchronous archive and selector readers retain their durable/offline contracts.
Incognito targets refuse synchronous storage access with
`IncognitoSessionSyncAccessError`: await `resolveMemorySessionTargetsAsync`,
`loadArchivedSessionsAsync`, or `buildSessionEntry` as named by the error.
Worker snapshot kernels and supplied transcript statistics remain synchronous.
The released durable synchronous full-row session getter retains its separate
compatibility contract.

### Memory read missing results

Memory managers now return `status: "ok"` for successful excerpts and
`status: "not_found"` when an allowed file is missing. This keeps empty files
and empty ranges distinct from missing files without relying on pagination
metadata.

At registration, every statusless result from an older external memory manager
preserves its legacy successful-read semantics and becomes `status: "ok"`,
including empty results without range metadata. Only an explicit
`status: "not_found"` reports absence. New producers must emit that status for
missing files; registered-input normalization remains available until an
announced ordinary stable removal release.

### Runtime config snapshot reads

`runtime-config-snapshot.getRuntimeConfig` and
`memory-core-host-runtime-core.getRuntimeConfig` retain their released synchronous
cold-load contract but are deprecated. Use `readRuntimeConfig` for a prepared
snapshot, or await `captureRuntimeConfigAsyncReader()()` at a cold preparation
boundary. Legacy use emits one `DEP_SESSION_PERSISTENCE` warning per plugin and
runtime-config family per process. Removal will follow in a later stable release
after deprecation ships. This changes no stored-config format.

### Config record migrations

Use `mergeMissing(canonical, legacy)` from
`openclaw/plugin-sdk/runtime-doctor-migrations` to fill undefined fields without
replacing authored values. It fills existing nested records in place and keeps
authored arrays, nulls, and scalars. Missing values are assigned by reference;
callers own any cloning needed to isolate the migration from its input.

The helper skips undefined source values and `__proto__`, `prototype`, and
`constructor` keys at each level it merges. It does not recursively sanitize
newly assigned subtrees.

### Plugin state migration declarations

Bundled plugins should list every migration under
`doctorContract.stateMigrations` in `openclaw.plugin.json` and export the
matching `stateMigrations` array from their doctor-contract artifact. Keep the
IDs, order, `doctorOnly` flags, and phases identical. Read-only Doctor planning
uses candidate-bundled descriptors to record exact plugin owners without
loading the plugin.

Installed external plugin artifacts are not part of the copied-state or
candidate content identity. Copied-state planning refuses their migrations,
including manifests that contain descriptor arrays, until candidate validation
binds those artifacts separately. The legacy value `true` continues to locate
their dynamic contract for non-planning Doctor flows.

Plan-based migrations can use
`definePluginDoctorMigrationFromPlans(...)` from
`openclaw/plugin-sdk/runtime-doctor-migrations` to preserve existing move, copy, preview,
and plugin-state import behavior.

For legacy SQLite migrations, declare
`sqliteOnly: { family: "state" }` (or the destination's other configurable
database family) on `PluginDoctorStateMigration`. The host runs detection before
porting that family to PostgreSQL and refuses pending work with
`openclaw doctor --fix` guidance. When the family's effective engine is already
PostgreSQL, the host skips detection, repair, and backup-resource callbacks and
records an intentional non-outcome. An optional `postgresNote` in `sqliteOnly`
can explain retained legacy artifacts or rebuilding from authoritative sources.
Migrations without this declaration keep their existing behavior.

Migrations may supply a read-only `collectBackupResources` callback, including
through `definePluginDoctorMigrationFromPlans(...)`. Return absolute paths with
kind `sqlite`, `file`, or `directory`, including destinations that do not exist
yet. Never open a writable store or run the migration during inventory. When
`requireLocalResources` is true, reject remote or unlisted data rather than
reporting an incomplete inventory as complete.

The recovery inventory collector reports one typed
`undeclared-migration-resources` warning per plugin without a callback; its
additional migration resources cannot be verified. Core-captured database state
is still covered. Declare an explicit empty list when a migration changes only
core-captured state or has no data resources. Malformed declarations and
invalid inventories still fail. Collection does not capture or restore data,
authorize a migration, or replace an updater's required capture checks.

For single-file imports, `defineLegacyJsonStateMigration(...)` skips missing
sources (`ENOENT`) and values the plugin parser rejects with `null`. Other read
errors and invalid JSON reach Doctor's detection or migration warnings; the
source remains untouched so the operator can fix it and retry.

For a format outside the [supported upgrade window](/gateway/doctor/config-migrations#retention-policy),
use `defineRetiredPluginStateMigration({ id, label, intermediateVersion, findSources })`
from the same facade. The plugin supplies absolute candidate paths or immediate
directory selections `{ directory, prefix?, suffix }`; the helper checks existence
without parsing or changing source bytes. Missing paths are ignored; other read
errors remain failures. Doctor reports a refusal naming the intermediate release
and retained files. Supply `recoveryInstructions` when the bridge requires an
owner-specific step beyond Doctor. Its `assertSupportedState(input, sources?)` operation applies
the same check at runtime admission; a caller with an already selected file may
pass that path explicitly. Keep account and workspace discovery with the plugin.

Use `phase: "after-session-repair"` when a migration needs repaired session
ownership evidence. Ordinary Doctor detects these migrations; `--fix` applies
them after session repair under SQLite maintenance ownership. The context
provides bounded `readPluginStateEntriesInKeyRange` and
`readSessionIdentityEvidenceBatch` reads, plus
`deletePluginStateEntriesIfUnchanged` only during a fenced repair. Preserve
unknown or ambiguous ownership. Delete only the observed raw rows; callbacks
retained after maintenance ends cannot authorize later writes.

Trusted bundled and official plugins may also use the optional
`inspectCronJobs` and `repairCronJobs` context methods for explicit cron
migrations. Inspection is non-creating and returns raw definitions, row IDs,
ordering, validation findings, and store keys for every persisted partition.
`repairCronJobs(inventory, changes)` is available only during offline repair:
it saves a verified shared-state SQLite backup, rechecks current authority and
the inspected definitions, then applies all selected replacements or deletions
in one transaction. A replacement preserves the row ID, partition, ordering,
and runtime state. A deletion uses normal cron scratch and grant cleanup.
The result reports `changed` and the retained `backupPath`; a no-op creates no
backup. Plugins classify their own historical jobs and retain ambiguous rows.
Older hosts may omit these methods, so a migration must check availability.

These helpers follow the [native-plugin trust model](/plugins/architecture#execution-model):
eligible plugins run with host privileges and own historical job classification.
The host enforces installation provenance, offline repair authority, unchanged
definitions, verified backup, and atomic persistence. The API does not promise
isolation between mutually untrusted native plugins.

The setup-entry `legacyStateMigrations` option and feature flag,
`setupFeatures.legacyStateMigrations`,
`BundledChannelLegacyStateMigrationDetector`, and
`ChannelPlugin.lifecycle.detectLegacyStateMigrations` remain supported through
one doctor-pipeline adapter for external plugins, but are deprecated. Removal
plan: remove that adapter after OpenClaw 2027.1 only when a published-plugin
reader sweep finds no remaining users.

### AuthStorage SQLite migration

`await AuthStorage.forAgentAsync(agentDir)` is the standard constructor for host session
storage. It persists provider-default credentials through the agent's
auth-profile rows in the selected agent engine and never creates `auth.json`.
Harness plugins receive the prepared storage instance as `params.authStorage`.

`AuthStorage.create(authPath)` remains as a named deprecated adapter for
existing plugins. The path is used only to derive the owning agent directory;
the adapter reads and writes the auth-profile database, not the named JSON file. Migrate to
`await AuthStorage.forAgentAsync(...)` now. The path-taking form emits
`AUTH_STORAGE_CREATE_DEPRECATED`. The earlier October review condition is
superseded by the common synchronous SQLite compatibility window: the final
compatibility day is 2026-12-31, with removal in the first January 2027 stable
release and no Plugin SDK major version.

`FileAuthStorageBackend` is an internal database-backed adapter, not an exported
Plugin SDK backend. It is not available as a named import from
`openclaw/plugin-sdk/agent-sessions`. Harness plugins should use the
host-prepared `params.authStorage`; host code that constructs storage should
use `await AuthStorage.forAgentAsync(agentDir)`. The internal adapter emits
`FILE_AUTH_STORAGE_BACKEND_DEPRECATED` and never reads or writes the legacy
file. Its internal deprecation window does not preserve the former SDK import.

### Auth display-path compatibility

Public physical database-path displays are retired after 2026-12-31. External
plugins should display provider/profile identifiers instead; there is no public
async replacement for `resolveAuthStorePathForDisplay`.

Bundled plugins can await `AuthStorage.resolvePathForDisplayAsync` from the private
`openclaw/plugin-sdk/agent-sessions` surface. Like the deprecated synchronous helper,
it chooses the agent-local database when that auth store exists, otherwise the shared store.
`resolveProviderAuthProfileMetadataAsync` returns profile/account identifiers,
not the selected database path, so it is not an equivalent replacement.

The bundled Hermes migration uses this distinction in auth and secret preview
targets (`database-path#profileId`), including profiles that do not exist yet.
The source callers are `extensions/migrate-hermes/auth.ts` and
`extensions/migrate-hermes/secrets.ts`; selected-store behavior is covered by
`src/agents/auth-profiles/paths-direct-import.test.ts`. The private static method
uses the canonical awaited resolver without constructing `AuthStorage` or loading
credentials. The synchronous helper remains compatible through 2026-12-31 and
is removed in the first January 2027 stable release.

If a manifest field is still accepted, keep using it until docs and
diagnostics say otherwise. New code should prefer the documented replacement;
existing plugins should not break during ordinary minor releases.

The dated compatibility registry also tracks shipped annotations that do not
belong to one legacy subpath. Unless a later date is listed below, these records
use 2026-10-01 as the earliest review date; removal still requires the reader
condition in the final column. The October 1 families are `removal-pending`
while those migrations remain unverified; their original dates are unchanged.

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

The deprecated GitHub Copilot token-exchange exports have been removed from
`provider-auth`: `DEFAULT_COPILOT_API_BASE_URL`, `deriveCopilotApiBaseUrlFromToken`,
`resolveCopilotApiToken`, and `CachedCopilotToken`. The GitHub Copilot plugin owns
authentication and account endpoint resolution; provider integrations should
use their registered auth hooks instead of the retired `/v2/token` exchange.
`normalizeGithubCopilotDomain` remains available.

Update plugins that import the removed exports before updating the host. This
removal does not rewrite credentials, delete existing cache entries, or change
the current GitHub Copilot plugin's authentication flow.

The deprecated `sourceVisibleReplies` delivery default remains supported for
July 2026 `@openclaw/codex` plugins. Migrate to
[`deliveryDefaults.visibleReplies`](/plugins/sdk-agent-harness/sessions-and-results#harness-delivery-defaults).
Published-plugin checks must include supported older versions: updates can
retain an older or linked plugin package.

Eight deprecated stream and replay hook constants have been removed. Construct
the same hooks with `buildProviderStreamFamilyHooks` from `provider-stream-family`
or `buildProviderReplayFamilyHooks` from `provider-model-shared`:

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
`provider-stream-family`. Update plugins that import them before updating the
host. The constructors retain their existing behavior; this removal does not
change stored config, credentials, or session data.

`MOONSHOT_THINKING_STREAM_HOOKS` remains on both stream subpaths for published
Moonshot providers. `NATIVE_ANTHROPIC_REPLAY_HOOKS` and
`PASSTHROUGH_GEMINI_REPLAY_HOOKS` remain on `provider-model-shared` for published
Anthropic Vertex and Kilocode providers. Their `2026.7.1` and `2026.7.33` through
`2026.7.35` packages still import these names. The constructors are preferred
for new code, but these aliases retain their reader-dependent removal condition.

The unused private memory-host `loadConfig` re-exports have been removed.
Memory implementations use `readRuntimeConfig` or caller-provided config;
cold entrypoints await `captureRuntimeConfigAsyncReader()()`. Custom-table
migration behavior remains intact.

### Published channel setup compatibility

Slack, Discord, Signal, and Microsoft Teams packages published through
`2026.7.1` import channel-specific config schemas from
`openclaw/plugin-sdk/bundled-channel-config-schema`. The published Slack and
Discord packages also import `createLegacyCompatChannelDmPolicy` and
`promptLegacyChannelAllowFromForAccount` from
`openclaw/plugin-sdk/setup-runtime`.

Those exports remain available as deprecated runtime compatibility adapters.
New and republished plugins should own their config schemas and setup policy
locally, using generic primitives from `channel-config-schema` and
`setup-runtime`. The compatibility exports can be removed only after the
minimum supported published package versions no longer import them.

### Channel setup input field compatibility

`ChannelSetupInput` now keeps only the cross-channel setup envelope typed
permanently. Channel-specific fields remain typed in a deprecated compatibility
tier so existing external plugins still compile while plugin authors move those
fields into plugin-local setup input types.

OpenClaw does not ship major releases. A registry sweep on 2026-07-22 inspected
426 published out-of-tree channel plugins and removed 21 fields with no readers.
The 22 retained fields each have a known published reader. Each further field is
deleted as soon as no published plugin reads it; the retained set shrinks as
plugin authors migrate to plugin-local setup input types.

The same sweep removed 23 legacy undeclared-adapter promotion keys with no
published dependents. Six common keys and the setup-only `rooms` key remain.
That set also shrinks as published plugins declare `singleAccountKeysToMove`.

The shared type has no index signature. Plugin-owned keys can still be present
on runtime input objects; declare them in a plugin-local intersection or narrow
them through the owning plugin's setup schema.

| `code`                                  | `owner`   | `replacement`                                                                                    | Removal condition                                                     |
| --------------------------------------- | --------- | ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------- |
| `plugin-sdk-channel-setup-input-fields` | `channel` | Intersect `ChannelSetupInput` with a plugin-local type that declares the owning channel's fields | Delete a field when the published-plugin registry sweep has no reader |

The legacy undeclared-adapter promotion tier follows the same reader-driven
policy. Declare `singleAccountKeysToMove`, including an empty array when the
plugin needs no extra promotion keys, so the shared fallback can be retired one
key at a time.

#### Verifying readers

1. Page through `https://clawhub.ai/api/v1/packages?family=code-plugin&limit=100` with each `nextCursor`, and keep packages whose `categories` include `channels`.
2. Add npm candidates from `npm search --json --searchlimit=1000 "openclaw channel plugin"`. Add source-only candidates from GitHub code searches for `openclaw/plugin-sdk/channel-setup`, `openclaw/plugin-sdk/setup`, and `openclaw/plugin-sdk/core`.
3. Resolve each candidate's latest published version. Run `npm pack <package>@<version> --json --pack-destination <temp-dir>`, unpack it, and inspect shipped `dist` JavaScript and declarations for direct or destructured field reads. Download the ClawHub artifact when a package has no npm release.
4. Record package, version, field or promotion key, and matching file. A field or key is deletable only when no published plugin artifact reads it. Keep the reader names in the code comments beside the retained field and key lists synchronized with the sweep.

This is a source/type compatibility record only. The registry entry has
`removeAfter: 2026-10-01`, but setup input runtime objects and behavior are
unchanged. The date starts a review; each field remains until its published
artifact reader count is zero.

Audit the current migration queue with `pnpm plugins:boundary-report`:

| Flag                                                    | Effect                                                                                             |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `--summary` (or `pnpm plugins:boundary-report:summary`) | Compact counts instead of full detail.                                                             |
| `--json`                                                | Machine-readable report.                                                                           |
| `--owner <id>`                                          | Filter to one compatibility owner.                                                                 |
| `--fail-on-eligible-compat`                             | Exit non-zero for dated `deprecated` records starting at 00:00 UTC on the day after `removeAfter`. |

`pnpm plugins:boundary-report:ci` runs with the compatibility fail flag.
For dated `deprecated` records, `removeAfter` is the final compatibility day:
`2026-09-01` becomes eligible at `2026-09-02T00:00:00Z`, not at the start of
September 1. `removal-pending` records are separate: they become due for review
at 00:00 UTC on their `removeAfter` date and are reported with blockers, but do
not trigger this fail flag. Neither state authorizes automatic removal.

Deprecated async migration records use `stable-deprecation-period` while the
owning maintainer prepares an ordinary stable release window. Leave `removeAfter`
unset until the final compatibility date is approved and announced. Neither this
gate nor a source-only deprecation authorizes removal; the replacement and
deprecation must ship in stable first. A record with neither field appears as
`no-date` and remains ineligible. The report
displays either the date or named gate, counts local code/doc references, lists
`removal-pending` records with their blockers and surface-token reader
references, and summarizes the private memory-host SDK bridge. Those reader
references are triage signals, not published-artifact proof.

### TTS preference resolution

Await `resolveTtsPrefsPathAsync(config)` from
`openclaw/plugin-sdk/agent-runtime` or `openclaw/plugin-sdk/tts-runtime` to resolve
the machine-owned preference path through the shared-state reader. Explicit
config and environment paths retain their precedence. Host prompt, status,
command, and speech preparation carry the resolved preferences through their
existing operations instead of reopening the state store.

The released `resolveTtsPrefsPath(config)` call still returns a `string`
synchronously, but is deprecated and emits a bounded warning when it needs
legacy resolution. It uses only the machine path already admitted by the
asynchronous owner; before preparation, it falls back to the default path after
checking explicit config and the environment. It never opens SQLite, and
in-process machine-state writes update its admitted path.
`buildTtsSystemPromptHint(config, agentId, options)` retains
its synchronous return value; hosts pass prepared preferences to keep it free
of state-store reads. The asynchronous `maybeApplyTtsToPayload` call continues
to prepare preferences when none are supplied.

The `tts-preferences-sync-resolution` compatibility record retains the released
signatures until an announced later stable release, migration of published plugin
readers, and explicit maintainer approval. Preference files, stored
data, and update behavior are unchanged.

### Media legacy projection

The `media-legacy-projection` compatibility record covers the old parallel
media fields, payload builders, hook metadata aliases, and media template
names. Its approved `removeAfter` date is **2026-10-01** (two release trains
after the facts-first replacements shipped). Removal additionally requires a
clean published-plugin artifact sweep. The record is now `removal-pending`
with the original date preserved until that proof is complete.

The unused `buildChannelTurnMediaPayload` alias has been removed from
`openclaw/plugin-sdk/channel-inbound`. Its primary
`buildChannelInboundMediaPayload` export remains available for the compatibility
window above. New ingress code should pass ordered media facts directly.

For channel ingress, replace singular/plural `MediaPath`, `MediaUrl`,
`MediaType`, `MediaPaths`, `MediaUrls`, `MediaTypes`,
`MediaTranscribedIndexes`, `MediaWorkspaceDir`, and `MediaStaged` with ordered
facts:

```ts
import { toInboundMediaFacts } from "openclaw/plugin-sdk/channel-inbound";

const media = toInboundMediaFacts([
  { path: saved.path, url: nativeUrl, contentType: saved.contentType, messageId },
]);

const ctx = finalizeInboundContext({ Body: caption, media });
```

Use `event.media` in `inbound_claim` and `message_received` hooks. If remote
media is not locally staged, use `event.originalMedia` for identity/diagnostics
and wait for `event.media`; `event.mediaStagingPending` distinguishes that
state. Do not read the deprecated singular/plural properties from
`event.metadata`.

For CLI media models, replace `{{MediaPath}}`, `{{MediaUrl}}`, `{{MediaType}}`,
and `{{MediaDir}}` with `{{AttachmentPath}}`, `{{AttachmentUrl}}`,
`{{AttachmentContentType}}`, and `{{AttachmentDir}}`. Use
`{{AttachmentIndex}}` when attachment position matters.

For local media read policy, import `getAgentScopedMediaLocalRoots(...)` or
`getAgentScopedMediaLocalRootsForSources(...)` from
`openclaw/plugin-sdk/media-local-roots`. The
`openclaw/plugin-sdk/agent-media-payload` facade and its
`buildAgentMediaPayload(...)` projection are deprecated.

### Cron store path resolution

Await `resolveCronStorePathAsync(storePath?)` from
`openclaw/plugin-sdk/cron-store-runtime` before calling `loadCronStore` or
`saveCronStore`. The resolver reads the machine-owned cron partition through the
shared-state worker; an explicit path still takes precedence.

The `cron-store-sync-path` compatibility record retains
`resolveCronStorePath(storePath?)` with its synchronous return value until a
later stable release. Legacy calls
emit one bounded `DEP_PLUGIN_SDK` warning per plugin and capability family.
Stored cron data, partition selection, and update behavior are unchanged.

### Session transcript search views

Await `loadCombinedSessionStoreForGatewayAsync(config, options)` from
`openclaw/plugin-sdk/session-transcript-hit` when preparing a transcript search
view. It reads the same complete session entries through the existing database
workers and excludes incognito sessions.

The synchronous `loadCombinedSessionStoreForGateway(config, options)` keeps its
return shape for installed plugins and emits a bounded deprecation warning.
Bundled plugins use the asynchronous replacement. The synchronous export is
scheduled for removal in a later stable release.

### Web search provider lists

Await `runtime.webSearch.listProvidersAsync({ config })` when listing available
web-search providers. It prepares machine-owned discovery policy through the
shared-state worker before applying the existing provider selection rules.

The synchronous `runtime.webSearch.listProviders({ config })` keeps its return
shape for installed plugins and emits one bounded `DEP_PLUGIN_SDK` warning per
plugin and capability family. It is scheduled for removal in a later stable release after deprecation. Native synchronous discovery remains for offline CLI/Doctor preparation
and this compatibility method; Gateway web-search preparation uses the async owner.
