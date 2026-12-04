---
doc-schema-version: 1
summary: "Which Full Release Validation evidence to retain, blocking lane outcomes, and the backing workflow files"
title: "Evidence to keep"
read_when:
  - Recording release evidence after a validation pass
---

## Evidence to keep

Keep the `Full Release Validation` summary as the release-level index. It links
child run ids and includes slowest-job tables. Classify failures as product,
harness/tooling/provenance, infrastructure/credential, or wrapper. Only a
confirmed product failure changes the Code SHA. Use one diagnosis, one fix when
needed, and one narrow retry, then reassess; do not automatically rerun `all`.
Narrow evidence is not publish authorization by itself.

Decide blocker or flake for every failed test. Every selected failure blocks
publication.

Linux, Windows, and macOS Gateway cross-OS install and upgrade lanes are
required for beta, stable, and full validation. The manifest records their
actual conclusions, and failures block the release decision. Keep diagnostic
artifacts; never report a failed, omitted, or deferred lane as passed.

For a regular release, record Code SHA and Release SHA even when they are the
same commit. In that case, retain the successful full validation parent and
its exact prepared publication artifacts for both roles. For a later
changelog-only Release SHA using evidence reuse, also record the reuse policy,
complete changed-path set, green Code SHA parent run, and Release SHA parent
run. For extended-stable, record the release branch, exact release SHA,
accepted producer identity, parent run id and attempt, workflow ref, every child run, and any
frozen-target compatibility repair or intentional omission.

Useful artifacts:

- The attempt-one `full-release-execution-plan-<parent-run-id>` and current
  `full-release-validation-<parent-run-id>-<attempt>` manifest retain source
  facts and registry admission, including observations, exact selection,
  immutable upload identity, and admission-time freshness. Reuse retains distinct
  original and current records without restamping either. Authentication requires
  the original successful admission and guarded upload, not an overall successful
  sealer job: an interrupted sealer can still write and upload a complete plan.
  Later attempts never replace that original artifact.
- `release-package-under-test` from `OpenClaw Release Checks`
- Docker release-path artifacts under `.artifacts/docker-tests/`
- Package Acceptance `package-under-test` and Docker acceptance artifacts
- Cross-OS release-check artifacts for each OS and suite
- QA parity, runtime parity, and selected Matrix, Buzz, Telegram, Discord,
  WhatsApp, or Slack artifacts

Readers authenticate retained evidence; they do not refresh registry observations
or expire it by the current clock. Registry admission is not publication authority
or a promise that registry state is unchanged. Final writers keep their own trust,
approval, content, and readback checks. Known enclosing evidence is budgeted before
fanout, but later job/attempt growth can still exceed the unchanged final artifact
limit and fail sealing; evidence is not truncated to fit.

## Release tooling waivers

Candidate source (C), qualification tooling (Q), and trusted admission tooling (P) are independent. Keep C frozen. P admits the exact C/Q pair, and the release workflow verifies that identity before using Q. A new Q does not change the published product source.

The evaluator authenticates retained child receipts against their original producer, then evaluates the unchanged workload against the current admitted Q waiver ledger. Job grants do not turn failed receipts green or authorize substituting a different target. If a grant covers a child but its exact evidence cannot be reused, qualification fails rather than rerunning that child.

Use the dispatch preview to check the C/Q/P request without dispatching. The preview does not authenticate a hosted admission receipt or establish that child discovery or publication artifact production will succeed.

## Preserve qualification identity during recovery

Preserve the originally admitted candidate (C) and qualification (Q) tuple,
including when C and Q differ. The original publication selection, complete
coverage, and frozen upgrade baselines remain authoritative. Recovery must not
select new tests or resolve replacement baselines from the current registry.
A qualification harness change requires a new admission and request; it must not
rewrite the original evidence.

A new parent may authenticate a sealed child from another qualification SHA and
reevaluate its raw results under current policy. Retain the original producer SHA,
run and attempt, effective inputs, and artifact digests; a prior accepted verdict
is not a substitute for the current verdict.

## ClawHub recovery custody

Recovery records a validated successor attempt in its existing result artifact
before waiting for publication. A timeout or failed observation preserves
incomplete evidence; it does not mean the accepted attempt disappeared or permit
replacement publication. The original sealed manifest remains unchanged. This
branch does not provide parent-requested recovery or a parent successor roster;
use the recovery CLI result artifact for accepted-attempt custody.

## Workflow files

- `.github/workflows/full-release-validation.yml`
- `.github/workflows/full-release-candidate.yml`
- `.github/workflows/openclaw-release-checks.yml`
- `.github/workflows/openclaw-live-and-e2e-checks-reusable.yml`
- `.github/workflows/plugin-prerelease.yml`
- `.github/workflows/install-smoke.yml`
- `.github/workflows/install-smoke-reusable.yml`
- `.github/workflows/openclaw-cross-os-release-checks-reusable.yml`
- `.github/workflows/package-acceptance.yml`
- `.github/workflows/openclaw-performance.yml`
- `.github/workflows/npm-telegram-beta-e2e.yml`
