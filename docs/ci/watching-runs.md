---
summary: "Wait on a pull request head, recover a stuck run, and clear the evidence gate"
title: "Watch a CI run"
read_when:
  - You are debugging a failing GitHub Actions check
  - You need to diagnose failures or recover a pull request run
---

## Spotting a possible main break

The hourly **PR CI Sweeper → failure-clusters** summary links failing jobs on different
main-targeting PRs when the same assertion failed and their heads diverged from
a common commit on main, rather than from a shared unmerged patch.
It matches Vitest file, test name, and error message from check annotations, or a
failed store assertion from the Docker upgrade-survivor proof. A red shard, an
exit code, or repeated attempts on one PR do not count. Use the links to confirm
on main: independent branches can still change the same behavior. This report
never changes a PR gate or reruns CI.

To inspect a past window with read-only GitHub access, pass its UTC bounds:

```bash
python3 scripts/ci-failure-clusters.py 2026-12-01T00:00:00Z 2026-12-01T04:00:00Z
```

By default it scans up to 100 failed PR CI runs created in the last four hours.
The summary counts skipped runs and failures without a usable signature. Transient
GitHub server errors and rate limits are retried with backoff. If a run still
cannot be read, the summary links it as unreadable and reports matches from the
remaining readable runs. An incomplete scan is not an all-clear. If the run
listing itself is unavailable, the job writes a notice and fails.
The replay uses the latest retained attempt, not a reconstruction of overwritten
attempts. A quiet report does not prove main is green.

## Lint phase timings

Admitted native/Bun comparisons in CI include a stderr timing line keyed by the existing leaf ID:

```text
[oxlint:timing] id=core:0 native_ms=123 parity_ms=45
```

Both values are elapsed wall time in milliseconds, including subprocess startup
and output draining. Parity time also includes diagnostic comparison. The line
appears only when the native and Bun results match and the diagnostic evidence
is complete. A missing line is not a zero-duration measurement. Diagnostic
payloads, exit status and selected checks are unchanged; timings do not establish
CPU use or billing savings.

## Watching pull request CI

From a source checkout with an authenticated `gh` CLI, wait for one exact
pull-request head:

```bash
node scripts/watch-pr-ci.mjs <pr-number> <full-head-sha>
```

Maintainer GitHub helpers use the external `gh` on the caller's unchanged
`PATH`, so that route owns credentials, filtering, and any native delegation.
“Plain” means normalized terminal output: helpers do not discover native
installations, extract default-route tokens, or retry a refusal through another
binary. `OPENCLAW_GH_BIN` is an explicit operator-owned override for supporting
callers; choose it only when its authentication and protections are appropriate.
PATH-based read helpers, including this watcher, ignore that override.
Authoritative REST reads request revalidation with `Cache-Control: max-age=0`
and supply concrete repository paths. The watcher resolves its repository once,
then revalidates mutable PR state on each read. Writer identity uses authenticated
REST `GET /user --include`; included headers preserve the native writer route
instead of accepting a relay's caller profile.

Before entering a PR worktree, `scripts/pr` checks that writer with one request.
Rate-limit failures stop the operation before fetch or merge side effects and
report only safe metadata from that same response: HTTP status, quota resource,
remaining quota, limit, UTC reset time, and retry delay when available.
Respect `retry-after` before retrying manually; wait for the primary reset only
when that budget is exhausted. A future primary reset is not the unblock time for
a secondary throttle with quota remaining. Without a usable retry delay or an
exhausted budget's reset, wait at least 60 seconds. A zero remaining balance alone
does not attribute an HTTP 200 failure to rate limiting: malformed or missing
identity data and unrelated errors still fail, with exhaustion reported separately.
An unknown reset is reported as unknown; a separate pooled REST quota is not
evidence about the failed identity request. Refreshing credentials does not restore
quota. Only missing or rejected authentication suggests manually configuring or
refreshing the intended active credential; forbidden, server, transport, and
malformed responses remain blocking failures without login advice. The preflight
does not retry, switch accounts, or change GitHub CLI routing, and it does not
print raw response bodies, headers, or CLI errors.

