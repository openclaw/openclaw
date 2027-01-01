# Publication and native landing

- Scoped publication/landing authority only. Root approval, source-trust, contributor-credit, exact-head gates remain. Ordinary ship ≠ release publication.

## Checkout and source

- **Reuse the existing base and assigned task worktree; do not clone again for main, review, or landing history.** Before the first review setup, run `scripts/pr workspace <pr>`. Check its physical `canonicalRoot`, `worktree`, and `artifactDirectory` against the actual file-tool read/write scope, not just shell permissions or the current task cwd. Review setup provisions a PR worktree sharing the base's objects. Linked task worktrees still use the canonical repository’s `.worktrees`; `OPENCLAW_PR_TOOLING_ROOT` selects dependencies only. The preflight reports paths without GitHub calls, PR locks, workflow admission, dependency installation, or checkout creation; it does not grant access.
- For missing history, deepen the existing clone rather than making a fresh full clone. Keep `blob:none`; use the [history recovery recipe](../../../../contributing/reference/scripts/pr-tooling.md#reuse-the-base-and-fetch-only-needed-history). Managed shallow bases use their Doctor/lifecycle owner; task-owned ordinary clones can deepen just the needed refs. Diagnose a failed unshallow in place; do not clone again or remove the filter.
- If canonical paths are outside scope, use an already operator-provisioned `.worktrees` symlink whose physical target is allowed. If none exists, a separate `--filter=blob:none` checkout with full commit history is the fallback **before init**, as described in [workspace preflight](../../../../contributing/reference/scripts/pr-tooling.md#qualify-the-workspace-before-review). Do not replace or relocate shared `.worktrees`. Never clone away an active/uncertain operation or retry an uncertain merge in a new lock namespace.
- Dependency drift: retain the workflow binding. Use the current wrapper for [dependency materialization](../../../../contributing/reference/scripts/pr-tooling.md) and [projection recovery](landing-recovery.md#recovery-and-closeout).
- Trusted canonical/origin-main wrapper only. Untrusted PR supplies no local wrapper and never runs locally; isolation: `$openclaw-testing` + `$crabbox`. Never weaken guards for missing commands/deps. Requires git, gh, jq, rg, pnpm, node.
- Unset ambient `GITHUB_TOKEN`, `GH_TOKEN`, `HOMEBREW_GITHUB_API_TOKEN` if wrong writer possible. Verify effective PATH `gh` or `OPENCLAW_GH_BIN`, not cached `ghx` reads. Qualify protected route's exact merge arguments via [GitHub transport](../../../../contributing/reference/scripts/github-transport.md#octopool-string-rewrite-protection). Unsupported writer → route-owner blocker; no raw binary, changed semantics, uncertain replay.

## Open or update the PR

- Current template + real body file; preserve human credit, maintainer-editable branches when safe. Fork edits: heed Actions/secrets warning.
- Follow the [proof policy](../../openclaw-testing/SKILL.md#proof-policy), including its draft/CI route when build capacity is unavailable. Create draft first; on trusted checkouts run `pnpm check:changed` (covering `check:test-mock-exports`, test-inclusive scoped `tsgo`, lint, and formatting) alongside required build and focused proof before marking ready so ClawSweeper rounds are not spent on cheap local guard or test-typecheck failures. After those checks pass, wait for non-null `mergeable`, mark ready, and verify CI attached to pushed head. Requested landing of own draft includes marking ready once those requirements pass.
- Merge-ref startup failure cannot rerun; hourly PR CI sweeper re-fires, or authorized close/reopen after verifying missing attachment.
- No rebase just for advancing main. Refresh for conflict, failing guard, explicit request, material stale-base risk only.
- Conflict repair: record last passing run/tested head, resolved delta, affected contracts in existing preparation evidence. Reuse unchanged-input proof; run affected checks, not every completed suite. Older run ≠ current-head CI or gate waiver. Admission succeeds → merge before optional polish/cleanup.
- UI/native translation memory + locale metadata: post-merge locale workflow owners. Check hosted review bundle size; remove accidental generated output via owner, never truncate input or silently exclude authored changes.

## Evidence media

- Authorized upload: read [media upload reference](media.md) for feature detection, commands, formats, fallback.

## Red main and inherited failures

- Red `main` = emergency within main-repair scope, not a prerequisite to an unrelated authorized landing. For that repair: fresh worktree; exact failing check + focused tests locally (Testbox only for uncovered environment need, immediate grant). Push proven fix directly to `main`, no PR/auto-merge wait; deterministic breaks and flakes alike. Ruleset refuses direct push → PR + report refusal. Rerun alone ≠ repair. Affected merge refs need fresh push after fix.
- Main pushes run only `security-fast`; full main CI hourly.
- Apply [focused proof and capacity rules](../../openclaw-testing/SKILL.md#proof-policy).
- Never dispatch/rerun/re-push/update branches merely for green. Fix PR-caused failures; route unrelated/pre-existing failures through the authorized exception below, without making their repair a landing dependency. Read failure classification before attribution.
- PR CI runs every planned job to completion. `pr-failure-report` + `openclaw/ci-gate` summary classify failed jobs against newest scheduled main run:
  - **pre-existing, matching failure signatures:** no further attribution. Native admin route may cite table run id + rows as evidence.
  - **pre-existing, job name only:** signatures not compared; inspect failing tests against main run before attribution.
  - **unknown** (scope differs/no comparable main job) or **new:** treat as PR-caused until shown otherwise.
- Name inherited failures in the PR. Apply the [authorized pre-existing-failure route](#authorized-pre-existing-failures) only when all remaining failures qualify. A promise to fix later never covers PR-caused lint, type or stale expectations.
- For PR-caused failures, follow [CI repair](../../openclaw-testing/SKILL.md#ci-failures) on a permitted host.

### Delegated CodeQL dismissal requests

- A CodeQL failure is a security gate, not an inherited-CI exception. Inspect the exact alert, query, data flow, trusted checkout identity, dependency lock, script policy, cache restore/save behavior, and workflow permissions before classifying it. Prefer a source fix when the flow is not proven safe.
- When a repository security administrator agrees that the alert is a false positive but the caller lacks direct dismissal authority, request delegated dismissal with GitHub's code-scanning API. `create_request` must be a JSON boolean, so use `-F`; keep the dismissal comment at **280 characters or fewer**:

```bash
comment='Trusted release tooling is pinned to github.workflow_sha, uses a frozen lockfile with scripts disabled, restores but never saves its dependency cache, and has contents:read only.'
(( ${#comment} <= 280 )) || { echo 'CodeQL dismissal comment exceeds 280 characters' >&2; exit 1; }
gh api --method PATCH \
  repos/openclaw/openclaw/code-scanning/alerts/<alert-number> \
  -f state=dismissed \
  -f dismissed_reason='false positive' \
  -f dismissed_comment="$comment" \
  -F create_request=true
```

- HTTP 400 commonly means `create_request=true` was omitted or encoded as a string; HTTP 422 commonly means the comment is too long or a field is invalid. HTTP 409 means GitHub reports that a request already exists: do not submit another. Read the alert again to distinguish open from dismissed; if the pending request is not visible to the caller, record that visibility limit and ask a repository security administrator to inspect it. If an urgent release-tooling repair is otherwise proven and an authorized administrator explicitly lands it while the request is pending, record the exact alert, reviewed head, classification, request state, and reason; never describe the alert as dismissed until GitHub reports it dismissed.

## Review, prepare, merge

Main-targeted PRs: ordinary native sequence below. For attributed failed CI with land scope, select the [exception route](#authorized-pre-existing-failures) before submission; do not submit an ordinary request just to provoke a rejection.

```bash
scripts/pr review-setup <pr>
# Complete .local/review.json for this exact head.
scripts/pr review-validate-artifacts <pr>
# With review complete and the published head settled, prepare with enforced GitHub gates.
env -u OPENCLAW_TESTBOX OPENCLAW_PR_GATES_REMOTE=github scripts/pr prepare-run <pr>
# For moving branches use --reviewed-head <reviewed-published-sha> instead of --auto-merge.
scripts/pr merge-run <pr> --auto-merge
```

- For source review, `review-setup` checks out the verified PR head and stamps the review artifacts in one command. Use `review-setup <pr> --existing-only` only for a [qualified existing review checkout](../../../../contributing/reference/scripts/pr-tooling.md#wrapper-execution-and-dependencies).
- If you need to run the baseline first, use the explicit sequence below. Check the reported worktree and confirm that `.local/review-mode.env` records this PR in `main` mode and `HEAD` matches `REVIEW_BASELINE_SHA` before running the baseline. Use `review-checkout-main` to return to the baseline from another mode.

```bash
scripts/pr review-init <pr>
# Run the baseline in the reported worktree.
scripts/pr review-checkout-pr <pr>
scripts/pr review-artifacts-init <pr>
```

- If ClawSweeper reports repeated blockers or a proposed fix would expand the PR, settle the scope before another patch. Batch the in-scope fixes and proof, then [check for an existing review of that revision](../../../../contributing/reference/pull-request-review-flow.md#clawsweeper) before requesting one.
- Resolve outstanding review blockers and finish planned edits before `prepare-run`. Compare the live PR head with the reviewed SHA immediately before starting. If the head changes during preparation, let the native operation settle and reconcile its outcome. Refresh the review and CI evidence for the replacement head before preparing again.
- `review.json` owns verdict; preserve PR identity/head stamp. Record the verified simplification result in `simplification` (`performed`, exact `head`, `summary`, `evidence`); READY refuses missing, incomplete, or stale results. Validation prints summary; no separate Markdown checklist/nit sweep. Unfinished templates keep valid enums; ready recommendation `READY FOR /prepare-pr`. After every push, rerun `review-setup` or repeat the explicit baseline sequence if needed to refresh the guard and artifacts. Validate from PR-head mode. Never invent success or erase failed review condition.
- Unresolved investigated local failure: follow [test-failure investigation](../../openclaw-testing/SKILL.md#test-failure-policy), retain `tests.result: "fail"` + `tests.investigatedLocalFailures`. Exact `head`; nonempty `failures`: original `failure`, actual `reproductionAttempts`, `evidence`, `remainingUncertainty`. Attempts/evidence = nonempty string arrays; failure/uncertainty = nonempty strings. Keep evidence in PR; passing replay ≠ fix. READY allowed; substantive findings, behavior, CI, security, enforced reviews remain required. Failed CI uses separate admin policy.
- One gate mode per invocation. Old `OPENCLAW_TESTBOX=1` cleared above for this process only. Unsupported/conflicting mode fails before PR reads, locks, evidence replacement; fix env, don't repeat review/discard proof.
- Unset `OPENCLAW_PR_GATES_REMOTE` = `github` default; explicit selector above optional. Old full local gates: `OPENCLAW_PR_GATES_REMOTE=local`. Unset remote selector + `OPENCLAW_TESTBOX=1` retains hosted mode.
- Run `scripts/pr` from a task-owned worktree. Older wrappers can lack the origin/main anchor or reject `github` (`supported: testbox`) after taking the PR lock. Clear the orphaned lock with `scripts/pr lock-recover`, then rerun the intended mode from a worktree.
- Preparation binds pending gates to head, no success stamps/separate scheduled Testbox proof. Merge submits one pinned squash/auto-merge; known failed required checks reject absent admin exception. GitHub waits for `openclaw/ci-gate` (CI + applicable security review) + required reviews. Clean mergeable PR, or UNSTABLE with only superseded same-lane runs non-passing (watcher GREEN), lands immediately.
- Stay active through publication/review/CI/accepted auto-merge until verified merge + closeout, user pause, or concrete user-input blocker. One watcher/owner; exact PR head/checks/mergeability every two to three minutes, narrow JSON. No tight loops/repeated unchanged updates. Remote change → `merge-run` reconciliation. Watcher timeout ends observation, not task; collect result, investigate, continue/supported successor under same authority. Honor user time limits/pauses/cancellations; no automatic retry instead.
- Follow [CI repair](../../openclaw-testing/SKILL.md#ci-failures). Identify infrastructure cause before recovery. Recover any accepted or uncertain merge request before submitting another.
- On moving branches (including same-repo), never arm auto-merge. Wait for passing checks and CLEAN, then use `--reviewed-head` with the proven SHA, not the latest tip. Repeat affected smoke tests after material pushes.
- GitHub's head precondition applies at submission only; collaborator push may retain auto-merge. Pushed head merged → `merge-recover ... --merged-head <SHA>` ([recovery](landing-recovery.md)); changed head ≠ originally approved head.

Completed hosted evidence specifically needed:

```bash
env -u OPENCLAW_PR_GATES_REMOTE OPENCLAW_TESTBOX=1 scripts/pr prepare-run <pr>
scripts/pr merge-run <pr>
```

- This completed-evidence route runs after green CI; it is not a prerequisite for the failed-CI exception below. Patch-identical recently green pre-rebase run may qualify if incorporated main context unchanged/disjoint. Overlapping/critical input changes → current-head CI. Later main drift remains merge-owned. Explicitly owner-approved reviewed fork without hosted Testbox: `OPENCLAW_PR_GATES_REMOTE=testbox`.

### Explicit prior-CI admin landing

- Select the evidence kind first. **Prior-success conflict repair** needs explicit operator authorization beyond ordinary land scope. **Attributed pre-existing failure** uses the scoped land instruction under [the policy below](#authorized-pre-existing-failures); it needs neither a prior green run nor renewed exception approval. The conflict-repair authorization rule does not override that route.
- Both kinds require current `github_pending` preparation + completed exact-head review. Read [admin evidence and recovery](landing-recovery.md#explicit-prior-ci-admin-landing): schema, writer capability, security, drift, supported recovery.

```bash
node scripts/pr-lib/merge-prior-ci.mjs delta <baseline-or-prior-green-head> <prepared-head>
scripts/pr merge-run <pr> --admin-evidence <evidence.json> --confirmed-operator-admin
```

#### Authorized pre-existing failures

- **Authority:** A scoped instruction to merge despite unrelated failures, or standing land scope with every failure attributed, suffices. `--confirmed-operator-admin` records consent, not writer permissions. No special wording or repeat approval.
- **Attribution:** Use the table rules above or concrete maintainer attribution identifying the failures and explaining why they are unrelated. Verify head, run, jobs, unchanged inputs, artifacts and passing scoped checks against the [native evidence schema](landing-recovery.md#authorized-pre-existing-failures). Investigate contradictions, new attempts and unidentified failures. Never report failed CI as green.
- **Admission:** Use `--admin-evidence` and `--confirmed-operator-admin` with `github_pending`. Keep `tests.result: "fail"` and `tests.preExistingCi` (`head`, numeric `runId`/`runAttempt`, nonempty `reason`). READY may proceed for that failed attempt only. Product findings, enforced reviews and security still block.
- **Writer:** Require verified admin or [delegated CI-only authority](landing-recovery.md#delegated-authority-and-policy-reads). Never substitute credentials, grants or caller policy snapshots. Do not request `/branches/main/protection` or elevate to discover legacy rules. Reconcile retained outcomes before another attempt.

#### Decision examples

- Matching main failure, unrelated help edit, land scope: use `pre-existing-failure` without repairing main first.
- Readiness question: explain the exception, do not merge.
- “Ignore CI” with unknown cause or changed failing path: investigate and repair PR defects.
- Missing review or failed security clearance: keep blocked.
- Protected writer refusal: report the capability gap, retain authority and outcome, use supported recovery only.

### Completed-evidence follow-through

- Diagnosis/completed-evidence path: `node scripts/watch-pr-ci.mjs <pr> <head-sha>`, narrow check/run JSON, failed logs once. Address substantive human/bot findings; resolve fixed conversations.
- ClawSweeper advisory: no comment, score, completion, freshness prerequisite. Check live rules/review state before claiming required human approval; bypass ≠ authorization to skip enforced review.
- Non-main target: no `prepare-run`/`merge-run` (base = main). Review artifacts + exact base/head CI, revalidate remote head, authorized `gh pr merge --match-head-commit <verified-sha>`.

## Recovery and closeout

- Accepted/uncertain intent, head replacement, lost response, locks, pending completion, cleanup: read [recovery and closeout](landing-recovery.md#recovery-and-closeout) before acting.
- Never blindly retry merge, erase receipt, clear locks, or remove live-cwd worktree. Verify the remote merge and that the merge commit is on the PR’s target branch. Preserve native cleanup refusals and unknown ownership; report retained path/blocker.

### Receipt for an auto-merged pushed head

- Read [receipt recovery](landing-recovery.md#receipt-for-an-auto-merged-pushed-head).

### Replacement after confirmed retirement

- Read [replacement recovery](landing-recovery.md#replacement-after-confirmed-retirement).
