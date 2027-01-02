# Gateway Runtime And Delivery

## Guardrails

- Discover plugin behavior from lightweight artifacts first ([channels](../channels/AGENTS.md), [extensions](../../extensions/AGENTS.md)).
- Reset and reuse suite servers, authenticated contexts and clients unless testing fresh connections or auth. Disable background loops in manual RPC tests unless testing lifecycle.

## Process-Owned Files

- Load auth profiles, agent/workspace and database identities and config once. Write through owner memory. Never read, stat or resolve file paths per request. Inventory external writers first. Use one watcher per owner or config reload.
- Check the in-memory revision for authority. Detect foreign or swapped databases before the next privileged write.
- Read live databases through their owner. Reserve `withArtifactPreservingStateReads({ agentDatabases: true })` for offline Doctor copies.

## Best-Effort Callbacks And Telemetry

Queue network telemetry and optional callbacks outside turn/token paths. Lifecycle owners bound queues and expose overflow or coalescing. Even void callbacks must preserve ordering and failures for authorization, approval, required persistence and requested delivery. Failure never grants access or drops required work.

## Usage And Cost

- Distinguish measured zero, missing prices ("Unpriced"), partial totals (`≥`) and partial ratios (`—`). Unknown means possible billing without usage data.
- Name the serving provider per row. Price by billing provider catalog. Only manifest `modelPricing.providers.<id>.priceAs` permits borrowing. Label subscription estimates at API rates, not spend.
- Include every in-range row or mark `partial` with a reason, including budgets.

## Write Target And Outcome

Bind account, profile, Gateway and session before effects. Report and reconcile failures there. Transport or model auth failover never redirects unrelated bound writes. After a timeout, use owner idempotency or reconcile acceptance before retrying.

## Operator Admission