The default `rollup` mode waits for the attached CI workflow to succeed and
for the remaining rollup checks to finish without failures. Same-name checks use
GitHub CLI-style deduplication within a workflow and event; this does not establish
GitHub server merge authorization. `Auto response` is excluded from the wait.
The default mode excludes runs associated only with another PR. Replacing an
entire older job graph requires both runs to identify the requested PR and head
uniquely, with matching workflow, event, and check-suite evidence. A shared head
SHA alone is insufficient because different PR bases can select different jobs.
Unique jobs, including cancelled jobs, remain visible without that proof.
The watcher ignores a cancelled check only when GitHub's per-PR required-check
marker explicitly says it is optional. Required or unknown cancellations and
all failure conclusions still block. REST lacks that marker and remains conservative.
The watcher has no PR-bound replacement evidence for `pull_request_target` graphs,
so their unique jobs remain visible too. Missing or ambiguous PR associations
prevent whole-graph replacement while the attached run is monitored; same-name,
same-event deduplication still applies on the shared head SHA.
Replacement proof resolves older run IDs referenced by the rollup, including runs
outside the initial attachment page. Metadata is reused across jobs and polls;
missing records are read under the watcher deadline, followed by a fresh PR and
rollup observation before deciding. Each poll reads at most 32 missing run records;
excess references stay pending and resume from the cache on the next poll. Known
missing or foreign associations remain blocking, as do independent failed checks.

`STATUS` lines report progress. In rollup mode, `rollup` is the effective check
verdict and `github_rollup` is GitHub's raw aggregate. Superseded checks can leave
`github_rollup=FAILURE` while `rollup=pending` or `rollup=green`. A green rollup
still waits for the attached CI run to succeed. Terminal `GREEN` exits 0,
`FAILING` exits 15, and `TIMEOUT` exits 16. Rollup timeouts include the last raw
aggregate and pending count; `ci-run` timeouts identify that completion mode
because it does not inspect the rollup. By default, a fresh pending check or queued/running workflow keeps the same watcher alive. Use `--timeout` for a fixed deadline or `--once` for one observation.

Ordinary active CI polls fetch the aggregate and global counts without loading
check nodes or older-run metadata. `github_pending` reports those raw pending
counts, including superseded checks and `Auto response`; unavailable counts show
`unknown` and never establish completion. Failure analysis and pending checks
after CI succeeds still collect complete details, reporting the effective
`pending` and `superseded` counts. Before returning `GREEN`, the watcher rechecks
the PR lifecycle and head; a summary success also requires the aggregate to remain
successful after observing the attached run.

After a poll needs detailed failure analysis, the next poll can request details
directly instead of first repeating the summary query. This remembers only the
query shape: every poll still collects fresh evidence, and reads made during
history or queued-job reconciliation still require a new observation. Incomplete
detailed responses remain blocking and are retried; missing contexts cannot be
treated as an empty successful set.

If the primary GraphQL budget is exhausted, the watcher switches to REST for the
rest of that invocation. It collects check runs, latest status contexts, and
workflow identities with complete, bounded pagination, then revalidates the PR.
REST uses more requests and response data; the normal path retains the compact
GraphQL query. In REST mode the raw aggregate and counts are derived from the
collected checks. Missing or ambiguous workflow identity never permits dropping
a check, and GitHub's check-suite limit cannot silently turn a partial list green.
When those collected rows show a failure, REST adds workflow identity to that
same observation instead of downloading the check and status pages again.
Secondary throttling, authentication failures, malformed responses, and transport
errors do not trigger this fallback or change the CLI's authentication route.

Native immediate squash landing can also use REST after primary GraphQL
exhaustion. This requires explicit evidence that classic branch protection is
absent, effective rules do not require a merge queue, required checks match their
configured publishers, the authenticated writer has repository admin access to
read that policy, and the exact PR head is eligible to merge. Queue, auto,
admin-bypass, or unverifiable policy states remain blocking. The selected transport is
recorded before dispatch; an uncertain merge request is reconciled through the
existing retained outcome instead of retried through another API.
Because REST has no GitHub squash-message preview, its default message uses the
current PR description and verified source credit. An explicit `--body-file`
continues to supply the reviewed message, with required human credit preserved.
Publishing an unsigned prepared commit through GitHub's `createCommitOnBranch`
still requires GraphQL; the existing Git transport for verified signed commits
is unchanged. A failed or uncertain publication never triggers another mutation
through the fallback.

