---
summary: "Behavioral integration proof, test value and cost, and regression authoring"
title: "Writing and adding tests"
read_when:
  - You are writing a new test
  - You are adding a regression for a provider bug
---

## Prove behavior at the owning boundary

For a fix, see [which regression to keep](../../../.agents/skills/openclaw-testing/SKILL.md#what-to-keep)
before adding a test.

Use fixed external inputs and independent expectations at the public interface.
Prefer a focused integration test. Test a unit alone for its own contract.
If many internal mocks seem necessary, try the next public interface before
adding scaffolding. Avoid test-only exports, flags, wrappers and injection hooks.
Refactor under passing tests. Preserve distinct behaviors and negative controls.
Use synthetic data and keep credentials out of captures.

For requests, paid calls, recovery, defaults and performance, see
[scenario contracts](boundary-scenarios.md#scenario-contracts).

## Cost budget

Use the [runtime budget](../../../.agents/skills/openclaw-testing/SKILL.md#cost-budget).
Prefer a shared fixture over another boot. Fast mocks can still cost more to
maintain than a real in-memory owner.

- Split over-budget jobs by owner or consider `RELEASE_ONLY_*` in
  `scripts/lib/ci-node-test-plan.mts`. Weigh PR risk against later detection.
  Preserve coverage, assigned configs, process and timer policies. Keep product
  E2E and live tests separate. See [routing](../../ci/scope-and-routing/node-test-lanes.md).
- Inject clocks. Don’t add real timers, sleeps or polling. Claim ports via `src/test-utils/port-claims.ts`.
  Isolate file state, import narrow APIs and reuse suite-level processes when available.
  Fix shared state rather than pinning workers or serializing suites.
  In async E2E, wait for the resulting state, not the action’s return.
- [Compiled subprocesses and timeout helpers](fixtures.md#compiled-subprocesses-and-timeout-helpers).

## Test Temp Directories

Use [temporary directory and executable fixture recipes](fixtures.md#test-temp-directories)
for shared cleanup, bare-directory exceptions, and close-on-exec copies.

## Agent reliability evals (skills)

For skill selection, compliance, and multi-turn workflow evals, use the
[fixture guide](fixtures.md#agent-reliability-evals-skills).

## Module mocks and export completeness

Follow the [mock recipe](fixtures.md#module-mocks-and-export-completeness)
for export preservation, state-isolating mocks, annotations, and the shrinking baseline.

## Raw SQLite state access

Before raw database reads or file snapshots, follow the
[async close contract](fixtures.md#raw-sqlite-state-access).

<a id="skills-watchers" />

## Skills discovery

Close the background worker and isolate passive refresh as described in
[discovery cleanup](fixtures.md#skills-discovery).

## Flake triage

Follow the [failure policy](../../../.agents/skills/openclaw-testing/SKILL.md#test-failure-policy).
Order-only failures suggest leaked state. Choose repeats for the failure mode,
not a pass quota. Check the original tradeoffs before restoring a removed path.

Control UI `unit` reports `[ui-test-leak]` after teardown without failing.
Check DOM children, styles, classes, pointer captures, global listeners and
fake timers. Node also checks timers. Use `mountSolid`, dispose other owners
and restore document state rather than ignoring leaks. Browser tests run separately.

## Adding regressions (guidance)

- Capacity: use bounded inventories and fixed timing with real planners. Keep
  ownership and budget checks. Leave real-checkout coverage in its integration test.
- Providers: prefer captured adapter requests, real Gateway session/history/tool
  paths or independent parsers. Keep live-only checks narrow and opt-in.
- Registry families: follow the [SecretRef contract](boundary-scenarios.md#secretref-registry-regression-contract).
