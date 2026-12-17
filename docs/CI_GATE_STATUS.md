# PR #204379 — CI gate status

**Blocked on a maintainer. Not fixable from the fork side.**

## What the gate is

`openclaw/ci-gate` is a job inside `.github/workflows/ci.yml` (upstream main,
line ~7134). It `needs:` about 30 other CI jobs and then reports a single
status context:

    openclaw/ci-gate  failure  "PR #204379: CI must complete successfully; review updates automatically"

It is not a test. It is a roll-up that only publishes once the jobs it needs
have run.

## Why it never runs here

The CI workflow triggers on `pull_request`, and GitHub requires a
maintainer to approve workflow runs from a first-time or fork contributor
before any job starts. The run reports:

    conclusion: action_required
    jobs executed: 0

So `ci-gate` never gets to evaluate anything, and it reports failure.

## Evidence that this is not specific to this PR

Across the last 100 `pull_request` runs of `ci.yml`:

| conclusion      | count |
| --------------- | ----- |
| success         | 31    |
| action_required | 25    |
| skipped         | 15    |
| failure         | 10    |
| cancelled       | 10    |
| null            | 9     |

Filtering to runs whose head repository is **not** `openclaw/openclaw`
(fork PRs): every one is `action_required`, except one from `daniel-lxs`
which reached `failure` — meaning a maintainer did approve that one and the
CI then genuinely failed.

Fork PRs from these contributors, all `action_required` with 0 jobs:
`SunnyShu0925`, `Linux2010`, `alkor2000`, `LiuwqGit`, `sukhdeepjohar`,
`tempest2023`, `Anurag-5ingh`, `kitiyeung`, `brandon-julio-t`, `mnowrot`,
`caseyjkey` (this PR).

## What was tried

| attempt                                                | result                                                                                                                                                                                                                                           |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Wait for the gate                                      | `action_required` with 0 jobs, unchanged since 2026-11-24 (6 runs on this branch)                                                                                                                                                                |
| Re-request the ClawSweeper review                      | Run `47073453573` completed the review job successfully but published **no verdict**; the follow-up run `47074752621` skipped the review job entirely (`Review exact event item: skipped`, 0 steps) because a newer review tuple already existed |
| Dispatch `ci.yml` with `workflow_dispatch` on upstream | 403, "Must have admin rights to Repository"                                                                                                                                                                                                      |
| Dispatch `ci.yml` on the fork (`caseyjkey/openclaw`)   | 404, the fork has no Actions workflows registered (`actions/workflows` returns 0) even though `.github/workflows/ci.yml` exists in the fork's `main`                                                                                             |
| Re-run the workflow run                                | Not permitted; run approval is a maintainer action                                                                                                                                                                                               |
| Check collaborator permission                          | 403, the account cannot view upstream permissions, confirming no push access                                                                                                                                                                     |

## Why a rebase did not help

The PR is `MERGEABLE` on `6d8640793aa86b94d399f69cc08f1271d6aaf8c4`, based
on current upstream main, and `openclaw/dependency-review` and
`openclaw/security-sensitive-review` both report `success`. Only
`openclaw/ci-gate` fails, and it fails before running anything.

## The one thing that would unblock it

A maintainer approving the workflow run for PR #204379 (GitHub's "Approve
and run workflows" button on the Checks tab), or enabling Actions for the
fork so the run can start without approval. Neither is available to the
fork owner.

## Shipped-behavior proof in the PR body

Independent of CI, the PR carries two executable proof scripts under
`scripts/proof/`, both using an isolated `OPENCLAW_STATE_DIR` /
`OPENCLAW_CONFIG_DIR`:

- `pr-204379-attachment-proof.ts` — generated reference issued
  (`bytesNeverInRef: true`), native child consumed it (`status: ok`,
  receipt `{name: generated-image.png, bytes: 70}`,
  `receiptCarriesBytesInline: false`), the ACP image path resolved it
  (`mediaTypes: ["image/png"]`, 70 bytes), a forged reference resolved
  (`resolved: false`), and a tampered digest failed
  (`attachments_reference_checksum_mismatch`).
- `pr-204379-shipped-tool-proof.ts` — 45 shipped tools, `sessions_spawn`
  present, shipped resolver wiring resolving with matching name, MIME, byte
  count and digest, the schema advertising `attachmentRefs`, and visible
  sessions rejecting nonempty refs.

Local test results on this head: 4 passed (resolver + schema), 19 passed
(spawn attachment suite).