An HTTP 407 proxy-authentication refusal exits immediately with
`PROXY-AUTH-FAILED` and exit code 2. Retrying the same command cannot renew its
proxy access. Start a new watcher from an active authenticated run, or repair the
configured proxy authentication before retrying. Other transient transport failures
retain the bounded retry behavior.

GitHub can retain queued rerun placeholders while omitting the successful
same-name job from the rollup. The watcher reconciles a placeholder only after
verifying the successful exact-head attempt, its complete same-name job group,
and direct job evidence that every queued alias has no runner or executed
steps. Each poll permits at most 32 direct alias lookups, and evidence requests
share the remaining watcher timeout. Groups exceeding that lookup budget remain
pending with a warning. Before applying that proof, the watcher refreshes the
PR head, state, and check rollup, then rechecks the attached run. Proof applies
only to checks that still have the verified name and queued state. Active
retries, unrelated checks, and ambiguous or incomplete evidence still block
completion. This is an observation of CI state, not atomic merge authorization.

Both watcher modes attach only to `pull_request` CI runs. `--completion ci-run`
waits only for that attached workflow. Callers must separately verify required
checks; CI success does not override another required check.

The native `scripts/pr` merge flow reloads the saved prepare gate mode. Hosted
mode (`OPENCLAW_TESTBOX=1` during prepare) revalidates the prepared head through
the same hosted verifier used by prepare, including its 24-hour freshness,
workflow identity, attempt binding, and existing patch-identical reuse rules.
Accepted hosted proof proceeds directly
to required-check verification without waiting on older PR CI. Local and Crabbox
gate modes retain the `--completion ci-run` wait.

Missing prepare artifacts or rejected hosted evidence stop merge verification;
a saved mode or JSON report is not proof. Inspect `.local/gates-hosted-checks.log`,
resolve the reported failure, and rerun prepare when its artifacts need refreshing.
Malformed required-check evidence and cancelled required checks also stop
verification. Server-enforced publisher binding and the final pinned-head merge
request remain intact. Hosted mode adds no bypass.

For a squash message whose GitHub preview contains obsolete prose, use an
explicit reviewed body with `scripts/pr merge-run <PR> --body-file <path>`.
The path is relative to the caller, and the native merge owner snapshots its
regular UTF-8 file before verification. Empty files are valid. It preserves
operator-provided text and trailers, appending any missing co-authors from the
current GitHub preview and reviewed source commits. This option requires squash
and a non-queue PR; all review, CI, exact-head, and admission checks still apply.
Without the option, the wrapper composes the message from the GitHub preview:
it keeps credit backed by a non-merge PR commit author or a reviewed source
trailer, appends human `Co-authored-by` trailers from the PR's commits that the
preview omitted, and drops machine credit (Claude, Codex, Cursor, Copilot, Amp,
Trae, and GitHub App `[bot]` accounts) wherever GitHub replayed it, including
inside per-commit bullets. A reviewed body that still contains machine credit
is rejected, and a merge-queue PR whose preview needs such edits stops before
admission.

`merge-recover` accepts the same option after its required outcome ID and
`--confirmed-operator-recovery`. Repeating `merge-run` with a retained outcome
only reconciles that outcome, even if the original body file was removed; it
never dispatches another request or changes an accepted message.

### Fix failed tests locally

PR CI runs the broad suites to completion and publishes a failure table comparing
failed jobs with scheduled `main` CI. After a run fails:

1. Run `pnpm test:ci-failed <pr>` to read the failed jobs, their
   pre-existing/new/unknown classification, failed test files, and one local
   rerun command.
2. Fix new failures and investigate unknown ones. Use
   `pnpm test:ci-failed <pr> --run` until the selected tests pass locally.
3. Push the repair once. Let the new head's PR CI provide broad proof.

Each invocation revalidates run and job metadata. It also accepts colored job
logs for parsing when the installed GitHub CLI supports that option.

