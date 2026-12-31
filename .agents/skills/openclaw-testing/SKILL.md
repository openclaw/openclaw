---
name: openclaw-testing
description: Choose what to verify, which OpenClaw tests to keep or add, and how to run checks or diagnose failures.
---

# OpenClaw Testing

## What to keep

Verify user-visible changes through the actual product. Repeat the affected flow and recovery with the same inputs. Report the result in the PR. A demonstration need not become a permanent test.

For a fix, cite an existing test that fails on the original defect, not setup, and passes after the repair. Otherwise commit the cheapest regression that does. Report unavailable baseline evidence.

Before you add or update a test, review the existing cases for that behavior as a group. Treat nearby code as an example, not a template. Include the cleanup in your patch, not a follow-up:

- When cases repeat the same steps with different inputs, share the steps and keep each distinct scenario visible. Remove obsolete setup. Leave unrelated tests alone.
- Ask what wrong implementation would still pass. Fix weak checks where they are. Keep expected values independent of mutable inputs. Make negative cases fail for the intended reason.
- Before replacing a fixture, check which failures the replacement would miss. For example, a fixed answer can hide a caller dropping an argument. Check the relevant inputs instead of copying the implementation.

Extend a case first. Add a layer only for a distinct failure existing coverage misses. A new function or type guarantee alone needs no runtime test. If a helper passes while its caller is broken, test the caller.

## Cost budget

Reuse available timings. Distinguish test duration, wall time and CI job time. Measure separately for new expensive setup, suspected slowdowns or performance claims.

Aim below five seconds per file. Seconds-long tests must catch a failure no cheaper layer can. Above 30 seconds, explain why. Keep long end-to-end compositions in release checks.

## Proof policy

