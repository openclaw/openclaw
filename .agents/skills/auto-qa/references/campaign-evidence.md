# Campaign evidence and counting

Update the operator-requested report throughout the run. Never place credentials, raw authenticated requests, private transcripts, personal device information, or local secret-store contents in an artifact.

## Campaign header

Record the user-approved scope, current requested fix target, actual start time, requested soak duration, current immutable `origin/main` SHA, authorized landing policy, report location, and machine-load budget. Record the orchestrator responsible for serialized remote-ref updates. After each landing, record the post-merge fetched baseline only after proving that it contains the recorded merge commit. If the user changes the target, update the active goal and every current ledger denominator while preserving historical time-stamped progress; never treat the old target as campaign completion.

## Audit lane

For every active lane record:

```text
lane:
  subsystem:
  baseline_sha:
  worker:
  started_at:
  deadline:
  status: running | replacing | evidence-ready | rejected
  evidence:
```

For CLI workers record independently observed live child PID, durable supervisor or session, and observation time. Follow [worker supervision](subsystem-lanes.md#worker-supervision-and-resources); retain completed, failed, timed-out and stale workers separately. Track blocked worker, network, remote and device capacity. If restricted to one agent, inspect ten distinct surfaces and disclose actual concurrency and verification limits.

Freeze one baseline per wave:

1. Identify canonical `main`, not a detached desktop checkout. Check `git -C <verified-canonical-main-checkout> status -sb` and `git -C <verified-canonical-main-checkout> rev-parse HEAD`. When authorized, the orchestrator refreshes `origin/main` and verifies the checkout matches its full SHA.
2. Give read-only reviewers absolute checkout paths, separate from implementation worktrees. For canonical and worker checkouts, before inspection and immediately before accepting results, require the frozen SHA from `git -C <worker-checkout> rev-parse HEAD` and empty `git --no-optional-locks -C <worker-checkout> status --porcelain=v1 --untracked-files=all --ignore-submodules=none`. Otherwise discard the wave item. Immutable Git-object reads are also valid.
3. Pause worker fetches before native PR review, preparation, or landing. After landing, the orchestrator fetches again, proves the merge is an ancestor of `origin/main`, then broadcasts the new full SHA and resumes workers. Revalidate candidates without changing active sibling worktrees.

## Bug ledger

Use the [accepted merge entry](evidence-ledger.md) only after proving every field.

Require evidence that the repair eliminates the canonical cause, not only the observed symptom. Record which sibling paths were checked, which were fixed together, and which are unaffected; count a shared invariant once. Keep an independent `review-required` section for persistence, migrations, auth, security, SDK, protocol, high-impact architectural changes, uncertain ownership, and other user decisions. Give the exact reproduction, proposed PR, real completed validation, risk, and outstanding gates. Do not include them in the merged-fix count.

## Long-running evidence

Record the actual start, immutable gateway source, owned live PID and isolated endpoint, elapsed time, exact completed successes, failures, skips, sampled system load, and final end time. Keep an established long-running soak on its original source while current-main review workers advance. A live stress result is incomplete until the specified duration has actually elapsed; an unavailable capability is unavailable, never skipped-and-green.
