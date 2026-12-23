# Landing exceptions and recovery

- Read only for [native landing](landing.md) admin exception, uncertain intent, head replacement, lock recovery, or closeout. Same authority/guards; never new permission.

## Explicit prior-CI admin landing

- Choose the evidence kind under [landing decision policy](landing.md#explicit-prior-ci-admin-landing). Both require exact-head review, current `github_pending`, immediate squash without queue or auto-merge, mergeability, required-thread, security and retained-outcome checks. Prior green and extra authorization apply only to conflict repair, not [inherited failures](#authorized-pre-existing-failures).
- `node scripts/pr-lib/merge-prior-ci.mjs delta <prior-green-head> <prepared-head>` reports both heads, `deltaSha256`, `changedPaths`. Inspect delta; changed-check planner selects affected checks; record actual results.
- Evidence JSON: `version: 1`, `repository`, numeric `pr`, `head`, `priorHead`, numeric `runId`/`runAttempt`, `deltaSha256`, `changeKind: "conflict-resolution"`, operator `reason`, string `contracts`, `checks` with `command`, `result: "passed"`, `evidence` description. Scoped results = operator attestations, not current-head CI success.
- Verifier checks prior successful attempt's PR/head provenance + CI gate. PR run: matching association. Manual dispatch: current same-repository PR branch + ancestor tested head. Live writer needs repository + active organization-admin authority; only pending/skipped normal CI allowed. Failed required checks, security, enforced reviews, unresolved required threads still block.
- github.com immediate squash only; supported applicable rules, no queue or auto-merge. Protected REST merge pins exact head; existing outcome retains run, delta, scoped proof, operator. Accepted/uncertain outcomes require reconciliation. Recovery only qualified cases below.
- Unknown GraphQL mergeability → complete REST observation retained for attempt. Preserve known GraphQL facts; read repo, PR head, main, rules, required checks together. Blocked CI remains blocked. Final REST reread → live authority/reviews/security/exact-CI verification. Missing/changed proof refuses before intent. No implicit admin route/mutation retry.

### Authorized pre-existing failures

- Apply [the landing decision policy](landing.md#authorized-pre-existing-failures) for authority, classification, `--confirmed-operator-admin` and `tests.preExistingCi`. For matching signatures, cite the `pr-failure-report`/`openclaw/ci-gate` run and rows.
- Concrete maintainer attribution uses the same schema. Save the scoped instruction, failures and causal explanation in a named regular artifact without unrelated private content. Cite it in operator `reason` and each applicable `failures[].reason`/`evidence`. Use inspected facts for all fields. Consistent attribution needs no duplicate reproduction. Investigate contradictions and new failures.
- Native version-1 schema still required: `changeKind: "pre-existing-failure"`; `priorHead` = recorded main baseline, `head` = prepared/tested PR head, `runId`/`runAttempt` = completed failed attempt. No prior success/conflict-resolution claim needed. Keep inspected `deltaSha256`, operator `reason`, affected `contracts`, actual passing scoped `checks`.
- `testedMerge`: inspected CI checkout, retained Git object with exactly two ordered parents (`priorHead`, `head`); tree = successful merge of parents. Baseline ancestor of captured protected main. Bind checkout attestation to artifacts; never omit PR changes.
- `artifacts`: named regular files with `name`, `path`, `sha256`. Reuse checkout/failure logs or table receipt; no new proof system. `checkout`: `reason` + `evidence` array of artifact names binding actual checkout.
- `failures`: exactly one per non-aggregate failed job: numeric `jobId`, observed `cases`, repo-relative `sourcePaths`, `reason`, `evidence` names. Verifier compares named baseline/tested-merge blob/tree objects. Matching-signature table row supplies attribution; no extra independent causal investigation. Native source checks remain; changed/unattributed inputs refuse admission. Job-name-only rows need test comparison first.
- `aggregate`: CI gate `jobId`, `causedBy` = all admitted failed-job IDs, `reason`, `evidence` names for downstream failure.
- Live verifier: run/attempt/PR/head identity, complete job accounting, current effective GitHub Actions gate check-run, source/artifact hashes. Other required checks + exactly one `security-fast` job must pass. New/running attempt invalidates prior attribution. Outcome/completion comment retain exception, never claim failed CI green.
- Fork run with empty PR association: match exact head, branch, source repo + check-run; other-PR association rejected. Outcome records source/check correlation, not API-provided association.

#### Delegated authority and policy reads

- Non-organization/repository admin writer: repository write, active org membership, live bypass for every effective CI gate ruleset. Native `current_user_can_bypass`: `always`/`pull_requests_only`. Qualifying ruleset: active, repository-owned branch rule, only GitHub Actions `openclaw/ci-gate` (integration `15368`). Mixed review/security rules, missing/changed policy, revoked/unavailable grants refuse.
- After CI/security inspection, verifier rereads policy/delegated authority; outcome retains writer, repo ID, ruleset IDs, bypass modes. No caller grant, permission mutation, or delegated prior-success conflict exception.
- GitHub administrators provision missing grants via ruleset owner; prefer dedicated CI-bypass team + pull-request-only mode. Inspect existing grants first. Never bot org-admin upgrade or broader review/security bypass. Operator invocation = task authorization; bypass grant = execution capability, not authenticated human approval.
- Skip classic protection discovery. Never infer absence from 404, change credentials or require admin visibility for legacy rules. Read paginated per-PR required-check markers. Verify observed requirements through the latest-run/publisher owner. GitHub enforces actual policy at pinned merge.

#### Main drift and security

- Active prior-CI admission permits unrelated forward main movement from both captured anchors with conflict-free, nonempty merge. Exact PR/policy + final authority checks remain; intent/landing-parent audit keep original main anchor.
- Selected REST: final observation + main materialization before final authority verification. GraphQL: post-authority local-only reread, including late REST fallback; newly unavailable main refuses pre-dispatch. Neither fetches after final authority.
- Crabbox admission checks forward main ancestry + candidate tree. Newer main in final proof → discard authority decision before materialization/settlement; repeat live verification within the same 15-minute, 32-round admin limit. Tested proof base pinned; live PR base forward ancestry checked; active org membership last live authority read.
- `OPENCLAW_PR_STRICT_DRIFT=1`: strict main stability every route. Retained-outcome reconciliation keeps strict main binding.
- Same-name Security Review commit status = separate gate. Bind successful protected-main publisher attempt + exact PR/head enforcement step; verify publisher checkout against current owner; read complete current statuses.
- Security owner interprets CI-only failure/success/waiting projection; current independent guard clearance when rollout applies, approval + PR/rollout identity revalidated. Historical green alone insufficient. Missing/stale/foreign/failed/changed clearance blocks. Only identified combined status may be excused with attributed Actions gate. Live facts, no operator security waiver; ordinary merge unchanged.

## Recovery and closeout

- A dependency refresh on main does not require replacing an older workflow binding. Run the current trusted wrapper again: it installs the anchor's frozen dependency set outside shared checkouts and reuses the completed entry. Do not delete bindings or alter another operation's tooling root. Missing already-pinned package directories are a separate retained-projection recovery case; follow [the dependency recovery owner](../../../../contributing/reference/scripts/pr-tooling.md#recover-a-retained-dependency-projection).

- Accepted/uncertain auto submission: retire retained request before remote-head replacement.

```bash
git rev-parse refs/openclaw/pr-merge-outcomes/<PR>
scripts/pr merge-recover <PR> <OUTCOME_OID> --confirmed-operator-recovery --cancel-auto
```

- Exact non-queue auto intent supported even with lost submission response. Preserve intent, acknowledgment state, captures; check PR identity/head; reconcile concurrent merge. Matching active request cancelled once; already absent → record retirement without cancellation.
- Investigated operator recovery, not proof submission never executed. Lost cancellation response → observation-only retry, never blind second cancellation. Confirmed retirement required before head repair. Existing land authority covers recovery; no repeat ask/replacement PR merely for lost response.

### Receipt for an auto-merged pushed head

- GitHub merged collaborator-pushed head: inspect timeline + main history; explicitly select exact head.

```bash
scripts/pr merge-recover <PR> <OUTCOME_OID> --confirmed-operator-recovery --merged-head <SHA>
```

- Requires current retained accepted non-queue auto intent, no cancellation record; MERGED PR retained identity/base + authoritative head; strict descent from prepared head; landed commit reachable from authoritative main, tree reconstructed under retained method. Squash receipt: one landed parent.
- CAS successor records `phase: merged`, `landed`, `headDrift {actor, outcome, mergedHead}`; preserves `head`, retains pushed head as parent. Never dispatch/cancel/re-arm/clear refs.
- Reject stale OIDs, identity/base/method drift, unselected/unrelated heads, OPEN/CLOSED PRs, unaccepted/cancelled intents, other routes, unreachable/mismatched receipts.
- `merge-run` can reconcile. Ownership-checked cleanup → new outcome OID with `scripts/pr merge-complete <PR> <OUTCOME_OID> --confirmed-operator-completion`. Comment names prepared + merged heads.

### Replacement after confirmed retirement

- Repair/push branch; refresh review/preparation; completed CI. Current retained OID + explicit reviewed head:

```bash
scripts/pr merge-recover <PR> <OUTCOME_OID> --confirmed-operator-recovery --replacement-head <HEAD_SHA>
```

- Same authorized scope: fresh review/preparation, no renewed land permission. Exact SHA required; new scope/different merge method needs authorization.
- Ordinary replacement: completed gates, not `github_pending`; use [completed-evidence preparation](landing.md#review-prepare-merge). Confirmed-cancelled auto squash may use [prior-CI admin route](#explicit-prior-ci-admin-landing):

```bash
scripts/pr merge-recover <PR> <OUTCOME_OID> --confirmed-operator-recovery \
  --replacement-head <HEAD_SHA> --admin-evidence <path> --confirmed-operator-admin
```

- If an older retained workflow cannot cancel an accepted auto request, use current official main with `merge-recover <PR> <OUTCOME_OID> --confirmed-operator-recovery --cancel-auto --current-workflow`. This retirement-only migration retains the original binding and records old/new workflow provenance with the cancellation. Do not combine it with replacement, observed/merged head, body, refusal, auto-merge, or admin flags. Preserve an uncertain cancellation and reconcile its latest OID through this same explicit route; replacement remains a separate reviewed/prepared operation after confirmed retirement.
- An older retained workflow may use the canonical correction by appending `--current-workflow` to this confirmed-cancelled auto recovery with the exact `--replacement-head`. The wrapper qualifies freshly fetched official main under the operation lock, retains the original binding/history, and records old/new source provenance. Every normal admission gate still applies. Other commands/recovery kinds cannot opt in; ordinary reconciliation/completion keep the original binding.
- Fresh review + exact-head `github_pending`, live admin/review/security/CI evidence for selected head. Explicit `--replacement-head` may equal retained head; no synthetic commit needed, but selection mandatory. Old-head evidence cannot qualify another head/current attempt.
- Successor CAS keeps intent, confirmed cancellation, capture history; never relabel rejected/unsubmitted. Unconfirmed cancellation, renewed auto/queue request, missing explicit head, changed artifacts block. Queue cancellation unsupported.
- Failed operation lock: verify no owned child tools remain; exact emitted token/command only. Never hand-remove lock or competing retries. After throttling, inspect quota before native prepare/merge retry.
- Fork prior-CI admin refused locally before dispatch: use the exact native refusal receipt, not its original intent. The same-head command below requalifies the original fork and branch with fresh authority. No receipt, a missing capture, or an unaccepted intent alone cannot establish non-dispatch. See [native merge recovery](../../../../contributing/reference/scripts/merge-recovery.md).
- Prior-CI admin REST squash for which the request was sent, same prepared head: recover only complete known response `Base branch was modified. Review and try the merge again.` + HTTP 405 + matching `gh` diagnostic. Inspect request/outcome; current admin evidence + existing confirmations:

```bash
scripts/pr merge-recover <PR> <OUTCOME_OID> --confirmed-operator-recovery \
  --admin-evidence <path> --confirmed-operator-admin
```

- A qualified 405 records `recovery.providerRejection`; successor CAS retains qualified captures/prior intent; repeats current review/security/admin/evidence/head checks. Exact-head `github_pending` stays pending.
- Admission-mutated/extra captures, symlinks, other 405, timeouts, 5xx, mixed/truncated output block. Accepted/queue/Crabbox/replacement-head recovery excluded. Further explicit recovery needs new OID + independently qualified response; no automatic retry. PR merged meanwhile → reconcile, no new merge.
- Unaccepted uncertain prior-CI REST admin request: different current head fences exact `sha`. Fresh review + exact-head `github_pending` → ordinary current-head request:

```bash
scripts/pr merge-recover <PR> <OUTCOME_OID> --confirmed-operator-recovery \
  --replacement-head <HEAD_SHA> --auto-merge
```

- No `--admin-evidence`. Replacement must differ; PR OPEN; `MERGEABLE/BLOCKED` or `MERGEABLE/BEHIND` selects auto. `MERGEABLE/CLEAN` selects immediate only with passing current required checks and strict CLEAN final revalidation. Normal review/security/owner gates apply.
- CAS route `auto` or `immediate` + `recovery.staleHeadRetirement`; preserve ancestry + exact regular capture bytes, no interpretation; empty valid. Missing/symlink/extra/mutated captures, same-head/stale evidence, lifecycle/head drift, queue state, failed gates block.
- Two identical pre-dispatch failures without new evidence → stop same route. Inspect; choose already-authorized supported route with exact reviewed head, or report missing capability. Transport change never waives admission or permits accepted/uncertain replay.
- Failed/timed-out merge response may mean merged. Reconcile remote state + ancestry before retry. Verify commit on current main; draft/pending/local summary ≠ landed.
- Closeout only from persistent checkout after owning session exits/releases cwd. Child cwd change never moves parent agent/shell. Never remove any live-cwd worktree/subdirectory. Native cleanup refuses observed holders; never bypass with raw `git worktree remove`, `rm`, custom script. Own session holds cwd → report retained path, defer closeout.
- Outcome + verification complete → remove task-owned test logs, receipts, proof archives, scratch, `.crabbox` outputs, task archives under `.local`/temp. Published PR proof needs no local duplicate.
- For remaining owned worktrees and root artifacts use [finalized-task mode](#close-an-explicitly-selected-finalized-task). Inventory purposes, consumers and holders first. Names alone do not prove ownership. Existing authority covers exact selections. No archive, export or handoff receipt required.
- Preserve unrelated/unknown files, deliverables, explicit retention, unfinished source/necessary recovery state, active owners, credentials, agent state, shared dependencies. Never force removal, clear locks, sign off for another owner. Report `removed` only after path + registration absent; else path + exact blocker.
- Reconciled merge with completion pending: follow [delayed completion](https://github.com/openclaw/openclaw/blob/main/contributing/reference/scripts/merge-recovery.md#delayed-completion). Use the persistent checkout as cwd and an absolute, qualified wrapper for the retained workflow. The persistent checkout's own wrapper may be stale. This explicit closeout schedules no background retry. Resolve advanced/inaccessible remote branches separately without deleting them by name. An unresolved completion-comment attempt stays inspection-only until its marker is reconciled.

- Revalidates historical merge; native worktree, PR-owned local branches, remote head branch must be absent. Never merges/deletes resources. From `merged`, may post first completion comment; uncertain comment attempt → marker lookup only, never another POST. Missing/ambiguous marker stays pending; reread OID after every transition.
- First admin comment requires retained prior-CI evidence. Before cleanup requirement: verify landed historical parent against retained admission main. Comment labels audit reconstructed after merge, not original at-landing audit; preserve historical CI qualification, never claim current-head success. Other admin receipts need owner review of original audit/completion record.

### Close an explicitly selected finalized task

Run from the persistent checkout after owners have released the selected paths:

```bash
scripts/pr gc --pr <PR> --finalized-task <codex-thread-id> --expected-head <full-head-sha> \
  --worktree .worktrees/<task-name> \
  --artifact .worktrees/<task-name>/.artifacts \
  --artifact .worktrees/<task-name>/.crabbox \
  --artifact .worktrees/<task-name>/node_modules \
  --artifact .artifacts/<task-proof-directory> --dry-run
# Inspect the selections, then repeat without --dry-run.
```

Paths are absolute or relative to the physical canonical repository root.
`--worktree` selects one immediate child of `.worktrees`, with its exact expected
HEAD. Repeat `--artifact` for each independently owned directory or symlink below
that worktree or the canonical `.artifacts` directory. The `.artifacts` parent,
credential directories, tracked source, symlink ancestors, and overlapping
selections are refused. Artifact-only closeout can omit `--worktree`. Selected
symlinks are unlinked without following their targets.

The command verifies repository identity, merged PR and expected PR HEAD, Git
registration/backlinks, tracked changes, ignored and untracked contents, known
session references, process holders, and native operation state. Explicitly
selected directories authorize recursive deletion. Every unselected ignored or
untracked entry prevents worktree removal, including `.env` files and dependency
links. Shared dependency consumers and native Codex-managed worktrees are
preserved; use the managing owner's closeout for managed resources.

The existing Codex control socket supplies metadata-only session evidence. No
server is started and no turns are read. Loaded idle sessions count as live
owners; unloaded historical metadata does not. The finalizing task must release
its cwd and attachments too. Add `--known-thread <id>` for additional known
sessions; select `--codex-socket <path>` for an independent daemon. Unavailable
known owners or incomplete metadata/pagination block removal. This is scoped
evidence from the responding daemon, not a host-wide census.

Dry-run performs no deletion or operation-lock mutation and describes the selected
deletions. Execution rechecks relevant conditions and reports each removed or
already absent artifact before native worktree removal. Partial failures preserve
remaining resources and can be retried with the same selection. Branches and
remote resources are untouched. External merges without native merge operations
need no receipt. Existing native intent, completion, capture, and transition
recovery belong to their existing owners; finalization never resolves uncertainty
or manufactures an outcome.
