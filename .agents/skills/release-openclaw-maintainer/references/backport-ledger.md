# Backport ledger

The ledger service keeps its historical `hotfix` naming in its host, API routes,
and fields (`hotfix-ledger.openclaw.ai`, `/v1/hotfixes`, `hotfixId`). A ledger
"hotfix" record is a backport candidate of any priority, not only an urgent P0.

Prefer `https://hotfix-ledger.openclaw.ai` for shared candidates and per-release
assessments. Keep scan inventories, approvals, and validation receipts in existing
release evidence; link them rather than copying everything into the service.
No separate skill installation or additional release gate is needed.

## Access

Check secret metadata first; installing a skill does not provision credentials.
Managed bindings map to headers as follows:

| Binding                                 | Header                    |
| --------------------------------------- | ------------------------- |
| `HOTFIX_LEDGER_CF_ACCESS_CLIENT_ID`     | `CF-Access-Client-Id`     |
| `HOTFIX_LEDGER_CF_ACCESS_CLIENT_SECRET` | `CF-Access-Client-Secret` |

Use Gateway-hosted execution (`gateway_exec` in Codex), with protected egress
enabled and both bindings allowing `hotfix-ledger.openclaw.ai`. Its injected
variables are opaque sentinels, not plaintext; pass them unchanged in headers.
Native shell, sandbox, and remote-node commands do not inherit these bindings.
Without bindings, use backport ledger credentials from the local credential
manager. Keep values out of model context, logs, and artifacts. If stored as
`Header-Name: value`, strip the matching prefix and whitespace inside the loader;
do not alter managed sentinels. If credentials are unavailable, use the local
fallback.

Send `Accept: application/json` and an identifying User-Agent, e.g.
`OpenClaw-Release/1.0`. Authenticated `/v1/health`, `/v1/capabilities`, and
`/v1/openapi.json` provide availability, permissions, and the current contract.

## Recommended flow

1. **Resolve:** find the intended repository/release/branch before creating a
   release record; reuse it on resume. Record version, ref, and observed head.
   The API supports beta/stable channels: represent extended-stable as `stable`
   with its track explicit in `releaseKey`, `name`, and `gitRef`.
