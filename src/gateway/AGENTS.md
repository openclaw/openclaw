# Gateway Runtime And Delivery

## Guardrails

- Plugin-owned Gateway behavior and static descriptors: lightweight artifacts first ([channels](../channels/AGENTS.md), [extensions](../../extensions/AGENTS.md)).
- Reuse suite servers, authenticated contexts, clients unless proving fresh connect/auth; reset state explicitly. Manual-RPC tests: disable schedulers/pollers/background loops unless proving lifecycle.

## Process-Owned Files

- Gateway owns its files (auth profiles, agent/workspace identity, database identity, config): load once, serve from the owner's memory, update write-through on its own writes. Hot request paths never re-read, stat, or realpath them.
- Rare external writers (CLI processes, Doctor, manual edits): one watcher per owner or the config reload watcher, never per-request checks. List writers that bypass the Gateway before caching.
- Authority revalidates the owner's in-memory revision, not disk; a swapped/foreign database file must still be detected before the next privileged write.
- Requests read live databases through their owner. Never enter `withArtifactPreservingStateReads({ agentDatabases: true })`: it copies whole agent databases for offline Doctor inspection, and a multi-GB copy blocks every writer.

## Best-Effort Callbacks And Telemetry

- Network telemetry/callbacks off turn/token paths. Queue via lifecycle owner with bounds + visible overflow/coalescing.
- Classify by caller contract, not void returns: authorization, approval, required persistence, user-requested delivery ≠ best-effort; retain ordering/failure semantics. Callback failure must not grant permission/discard required work.

## Usage And Cost

- Keep usage states distinct: measured (zero included), unpriced (missing price shows "Unpriced", never $0), partial (`≥` totals, `—` for ratios of partial counters). A turn is unknown only when it may have billed without a usage report.
- Price each route from its billing provider's catalog; borrow prices only through manifest `modelPricing.providers.<id>.priceAs`. Subscription usage at API rates is a labeled estimate, not spend.
- Reports cover every row in range or flag `partial` with the reason; budgets never drop rows silently. Every row names the provider that served it.

## Write Target And Outcome

- Bind target before first side effect. Never redirect failed writes across accounts, profiles, Gateways, sessions; report/reconcile original target.
- Timeouts may follow accepted writes: owner's idempotency/outcome reconciliation before retry. Existing transport/failover contracts (including model-call auth-profile failover) never authorize redirecting unrelated user-bound writes.

## Operator Admission

