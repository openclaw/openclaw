---
name: test-audit
description: Review OpenClaw tests for gaps, duplication and implementation coupling before consolidating or removing coverage.
---

# Test Audit

- Review-only: report findings. With edit authority, remove low-value tests by owner, not by quota.
- Whole-subsystem campaign: read [CAMPAIGN.md](CAMPAIGN.md) first.

## Authoring gate

For new or replacement coverage, use [what to keep](../openclaw-testing/SKILL.md#what-to-keep). If a refactor breaks a test, check for changed behavior first. If the contract still holds, fix the test rather than preserving the old implementation.

## Junk patterns

Reject assertions that copy the subject, mocks or fixtures that supply the result, implementation coupling, duplicate proof and test-only seams. Check names and negative controls against the intended behavior. For audits use the [full checklist](references/audit.md#junk-patterns).

## Retention bar

- Keep independent API, SDK, protocol, config, migration, storage, security,
  platform, default, prompt-byte, generated-language, package, release,
  architecture, observable-ordering contracts. Static/slow ≠ disposable.
- Source inspection must survive identifier-only refactors and guard independent
  user-facing contract.
- Baseline failures may be bugs to repair, not tests to delete.

## Audit and validation

- Before audit edit: read [candidate evidence and workflow](references/audit.md#candidate-evidence);
  inspect full owners/callers/history; record remaining proof before deletion.
- Delete obsolete production seams with their tests.
- Follow [proof policy](../openclaw-testing/SKILL.md#proof-policy); preserve active
  Vitest checkouts; run owner/sibling proof and changed checks.
- For publication, follow the [local review route](../../../contributing/reference/pull-request-review-flow.md#local-review-before-a-pr).
- Report causes, retained contracts, proof/cost, production versus test LOC,
  follow-ups. Commit/push/land only with task authority.