2. **Discover:** load candidates, target assessments, and the same-line
   two previous releases' assessments. Pin the baseline and main intake window.
   Continue pinned-main, sibling-release, P0/P1, and authorized security discovery without
   substituting a shortlist for the [scoped review](#scoped-ledger-review).
3. **Assess/select:** deduplicate by canonical main commit `sourceUnitKey` and
   source refs; record the smallest complete fix/group, impact, eligibility,
   dependencies, and evidence.
   Upsert an in-scope target-release assessment at the assessed SHA. Keep
   existing selection authority; eligibility or clean application is not approval.
4. **Apply/verify:** update the target assessment immediately after **every
   backport adaptation**, not at batch completion or handoff. Record conflicts,
   deviations, dependencies, new validation errors, repairs, destination commits
   when available, and proof as it arrives. Other release owners often port the
   same fixes concurrently and may consult the ledger at any time. Share useful
   findings without assuming another baseline needs the same adaptation. Update
   the observed head and review stale assessments rather than merely replacing
   their SHA. Record each not-selected candidate with its reason.
5. **Checkpoint:** after every release-branch change and immediately before
   handoff, complete the release-owner checkpoint below. A branch push, local
   candidate, or old assessment is not a checkpoint receipt.
6. **Handoff:** link the release ID, assessed SHA, checkpoint receipt,
   scan/selection evidence, and unresolved decisions. Archive inactive releases
   rather than deleting history.

## Parallel release lines

Beta, stable, and extended-stable releases often run at the same time in
separate sessions that do not talk to each other. Each release owner works only
from two things: the shared candidate records, which describe fixes on `main` and
release-only fixes made on other lines, and
its own release record and assessments, which say what this line did with each
fix. Another release's assessment is useful evidence, never this release's
decision. Anything a later owner of the same line needs, including not-selected
fixes and their reasons, goes into the ledger rather than a message.

## Enforced release-owner checkpoint

The release owner records a checkpoint after every branch-head change and again
at handoff. When the service is usable, complete the synchronization below before
claiming the ledger current. If access, availability, or required capabilities
prevent use, follow [Fallback and privacy](#fallback-and-privacy): retain the
checkpoint and pending updates in local release evidence without delaying
publication or handoff.

1. Resolve the configured release ref from the remote and record its exact SHA.
   GET the release record, then PATCH `observedHeadSha` with its current
   `expectedRevision`. A remote/ref mismatch or 409 stops the checkpoint.
2. Reconcile missing or stale assessments against the pinned [review set](#scoped-ledger-review).
   Reassess them against the observed head using actual commit ancestry,
   destination lineage, diff/coverage evidence, and applicable release proof.
   Updating only `assessedSha` is not reassessment. Do not create or refresh
   historical rows outside the scope.
3. Revision-check each assessment write and record one explicit disposition:
   proposed/queued (`needed` plus notes, while preparation is open), included
   (`already_present` plus exact destination or ancestry evidence), not
   selected (`needed` with `applicabilityReason: policy_excluded` and the
   reason), or `not_affected`. Use `deferred` and `handling: blocked` only
   under the [final-decision rule](backport-discovery.md#decide-and-present-the-set). Count a
   destination only if it is on the release branch, and mark a partial `-x`
   pick `adaptation_required`. Preserve genuine release-only identities; never
   infer a canonical main commit from titles or PR-number similarity.
4. Re-read the release and assessments. The receipt records the remote ref and
   SHA, release revision, assessment revisions/counts by disposition, remaining
   stale count, unresolved decisions, mutation request IDs, and rollback/export
   evidence. Completion requires the stored head to match the remote head and no
   unexplained stale in-scope assessment or unsynchronized decision. Before
   freezing, report the in-scope count, decided count, and any blocked decisions
   to the release operator. A candidate is not ready to freeze while any
   in-scope candidate is unassessed or `unknown`.

## Scoped ledger review

Pin the two most recent earlier releases on the same line (P1 and P2),
including any fast-track or patch release, regardless of channel. The baseline
(B) is P1's shipped head. Record this release's head (H) and the main commit used
to start preparation as the intake cutoff (K), unless the operator sets another.
Start the intake window at P2's recorded cutoff; if it is unknown or there is
only one earlier release, use P1's recorded cutoff. If neither cutoff is known,
record an evidence-backed window start. With no earlier release, use the branch
point on main as both the baseline and window start.

Report pagination and ingestion separately in the intake evidence. A final page
only proves the list was exhausted. For the ingestion watermark, cite the last
main SHA processed without gaps and its checkpoint time (UTC). Verify that K is
that SHA or its ancestor. If the checkpoint trails K, identify the uncovered
range through K. If the checkpoint is missing or divergent, report freshness as
unknown. Neither row counts nor the newest candidate date prove coverage.
Use the pinned inventory to reconcile gaps without changing the review window
or selection criteria.

Review these fixes:

- **Previous releases:** every fix assessed on P1 or P2 that is not in B. Their
  decisions are evidence, not exclusions. Decide again even if the earlier row
  was deferred, policy-excluded, not affected, unknown, or blocked.
- **Main intake:** every eligible main fix after the window start through K
  (by commit reachability, not ledger dates) that is not in B. Stable and
  extended-stable include `beta_and_stable` and `needs_review`; beta also includes `beta`.

Fixes this release ships are not review items: their rows come from applying
them (see Apply/verify), including release-only fixes.

Ancestry, `-x` provenance, and patch equivalence establish baseline coverage.
Do not create rows just to restate historical baseline coverage. Outside the
window, a fix absent from P1 and P2 enters review before selection when backport
discovery flags it as P0/P1, a security fix, or a confirmed release blocker.
This includes newly found sibling release-only fixes without a main commit or
release destination; do not wait for them to ship before recording a decision.
The [release-track thresholds](backport-discovery.md#select-by-release-track)
choose which `needed` fixes are picked, not which in-scope fixes are assessed.

Review the full window, not a shortlist or the entire historical ledger: a
shortlist leaves eligible fixes undecided, and a whole-ledger review creates
thousands of rows for fixes the baseline already contains.

Freeze and closeout require zero missing or `unknown` in-scope assessments.
Only the release operator can waive specific named candidates; record each
waiver on its row.

## Final closeout integrity check

At closeout, review branch history from the recorded baseline through the
published release SHA—not just existing ledger rows. Confirm the
[review set](#scoped-ledger-review) is complete using the same previous releases
and intake window, with the published SHA as H. Reconcile all landed backports,
including release blockers and release-first fixes, with source/destination
commits, disposition, adaptations,
dependencies/exclusions, and proof. Account for reverts and partial or
superseding fixes; don't count later branch commits as shipped. Leave every
unshipped in-scope `needed` fix as not selected with its reason. Fix stale,
wrong, or duplicate rows yourself from branch history; do not ask the operator
how to clean up the ledger.

Use the existing checkpoint flow for corrections. Note the checked range and any
unresolved gaps in closeout evidence; if access is unavailable, use the
[fallback](#fallback-and-privacy). This is an agent judgment pass, not a new
validator or publication gate.

## Manager opportunity intake

When the release manager receives a backport opportunity, persist it before
routing it. Prefer the full merged `main` commit SHA as the canonical identity
and a `commit:<sha>` source unit key. Keep the PR URL/number as human-friendly
metadata and evidence, not the identity: direct-to-main and private advisory
commits may have no PR. Use an explicit release-commit fallback only when no
canonical main commit can be established; do not guess lineage from titles.

1. Read current ledger records and deduplicate the commit or complete dependent
   fix group. Create or revision-check the shared candidate record with impact,
   urgency, scope, dependencies, and evidence.
2. Enumerate active releases and the manager's current owner/session map. For
   each plausibly affected active branch where the fix is in the
   [review scope](#scoped-ledger-review), freeze its observed head and upsert an
   assessment. Use `unknown` when the release owner still needs to determine
   applicability or handling; do not manufacture certainty from PR-number
   absence or a clean cherry-pick. Keep out-of-scope opportunities on the shared
   candidate for later routing; do not add a row to this release solely to route them.
3. After the ledger write succeeds, notify the corresponding ongoing release
   session with the hotfix ID, canonical SHA, optional PR, impact, target release
   and assessed head, requested disposition, timing, and authority. Ledger-first
   ordering ensures an owner can always recover the opportunity from durable
   state if messaging fails.
4. Treat routing as at-least-once delivery. Deduplicate the manager's send by
   `(hotfixId, releaseId, assessedSha)` and record delivery/acknowledgment in the
   compact manager session record. The current ledger has no notification outbox;
   do not put ephemeral session keys or delivery receipts in assessment notes.
5. Reconcile the owner's response into the assessment: included applications get
   destination commit refs and proof; not-selected, not-affected, covered, or
   rejected outcomes keep the reason and evidence. Refresh
   `assessedSha` only after the branch is actually reassessed.

If no ongoing owner session exists, the durable assessment is the handoff for the
next owner; do not create a release session solely to deliver a notification. A
notification requests assessment or conveys already-granted inclusion scope. It
does not approve a backport, reopen frozen intake, mutate a release branch, or
authorize publication.

### Per-release assessment fields

Keep source commits on the shared candidate; update application details on its
assessment for the target release:

- `applicability`: `unknown`, `needed`, `already_present`, or `not_affected`.
- `handling`: `unknown`, `straightforward`, `adaptation_required`, or `blocked`.
- `notes`: proposed/approved/included/not-selected disposition and why.
- `adaptationDetails`: conflicts, code changes, or deviations from the source fix.
- `destinationCommitRefs`: string array of actual release-branch commit refs.
- `supportingEvidence`: string array of validation results or proof links.
- `dependencies` / `exclusions`: string arrays of release-specific prerequisites
  or excluded parts, with reasons.
- `assessedSha`: release head actually assessed; refresh after reassessment,
  not just to clear a stale flag.

One release's exclusion does not make a fix globally `not_a_hotfix`. Keep P0/P1/P2 priority in rationale/evidence, separate from
API severity.

## API essentials

- GET/POST `/v1/hotfixes` and `/v1/releases`; GET/PATCH their `/{id}` routes.
- GET `/v1/assessments` or `/{id}`; PUT
  `/v1/releases/{releaseId}/hotfixes/{hotfixId}` to create/update a pair, or
  PATCH `/v1/assessments/{id}`.
- Filter by repository and assessment `releaseId`; follow `{items, next}` with
  `after=next` until null (`limit` ≤100). Consult OpenAPI for create fields/filters.
- Writes use JSON, `Content-Type: application/json`, `Idempotency-Key`, and
  `X-Change-Reason`. PATCH needs current `expectedRevision`; pair PUT uses 0
  for creation, current revision for updates. Replay uncertain writes with the
  exact key/body. Resolve 409s by reading/reconciling, not blind overwrites.
  Authentication supplies actor/assessor.
- Audit/diagnostics help investigation. Export, bulk, backup/restore, and deletion
  are documented administrative operations, not routine release steps.

## Fallback and privacy

If access, service availability, or required capabilities prevent use, note why
and continue local backport evidence. Keep pending updates there; reconcile with
current records at a useful recovery checkpoint, without delaying publication or
overwriting another owner. Request/revision errors normally need correction, not
fallback. Existing security reconciliation and release gates still apply.

Keep unpublished GHSA details/private refs in the approved security record unless
this ledger is approved for that audience and material. Public evidence gets only
the permitted opaque pending/cleared status. A public dashboard would need a
sanitized view, never raw records, exports, or audit history.

The lineage projection intentionally omits releases whose `disclosure` is
`unknown`; those records can describe an unpublished branch or preparation state.
Do not change disclosure merely to make `/v2/lineage` display them. For an
operator-private checkpoint, use the authenticated `/v2/releases` and
`/v2/applications` records plus scoped local release evidence, and share only the
checkpoint summary with the release owner. Promote a release into the public
lineage projection only through the release/disclosure owner's normal decision.