- `decideOperatorAdmission` takes prepared facts and committed config. Add new permission facts here. Only `decideTurnGrant` constructs `TurnGrant`. Apply reloads and role edits at next admission. Exclude provenance and turn kind. One exception: `automation-chat` grants only `operator.write`, to a person with a profile when no roles are enforced, in a chat an automation started for that owner. A role always decides.
- Admit queued, replayed and recovered turns at start under the original authenticated source. Require the recorded durable policy grant if present. Scheduled runs are admitted at start under what the job owner may do then, not under a recorded sign-in. Supported legacy output without requester custody uses [display-only recovery](../../docs/concepts/multi-user.md#restarted-command-output-without-requester-custody).
- Distinct operations use their own admission, approval or mutation owner. `captureGatewayOperatorContinuation` may narrow scopes under current policy without changing parent admission. Command permission writes bind physical store, session ID and lifecycle revision, including `null`.
- Resolve command owners from verified sender, channel and account at ingress or admission. `resolveTurnToolSurface` gates owner-only execution. Tools read `grant.owner`.
- Use `operatorRefusalText` or `OperatorRefusalError` with one next step per cause. Test equivalent source/target requests across entry points in `operator-admission.table.test.ts` and recovered exec in `owed-exec-requester.test.ts`.
- For request mutation checks call only `readGatewayRequestMutationAuthority(request).assertCurrent()` immediately before each visible effect, never after. Don't read `hasCurrentClientAuthority` or `sessionMutationCommitGuard` directly.
- In `scripts/lib/` only shrink `no-operator-permission-read` and `no-turn-authority-derivation` lists. Use the admitted grant or new operation's owner.

## Stop on access loss

- After session access loss, role reduction or profile retirement commits, the writer requests `stopWorkStartedBy`. Role reduction also requests `stopAutomationsFor`; removal does not. Stop matches recorded requesters against the writer's decision. Session Stop binds exact agent, physical store and incarnation.
- On OpenClaw ID v2, removing, expiring or re-keying a device isn't access loss for its person. Accepted work checks the person's grant; device delivery and new requests check the listed device.
- On definitive durable plugin grant revocation or expiry, request Stop for that grant via [access-policy lifetime](../../docs/plugins/sdk-overview/infrastructure.md#gateway-access-policy-lifetime).
- Report `stopped` or `unconfirmed` separately when the API exposes Stop. Neither reverses access loss.

## Run Authority And Worker Upgrades

- Combine run (`src/infra/agent-run-registry.ts`) and turn (`worker-environments/placement-turn-claims.ts`) liveness in one synchronous pre-commit guard. Don't reread authority.
- Sessionless runs keep prepared admission without projection. Canonical reservations deduplicate. RPC waits end only on that source's replay publication. Cancel by captured controller source.
- Launch, recovery, reclaim and RPC require exact live placement, environment, owner epoch, generation and turn claim. Reject or reprovision incompatible contexts. Never downgrade locally or revive pre-restart claims.
- Negotiate requester process Stop with both node supervisor and installed bundle. Legacy assignments omit only requester facts. Preserve permission, approval, containment, sandbox and placement limits. Old nodes retain foreground Stop. Background Stop after access loss may remain unconfirmed until update and reconnect.

## Session Row Projection

- `session-row-projection-access.ts` binds contexts and copies to runtime disposal. Keep generic contexts projection-free. `session-row-projection.ts` owns resident rows. Publish exact `sessionChanges` after SQLite commit, including destination keys on create/rename and Doctor writes. Keep sharing identity fresh across yields. Broad refresh covers known identities without discovery.
- Hydrate each physical store once through the loader on admission, replacement or return after `session.store` changes. Drop departed rows. Keep creation context, not publisher startup admission. End that borrow before topology publication.
- Only offline Doctor repairs legacy ACP keys, embedded metadata and missing titles. Reject unmigrated ACP stores before handoff with repair guidance. Read canonical facts only.
- Keep archive metadata, indexes and board membership. Index cold parents and identities, filter sharing from metadata and promote unarchived rows. Bound exact/page caches to page size. Evict on broad catalog, config or topology changes.
- Neutral/display commits advance config without losing facts. Profiles refresh display. Topology-only admission reconciles generations and preserves unchanged stores. Publish revocation and catalog changes independently. Refresh broadly on provenance changes or forced invalidation.
- Compare live previous config against both published fingerprint and serialized resolution facts. In-place changes and unverified same-object publication require broad `config`. Proven equivalence suppresses `setRuntimeConfigSourceSnapshotIfCurrent` events.
- Keep completed catalogs during owner absence or replacement. Resume on that promise's settlement, even failure, not unrelated auth events. Never block reads. Retired policy refusals show uncached base thinking levels. Successor publication refreshes all rows.
- Clean hydrated lists, descriptions and events need no SQL. Read dirty keys exactly. Never scan resident stores per request or read transcripts during resident materialization. Cache previews and fallback models/titles durably by window. On misses prepare exact page facts from bounded tails and publish with rows. Reuse prepared models. Read usage from persistence.
- Carry physical ownership through transcript, title and usage reads independently of model and visibility. Consume worker-admitted facts or memory actors. Missing durable facts return to `SessionRowFactsPending`. Validate SQLite only at database admission.
- Share cold search/materialization decisions only within a selection or synchronous refresh slice by agent, model/route and runtime controls. Honor ACP and placement. Never cache live harness decisions across requests.
- Profile owner hydrates once per physical shared-store admission. Keep display facts, roles and merge aliases through projection life. Update exact catalog keys before `sessionChanges`. Include sessionless people. Synthetic plugin readers and selected bindings acquire exact current identities after readiness. Prefixes never authorize.
- Prepare federation at topology publication. Resolve sentinels before viewer/activity filters. Use one physical parent for inherited models and child links. Lists await readiness. Describe, resolve and history prepare requested keys independently of bulk refresh.
- After waits, recheck `needsMaterialization` in the consumer. Successful drains join later work. Keep failed keys dirty until signal/read. Select, authorize, present and reply synchronously with current viewer and clock.
- Capture event generations before awaits. Reject replaced identities before publishing. Use one snapshot presenter per connection for keyed mutations. Broad events stay keyless.
- Incognito stays outside discovery, roster and SQLite workers/databases. Only explicit creation creates memory actors. Use shared authorization and actor operations for committed describe/history/resolve/events, requested transcript fields and bounded child metadata. Retain the actor and check live disclosure at publication without database generations or currency probes. Close plus transport teardown ends authority. Handed-off work may finish during close.
- Coalesce ordinary events. Prepare cancellation receipts under kill hold, revalidate run/session generation and publish synchronously before release.
- Never block ingestion on enrichment. Capture tool/progress replies before completion. Dirty rows may omit optional tool metadata. Full lifecycle publications await readiness.
- Authorize from committed sharing and membership independently of full rows. `sessions.changed` and `session.message` await display. Publish member revocations first. Synchronous board, progress and suggestion events must reach authorized viewers without SQLite even while dirty.

## Verification

- Creation publication or restart-delivery custody: call public `sessions.create` for an explicit non-main session on an isolated Gateway, then read or run a turn after publication.
- For test cost changes, use the [timing budget](../../.agents/skills/openclaw-testing/SKILL.md#cost-budget). Lazy loading or bundled plugin artifacts: `pnpm build`.