Detail for the root rule [decide authority once](../../AGENTS.md#decide-authority-once).

- `decideOperatorAdmission` (`operator-admission.ts`) uses prepared facts and committed config. Produce `TurnGrant` through `decideTurnGrant`. Config reloads and role policy edits apply at the next admission.
- Admit queued, replayed, or recovered work that starts a turn under its original authenticated source. Apply that operation's start requirements and require the original durable access-policy grant when one was recorded. Use [display-only recovery](../../docs/concepts/multi-user.md#restarted-command-output-without-requester-custody) for supported legacy command output without requester custody.
- Use the existing admission, approval, or mutation owner for a distinct operation initiated within a turn. `captureGatewayOperatorContinuation` can narrow the handoff's scopes under current policy while the parent keeps its admission. When handing a permission change from a command to the session writer, bind the physical store, session ID, and lifecycle revision, including `null`.
- Resolve command-owner selectors against the verified sender, channel, and account at ingress or admission. Let `resolveTurnToolSurface` enforce owner-only execution. Tools use `grant.owner` for owner-dependent behavior. Keep turn kind and provenance out of grant derivation.
- Build operator admission refusals with `operatorRefusalText` or `OperatorRefusalError` from `operator-refusal.ts`. Give each new cause one next step.
- Add new permission facts to admission and grant fields to `decideTurnGrant`. Verify that equivalent requests with the same authenticated source and target agree across entry points in `operator-admission.table.test.ts`. Cover recovered exec in `owed-exec-requester.test.ts`.
- Read request authority handles (`hasCurrentClientAuthority`, `sessionMutationAuthorization`, `sessionAccessAuthority`, `readGatewayRequestMutationAuthority`) once, synchronously, at the handler start or at the start of the queued work it defers. Never pass them into later phases, awaits, commit guards, continuations or delivery. Running work that must end on access loss registers with Stop on access loss instead.
- Keep the lists for `no-operator-permission-read` and `no-turn-authority-derivation` (`scripts/lib/`) shrink-only. Resolve findings through the admitted grant or the existing owner of the new operation.

## Stop on access loss

- The writer determines what access was lost. Once session access loss, an access-lowering role change, or profile retirement commits, the writer requests Stop through `stopWorkStartedBy` (`chat-abort-stop-work.ts`). The Stop owner matches work by its recorded requester and uses the writer's access-loss decision. Scope session-local Stop to the exact agent, physical store, and session incarnation.
- After definitive revocation or expiry of a durable plugin grant, request Stop for that exact grant through the [Gateway access-policy lifetime capability](../../docs/plugins/sdk-overview/infrastructure.md#gateway-access-policy-lifetime).
- If the access-change API reports Stop, return `stopped` or `unconfirmed` separately from the write result. Committed access loss remains in effect when Stop is `unconfirmed`.

## Run Authority And Worker Upgrades

- Run liveness: `src/infra/agent-run-registry.ts`; worker-turn liveness: `src/gateway/worker-environments/placement-turn-claims.ts`.
- Compose liveness fences (run, turn claim) in one synchronous pre-commit guard; they never re-read authority.
- Sessionless runs: retain prepared admission authority without session projection; canonical reservation owns deduplication. Source-specific RPC waits end only on that source's replay publication, never lifecycle completion/another source. Cancellation targets captured controller source ownership.
- Worker launch/recovery/reclaim/RPC: exact live placement, environment, owner epoch, placement generation, turn claim required.
- Incompatible execution-context dialects: Reject/reprovision; never local downgrade or revived pre-restart claims. Requester process Stop is separately negotiated against both the actual node supervisor and installed bundle. Its legacy assignment omits only requester facts, retaining permission, approval, containment, sandbox and placement restrictions. Old nodes retain foreground Stop; background termination after access loss can be unconfirmed until the node is updated and reconnected.

## Session Row Projection

- `session-row-projection-access.ts` binds contexts/copies to runtime disposal owner. Projection types stay out of generic contexts.
- `session-row-projection.ts` owns resident rows. Publish exact-identity invalidations via `sessionChanges` after SQLite commit; retain fresh sharing identity across yields.
- Creation/rename writers, including Doctor: publish destination keys. Broad invalidation refreshes known identities without discovery scans.
- Hydrate each physical store once via existing loader on admission/replacement/reappearance after hot `session.store` changes. Remove departed rows; exclude incognito memory namespaces from durable-store hydration.
- Retain creation owner's async context, never publisher's startup-admission borrow. End borrow before publishing successfully prepared topology.
- Doctor alone repairs legacy ACP keys, embedded ACP metadata, missing titles. Refuse unmigrated ACP stores before runtime handoff with offline repair guidance; reads consume canonical metadata, never normalize/persist legacy shapes.
- Archives retain list metadata, indexes, board membership. Exact/selected-page reads: page-sized bounded cache, evicted by broad catalog/config/topology invalidations. Maintain cold parent/identity indexes, promote unarchived entries, filter sharing from cold metadata.
- Neutral/display-only commits: advance projection config, retain session facts; profile owner refreshes display. Topology-only admission: reconcile generations, retain unchanged stores. Keep revocation/catalog publications independent; provenance changes/forced invalidation refresh broadly. Compare live previous config with prior publication's fingerprint AND serialized resolution facts: in-place changes select broad `config`. Same-object publication stays broad unless validated against that record; `setRuntimeConfigSourceSnapshotIfCurrent` sends no session change for proven equivalence.
- Retain completed catalogs while model-owner replacement pending/owner absent. Resume on exact promise's settlement, including failure, never unpaired scoped auth events. Reads never wait for replacement: a retired policy's refusal presents base thinking levels, uncached; the successor's publication re-projects every row.
- Hydrated clean list/describe/event snapshots: no SQL. Dirty metadata: exact-key readers. Resident materialization never reads transcripts; requests never scan resident stores. Previews, fallback-model and fallback-title facts: durable window cache; on a miss the page's exact row-facts read derives them from the bounded transcript tail and the row publishes them with materialization; usage from persistence owner.
- Prepared row consumers use worker-admitted durable facts or memory actors. Missing durable facts reenter `SessionRowFactsPending` preparation; canonical SQLite validation stays at database admission, outside synchronous projection consumers.
- Cold-row search and materialization share runtime decisions only within one selection or synchronous refresh slice, keyed by agent, model/route, and session runtime controls. Keep ACP ownership and session placement authoritative; never retain live harness decisions in the cross-request row context.
- Profile owner retains durable display facts, roles, merge aliases during projection life; committed writes update exact catalog keys before `sessionChanges`. Hydrate once per physical shared-store admission. Person selection includes sessionless profiles; synthetic plugin readers/selected-profile bindings acquire current exact catalog identities after readiness. Display prefixes never authorize.
- Prepare federation scopes on topology publication; resolve sentinel precedence before viewer/activity filters. Model inheritance/child links share physical parent. Lists await readiness; keyed describe/resolve/history prepare only requested rows independent of bulk refresh. Select/authorize/present/reply synchronously with current viewer/clock; no result-promise await before response.
- After readiness awaits: recheck `needsMaterialization` in consuming frame. Successful drains join later work; failed refreshes retain dirty keys until next signal/read.
- Queued events capture generation before awaits; reject replaced identities before publication. Keyed mutations share per-connection snapshot presenter; broad invalidations stay keyless. Authorized incognito describe/history/resolve/event reads consume committed memory actor facts outside the roster. Retain the selected actor and check live disclosure authority at publication; no database generations or currency probes.
- Incognito uses the session actor memory backend, with no SQLite database or worker. Existing-only reads never create state; explicit creation uses the same owner. Read requested transcript fields and bounded child metadata through actor operations with shared authorization. Exclude incognito from durable discovery and the resident roster. Session close plus transport teardown ends authority; work already handed to a transport may finish during close.
- Cancellation receipts: prepare within kill hold, revalidate run/session generation, publish synchronously before release. Coalesce ordinary events.
- Ingestion never waits for enrichment: tool/progress consumers capture replies before completion. Optional tool-row metadata may be absent while dirty; full lifecycle publications await readiness.
- Carry physical store ownership into transcript/title/usage reads independently of logical model/visibility policy. Reuse prepared fallback models.
- Authorize events from committed sharing metadata/membership snapshots independently of full rows. `sessions.changed`/`session.message` await display readiness. Synchronous board/progress/suggestion events: neither query SQLite nor lose authorized delivery while dirty; publish member revocations first.

## Verification

- Session-creation publication ownership/restart-delivery custody changes: prove public `sessions.create` in isolated Gateway with explicit non-main session, then post-publication read/turn. Creation-helper tests alone ≠ flow proof.
- Measure Gateway test time only when the change targets test cost. Lazy-loading/bundled-plugin artifact changes: `pnpm build`.
