---
name: test-audit
description: Review OpenClaw tests for gaps, duplication and implementation coupling before consolidating or removing coverage.
---

# Test Audit

Report findings unless authorized to edit. For [subsystem campaigns](CAMPAIGN.md), start with the campaign procedure.

## Authoring gate

For replacements, use [regression selection](../openclaw-testing/SKILL.md#what-to-keep). Check behavior before repairing a refactor failure. Preserve the contract, not the old implementation.

## Junk patterns

Check names and negative controls. Reject circular expectations, mocks that supply the answer, implementation coupling, duplicate proof and test-only seams. See [audit examples](references/audit.md#junk-patterns).

## Retention bar

- Keep independent API, SDK, protocol, config, migration, storage, security, platform, default, prompt-byte, generated-language, package, release, architecture and ordering contracts. Slow or static alone doesn’t justify removal.
- Source inspection must survive identifier-only refactors and guard independent
  user-facing contract.
- Baseline failures may be bugs to repair, not tests to delete.

## Audit and validation

Before editing, check owners, callers and history. Follow [candidate evidence and validation](references/audit.md#candidate-evidence). Remove obsolete seams with their tests. Use the [local review route](../../../contributing/reference/pull-request-review-flow.md#local-review-before-a-pr) before publication.
