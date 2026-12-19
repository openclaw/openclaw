---
summary: "The session control RPC family: listing, sending, streaming, forking, and lifecycle methods"
read_when:
  - Listing, filtering, or paginating sessions
  - Sending, streaming, or interrupting an agent run
  - Forking, archiving, or deleting a session
title: "Gateway protocol session control"
sidebarTitle: "Session control"
doc-schema-version: 1
---

The session control RPC family: session listing and filtering, message send and stream, run lifecycle, and session maintenance.

`chat.send` rejects malformed session keys, conflicting `agentId` and agent-qualified keys, and ambiguous unqualified targets with `INVALID_REQUEST`. Select an agent explicitly when the key does not identify one.

`chat.send.timeoutMs` overrides the agent run deadline. Omit it to use
`agents.defaults.timeoutSeconds`; keep a client's acknowledgment or reply wait
budget separate. Ending a client-side wait does not abort accepted work.

The browser advertises `session-editor-inline-video` for ordinary sessions. Fork and
Rewind can restore saved videos within the video, message and reply size limits.
Lowering the upload limit affects new sends only. Check `editorAttachmentsIncomplete`
for files missing from the restored draft.

Command replies can include requester-private display text. On the original
requesting connection, `chat` events carry the display in the message's ordinary
`content` and `text` fields and its canonical redacted form in
`message.openclawPrivateCommand: { content, text }`. Other readers and canonical
history receive the redacted form. Clients may retain the private display in
that connection's memory when reconciling the same message or run with history.
Use the canonical form for caches, exports, notifications, and replacement
connections. The field does not change command authorization or pairing scopes.

`chat.send.idempotencyKey` identifies one submission in the current session.
Retry the same content with the original key after a lost acknowledgment.
Before dispatch, the Gateway checks the recorded user message (`<key>:user`)
or durable input receipt through an indexed submission lookup, not a history
scan. A recorded submission cannot dispatch another turn or append another row,
even after the in-memory deduplication cache expires or the Gateway restarts.
Attachments, commands through `chat.send`, and per-message overrides use the same
check. Reusing a recorded key with different content returns `INVALID_REQUEST`
with `details.reason: "chat-request-conflict"`.

A duplicate returns the cached response when available. Otherwise, queued input
or accepted input with a live owner returns `{ runId, status: "in_flight" }`.
For a recorded submission without a live owner, a saved failure returns
`UNAVAILABLE` with `status: "error"` and `error.details.reason: "chat-input-failed"`.
Cached `UNAVAILABLE` failures carry that reason only when the same indexed input
has a saved terminal error and is not queued; their existing payload and error
fields are preserved. The reason identifies that exact failed submission, not
the latest run or a generic transport, admission, or provider error. It does not
apply to active-steer receipts or cancelled inputs, whose existing contract is
unchanged. After an explicit user decision to send again, clients can use a fresh
message ID; they must not automatically replace an uncertain submission's ID.
Older Gateways may omit the reason. Missing or unknown reasons do not confirm a
failed input: retain the original ID and existing recovery behavior. This is an
additive error-details field, with no protocol version change.
Other recorded submissions return
`{ runId, status: "ok" }`, even if there is no saved outcome. This confirms
acceptance only. It does not guarantee completion or automatic restart recovery.

When the exact indexed submission has a saved outcome, a replay can additionally
include `inputCompletion`: `success`, `failure`, `timeout`, or `cancellation`.
This is an observation of that original input, not the conversation's latest run.
It does not change the reply's acceptance status or error. Cached replies preserve
their original fields and may carry the observation in the payload and, for an
error, in `error.details.inputCompletion`. Queued inputs and active-steer receipts
do not expose this observation. Omission means completion is unconfirmed, not
successful. The field contains no saved error text or internal receipt payload.

An admission reservation without accepted or recorded input returns a retryable
error so the sender retains its pending payload. Duplicate protection lasts while
the user row or input receipt remains in that session. It ends if the session
is deleted or replaced. RPC methods other than `chat.send` retain their own retry
contracts.
A same-key retry reconciles the recorded submission without appending another
user message. It does not revive legacy interrupted input or grant new execution
authority. Only queued user input IDs captured in the graceful-shutdown marker
follow the session’s resume input under each sender’s current authority. Older
crash-left queued rows remain inert. Structured Goal requests retain their own operation
receipts and conflict checks, including retries after preparation fails.
Retain the original `sessionId` when replaying a submission; a missing or different
current physical session rejects that retry. The Control UI also keeps its
transcript-root guard for non-steering sends.

Session rows include `snapshotAt`, the Gateway's sampling time in milliseconds since the Unix epoch. Cached rows retain their original sampling time. Clients use it to order read snapshots, including runtime-only changes that do not advance persisted `updatedAt`; request order breaks equal-time ties. Read observations without sampling metadata retain request-order reconciliation. This read timestamp does not replace event ordering or session-identity checks.

Once session stores are admitted, authorization for direct session targets prepares only the requested rows. A dirty target must pass stored-data validation before authorization; unrelated rows continue validating in the background. Method scopes, profile bindings, and startup availability are checked again after preparation. `sessions.list` authorizes the caller's scope first and leaves row validity and visibility filtering to the session reader.

`sessions.describe` and `sessions.get` are connection-bound observations. Disconnecting cancels further row-preparation retries, including preparation during authorization, after in-flight preparation settles. Reconnect and issue a new read to obtain a current result. Accepted session mutations retain their existing completion lifetime.

Session rows include `modelDisplayName` when the Gateway already has the selected model's catalog name. Clients can show it before loading the model catalog. The name does not grant model access or identify the model serving a run.

Changing a session's model or native runtime consent can wait for runtime preparation. During that wait, other sessions can still be created or updated. Changes to the same session remain ordered, and a prepared change is rejected if its captured session state changed before commit.

Model-catalog reads in `sessions.create`, `sessions.patch`, `sessions.patchMany`, and Gateway copies through `sessions.catalog.continue` share a 20-second budget per request. A stalled catalog or canceled caller returns retryable `UNAVAILABLE` before the affected session change commits. `sessions.patchMany` retains ordered per-target outcomes; independent successful targets remain committed.

Session list orders update incrementally as committed session metadata changes. Each request still applies current visibility, activity, and time filters before pagination. Archived sessions retain their list position when their display rows are released from memory.

Participant `sessions.changed` events report changes to participant identities or
their ordering. Repeated contributions that update only internal counts and
prompt timestamps do not emit another participant notice.

Project recents batch repository-workspace reads using the selected sessions’ physical agent owners.
Project and session-catalog listings consume committed session metadata without
waiting for unrelated runtime-ownership or display-row preparation. Uncertain
session metadata and membership still reconcile before selection, and responses
recheck the current caller and contributing session identities before delivery.

Session member listing and recipient selection also use committed metadata and
the resident creator index. Adding a member does not wait for unrelated session
display or worker-placement refreshes; sharing management permissions are still
checked after preparation and at the write boundary.

GitHub publication options read independent account status and publication receipts concurrently. Cold receipt reads load the publication reader without initializing unrelated shared-state commands. The response still checks current session access and personal account authority after those reads settle. A publication that failed before capturing its workspace snapshot remains visible without waiting for pull-request discovery; there is no accepted snapshot to compare with published work. Recovery reads branch-list facts without waiting for pull-request diff statistics or check rollups. Successful commit/tree coverage proofs are reused for up to 90 seconds for the same repository, head, accepted snapshot, and credential scope; each read still checks current session access and the current pull-request candidates.

If the five-second options deadline expires, the Gateway WebSocket response log lists unfinished reads in `githubOptionsPending`. Each started read has an elapsed time in milliseconds. For example, `sessionMs` measures session preparation and `sharedReceiptMs` measures the shared receipt lookup. Concurrent reads overlap, so their times can add up to more than five seconds. Clients receive the usual retryable error.