Do not run the full local suite or use `gh run rerun` to chase green. Pre-existing
failures follow the
[failure-table landing rule](https://github.com/openclaw/openclaw/blob/main/.agents/skills/openclaw-pr-maintainer/references/landing.md#red-main-and-inherited-failures):
matching signatures provide attribution; a job-name-only match still requires
comparing the failed tests with the main run. The table does not waive a gate.
See [failed CI test selection](https://github.com/openclaw/openclaw/blob/main/contributing/reference/scripts/pr-tooling.md#rerun-failed-ci-tests)
for run targets, non-Vitest jobs, and options.

### Recover an existing PR run first

For an existing terminal PR run with a diagnosed infrastructure failure or
cancellation that requires infrastructure recovery, prefer one failed-job retry
over a new full-CI dispatch. This is infrastructure recovery after identifying
the cause, not a retry of failed tests to obtain green:

```bash
gh run rerun <original-run-id> --failed --repo openclaw/openclaw
```

Before cancelling a run stuck solely on unassigned jobs, verify that it is the
exact run you own for the unchanged PR head, no jobs are actively executing, and
the remaining jobs have no assigned runner or executed steps. Do not cancel
active work merely because it is slow. Wait for the run to become terminal
before retrying it.

Read back the new attempt and selected jobs: confirm the head is unchanged and
the intended failed or cancelled jobs were selected. Do not infer selection from
the command's success alone. Previously successful jobs can appear in the new
attempt with new job IDs and their original runner details; that does not mean
they executed again. Wait for the selected jobs and aggregate gate, then recheck
`gh pr checks <pr-number> --required --json name,bucket,state,link`.

Fork PR retries use GitHub-hosted runners for every CI job, including
`preflight`. Fork runs cannot read the base repository's runner-backend variable,
so this recovery path does not depend on that override. First-attempt routing
and the selected test and check coverage stay unchanged.

For genuinely missing or unrecoverable attached CI, follow the verifier's
`scripts/pr ci-dispatch <pr-number>` recovery guidance when available. Its
separate manual run can supply hosted preparation proof, but a successful check
in that suite does not replace the required PR check GitHub selects. If the
original required check remains failed or cancelled, recover that run; do not
bypass it or dispatch another full suite hoping to replace its status.

This dispatcher requires an open PR from `openclaw/openclaw` targeting `main` and
an actor with write, maintain, or admin permission. Fork PRs are not eligible.
Push first: the PR head, selected branch revision, and workflow revision must
match. Request specific coverage through the same locked dispatcher:

```bash
scripts/pr ci-dispatch <pr-number> --ci-shape main --test-runtime-policy dual-all
```

`--ci-shape default|main` selects PR-shaped or main-push planning using the PR's
change range. Main-shaped planning is not a superset: it can omit jobs selected
by the default shape, such as `check-docs`. Inspect the emitted plan for every job
required by the proof.
`--test-runtime-policy node|bun-all|dual-all` selects the workflow's test runtime
policy; `dual-all` runs eligible test lanes under both Node and Bun. With no
options, dispatch keeps PR-shaped coverage and leaves the runtime policy to the
workflow default. These options cannot combine with `--backend crabbox`.
Dispatch once, then inspect the returned run's exact checkout and job selection;
acceptance alone is not proof and does not replace required PR checks.

## PR context and evidence

External contributor PRs run a PR context and evidence gate from
`.github/workflows/real-behavior-proof.yml`. The workflow checks out the
trusted workflow revision (`github.workflow_sha`) and evaluates the PR body
only; it does not execute code from the contributor branch.

The gate applies to PR authors who are not repository owners, members,
collaborators, or bots. It passes when the PR body contains authored
`What Problem This Solves` and `Evidence` sections. Evidence can be a focused
test, CI result, screenshot, recording, terminal output, live observation,
redacted log, or artifact link. The body provides intent and useful validation;
reviewers inspect the code, tests, and CI to assess correctness.

When the check fails, update the PR body instead of pushing another code commit.

## Adaptive test observations

See [adaptive CI experiments](/ci/adaptive-testing) to export test observations
from resource-reporter logs without changing which tests CI runs.

## Related

- [Install overview](/install)
- [Release channels](/install/development-channels)