- Follow scoped `AGENTS.md`. Run touched tests (`pnpm test <file> --maxWorkers=1`), targeted types, lint and formatting. Before pushing or marking a PR ready for ClawSweeper review on a trusted checkout, run `pnpm check:changed` (or at minimum `pnpm check:test-mock-exports --base origin/main` plus test-inclusive scoped `tsgo`, lint, and formatting) so static ratchets and test/fixture TypeScript errors fail fast locally instead of burning a review round. Note that `pnpm tsgo` (`tsgo:core`) and plain `pnpm check` omit `src/**/*.test.ts` and `extensions/**/*.test.ts` unless `--include-test-types` or `pnpm check:changed` is used. PR CI owns broad checks. Repeat or expand only for changed inputs, failures or named risks.
- Use a local host only for trusted work that fits its dependencies and capacity. Even a focused command can load a large compiler graph. For expensive checks, another platform or live tests, see [remote setup](../../../contributing/reference/test/remote-proof.md) and [Crabbox](https://github.com/openclaw/agent-skills/blob/main/skills/crabbox/SKILL.md).
- Request the smallest suitable remote host when ready. If queued, stop only your allocation. Use CI or a safe local scope. Don’t chain providers or overload a host. Report uncovered checks.
- With publication authority, mark ready after required builds and focused checks pass. If neither host can build, open a draft and name the gap. Require exact-head CI build success before ready or merge.
- Drafts skip automatic CI. For trusted canonical PRs to `main`, maintainers can use `scripts/pr ci-dispatch <PR>`. Verify the pushed SHA and successful `build-artifacts` coverage. Skips and workflow-ref SHAs don’t count. `build:ci-artifacts` omits full declarations. Link the run and keep unmet gates pending.

## Select the proof

- Runtime fix: reproduce at the real entry point and rerun affected siblings. For requests, paid work, recovery, defaults or performance use [scenario contracts](../../../contributing/help/testing/boundary-scenarios.md#scenario-contracts).
- Update, Doctor, config or state: verify an upgrade from latest stable. SDK or plugin contract: choose representative consumers.
- Trusted source: `pnpm changed:lanes --json` selects lanes; run `pnpm check:changed` before pushing or marking ready so changed ratchets, test typechecks, lint, and formatting pass locally. See [local commands](../../../contributing/reference/test.md).
- Build output, lazy imports or package boundaries: `pnpm build` or the matching CI build. Record missing platform, package or declaration coverage. Required [package](references/package-and-docker.md) and [release](../release-openclaw-ci/SKILL.md) builds still apply, including the plugin release matrix when relevant. Preserve candidate and tooling SHAs. Verification never authorizes publication.
- Workflow: `git diff --check` and `pnpm check:workflows`. Docs only: relevant docs, link and format checks and `git diff --check`, no runtime tests.
- Use the real Gateway, channel or Control UI when it owns the behavior. Follow the scoped channel or platform guide. A mock Gateway proves only the channel boundary. Report live gaps. External APIs need live contract proof. Telegram requires a run on real Telegram that shows the changed behavior. Outside contributors can use their own bot on production Telegram; never ask them for team credentials. Maintainers and our agents use [leased Test Server credentials](../telegram-e2e-userbot/SKILL.md).
- Platform claims require real devices. For macOS permissions use a stable [signed app](../../../docs/platforms/mac/signing.md#permission-evidence). For [iOS](../ios-e2e/SKILL.md) or [Docker](../openclaw-docker-e2e-authoring/SKILL.md), use the matching workflow.

## Source and state boundaries

- Never execute untrusted contributor/fork code, wrappers, config locally.
  Use secretless fork CI or the [AWS build warmup](../../../contributing/reference/test/remote-proof.md#untrusted-aws-builds)
  from trusted `main`: `node scripts/crabbox-wrapper.mjs warmup --provider aws`
  with the required isolation flags. Never use a credential-hydrated Testbox.
  Credentialed execution: maintainer approval after review required; never hydrate untrusted lease.
- Isolated state + free port. Never restart, edit, or test operator Gateway/real
  data without explicit per-task approval. Preserve unrelated processes and
  shared dependency installs.
- Concurrent test/check commands: separate `OPENCLAW_VITEST_FS_MODULE_CACHE_PATH`
  values or run serially; checks can run Vitest too. Repository wrappers only,
  never raw Vitest. Prepared linked worktrees: `node scripts/run-vitest.mjs <file>
  --maxWorkers=1` avoids pnpm reconciliation.

## CI failures

- Use `pnpm test:ci-failed <pr>` to classify failures. Check the exact SHA and job over stale summaries. Fetch logs once. Distinguish product, harness, infrastructure, credentials and superseded runs. Before regenerating a snapshot, reproduce the mismatch on the failing job’s OS and runtime.
- Investigate unknowns. Fix new failures and rerun with `pnpm test:ci-failed <pr> --run` on a [permitted host](#source-and-state-boundaries). Push once when authorized and passing. Never run the local full suite for CI repair. Don’t rerun CI or re-push just to chase green.
- `--run` sets `OPENCLAW_NODE_TEST_PLAN_CONTINUE_ON_FAILURE=1` to collect ordinary failures across configs. Infrastructure failures still stop. Use the same opt-in for manual focused reruns.
- For [pre-existing failures](../openclaw-pr-maintainer/references/landing.md#red-main-and-inherited-failures), match failure signatures, not just job names.

### Baseline and expected-failure exceptions

Implementers may approve narrow baseline, snapshot, ignore or expected-failure entries only after verifying each against source and recording its reason in the PR. Blanket or unverified exceptions require approval. Never mask regressions or user-data changes. Exact shrink-only updates are maintenance.

Follow the [mock contract](../../../contributing/help/testing/fixtures.md#module-mocks-and-export-completeness). Commit isolation annotations with their baseline removals. Inspect the entire `--prune` diff and verify without `--prune`.

### Test failure policy

- Make a bounded reproduction attempt in the original shard order. Fix the product, fixture, shared state or ordering defect. Follow [what to keep](#what-to-keep) and credit the owner.
- If blocked, record the failure, attempts, evidence and uncertainty. A passing retry proves no fix. Never weaken assertions, broaden mocks or change baselines to hide failures.
- Optional gaps don’t block landing. Required gates still apply. Treat unknowns as PR-caused until [attributed](../openclaw-pr-maintainer/references/landing.md#red-main-and-inherited-failures).
- Wait for actual completion on fast and slow machines. A longer timeout is only a temporary unblock.