Automatic publication recovery for the shared agent account stops after three failed attempts
in one Gateway process.
A publication older than one hour gets one final recovery attempt, including
after a Gateway restart. If the outcome remains unconfirmed, the Gateway records
a failed status and an ordinary message in the owning conversation. Saved work
and recorded GitHub effects are retained. Inspect the original target, branch,
and pull request before requesting a new publication: the earlier request may
already have succeeded. Pending requests continue to block overtaking recovery;
a terminal result no longer blocks a new request.

## Session control

- `sessions.catalog.list` lists external session catalogs. Pass `metadataOnly: true` when a client needs catalog IDs, labels, capabilities, and share-route metadata without enumerating hosts or sessions. This mode returns the normal catalog objects with `hosts: []`; it retains agent and catalog selection, skips row filtering/pagination, and emits no host progress events. Omit the flag for full listing, including the host availability needed for terminal selection. With no registered catalogs, the result is empty without waiting for session storage readiness. Catalog reads can pass parked reconnect subscriptions; mutation ordering is unchanged. The Control UI uses metadata-only discovery for the new-session picker and hidden-source labels in Settings.
- `sessions.catalog.import` (`operator.write`) preserves a readable catalog transcript in an ordinary Gateway session. Pass `{ catalogId, hostId, threadId, agentId?, sourceHomeId?, displayName? }`; caller visibility and provider resolution match catalog reads. Optional `displayName` (1–500 characters) sets only a newly created import's presentation title; an existing import keeps its title. The Control UI and CLI `--all` supply the catalog row name when available; imports without a title use `Imported <catalog label> session`. The closed result is `{ sessionKey, importedItems, totalItems, complete, created }`, with nonnegative integer item counts. `importedItems` counts newly appended source items, `totalItems` counts source items read, and `created` reports whether the destination session was created. Re-importing the same locator for the same agent reuses its session and appends only unseen items. Import retains the most recent history up to 50,000 items or 64 MiB, with the existing per-item text limit; `complete: false` means older history was omitted by a bound. It records source provenance and adds the imported content as reference, without native continuation, model locks, or node run bindings. See [Import transcripts](/nodes/session-catalogs#import-transcripts).
- `sessions.list` returns the current session index, including per-row `agentRuntime` metadata when an agent runtime backend is configured. `hasActiveRun` is the authoritative aggregate direct-session activity fact. When projected, `activeRunIds` is the complete exact active set; an empty array proves the session is idle. If aggregate activity is true while the field is omitted, another runtime owner is active but its exact identities are unavailable. Snapshot omission means identities unavailable. On incremental events, omission means no change, `null` is the event-only tombstone that clears cached exact IDs to unavailable, and an array replaces the cache. Clients correlate only exact IDs they own locally or received from requests, history, or events and never select the first list entry as an owner. When cloud-worker placement is enabled or durable recovery state exists, session rows also include a closed `placement` state (`local`, `requested`, `provisioning`, `syncing`, `starting`, `active`, `draining`, `reconciling`, `reclaimed`, or `failed`) plus state-specific environment, owner-epoch, workspace, bundle, ACK-cursor, or recovery fields. Worker and terminal placements may include `providerId`, `profileId`, and an optional closed `machine` object: `class` (1–128 characters), `os` and `osLabel` (1–64 characters each), and integer `cpu` and `memoryGb` (1–65,536 each). Every machine field is optional; unknown fields and empty machine summaries are omitted. Class and OS use the selected override or the provider catalog default, and labels and capacity come from that catalog. Before the catalog is available, only known class and OS overrides appear. Local and requested placements never carry machine identity. Active placements may include an advisory `diskSpace` sample with `status` (`ok`, `warning`, or `critical`), `availableBytes`, `totalBytes`, and `observedAtMs`. Provisioning and active placements may include `workerRuntimeInstall` while the Gateway is transferring or the node is installing a new runtime: `phase` (`transferring` or `installing`), `transferredBytes`, `totalBytes`, `startedAtMs`, and `updatedAtMs`. This process-local progress clears when installation settles; progress changes emit `sessions.changed`. An active paired-device placement also includes `runner: { kind: "device", status: "available" | "offline", deviceId? }`; `deviceId` names the paired device hosting the placement (the selected host for `autoDevice` dispatch), and non-device placements omit the field. This availability is process-current, derived from the exact active environment binding and reconnect-scoped node-runner proof, and starts offline after Gateway restart until that runner reconnects. Runner availability changes emit keyed `sessions.changed` snapshots only for affected active device placements, so clients update held rows without reloading the session list. Capacity-only inventory changes do not invalidate session rows. Rows carry ownership projections — write-once `createdActor`, the mutable `owner` (actor plus `assignedBy`/`assignedAt`), a bounded `participants` list (owner excluded, up to 4 actors), and the full `participantCount`; actor display labels and avatars are resolved from current profiles and agent identities at read time. Pass `creatorId` to filter by immutable `createdActor.id`; pass `ownerId` to filter by the current assignable owner, falling back to `createdActor` when no owner is assigned. The complete `owners` facet is independent of pagination and remains unfiltered by either query, so clients can render the full owner picker. Authenticated callers can pass `involvingMe: true` to keep only sessions the caller owns or has prompted, evaluated against the full participant history (profile-backed human participants only).
- `sessions.list` accepts `snoozedOnly: true` to select sessions whose `snoozedUntil` is still in the future on the Gateway clock, before counts and pagination. Omitted or false leaves snooze state unfiltered. Archive and other list filters still apply.
- `sessions.list` accepts `excludeDock: true` to omit conversations created with `surface: "plugin-dock"` before ownership and people facets, counts, and pagination. Rows expose `isDock` alongside `createdSurface: "plugin-dock"`. Ordinary Control UI discovery and Workboard rosters use this filter; exact session reads and deep links retain their normal access checks. `sessions.search.scope` accepts the same filter.
- A client that advertises `session-search-match-lines` in `connect.caps` opts into an additive protocol-v4 result field. Only its scoped `sessions.search` hits can include `matchLines`: up to 48 zero-based line numbers in the indexed text of the saved message, not in the `snippet` or the rendered chat. They identify contributing passages, not every occurrence in the message. For a mixed full-text and substring query, a contributing line can be outside the displayed excerpt. Without line locations, `sessionKey`, `sessionId`, and `messageId` still identify the whole entry; do not infer a particular passage from the excerpt.
- `sessions.list` accepts `includeOwnerSessionCounts: true` to return a complete `ownerSessionCounts` array of `{ profileId, open, running }` for effective human-profile owners. Counts use caller-visible matching sessions before pagination, with merged profiles resolved to their primary identity. `open` counts unarchived sessions; `running` counts each conversation once when it has direct executing agent-turn work or active delegated subagent descendants, using the same descendant activity projection as session rows. It includes descendant-only work and later turns in retained child sessions, but excludes queued direct-only work and stale stored run status. All list filters still apply. For a sidebar-wide summary, omit `agentId` and time/search/owner filters, exclude global/unknown sentinels, and use `excludeSubagents`, `excludeCron`, `excludeSystem`, and `excludeDock`; a small `limit` does not truncate the counts. Unlike the bounded association-based `people` facet, this array is not capped by the people picker. An absent profile means zero only when the response contains `ownerSessionCounts`; an omitted field does not establish a count. Clients refresh this summary on `sessions.changed`, including keyless visibility/profile invalidations, rather than reconstructing it from paginated session rows or human presence.
- `sessions.list` accepts `sortBy: "activity"` for newest activity first, without pin priority. Its timestamp is the later of the last completed run (`lastActivityAt`) and last user/channel input (`lastInteractionAt`). Sessions without either valid activity timestamp fall back to `updatedAt`, then `createdAt`; missing timestamps sort last. With this mode, `activeMinutes` uses the same timestamp. Filtering and sorting happen before pagination, with session keys breaking timestamp ties. The default `updatedAt` order keeps pins first and filters by metadata update age; `lastInteractionAt` retains its input-only ordering.
- For a negotiated Control UI connection without general write access, `sessions.list` returns ordinary `compact` and `sidebar` windows when no `pinned` filter is requested. Neither personal nor legacy pin metadata ranks those pages or appears on their rows. Owner, visibility, search, sort and offset rules still apply. An explicit `pinned` filter and signed requester tools still use the caller's saved pins; the diagnostic `source` never selects the caller or layout.
- `sessions.list` returns `activityExpiresAt` when a visible candidate can age out of `activeMinutes` or a snoozed session selected by `snoozedOnly` or used as a saved personal pin can wake. This epoch-ms deadline can come from a session outside the returned page. The boundary is inclusive: use the response `ts` as the Gateway clock and reread after `activityExpiresAt`. Without a pending boundary the field is absent. This does not replace session-change invalidation.
- `sessions.list` accepts `activityPulseBoundaries`, 2–64 strictly ascending epoch-ms boundaries computed in the caller's local time zone. The returned `activityPulse.buckets` counts activity in each half-open interval; session, running, and optional distinct-people counts cover the complete filtered result before pagination. `started` counts those sessions created within `activeMinutes` and is omitted when that time filter is absent.
- `sessions.subscribe` enables session change events for the current WebSocket client and accepts the same parameters as `sessions.list` to return an initial list in the same response. Empty `{}` parameters return only the subscription acknowledgment. The subscription ends when that client disconnects. See [Session list bootstrap](/gateway/protocol/rpc-bootstrap-and-events#session-list-bootstrap).
- `sessions.messages.subscribe` and `sessions.messages.unsubscribe` toggle transcript/message event subscriptions for one session. Pass `includeApprovals: true` to also receive sanitized `session.approval` lifecycle events for approvals whose persisted audience includes that exact session and whose reviewer binding authorizes the subscribing client. The subscribe response then includes a bounded pending `approvalReplay`; it is authoritative when `truncated` is false. Reconnect requests for the same session and reviewer share a bounded, revision-checked replay, including successive groups in a burst. The approval store indexes pending records by session and updates that view from committed receipts, so warm replay selects only that session’s approvals. Queued approval writes, expiry deadlines, visible changes, and database closure or replacement prevent reuse; due expirations and corrupt pending rows still settle through the approval writer before the reply. Expired approvals are reconciled before selecting the pending replay. Approval activity outside that session and reviewer does not invalidate the replay. If visible approval state changes during preparation, the Gateway returns `UNAVAILABLE` and rolls back the provisional subscription so the client can retry. The opt-in is per subscribe call, not sticky: re-subscribing to the same session without `includeApprovals: true` removes an existing approval subscription. In addition to normal session-read authority, this opt-in requires `operator.admin`, or `operator.approvals` on a paired device.
- `sessions.preview` returns bounded transcript previews for specific session keys. A cold transcript returns `status: "cold"` and an empty `items` array. Bulk preview requests keep archived payloads in cold storage; opening chat or requesting history restores them. Clients should show an archived-history placeholder for this status.
- `sessions.storage.status` returns per-agent transcript counts, database and archive sizes, and background maintenance status (`operator.admin`).
- `sessions.storage.run` starts or joins a background archival batch using the applied policy and returns promptly (`operator.admin`). Follow `sessions.storage.status` while `maintenance.running` is true. The batch continues if the requesting client disconnects. See [cold transcript storage](/reference/session-management-compaction/maintenance#cold-transcript-storage).
- `sessions.describe` returns one gateway session row for an exact session key, including the current caller's `sharingRole` as reported by session lists and chat history.
- `sessions.branches.list` lists persisted transcript branches independently of checkout availability. Concurrent label and activity updates do not invalidate the listing; changes to session identity or read access still reject the read.
- `sessions.github.options`, `sessions.github.publish`, `sessions.github.status`, and `sessions.github.confirm` accept optional `agentId` alongside `sessionKey`. Carry the selected session's agent through all four calls, especially for the shared key `global`, which does not identify its owner. An explicit agent must be configured and match any agent-qualified session key; malformed, unknown, or conflicting owners return `INVALID_REQUEST` before publication. Tool-originated publication remains bound to the tool caller's session and agent. Publication and confirmation report lease acquisition through `error.details.leaseAcquisition`: `held` returns `FORBIDDEN` with the recorded holder and lease epoch; `store-unavailable` returns retryable `UNAVAILABLE` with a closed `reason` code (`sqlite-busy`, `lifecycle-busy`, or `storage-error`); caller cancellation returns non-retryable `UNAVAILABLE` with `aborted`, the caller-signal reason, and elapsed time. SQLite owns bounded write admission. Retry the same publication idempotency key or confirmation request after a reported store failure clears; acquisition failure does not start publication effects. A workspace already occupied by a turn or reconciliation remains retryable `UNAVAILABLE`. `sessions.github.options` may return `stale: true` with cached account display facts while native authentication or credential verification refreshes in the background. Failed native refreshes retire the cached account; publication and API-read token rotation checks still require current authentication. Concurrent `sessions.github.options` requests for worktrees in the same registered repository share Git discovery. Positive repository facts expire after 15 seconds; a different database or registered repository identity uses a separate cache entry. Options qualify the repository origin, while publication still resolves the selected checkout live, and each options reader rechecks its own session, worktree registration, and connection before delivery. `sessions.github.options` has a five-second handler deadline and returns retryable `UNAVAILABLE` on timeout. Retry options discovery; expiration prevents late delivery and further read steps without cancelling an OAuth token rotation already owned by the lifecycle service.
- `sessions.resolve` resolves or normalizes a session target by key, raw session ID, label, Control UI short ID, or `reference: { key, slug? }`. A reference searches visible active and archived sessions: its exact normalized key wins, then an optional display-name slug is matched against UUID-backed sessions. Reference discovery retains session-list visibility rules; the separate `key` selector retains exact-key read semantics. Ambiguous references and short IDs return at most ten candidates as a successful RPC result. Set `allowMissing: true` to receive `{ ok: false }` when no session matches.
- `sessions.create` creates a new session entry. In fleets with `agents.ownership: "explicit"`, a request with an agent-qualified `parentSessionKey` and no `key` or `agentId` creates the child under the parent’s agent. An explicit child key or `agentId` keeps precedence, and legacy fleets keep their existing default placement. When sandbox containment applies, local `cwd` and project paths are checked against the selected agent's resolved workspace: aliases inside it are accepted, and symlinks resolving outside it are rejected. Optional `model`, `contextWindow`, and `thinkingLevel` values persist the initial model, advertised context-window choice, and reasoning overrides atomically; optional `category` assigns the session to a custom group and registers that group when first used. `worktree: true` provisions a managed worktree; optional `worktreeBaseRef`/`worktreeName` select the base ref and branch name, and `execNode` (`operator.admin`) binds session exec to a node host. Without `worktreeName`, OpenClaw derives a readable name from the session label or generated first-message title, then falls back to a crustacean-themed name; names already occupied by another owner, local branch, or unmanaged path receive a numeric suffix. The created worktree is echoed in the result and persisted on the session row (`worktree: { id, branch, repoRoot }`). When the entry is created but its nested initial `chat.send` is rejected, the successful result includes `runStarted: false` and `runError`; clients can preserve the prompt and retry against the returned session key. A supervised child created by `sessions_spawn` exists only to run its task, so when that first send is rejected the Gateway deletes the child under the creating request's authority while holding a transcript lease on the exact transcript it created, and returns the rejection as the error. If the child was reset or replaced, or the request stopped first, the child is kept and the successful result is returned as above. Independent `sessions_create` children, idle creates, and required cloud-worker placements are never rolled back. A caller that passes `parentSessionKey` with `emitCommandHooks: true` should also declare the lifecycle disposition of a distinct child: `succeedsParent: true` ends the parent with `session_end`, while `false` keeps the parent active and emits only the child's `session_start`. Omitting `succeedsParent` preserves the legacy parent-rollover behavior for existing clients. The disposition requires both parent linkage and command hooks; a fork cannot succeed its parent. Main-session reset-in-place behavior is unchanged because no distinct child is created. New rows are stamped with write-once creation provenance (`createdVia`, `createdActor`, `createdAt`) from the trusted creation path; adopting an existing key never restamps it. For human profile actors, `createdActor.label` is resolved from the current user profile when the row is projected and is never stored on the session entry, so profile renames do not drift. Session rows also carry `parentSessionKey` (navigation parent, persisted), `controlOwnerSessionKey` (runtime controller when live), `forkSource` (exact source key + transcript generation for forks), and `previousSessionId` (prior transcript generation under the same key).
- `sessions.dispatch` moves an authorized local OpenClaw or Codex session with a live, registry-owned session managed worktree to a paired device or configured cloud profile. Pass `{ key, deviceId, agentId? }` for an explicit device, `{ key, autoDevice: true, agentId? }` for automatic paired-device selection, `{ key, profileId, machineClass?, agentId? }` for an explicit profile, or `{ key, agentId? }` to look up the managed worktree's normalized origin in `cloudWorkers.projectProfiles`. These target modes are mutually exclusive and explicit targets take precedence over project-profile lookup. Automatic selection first ranks worker-slot runtimes by admitted work relative to worker capacity, then by free slots after accounting for pending dispatches, and finally by device ID; runtimes without worker slots, including OpenClaw and Codex, use device ID order. OpenClaw device targets must also advertise sandbox exec support. Only host eligibility failures detected before workspace preparation begins are retried, after any failed allocation is cleaned up, with up to three ranked candidates total. Other errors are returned immediately; workspace preparation and work already started are never replayed. Explicit and automatic device dispatch and explicit-profile dispatch require `operator.write`. Explicit-profile dispatch additionally requires administrator authority or a current role’s `workerProfiles` grant for the session’s verified creator. Setup and target-less project-profile lookup remain `operator.admin`-only. A missing origin, unmatched mapping, or mapping to an unconfigured profile returns a typed `INVALID_REQUEST` without provisioning or falling back to another target. Malformed params use the write scope before schema validation. A missing cloud profile hides only cloud targets; eligible paired-device dispatch remains available. Dispatch closes local turn admission before draining active work and returns only after placement reaches `active`. OpenClaw and Codex placements record execution mode `remote-exec`: the Gateway runs the turn and sends tool operations to the remote host. Arbitrary plain directories are not dispatchable; after admission, the workspace transport may use manifest mirroring if the managed worktree's Git metadata later becomes unavailable. SSH fallback candidates rotate only for checks safe to repeat, content-addressed transfers, receipt/lock-guarded artifact installation, convergent managed-worktree mirroring, and tunnel reconnects. Ambiguous unguarded stateful commands are rejected and are not replayed. Dispatch is one-way; worker-to-local pull-back is not part of this RPC.
- `sessions.reclaim` (`operator.write`) safely stops a session placement by key. It waits for an in-flight dispatch, drains admitted work, reconciles active workspace changes, and retries pending failed-environment teardown through the placement owner. Callers never need raw environment-destroy authority.
- `sessions.move` moves an authorized active session to the Gateway, a paired device, or a configured profile. Gateway and device targets require `operator.write`; profile targets require `operator.admin`; malformed targets use the write scope before schema validation. The caller supplies the exact observed generation, environment, and owner epoch; session authorization and those source facts are revalidated before the move commits. Ordinary moves always reconcile the source. Only a Gateway target may add `abandonSource: true`, and only when the exact source is a currently offline paired-device placement. That durable decision force-fences and destroys the remote owner, skips remote workspace reconciliation, and continues from the last Gateway-synced state without replay; unsynced files and in-flight work may be lost. Available, unknown, profile, and other-worker sources reject explicit abandonment.
- `sessions.groups.list`, `sessions.groups.create`, `sessions.groups.put`, `sessions.groups.rename`, and `sessions.groups.delete` manage the gateway-owned custom session group catalog (names + display order). The read-scoped list result is intentionally path-free. `sessions.groups.defaults` and `sessions.groups.update` require `operator.write` and read or replace one custom group's optional working-directory and worktree defaults. Non-admin callers can save only directories inside a configured agent workspace; other absolute Gateway paths require `operator.admin`. Membership stays on each session's `category` field; rename and delete update member sessions server-side. `sessions.groups.put` replaces only the name list and order, and rejects dropping a group that still has member sessions — delete it explicitly first. Dropping a group participates in the same member-session authorization as delete.
- `sessions.groups.create` requires `operator.write` and accepts only `{ name }`: a 1–512-character name containing a non-whitespace character, trimmed before registration. It atomically appends a missing name while preserving all existing groups, defaults, and sidebar section order; an existing name succeeds without changing it. The result is `{ ok: true, groups: [{ name, position }], sectionOrder? }`, and a successful request emits a catalog-only `sessions.changed` notification with `reason: "groups"`. Clients should check the advertised method list before using it; do not emulate additive creation by replacing a cached catalog. Malformed parameters return `INVALID_REQUEST`; storage failures return `UNAVAILABLE`.
- `sessions.send` sends a message into an existing session.
- `sessions.files.list` and `sessions.files.get` list and preview files for a visible session. In-root files need session read access. Out-of-root reads require both Gateway-host file-tool access for that session and current permission to start a turn there; successful out-of-root previews omit `hash` and remain read-only. `sessions.files.set` retains workspace containment and hash-based compare-and-swap for existing files. When a managed sandbox has a pending conflict, inspect the guest version in Files and the canonical version in Review. Save the merged text with the latest Files preview’s `hash` and `source` as `expectedHash` and `expectedSource`. During recovery the hash binds both copies. If either changes, reopen the file and review the new edits before saving again.
- `sessions.files.assets` accepts `{ sessionKey, agentId?, path, refs }`, where `path` is the HTML file's returned `workspacePath` or `path`, and `refs` contains relative asset URLs resolved from its folder. It uses the same current session read boundary as `sessions.files.get`. Each call accepts at most 64 references of at most 4,096 characters, with a 1 MiB per-asset and 4 MiB aggregate byte cap before base64 encoding. Cloud repository inspection retains its stricter 256 KiB per-file preview cap and stopped-repository artifact availability. It returns `{ assets }`, with each entry either `{ ref, mimeType, content }` containing base64 bytes or `{ ref, error }`, where `error` is `not_found`, `too_large`, `outside_session_boundary`, or `unsupported`. Scheme, protocol-relative, and fragment-only references are unsupported. `canvas.document.preview` accepts session read access for caller-provided HTML and isolated sandbox metadata; it does not read session data.
- `sessions.steer` is a deprecated alias for `chat.send` with `queueMode: "interrupt"`; removal follows the protocol deprecation policy.
- `chat.abort` accepts an optional `sessionId` together with an exact `runId`. Use the physical session ID observed when selecting that run to reject a stale cancellation after the conversation is replaced. The fence must match both the current session and the selected local or worker run; it does not grant permission to cancel another caller's work. Omitting `sessionId` preserves existing exact-run and session-wide Stop behavior.
- `sessions.abort` aborts active work for a session, including runs admitted or queued without a Gateway chat controller before their runner starts (such as OpenAI-compatible HTTP requests), as well as active channel replies. Session-scoped `chat.abort { sessionKey }` covers those runs too and cancels the hidden sub-agents of the runs it stops. Key-only `sessions.abort` also cancels hidden sub-agents started by earlier turns. Neither operation stops an interactive child chat or its helpers. Target that chat directly to stop it. When that run has a known run ID, `chat.abort` returns it in `runIds` and `sessions.abort` returns it as `abortedRunId`. `aborted: true` (`status: "aborted"`) means the Stop cancelled session work: an active run, queued input withdrawn before it started, a pending command, or children. Only cancelled work with a known run ID appears in `runIds` or `abortedRunId`, so `aborted: true` can come with an empty `runIds` or `abortedRunId: null`; a withdrawn chat input also reports `cancelled: true` in its input receipt. Pass `key` plus optional `runId`, or `runId` alone for active runs the gateway can resolve to a session. Supplying `runId` keeps cancellation scoped to that run. When the selected run has already finished and no matching work remains, the call succeeds with `status: "no-active-run"` and `abortedRunId: null`. Set `clearQueued: true` on a key-only non-global request to also discard followup and lane queues owned by that session. Callers that omit `clearQueued` keep those queues; the waiting inputs run next. The literal `global` key keeps the existing agent-qualified `chat.abort` ownership rules and does not perform non-global followup or lane cleanup.
- `sessions.patch` updates session metadata and overrides. `contextWindow` accepts only an id advertised by the selected model's `contextWindows` array; `null` restores `contextWindowDefault`. Session organization fields and the per-session `model`, `thinkingLevel`, and `fastMode` overrides require `operator.write`, including clearing an override with `null`. The same field policy applies to `sessions.patchMany`. Context-window, verbose, trace, reasoning-visibility, tool, and other privileged overrides still require `operator.admin`; combining them with write-scoped fields does not lower that requirement. Only an admin model selection can persist as the configured agent default. On multi-user gateways, archive and restore additionally require the session creator or `operator.admin`; membership and assigned ownership do not grant archive access. Archive, restore, snooze, and wake patches require the caller-observed `sessionId` from `sessions.list` or `sessions.describe` as `expectedSessionId`; missing or changed targets fail without materializing or mutating a replacement. With `archived: true`, the Gateway protects agent main sessions (including `global` when global scope is configured) and the `unknown` sentinel; for every other real session it first fences new admission, cancels exact-session active, pending, queued, reply, embedded, and worker work, and waits for admission and runtime terminal-persistence drains before committing `archivedAt`. A cancellation, drain, or persistence failure returns retryable `UNAVAILABLE` and leaves the session unarchived. `sessions.patchMany` carries `expectedSessionId` per target, prepares archive targets in input order inside the same batch lifecycle fence, and returns ordered per-target outcomes. Spawn lineage (`spawnedBy`, `spawnedWorkspaceDir`, `spawnedCwd`, `spawnDepth`, `subagentRole`, `subagentControlScope`) is no longer publicly patchable; those facts are written once by trusted creation paths, and requests that still send them are rejected.
- A shared metadata `sessions.patch` returns session metadata. When the Gateway can resolve a model, the receipt also includes its model/runtime facts in `resolved`. Its `entry` omits the saved `skillsSnapshot` and `systemPromptReport`; both snapshots remain persisted unchanged by display-metadata patches. For clients using personal pins, shared metadata receipts also omit the legacy `pinnedAt`; they do not report or change the requester’s pin. A negotiated personal pin-only patch instead returns `{ ok: true, key, path, entry: { sessionId, updatedAt, pinned } }` with no `resolved` block. Match the session identity and update its displayed pin; do not replace the cached session row with this receipt. Personal `sessions.patchMany` returns ordered per-target outcomes, not replacement rows.
- Automatic read acknowledgements use `unread: false` with `expectedMarkedUnreadAt` (`null` asserts no manual marker). `sessions.patchMany` carries this expectation on each target; a newer manual unread marker makes that target a successful no-op. A guarded acknowledgement cannot include another mutation.
- Direct operators opt in to requester-scoped `sessions.list`, scoped `sessions.search`, `sessions.describe`, `sessions.patch` and `sessions.patchMany` pins by advertising `personal-session-pins` in `connect.caps`. Confirm the same capability in `hello-ok.features.capabilities` before writing a personal pin; send `pinned` separately from shared settings. Older integrations that do not opt in retain their already-authorized shared pin behavior, including mixed patches; a durable profile is required only for personal pins. Admitted agent tools use the current turn requester. Shared flags are never imported into personal preferences.
- On a personal-pin connection advertising `session-archive-undo-v1`, the Mac can request Undo for a durable SQLite session. Send `archived: true`, `requestArchiveUndo: true`, and the target’s `expectedSessionId`. Only a committed Archive returns an opaque `archiveUndoToken`, on the single response or its successful batch outcome. Keep each token with its originating connection, agent, key and session ID. To undo, send a single `sessions.patch` with the same target, `archived: false`, and that token. Do not send `pinned`. If that Archive cleared a shared pin, Undo creates a fresh one; it never restores the old timestamp or edits anyone’s personal order.
- A later shared pin/unpin (even an already-clear unpin), Restore, replacement, or re-Archive invalidates the old Undo. The token cannot be used from another connection and expires after one hour. Never retry a refused Undo as a shared pin write. If Undo would have to recreate a removed Git checkout, use ordinary **Restore** instead. Ordinary Restore does not re-pin. Without the Undo capability a personal-pin client can still archive and restore, but must not infer a shared pin from its personal list.
- `sessions.patch { snoozedUntil }` sets a future positive integer wake time in epoch milliseconds; `null` clears snooze. The Gateway stamps `snoozedAt` when the wake time changes, preserving it for an identical value. Snooze accepts active sessions eligible for pinning and rejects the same protected targets as archive, plus archived and child sessions. It keeps the session active and its pin intact, without lifecycle drains, automation disabling, worktree transitions, or work-admission changes. Archiving clears snooze. Wake a snoozed session before adding a personal pin; saving a private preference does not wake the session for everyone. Older clients using shared pins retain their original wake-on-pin behavior. Real user/channel interaction and a completed run that updates user-facing activity also clear it; system events and preserved-state runs do not. Session rows expose `snoozedUntil` and `snoozedAt`. For requester-scoped pins, use the Gateway clock: a list response is valid through its inclusive `activityExpiresAt` relative to its `ts`. Refresh the same query after that instant rather than reclassifying a signed row with the device clock. Time expiry emits no event and leaves stale fields until a later write clears them; explicit snooze and wake patches publish the normal `sessions.changed` event with reason `patch`. `sessions.list` includes both awake and snoozed sessions unless `snoozedOnly: true` is set.
- `sessions.assignOwner` (`operator.write`) reassigns the session's mutable owner to a person or configured agent (`{ key, owner: { type, id } }`). It requires an identified caller (authenticated profile or trusted agent identity), authorizes by session visibility, and records `assignedBy`/`assignedAt` on the row's `owner` field. The write-once `createdActor` and creator-anchored sharing authority are unchanged; see [Multi-user mode](/concepts/multi-user#assigning-an-owner).
- `sessions.reset`, `sessions.delete`, and `sessions.compact` perform session maintenance. Explicit `agentId` values that cannot identify an agent are rejected before reset cleanup or mutation; they never fall back to the default agent. Manual transcript trimming streams stored events, retaining the requested tail and any background-result payloads it references rather than loading the entire transcript into memory. `sessions.reset` accepts an optional `expectedSessionId` from `sessions.list` or `sessions.describe`. If that session ID is no longer current when the reset enters its lifecycle fence, the Gateway rejects the request before interrupting work with `INVALID_REQUEST` and `error.details.reason: "session-changed"`; re-read the session before deciding whether to retry. Omitting the field preserves unconditional reset behavior. The guard does not reject changes that keep the same session ID, including metadata edits or another reset-in-place.
- `sessions.delete` with `archivedOnly: true` requires an existing session to be archived, including when deletion enters its lifecycle fence. For an otherwise deletable key, a missing session succeeds with `deleted: false`, just as deletion without `archivedOnly` does. Explicit `expectedSessionId`, `expectedLifecycleRevision`, or `expectedSessionUpdatedAt` preconditions still reject a missing or changed session with `INVALID_REQUEST` and `error.details.reason: "session-changed"`; re-read the session before retrying.
- Administrators can set `purge: true` on `sessions.delete` with an exact, non-null `expectedSessionId`. Do not include `deleteTranscript`, even if it is false. Purge removes the session and SQLite transcript and search rows for generations it owns that no other session references. Surviving aliases keep shared history, and a same-key replacement is not purged. The response reports `purged` or `already-absent`.
  Purge keeps already-file-backed cold history in place and publishes a detached manifest, including file-backed windows that precede a hot current transcript. If OpenClaw cannot verify ownership, files, or the manifest publication, it refuses to reclaim the rows. Purge creates no backup, deletion archive, or `.deleted` file. History still stored only in SQLite is discarded irreversibly unless it exists in a separate backup. Purge does not promise physical erasure from SQLite free pages or backups.
- `sessions.get` returns `{ messages }` containing recent messages from the OpenClaw-owned stored transcript for the selected session. It does not import external CLI transcripts. Use `sessions.describe` for session metadata and `chat.history` for the display-normalized conversation.
- Chat execution still uses `chat.history`, `chat.send`, `chat.abort`, and `chat.inject`. Its `sessionInfo` uses the same aggregate `hasActiveRun` and optional complete-exact `activeRunIds` semantics as `sessions.list`. `chat.history` is display-normalized for UI clients: inline directive tags, plain-text tool-call XML payloads (`<tool_call>...</tool_call>`, `<function_call>...</function_call>`, `<tool_calls>...</tool_calls>`, `<function_calls>...</function_calls>`, and truncated tool-call blocks), and leaked ASCII/full-width model control tokens are stripped. Stored assistant history honors explicit visibility, phase, and delivery facts first. Otherwise, an answer consisting solely of `NO_REPLY` is hidden regardless of casing, including inside `<final>` tags with or without preceding inline reasoning. User text is never classified as silence. Oversized rows can be replaced with placeholders.
  On a connection advertising `session-search-match-lines`, full `chat.history` and `chat.startup` pages can include `startLine` (inclusive) and `endLine` (exclusive) on a saved commentary segment’s `openclawStreamFallback`. These zero-based bounds refer to the same indexed message text as `sessions.search.matchLines`, before display truncation or directive removal. Clients without the capability receive neither field.
  For eligible Claude CLI bindings, `chat.history` merges external transcript messages with local messages. These merged snapshots remain byte-bounded; a terminal snapshot does not guarantee complete conversation history.
  Tail responses can include an opaque `deltaCursor`. Pass it back as `cursor` to `chat.history` or `chat.startup` instead of `offset` or `messageId`. A successful catch-up returns `{ kind: "delta", messages, deltaCursor, sessionInfo, inFlightRun? }`; replay each `messages` entry through the same reducer as a live `session.message` payload, then reconcile the optional bounded `inFlightRun` snapshot just like a normal tail response. Unchanged history returns an empty `messages` array with current session metadata and requested input receipts. `{ kind: "reset" }` means the cursor is invalid, stale, belongs to another session, crossed a reset, compaction, or branch selection, or is too far behind; fetch a normal tail page. Catch-up never returns a partial page or continuation: more than 200 raw events or its byte budget resets to a tail fetch. All history pages use a 512 KiB message budget; `maxBytes` can lower it. Oversized source rows, including indivisible display groups, become references with their original `__openclaw.id` and `truncated: true`. Read them through `chat.message.get`; stored transcript bytes stay unchanged.
  Tail, numeric-offset, and anchored `messageId` reads can return opaque `olderCursor` and `newerCursor` values. Pass either back as `cursor` with the same `sessionKey` and optional `agentId` to continue in that direction. These responses use the full-page shape, not the delta shape. Continue through empty pages while the directional cursor is present; hidden rows still advance the cursor. Cursors retain the selected physical session and transcript source; `windowReset: true` means that source is no longer available and the caller must reopen the history window. The response budget does not shorten error-recovery lookahead. Anchored reads and their continuations require current sharing access. After deletion removes the logical session entry but retains its transcript, direct history reads require `operator.admin`. `cron.history` separately validates access to its recorded automation run and transcript. Access is checked before loading history and again before publishing it.
- `chat.startup` opens a conversation without waiting for model-catalog recovery or an in-progress catalog projection. It includes command metadata and exact session model facts when available; otherwise clients can load metadata and `models.list` independently while displaying history. The Control UI keeps the model picker in its existing loading or error state until that read settles. Cold command preparation can still wait for skill discovery. Pending-input projection and current sharing authorization remain part of the startup read.
- `chat.message.get` is the additive bounded full-message reader for a single visible transcript entry. Pass `sessionKey`, optional `agentId` when session selection is agent-scoped, and a transcript `messageId` previously surfaced through `chat.history`; the gateway returns the same display-normalized projection without the lightweight history truncation cap when the stored entry is still available and not oversized. Pass the history page's `sessionId` when fetching a reference from a retained physical session; the same session ownership and current sharing checks apply. `maxChars` accepts up to 8,000,000 characters per text field for large referenced outputs; the serialized response must still fit the WebSocket payload limit.
- `chat.toolTitles` is deprecated. It validates the existing bounded request shape and returns `{ titles: {}, disabled: true }` so older clients stop requesting titles. It makes no model calls and does not access the old title cache. Current Control UI clients display descriptions supplied with tool calls automatically.
- `chat.send` accepts one-turn `fastMode: "auto"` to use fast mode for model calls started before the auto cutoff, then start later retry, fallback, tool-result, or continuation calls without fast mode. The cutoff defaults to 60 seconds (`DEFAULT_FAST_MODE_AUTO_ON_SECONDS`) and can be configured per model with `agents.defaults.models["<provider>/<model>"].params.fastAutoOnSeconds`. A `chat.send` caller can pass one-turn `fastAutoOnSeconds` to override the cutoff for that request. Pass `queueMode` (`steer`, `followup`, `collect`, or `interrupt`) to override the stored queue mode for this request only; explicit Control UI steer actions use `queueMode: "steer"`. Interrupt mode captures and aborts the session's current admitted turn, waits for that exact owner to settle, then starts the new turn; an idle session starts normally. A steer send targets the selected session's current state: the Gateway atomically injects the message into that session's direct active run, or starts a new turn when the session is idle. Activity in descendant subagent sessions never makes the selected session busy for this decision. `expectedLeafEntryId` is an independent transcript-branch precondition for non-steer interactive sends: pass the displayed branch leaf (or `null` for an empty view). The send is admitted while that leaf is still on the active branch, also after later appends such as the reply to the current turn. It rejects with `details.reason: "active-leaf-changed"` only when a rewind, branch switch or reset moved the active branch away from that leaf; steer sends ignore it.

- `chat.send`, `sessions.send`, and initial-turn `sessions.create` acknowledgments report admission separately from transcript persistence. Optional `messageSeq` is the one-based position from an actual committed user-turn receipt; it is absent while the input exists only in pending custody. `status: "started"` and `runStarted: true` alone do not establish a transcript row. Reconcile provisional input by its submission identity against accepted custody or stored transcript identity, never a predicted position or matching content.
- If the conversation changes before an admitted `chat.send` can replay its user input, the live `chat` error can arrive before the failure notice appears in `chat.history`. The stored notice uses the same wording and is still written in order. A history read racing the write can omit the notice. For other settled model failures, the sending connection can receive an `agent` event with `stream: "notice"`, `data.phase: "chat_error"`, and the public failure text in `data.message`. This is immediate presentation feedback, not a history-ready terminal: Control UI shows the error without reading history yet. The ordinary shared `chat` error still follows persistence and transcript publication for every client, including the sender, and triggers the normal history refresh exactly once. Dismissing the early banner does not cancel that refresh or reopen the dismissed banner. Clients that do not recognize the notice keep their existing terminal-event behavior.
- `chat.pendingInputs.dismiss` (`operator.write`, or `operator.sessions.write` for the caller's own session, the same gate as `chat.predict`) hides retained pending inputs that ended `cancelled`. Pass `sessionKey`, optional `agentId`, the `sessionId` from `chat.history`, and `inputIds` (1 to 100). Nothing is deleted: like a queued-input withdrawal, each input stays retained as `cancelled` with its content and attachments, `chat.history` returns it as a content-less `display: false` row, and its `inputReceipts` entry reports `cancelled: true`, so clients retire their copies instead of resending them. Legacy interrupted rows are inert and excluded from this presentation. Queued inputs and inputs held by a settling turn are never touched: the request then changes nothing and returns `INVALID_REQUEST` with `details.code: "PENDING_INPUT_NOT_RETIRED"` and the affected `inputIds`. A replaced session returns `INVALID_REQUEST` without changing anything. Success returns `{ dismissedIds, runIds, missingIds }`: `runIds` lists the submission run IDs of every dismissed input (including ones dismissed earlier, so a retry is safe) for retiring local copies, and `missingIds` lists requested inputs that are no longer retained, which callers treat as already gone. Incognito sessions are rejected.
  Run-admission failures emit a terminal `chat` error only for classified storage failures or unknown persistence outcomes. All other admission failures return an RPC error without publishing a failed-turn terminal. Transcript-write failures continue through the normal terminal error lifecycle. A committed `sessions.create` still returns its session key, with `runStarted: false` and `runError` when the initial turn could not start. A disk-full error asks the operator to free space; an unknown write outcome does not attest that the message was saved.

- An operator can set `surface: "side-chat"` when creating a fork with `fork: true` and `parentSessionKey`. The new session records `createdSurface` so the agent can distinguish background history from an active assignment. This does not grant access to the parent or change tool permissions.
- An explicit chat fork (`sessions.create` with `fork: true`) on the built-in OpenClaw API runner copies the selected history into an independent child. The copied history remains searchable in the child even when it exceeds the model window. The child budgets its working context when it makes a model request; it does not shorten the parent transcript. Spawned forks and native runtimes keep their existing fork-size checks. For those checks, native runtimes do not borrow API capacity, and an unknown capacity falls back to 100,000 tokens.
- If `sessions.create` reuses a key with a run in progress, its message follows the same queue policy as `chat.send`. Accepting the message does not transfer the active run’s transcript writer.
- `sessions.create.fastMode` accepts `true`, `false`, or `"auto"` and persists that speed override before the initial turn starts.
- `sessions.create.idempotencyKey` binds one creation request to its authenticated principal or device in the selected agent store for five minutes after commit. Retries with the same parameters replay the original session, including after a Gateway restart; changed parameters are rejected. Replay checks current access and refuses a deleted or reset session incarnation, even when reset retained its session ID. Renaming the original label does not change this binding. Replay does not prepare a workspace, allocate a worker, or send the initial message again. A restarted Gateway returns `creationReplayed: true` and `runStarted: false`: this means the replay started no new turn, not that the original turn never started. Inspect the returned session before retrying its work; worker recovery uses the existing dispatch/recovery operations. Incognito remains memory-only. After retention expires, reuse is a new request; retries should retain their original agent/store selection.
- `sessions.create.label` claims an explicit label within the physical session store, including archived sessions. Labels are trimmed and case-sensitive. Concurrent creations with distinct keys cannot claim the same label: the losing request receives `INVALID_REQUEST` with `label already in use: <label>` and must choose another label. A rejected fork does not retain copied history. Agents configured to share a store share its label namespace; separate stores do not.
- `sessions.title.prepare` (`{ agentId, message, model?, catalogId?, incognito? }`, `operator.write`, rate-limited as a control-plane write) returns `{ title }` from the selected agent's utility model only, without creating or renaming a session; it returns `title: null` for incognito, empty, slash-command, or unavailable-utility input and never falls back to the primary model. A client passes a ready result as `sessions.create.displayName`: a presentation title stored like a generated first-message title, so it is not unique, never claims `label`, and is ignored when adopting an existing key.
- `sessions.activitySummary.ensure` (`{ sessions: [{ key, agentId? }] }`, 1–20 entries, `operator.write`) requests bounded background recap generation for sessions the caller may modify. The entire batch is authorized before any generation is queued. It returns `{ sessions: [{ key, agentId, activitySummary }] }` immediately, with `activitySummary.state` set to `current`, `stale`, `updating`, or `unavailable` and optional cached `text` and `updatedAt`. Generation uses the owning agent's utility route under the session owner's committed operator model policy, independently of the caller's policy. Denied or revoked work is skipped with a logged reason and retains the previous recap, as do other generation failures. Sessions without an assigned human owner or authenticated profile creator retain service authority. `sessions.changed` invalidates the row as work completes. `sessions.list` includes these read-only projections only with `includeActivitySummary: true`, adding caller-specific `activitySummary.canEnsure`. Clients require that flag and `operator.write` before requesting generation; accepted generation responses return `canEnsure: true`. This permission flag is not persisted in the recap cache. Ordinary listings do not request model generation. See [Activity session recaps](/reference/database-schemas/layout#activity-session-recaps) for persistence and lifecycle semantics.
- `sessions.create.titleSource` optionally supplies up to 1,000 characters of the submitted topic when the first turn will be sent separately, such as after cloud dispatch. On a new interactive session without an initial turn, it starts ordinary background title generation without delaying creation or starting a task. Existing names keep precedence; incognito sessions and adoption of an existing session ignore this input. Completion emits `sessions.changed` with reason `chat.title`.

- `sessions.create.surface` optionally accepts `"plugin-dock"` for an operator-created conversation owned by a plugin dock. It persists the immutable `createdSurface` marker; `createdVia`, the authenticated human creator, sharing, and sandbox policies retain their ordinary operator behavior. Omitting it keeps the existing creation behavior. Trusted spawn and other internal creation contracts cannot be replaced by this option. Adopting an existing session preserves its original creation surface and provenance.

- Early failure feedback carries the canonical public `errorKind`, `errorDetail`, and `stopReason` in `data.error`, without an assistant transcript message. Control UI uses the same failure classification immediately, including timeout status, rather than recording a generic failure that a later terminal cannot replace.

### Active-only human steering

This surface is disabled by default. Set `gateway.sessionControl.steeringEnabled`
to `true` to admit authenticated human steering. Publication-reader access does
not enable it. The opt-in is checked when each request starts. Disabling the
setting denies new requests; it does not revoke a request already admitted.
Retries pass through the same admission check and retain the original message ID.

If a hook redacts accepted input and no keyed request fingerprint is available,
the original delivery cannot be established. Keep the original message ID; a
new ID could deliver the correction twice.

`sessions.steerTarget` accepts `{ sessionKey, agentId? }` under the same genuine
person and current session-write policy as steering. It returns
`{ target: { sessionId, runId } }` for the exact steerable physical backend, or
`{ target: null }` when none is available. Catalog status and projected activity
are not target identities. Discovery does not reserve a run: submit both returned
IDs to `sessions.steerActive`, which rejects a replaced target rather than
retargeting a successor.

`sessions.steerActive` accepts
`{ sessionKey, agentId?, sessionId, runId, message, idempotencyKey }`.
It requires a source-authenticated personal operator with current session write
access, through a registered connection or a host-bound person ingress grant.
Agent callers, synthetic attribution, shared-owner fallback, and read-only
Session Share reader credentials do not qualify.

Use the exact physical `sessionId` and the active backend `runId`, not another
input's submission ID. The Gateway captures that backend once. Idle, replaced,
unsupported, and unauthorized targets do not start a turn, enqueue a follow-up,
interrupt an existing run, or retarget a successor. `message` is literal human
text, including a leading slash; it is not executed as a chat command.

The result is `{ inputId, runId, status, receiptPersisted, messageSeq?, reason? }`.
`inputId` identifies this submission; `runId` remains the requested target.
`accepted` means native delivery was confirmed, not that the run completed.
`rejected` means no delivery was accepted. `indeterminate` means acceptance
cannot be established safely; `in_flight` means the original input still has a
live owner. `messageSeq` is present only for a committed transcript row.
`receiptPersisted` reports a durable delivery outcome, not merely saved text.

After a lost response, retry the same request with the same idempotency key.
The retained request binds the person, physical session, target run, and text;
changed requests conflict. A retained active-only input is never injected again,
even when its native outcome is unknown or the Gateway restarted. This guarantee
lasts while its source or receipt remains in that session. Reconciliation still
requires current access. Original text comparison uses the existing keyed request
fingerprint without retaining a plaintext copy that could undo message-hook
redaction. If that fingerprint is unavailable, reconciliation requires retained
proof that the approved text was unchanged and an exact text match; otherwise the
retry fails closed. Do not generate a new key to recover an uncertain result.
This host method does not add remote writer authentication or grant write access
to a Session Share reader.

### Restricted Session Share writer transport

A separately approved paired device with the exact singleton scope
`operator.session-share.steer` can connect as a restricted writer transport.
It is not a human identity, an upgrade of `operator.session-share.read`, or an
`operator.write` grant. Mixed scopes, role changes, shared-token impersonation,
and omission of the stored restricted scope are rejected.

Like a publication reader, this connection receives only a minimal hello and
transport ticks. The only eligible methods are `session-share.steer.target` and
`session-share.steer.send`, registered by the Session Share plugin with the exact
writer scope and independent-profile policy. Without those source handlers,
neither method is advertised or admitted. In particular, the device cannot call
`sessions.steerTarget`, `sessions.steerActive`, ordinary chat, or administration.
Token replacement, revocation, and issuer rotation retire the transport through
the existing device lifecycle.

This transport does not implement source grants or remote steering. Future source
handlers must supply a source-approved genuine person grant through ingress v2
and enforce current publication selection before calling the host operations.
A device ID, catalog row, or display identity does not supply that authority.

### Chat input reconciliation

`chat.steerNow` accelerates an already accepted steer without stopping its run.
Pass `{ sessionKey, sessionId, runId, agentId? }`, using the pending input's
submission `runId`. The method requires current session write access
(`operator.write`, or `operator.sessions.write` for the caller's own session).
It targets the exact run that accepted that input; a replaced session is rejected.
Omit `retryQueued` to request tool interruption on an eligible input.
Control UI steers end supported waits automatically and let foreground commands finish. The UI does not offer this action.

Its result is `{ status, tools }` (`ChatSteerNowResultSchema`). `interrupted` means
safe interruption was requested for the captured tool calls; their recorded
interruption results still precede steering delivery. For `exec`, this ends the
wait, not the command, which keeps running in the background. `idle` means no
running tool needed interruption. `blocked`
lists running tools that cannot safely be interrupted, and changes nothing.
`unavailable` means the selected runtime cannot perform the action. `settled`
means this input no longer has pending steering work. Repeated requests cannot
interrupt later tools. Confirm consumption through the normal input receipts.

Pending `chat.history` items expose `steerNow: { status: "available" | "blocked",
tools: string[] }` while steering is pending. An empty blocked tool list
means the input cannot interrupt work. Clients offer **Send now**
only for `available`; blocked state should explain why the input must wait.
`sessions.changed` with reason `agent.input.steering` refreshes this projection.

For **Steer** on a queued followup, add `retryQueued: true` to the same request.
The current reply, including a later turn, can accept the original submission
with its attachments and its own question policy. A steered message uses the
active reply’s model, including a fallback model, rather than the queued
message’s model selection. The session’s model selection stays the same.
Control UI steering can end a wait for subagents or a process poll.
The subagents and processes continue running.

The result (`ChatSteerResultSchema`) has no tools list:

- `accepted` acknowledges admission. Confirm consumption through the input receipt.
- `queued` includes a reason: `no_active_run`, `target_ended`, `delivery_unavailable`,
  `unavailable`, `incompatible` (settings or policy mismatch), or `busy` (another
  operation holds the input).
- `settled` means the input is no longer available for retry.

A Control UI correction that needs a separate turn goes first once the active
turn ends. The `agent.input.steering` event refreshes the `chat.history` row.
Other clients can read the last refusal in `steerOutcome` until retry or retirement. This live state does not survive
a Gateway restart. An uncertain delivery must not be replayed.

For a send that must reach a previously resolved physical session, pass its
`sessionKey` and `expectedSessionId` to `chat.send`. The Gateway checks the ID
before preparation can create a session and again at send admission. A missing
or replaced target returns `INVALID_REQUEST` with
`details.reason: "session-incarnation-changed"`. Resolve the destination again
before deciding whether to send a new request. Ordinary sends can keep using
the logical session key across a reset.

The `chat-input-custody-v1` server capability advertises `chat.send.queueMode`
(`steer`, `followup`, `collect`, `interrupt`) and exact input receipts. It does not
promise active-backend injection or mid-response model steering: input that
cannot join an active run may wait for a later turn.

Query `chat.history.inputRunIds` for the selected current session:

| Result                                                              | Meaning                                                         |
| ------------------------------------------------------------------- | --------------------------------------------------------------- |
| `inputReceipts: [{ runId, state: "pending", queued?, cancelled? }]` | Retained input not yet consumed.                                |
| `inputReceipts: [{ runId, state: "consumed", consumedByEventId }]`  | Input consumed by the identified event.                         |
| `inputConsumptions`                                                 | Consumed-only compatibility projection for existing v4 clients. |

Pending display pages are separate from the transcript and exact receipt query.
For `chat.history` and `chat.startup`, clients can advertise
`chat-history-queue-observation` in `connect.params.caps` to receive
`pendingInputs.hasQueuedInput`. When present, it says whether any retained,
unconsumed input in the current physical session and audience was queued in
the same storage snapshot as the persisted run state. It covers all pages,
not just the returned items. Live run activity takes precedence over persisted
terminal state. If the terminal run and queue snapshots disagree, the Gateway
reads the selected session again. If they still disagree, the Gateway returns
retryable `UNAVAILABLE`.
Older Gateways and clients without the capability omit the field; absence does
not mean the queue is empty. `queuedCount` still describes live queue custody.
A `started` acknowledgment is not consumption. Keep uncertain input and its
original idempotency key until reconciled; a missing receipt does not prove
consumption or justify a new send identity. Idempotency retention is bounded.
On RPC rejection, preserve the input and show the error rather than silently
changing the requested queue policy.

### Existing folders on paired devices

`sessions.create` accepts `deviceFolder: { deviceId, path }` with `operator.write`.
The selected device must be connected as a session host and advertise
`workerHost.deviceFolders: true`. The node validates that the existing directory
satisfies the node-local `nodeHost.workerRuns.folders` policy: unset allows any
existing directory, a non-empty list restricts it to those roots, and `[]` disables
this capability. It resolves symlinks locally and rejects filesystem roots and
private-worker-storage overlap before returning the canonical path or creating a
session row.
The returned entry and session list/describe rows retain that same `deviceFolder`.

This mode works in the user's directory in place: it does not create a managed
worktree, synchronize files to the Gateway, or delete the folder when the session
is removed. It cannot be combined with `worktree` (including fork-with-worktree),
`worktreeSource`, `worktreeBaseRef`, `worktreeName`, `cwd`, `projectId`,
`projectGitUrl`, `repository`, `execNode`, or `catalogId`. An existing keyed session
can only be reused with its original device and canonical folder. A required
cloud-worker profile cannot be combined with a device folder. If the device is
offline or its folder consent changes, reconnect or restore consent; no local
fallback is permitted.

### Restricted writer opt-in

`gateway.sessionControl.publicationWriteEnabled` defaults to off. Enable it to
admit a paired singleton `operator.session-share.steer` transport. This switch
does not enable host steering or publication reads; each has its own opt-in.
Source plugins must separately enable their writer handlers and grant access.
The switch is checked at each request admission. Disabling denies new requests
but does not revoke admitted work, which may still deliver. Retries pass admission
and keep their original message ID.

Session Share keeps the legacy list/read contracts unchanged. Optional node
catalog commands are `openclaw.sessions.catalog.list.v1` and
`openclaw.sessions.catalog.read.v1`, explicitly allowed on the receiver and
advertised/approved on the source. Node list accepts `profileRelation` and
`includeOriginalPath`; read accepts `profileRelation`. The only source target is
`{ type: "github-account", id: "123" }`, with relationship `owned` or `involving`.
The outbound Gateway pair is `session-share.catalog.list/read`, advertised in
`features.methods`. Its list accepts `profileRelation`, but never `includeOriginalPath`;
Gateway sources cannot supply original links. Receivers use the advertised catalog
pair for every list/read, and the legacy pair only when the catalog pair is absent.
These selectors narrow publication, not reader authority.
See [Session Share](/plugins/session-share) for numbered setup and disclosure.
